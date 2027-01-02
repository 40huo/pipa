// @pipa/platform/bun — 单机自托管与测试用 Bun SQLite / 本地存储实现
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { lstat, mkdir, realpath, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type {
  AlarmHost,
  BlobObject,
  BlobStore,
  SqlRunResult,
  SqlStatement,
  UnifiedDB,
  VectorIndex,
  VectorMatch,
  VectorRecord,
} from "../types.ts";

/** 基于 bun:sqlite (WAL 模式) 的 UnifiedDB 实现，语义对齐 Cloudflare D1 */
export class BunSqliteDB implements UnifiedDB {
  readonly raw: Database;

  constructor(path = ":memory:") {
    this.raw = new Database(path, { create: true });
    if (path !== ":memory:") {
      this.raw.exec("PRAGMA journal_mode = WAL;");
    }
    this.raw.exec("PRAGMA foreign_keys = ON;");
    this.raw.exec("PRAGMA busy_timeout = 5000;");
  }

  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const stmt = this.raw.query(sql);
    return stmt.all(...(params as SQLQueryBindings[])) as T[];
  }

  async first<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
    const stmt = this.raw.query(sql);
    const row = stmt.get(...(params as SQLQueryBindings[])) as T | null;
    return row ?? null;
  }

  async run(sql: string, params: unknown[] = []): Promise<SqlRunResult> {
    const res = this.raw.query(sql).run(...(params as SQLQueryBindings[]));
    return {
      changes: res.changes,
      lastRowId: Number(res.lastInsertRowid),
    };
  }

  async batch(stmts: SqlStatement[]): Promise<Array<SqlRunResult & { results?: unknown[] }>> {
    const tx = this.raw.transaction(() => {
      const out: Array<SqlRunResult & { results?: unknown[] }> = [];
      for (const s of stmts) {
        const trimmed = s.sql.trimStart().toUpperCase();
        const isQuery =
          trimmed.startsWith("SELECT") ||
          trimmed.startsWith("WITH") ||
          trimmed.includes("RETURNING");
        const q = this.raw.query(s.sql);
        const bindings = (s.params ?? []) as SQLQueryBindings[];
        if (isQuery) {
          const rows = q.all(...bindings);
          out.push({ changes: rows.length, results: rows });
        } else {
          const res = q.run(...bindings);
          out.push({ changes: res.changes, lastRowId: Number(res.lastInsertRowid) });
        }
      }
      return out;
    });
    return tx.immediate();
  }

  async exec(sql: string): Promise<void> {
    this.raw.exec(sql);
  }

  close(): void {
    this.raw.close();
  }
}

/** 内存 BlobStore（单测零 IO） */
export class MemoryBlobStore implements BlobStore {
  private readonly store = new Map<string, BlobObject>();

  async put(key: string, data: Uint8Array | string, meta?: { contentType?: string }): Promise<void> {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
    this.store.set(key, { data: bytes, contentType: meta?.contentType });
  }

