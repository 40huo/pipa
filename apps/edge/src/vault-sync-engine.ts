// 本地 Obsidian VaultSync 双向同步引擎（单一全局 bb_seq 游标 + .pipa-sync.sqlite 状态 + 零数据丢失冲突策略）
import { Database } from "bun:sqlite";
import type { BbEntry, BbEntrySummary, BbWriteInput, BbWriteResult } from "@pipa/protocol";
import {
  detectPipaAnnotations,
  parseObsidianMarkdown,
  renderObsidianMarkdown,
  sha256Hex,
  threeWayMerge,
  uriToVaultRelPath,
  vaultRelPathToUri,
} from "@pipa/core";
import { mkdir, readdir, rename, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

export interface VaultSyncRemote {
  delta(sinceBbSeq: number, limit?: number): Promise<{ headBbSeq: number; entries: BbEntrySummary[] }>;
  get(uri: string): Promise<BbEntry | null>;
  put(input: BbWriteInput): Promise<BbWriteResult>;
}

interface SyncStateRow {
  uri: string;
  rel_path: string;
  base_rev: number;
  base_hash: string;
  base_body: string;
}

export interface SyncReport {
  pulled: string[];
  pushed: string[];
  autoMerged: string[];
  conflicts: Array<{ uri: string; conflictPath: string }>;
  annotations: Array<{ uri: string; notes: string[] }>;
}

async function atomicWriteText(targetPath: string, content: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.pipa-tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await Bun.write(tmp, content);
  await rename(tmp, targetPath);
}

export class VaultSyncEngine {
  private readonly vaultRoot: string;
  private readonly remote: VaultSyncRemote;
  private readonly stateDb: Database;
  private readonly now: () => number;

  constructor(opts: {
    vaultRoot: string;
    remote: VaultSyncRemote;
    stateDbPath?: string;
    now?: () => number;
  }) {
    this.vaultRoot = resolve(opts.vaultRoot);
    this.remote = opts.remote;
    this.now = opts.now ?? (() => Date.now());
    this.stateDb = new Database(opts.stateDbPath ?? join(this.vaultRoot, ".pipa-sync.sqlite"), {
      create: true,
    });
    this.stateDb.exec(`
      CREATE TABLE IF NOT EXISTS sync_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sync_state (
        uri TEXT PRIMARY KEY,
        rel_path TEXT NOT NULL,
        base_rev INTEGER NOT NULL,
        base_hash TEXT NOT NULL,
        base_body TEXT NOT NULL
      );
    `);
  }

  getLastBbSeq(): number {
    const row = this.stateDb
      .query(`SELECT value FROM sync_meta WHERE key = 'last_bb_seq'`)
      .get() as { value: string } | null;
    return row ? Number(row.value) : 0;
  }

  private setLastBbSeq(seq: number): void {
    this.stateDb
      .query(
        `INSERT INTO sync_meta (key, value) VALUES ('last_bb_seq', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(String(seq));
  }

  private getState(uri: string): SyncStateRow | null {
    return (
      (this.stateDb.query(`SELECT * FROM sync_state WHERE uri = ?`).get(uri) as SyncStateRow | null) ??
      null
    );
  }

  private upsertState(row: SyncStateRow): void {
    this.stateDb
      .query(
        `INSERT INTO sync_state (uri, rel_path, base_rev, base_hash, base_body)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(uri) DO UPDATE SET
           rel_path = excluded.rel_path,
           base_rev = excluded.base_rev,
           base_hash = excluded.base_hash,
           base_body = excluded.base_body`,
      )
      .run(row.uri, row.rel_path, row.base_rev, row.base_hash, row.base_body);
  }

  private safeFullPath(relPath: string): string {
    const full = resolve(join(this.vaultRoot, relPath));
    if (full !== this.vaultRoot && !full.startsWith(`${this.vaultRoot}/`)) {
      throw new Error(`Vault 路径越界：${relPath}`);
    }
    return full;
  }

  private async walkVaultFiles(dir = this.vaultRoot, acc: string[] = []): Promise<string[]> {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      return acc;
    }
    for (const name of entries) {
      if (name.startsWith(".")) continue;
      const full = join(dir, name);
      const st = await stat(full);
      if (st.isDirectory()) {
        if (name === "attachments") continue;
        await this.walkVaultFiles(full, acc);
      } else if (st.isFile()) {
        const rel = relative(this.vaultRoot, full).replace(/\\/g, "/");
        if (vaultRelPathToUri(rel)) acc.push(rel);
      }
    }
    return acc;
  }

  /** 执行一轮完整的双向同步（先拉云端增量并处理并发三方合并，再推本地新增与修改） */
  async syncOnce(): Promise<SyncReport> {
    const report: SyncReport = {
      pulled: [],
      pushed: [],
      autoMerged: [],
      conflicts: [],
      annotations: [],
    };

    // 1. 拉取云端自 last_bb_seq 以来的增量条目
    const lastSeq = this.getLastBbSeq();
    const delta = await this.remote.delta(lastSeq, 200);
    const touchedUris = new Set<string>();

    for (const summary of delta.entries) {
      const relPath = uriToVaultRelPath(summary.uri);
      if (!relPath) continue;
      const remoteEntry = await this.remote.get(summary.uri);
      if (!remoteEntry) continue;
      touchedUris.add(remoteEntry.uri);

      const fullPath = this.safeFullPath(relPath);
      const base = this.getState(remoteEntry.uri);
      const localFile = Bun.file(fullPath);
      const localExists = await localFile.exists();

      if (!localExists) {
        const rendered = renderObsidianMarkdown(remoteEntry);
        await atomicWriteText(fullPath, rendered);
        this.upsertState({
          uri: remoteEntry.uri,
          rel_path: relPath,
          base_rev: remoteEntry.rev,
          base_hash: await sha256Hex(remoteEntry.body),
          base_body: remoteEntry.body,
        });
        report.pulled.push(remoteEntry.uri);
        continue;
      }

      const localRaw = await localFile.text();
      const parsedLocal = parseObsidianMarkdown(localRaw);
      const localHash = await sha256Hex(parsedLocal.body);
      const remoteHash = await sha256Hex(remoteEntry.body);

      // 无冲突收敛或纯下拉
      if (!base || localHash === base.base_hash || localHash === remoteHash) {
        if (localHash !== remoteHash) {
          const rendered = renderObsidianMarkdown(remoteEntry, localRaw);
          await atomicWriteText(fullPath, rendered);
          report.pulled.push(remoteEntry.uri);
        }
        this.upsertState({
          uri: remoteEntry.uri,
          rel_path: relPath,
          base_rev: remoteEntry.rev,
          base_hash: remoteHash,
          base_body: remoteEntry.body,
        });
        continue;
      }

      // 本地与云端均已修改 -> 行级三方合并
      const merged = threeWayMerge(base.base_body, parsedLocal.body, remoteEntry.body);
      if (merged.ok) {
        const annotations = detectPipaAnnotations(base.base_body, parsedLocal.body);
        const putRes = await this.remote.put({
          uri: remoteEntry.uri,
          title: remoteEntry.title,
          body: merged.merged,
          tags: [...new Set([...remoteEntry.tags, ...parsedLocal.tags])],
          expectedRev: remoteEntry.rev,
          updatedBy: "obsidian",
          humanAnnotation: annotations.length > 0,
        });
        if (putRes.ok) {
          const rendered = renderObsidianMarkdown(putRes.entry, localRaw);
          await atomicWriteText(fullPath, rendered);
          this.upsertState({
            uri: putRes.entry.uri,
            rel_path: relPath,
            base_rev: putRes.entry.rev,
            base_hash: await sha256Hex(putRes.entry.body),
            base_body: putRes.entry.body,
          });
          report.autoMerged.push(putRes.entry.uri);
          if (annotations.length > 0) {
            report.annotations.push({ uri: putRes.entry.uri, notes: annotations });
          }
          continue;
        }
      }

      // 重叠冲突：零数据丢失兜底 —— 原文件保留云端最新，本地版本另存 .conflict-<ts>.md
      const conflictRel = relPath.replace(/\.md$/i, `.conflict-${this.now()}.md`);
      const conflictFull = this.safeFullPath(conflictRel);
      await atomicWriteText(conflictFull, localRaw);
      const renderedRemote = renderObsidianMarkdown(remoteEntry, localRaw);
      await atomicWriteText(fullPath, renderedRemote);
      this.upsertState({
        uri: remoteEntry.uri,
        rel_path: relPath,
        base_rev: remoteEntry.rev,
        base_hash: remoteHash,
        base_body: remoteEntry.body,
      });
      report.conflicts.push({ uri: remoteEntry.uri, conflictPath: conflictRel });
    }

    // 2. 扫描本地 Vault 改动并上推
    const localFiles = await this.walkVaultFiles();
    for (const relPath of localFiles) {
      const uri = vaultRelPathToUri(relPath);
      if (!uri || touchedUris.has(uri)) continue;

      const fullPath = this.safeFullPath(relPath);
      const raw = await Bun.file(fullPath).text();
      const parsed = parseObsidianMarkdown(raw);
      const localHash = await sha256Hex(parsed.body);
      const base = this.getState(uri);

      if (base && localHash === base.base_hash) continue; // 本地未变

      const annotations = detectPipaAnnotations(base?.base_body ?? "", parsed.body);
      const putRes = await this.remote.put({
        uri,
        body: parsed.body,
        tags: parsed.tags,
        expectedRev: base?.base_rev,
        updatedBy: "obsidian",
        humanAnnotation: annotations.length > 0,
      });

      if (putRes.ok) {
        const rendered = renderObsidianMarkdown(putRes.entry, raw);
        await atomicWriteText(fullPath, rendered);
        this.upsertState({
          uri: putRes.entry.uri,
          rel_path: relPath,
          base_rev: putRes.entry.rev,
          base_hash: await sha256Hex(putRes.entry.body),
          base_body: putRes.entry.body,
        });
        report.pushed.push(putRes.entry.uri);
        if (annotations.length > 0) {
          report.annotations.push({ uri: putRes.entry.uri, notes: annotations });
        }
      }
    }

    // 重新读取最新 headBbSeq（涵盖本轮刚上推的条目，避免下轮重复回拉）
    const latestDelta = await this.remote.delta(delta.headBbSeq, 1);
    this.setLastBbSeq(latestDelta.headBbSeq);

    return report;
  }

  close(): void {
    this.stateDb.close();
  }
}