  async get(key: string): Promise<BlobObject | null> {
    const item = this.store.get(key);
    return item ? { data: new Uint8Array(item.data), contentType: item.contentType } : null;
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

/** 本地目录 BlobStore（原子写入 + 防目录穿越与符号链接逃逸） */
export class FsBlobStore implements BlobStore {
  private readonly root: string;

  constructor(rootDir: string) {
    this.root = resolve(rootDir);
  }

  private parseSafeSegments(key: string): string[] {
    if (!key || key.includes("\0") || key.includes("\\")) {
      throw new Error(`非法 Blob 路径：${key}`);
    }
    const clean = key.replace(/^\/+/, "");
    if (!clean) {
      throw new Error(`非法 Blob 路径：${key}`);
    }
    const segments = clean.split("/");
    for (const seg of segments) {
      if (!seg || seg === "." || seg === "..") {
        throw new Error(`非法 Blob 路径：${key}`);
      }
    }
    const target = resolve(join(this.root, ...segments));
    if (target !== this.root && !target.startsWith(`${this.root}/`)) {
      throw new Error(`非法 Blob 路径：${key}`);
    }
    return segments;
  }

  private async ensureNoSymlinks(
    realRoot: string,
    segments: string[],
    opts: { createDirs: boolean },
  ): Promise<{ target: string; exists: boolean }> {
    let current = realRoot;
    for (const dirSeg of segments.slice(0, -1)) {
      current = join(current, dirSeg);
      try {
        const st = await lstat(current);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error(`非法 Blob 路径（禁止符号链接或非目录路径）：${segments.join("/")}`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          if (!opts.createDirs) {
            return { target: join(realRoot, ...segments), exists: false };
          }
          await mkdir(current);
        } else {
          throw err;
        }
      }
    }

    const target = join(current, segments[segments.length - 1]!);
    const parentReal = await realpath(dirname(target));
    if (parentReal !== realRoot && !parentReal.startsWith(`${realRoot}/`)) {
      throw new Error(`非法 Blob 路径（目录逃逸）：${segments.join("/")}`);
    }

    try {
      const st = await lstat(target);
      if (st.isSymbolicLink()) {
        throw new Error(`非法 Blob 路径（禁止符号链接目标）：${segments.join("/")}`);
      }
      if (!st.isFile()) {
        throw new Error(`非法 Blob 路径（目标非普通文件）：${segments.join("/")}`);
      }
      const targetReal = await realpath(target);
      if (!targetReal.startsWith(`${realRoot}/`)) {
        throw new Error(`非法 Blob 路径（目标逃逸）：${segments.join("/")}`);
      }
      return { target: targetReal, exists: true };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { target, exists: false };
      }
      throw err;
    }
  }

  async put(key: string, data: Uint8Array | string): Promise<void> {
    const segments = this.parseSafeSegments(key);
    await mkdir(this.root, { recursive: true });
    const rootStat = await lstat(this.root);
    if (rootStat.isSymbolicLink()) {
      throw new Error(`非法 Blob 根目录（禁止符号链接）：${this.root}`);
    }
    const realRoot = await realpath(this.root);
    const { target } = await this.ensureNoSymlinks(realRoot, segments, { createDirs: true });
    const tmpPath = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      await Bun.write(tmpPath, data);
      await rename(tmpPath, target);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  async get(key: string): Promise<BlobObject | null> {
    const segments = this.parseSafeSegments(key);
    let realRoot: string;
    try {
      const rootStat = await lstat(this.root);
      if (rootStat.isSymbolicLink()) {
        throw new Error(`非法 Blob 根目录（禁止符号链接）：${this.root}`);
      }
      realRoot = await realpath(this.root);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw err;
    }
    const { target, exists } = await this.ensureNoSymlinks(realRoot, segments, {
      createDirs: false,
    });
    if (!exists) return null;
    const file = Bun.file(target);
    return { data: new Uint8Array(await file.arrayBuffer()), contentType: file.type };
  }

  async delete(key: string): Promise<void> {
    const segments = this.parseSafeSegments(key);
    let realRoot: string;
    try {
      const rootStat = await lstat(this.root);
      if (rootStat.isSymbolicLink()) {
        throw new Error(`非法 Blob 根目录（禁止符号链接）：${this.root}`);
      }
      realRoot = await realpath(this.root);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
      throw err;
    }
    const { target, exists } = await this.ensureNoSymlinks(realRoot, segments, {
      createDirs: false,
    });
    if (!exists) return;
    try {
      await unlink(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
  }
}

/** 轻量余弦相似度内存向量索引（单机/测试兜底） */
export class MemoryVectorIndex implements VectorIndex {
  private readonly items = new Map<string, VectorRecord>();

  async upsert(records: VectorRecord[]): Promise<void> {
    for (const r of records) this.items.set(r.id, r);
  }

  async query(
    vector: number[],
    opts: { topK: number; filter?: Record<string, string> },
  ): Promise<VectorMatch[]> {
    const scored: VectorMatch[] = [];
    for (const item of this.items.values()) {
      if (opts.filter) {
        let matched = true;
        for (const [k, v] of Object.entries(opts.filter)) {
          if (item.metadata?.[k] !== v) {
            matched = false;
            break;
          }
        }
        if (!matched) continue;
      }
      scored.push({ id: item.id, score: cosine(vector, item.values) });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, opts.topK);
  }

  async deleteByIds(ids: string[]): Promise<void> {
    for (const id of ids) this.items.delete(id);
  }
}

function cosine(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

export {
  buildOsSandboxCommand,
  BunSandboxHost,
  killProcessGroup,
  type BunSandboxHostOptions,
  type OsSandboxBuildInput,
  type OsSandboxCommandSpec,
} from "./sandbox.ts";
export { buildProjectSandbox } from "./project-sandbox.ts";

/** 可控内存 AlarmHost（供单机墙钟或模拟时钟单测精确校验武装时刻） */
export class MemoryAlarmHost implements AlarmHost {
  armedAt: number | null = null;

  async setAlarm(epochMs: number): Promise<void> {
    this.armedAt = epochMs;
  }

  async deleteAlarm(): Promise<void> {
    this.armedAt = null;
  }
}
