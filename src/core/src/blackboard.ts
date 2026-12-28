// 用户级统一文档/黑板引擎（PiPa v3）：
// - 原子 CAS 写入 + 不可变 sha256 版本历史 (bb_revisions) + Diff / 回滚
// - 同事务写入 outbox 实现崩溃安全的跨项目订阅扇出（含因果链防环）
// - FTS5 + LIKE 混合召回（彻底修复中文子串漏召回）
// - API 层物理禁止 Agent 删除历史档案
import type {
  ActorKind,
  BbEntry,
  BbEntrySummary,
  BbRevision,
  BbSearchHit,
  BbWriteInput,
  BbWriteResult,
  DocDiffLine,
  DocKind,
  DomainEvent,
  Subscription,
} from "@pipa/protocol";
import type { SqlStatement, UnifiedDB } from "@pipa/platform";
import { ulid } from "ulid";
import { sha256Hex } from "./crypto.ts";
import { buildOutboxInsertStatement } from "./outbox.ts";
import {
  buildBbPreview,
  formatVersionToken,
  parseBbFrontmatter,
  parseVersionToken,
  utf8ByteLength,
} from "./bb-memory.ts";

const MAX_CAUSAL_DEPTH = 8;

interface BbRow {
  uri: string;
  title: string;
  body: string;
  tags: string;
  rev: number;
  bb_seq: number;
  content_hash: string;
  project_id: string | null;
  doc_kind: DocKind;
  updated_by: string;
  updated_at: number;
}

interface RevisionRow {
  uri: string;
  rev: number;
  body: string;
  content_hash: string;
  message: string;
  updated_by: string;
  created_at: number;
}

interface SubRow {
  id: string;
  target: string;
  pattern: string;
  reason: string;
  created_at: number;
}

export interface BlackboardOptions {
  now?: () => number;
  /** 若设为 true，订阅扇出仅写入 outbox，由 Orchestrator.drainOutbox() 统一补送（适合故障恢复测试） */
  deferFanoutToOutbox?: boolean;
  /** 黑板提交后触发实时推送与（非延迟模式下）订阅扇出 */
  onEvent?: (event: DomainEvent, matchedSubscriptions: Subscription[]) => Promise<void> | void;
}

export function normalizeBbUri(uri: string): string {
  const trimmed = uri.trim();
  if (!trimmed.startsWith("bb://")) {
    throw new Error(`黑板 URI 必须以 bb:// 开头：${uri}`);
  }
  const rest = trimmed.slice("bb://".length).replace(/^\/+/, "");
  if (!rest || rest.includes("..") || rest.includes("\\") || rest.includes("\0")) {
    throw new Error(`非法黑板 URI：${uri}`);
  }
  return `bb://${rest}`;
}

/** 提取正文中的 [[WikiLink]] 目标，保持零语义预设 */
export function extractWikiLinks(markdown: string): string[] {
  const regex = /\[\[([^\]|#\r\n]+)(?:#[^\]|\r\n]+)?(?:\|[^\]\r\n]+)?\]\]/g;
  const targets = new Set<string>();
  for (const match of markdown.matchAll(regex)) {
    const raw = match[1]?.trim();
    if (!raw) continue;
    if (raw.startsWith("bb://")) {
      targets.add(raw);
    } else {
      const withExt = raw.endsWith(".md") ? raw : `${raw}.md`;
      targets.add(`bb://${withExt.replace(/^\/+/, "")}`);
    }
  }
  return [...targets];
}

function deriveTitle(uri: string, body: string): string {
  const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
  if (heading) return heading;
  const last = uri.split("/").pop() ?? uri;
  return last.replace(/\.md$/i, "");
}

function inferDocKind(uri: string, explicit?: DocKind): DocKind {
  if (explicit) return explicit;
  if (uri.startsWith("bb://reports/")) return "report";
  if (uri.startsWith("bb://templates/")) return "template";
  if (uri.startsWith("bb://scratch/")) return "scratch";
  if (uri.startsWith("bb://tasks/")) return "task_detail";
  if (uri.endsWith("/charter.md") || uri.startsWith("bb://plans/")) return "charter";
  if (uri.startsWith("bb://projects/")) return "project_doc";
  return "global";
}

function rowToEntry(row: BbRow): BbEntry {
  const frontmatter = parseBbFrontmatter(row.body);
  return {
    uri: row.uri,
    title: row.title,
    body: row.body,
    tags: safeParseStringArray(row.tags),
    rev: row.rev,
    bbSeq: row.bb_seq,
    contentHash: row.content_hash,
    projectId: row.project_id ?? null,
    docKind: row.doc_kind ?? "global",
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
    versionToken: formatVersionToken(row.rev, row.content_hash),
    frontmatter,
  };
}

function rowToSummary(r: Partial<BbRow> & Omit<BbRow, "body">, includePreview = false): BbEntrySummary {
  const hasBody = typeof r.body === "string";
  const frontmatter = hasBody ? parseBbFrontmatter(r.body!) : null;
  const summary: BbEntrySummary = {
    uri: r.uri,
    title: r.title,
    tags: safeParseStringArray(r.tags),
    rev: r.rev,
    bbSeq: r.bb_seq,
    contentHash: r.content_hash,
    projectId: r.project_id ?? null,
    docKind: r.doc_kind ?? "global",
    updatedBy: r.updated_by,
    updatedAt: r.updated_at,
    versionToken: formatVersionToken(r.rev, r.content_hash),
    ...(hasBody ? { frontmatter, byteSize: utf8ByteLength(r.body!) } : {}),
  };
  if (includePreview && hasBody) {
    summary.preview = buildBbPreview(r.body!, frontmatter);
  }
  return summary;
}

function rowToRevision(r: RevisionRow): BbRevision {
  return {
    uri: r.uri,
    rev: r.rev,
    body: r.body,
    contentHash: r.content_hash,
    message: r.message,
    updatedBy: r.updated_by,
    createdAt: r.created_at,
  };
}

function safeParseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function matchesSubscription(pattern: string, uri: string, tags: readonly string[]): boolean {
  if (pattern === "*" || pattern === "bb://") return true;
  if (pattern.startsWith("tag:")) {
    const tag = pattern.slice(4).trim().toLowerCase();
    return tags.some((t) => t.toLowerCase() === tag);
  }
  const normalizedPrefix = pattern.endsWith("*") ? pattern.slice(0, -1) : pattern;
  return uri.startsWith(normalizedPrefix);
}

function toSafeFtsQuery(query: string): string {
  const tokens = query
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'*:^()]/g, ""))
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"`).join(" OR ");
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function buildSubstringSnippet(body: string, query: string): string {
  const q = query.trim().toLowerCase();
  if (!q) return body.slice(0, 180);
  const idx = body.toLowerCase().indexOf(q);
  if (idx === -1) return body.slice(0, 180);
  const start = Math.max(0, idx - 50);
  const end = Math.min(body.length, idx + q.length + 90);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < body.length ? "…" : "";
  return `${prefix}${body.slice(start, idx)}[${body.slice(idx, idx + q.length)}]${body.slice(idx + q.length, end)}${suffix}`;
}

/** 轻量 LCS 逐行 Diff，供文档版本历史对照 */
export function diffMarkdownLines(before: string, after: string): DocDiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const m = a.length;
  const n = b.length;
  // 防极大文档 O(m*n) 内存爆炸：超过阈值降级为头尾对照
  if (m * n > 250_000) {
    return [
      ...a.map((text): DocDiffLine => ({ kind: "removed", text })),
      ...b.map((text): DocDiffLine => ({ kind: "added", text })),
    ];
  }
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i]![j] =
        a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const out: DocDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ kind: "removed", text: a[i]! });
      i++;
    } else {
      out.push({ kind: "added", text: b[j]! });
      j++;
    }
  }
  while (i < m) out.push({ kind: "removed", text: a[i++]! });
  while (j < n) out.push({ kind: "added", text: b[j++]! });
  return out;
}

export class UnifiedBlackboard {
  private readonly db: UnifiedDB;
  private readonly opts: BlackboardOptions;
  private readonly now: () => number;

  constructor(db: UnifiedDB, opts: BlackboardOptions = {}) {
    this.db = db;
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
  }

  async read(
    uri: string,
    options?: { offset?: number; limit?: number; grep?: string },
  ): Promise<{ entry: BbEntry; backlinks: string[]; totalLines: number } | null> {
    const cleanUri = normalizeBbUri(uri);
    const row = await this.db.first<BbRow>(`SELECT * FROM bb_entries WHERE uri = ?`, [cleanUri]);
    if (!row) return null;

    const entry = rowToEntry(row);
    const blRows = await this.db.query<{ from_uri: string }>(
      `SELECT from_uri FROM bb_backlinks WHERE to_uri = ? ORDER BY from_uri ASC`,
      [cleanUri],
    );
    const lines = entry.body.split("\n");
    let sliced = lines;
    if (options?.grep) {
      const re = new RegExp(options.grep, "i");
      sliced = lines.filter((line) => re.test(line));
    }
    if (options?.offset !== undefined || options?.limit !== undefined) {
      const start = Math.max(0, options.offset ?? 0);
      const end = options.limit !== undefined ? start + Math.max(0, options.limit) : undefined;
      sliced = sliced.slice(start, end);
    }

    return {
      entry: { ...entry, body: sliced.join("\n") },
      backlinks: blRows.map((r) => r.from_uri),
      totalLines: lines.length,
    };
  }

  async list(filter?: {
    projectId?: string | null;
    docKind?: DocKind;
    prefix?: string;
    includePreview?: boolean;
    limit?: number;
  }): Promise<BbEntrySummary[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.projectId !== undefined) {
      if (filter.projectId === null) {
        clauses.push(`project_id IS NULL`);
      } else {
        clauses.push(`project_id = ?`);
        params.push(filter.projectId);
      }
    }
    if (filter?.docKind) {
      clauses.push(`doc_kind = ?`);
      params.push(filter.docKind);
    }
    if (filter?.prefix) {
      clauses.push(`uri LIKE ? ESCAPE '\\'`);
      params.push(`${escapeLikePattern(filter.prefix)}%`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(500, Math.max(1, filter?.limit ?? 200));
    const rows = await this.db.query<BbRow>(
      `SELECT * FROM bb_entries ${where} ORDER BY updated_at DESC LIMIT ?`,
      [...params, limit],
    );
    return rows.map((r) => rowToSummary(r, Boolean(filter?.includePreview)));
  }

  async listRevisions(uri: string): Promise<BbRevision[]> {
    const cleanUri = normalizeBbUri(uri);
    const rows = await this.db.query<RevisionRow>(
      `SELECT * FROM bb_revisions WHERE uri = ? ORDER BY rev DESC`,
      [cleanUri],
    );
    return rows.map(rowToRevision);
  }

  async getRevision(uri: string, rev: number): Promise<BbRevision | null> {
    const cleanUri = normalizeBbUri(uri);
    const row = await this.db.first<RevisionRow>(
      `SELECT * FROM bb_revisions WHERE uri = ? AND rev = ?`,
      [cleanUri, rev],
    );
    return row ? rowToRevision(row) : null;
  }

  async diffRevisions(uri: string, fromRev: number, toRev: number): Promise<{
    uri: string;
    fromRev: number;
    toRev: number;
    lines: DocDiffLine[];
  }> {
    const [a, b] = await Promise.all([
      this.getRevision(uri, fromRev),
      this.getRevision(uri, toRev),
    ]);
    if (!a || !b) {
      throw new Error(`找不到要比较的版本：${uri} (v${fromRev} -> v${toRev})`);
    }
    return {
      uri: normalizeBbUri(uri),
      fromRev,
      toRev,
      lines: diffMarkdownLines(a.body, b.body),
    };
  }

  /** 回滚文档到指定历史版本：追加一个新版本而非删除历史，确保审计不可变 */
  async restoreRevision(
    uri: string,
    targetRev: number,
    updatedBy: string,
    message?: string,
  ): Promise<BbWriteResult> {
    const cleanUri = normalizeBbUri(uri);
    const target = await this.getRevision(cleanUri, targetRev);
    if (!target) {
      throw new Error(`未找到历史版本：${cleanUri} rev=${targetRev}`);
    }
    const cur = await this.read(cleanUri);
    return this.write({
      uri: cleanUri,
      body: target.body,
      title: cur?.entry.title,
      tags: cur?.entry.tags,
      projectId: cur?.entry.projectId,
      docKind: cur?.entry.docKind,
      expectedRev: cur?.entry.rev,
      updatedBy,
      message: message ?? `回滚至 v${targetRev} (${target.contentHash.slice(0, 8)})`,
    });
  }

  /** API 层物理禁止 Agent 删除文档或历史版本 */
  async deleteDoc(uri: string, actor: ActorKind): Promise<never> {
    if (actor !== "human") {
      throw new Error(
        `FORBIDDEN_AGENT_DELETE：物理安全边界禁止 Agent 删除文档与版本历史（${uri}）`,
      );
    }
    throw new Error(
      `IMMUTABLE_ARCHIVE：PiPa v3 文档与版本历史默认不可物理删除（${uri}），请改用归档标签或新建修订`,
    );
  }

  async write(input: BbWriteInput, originTarget?: string): Promise<BbWriteResult> {
    const cleanUri = normalizeBbUri(input.uri);
    const parsedIfVersion =
      input.ifVersion !== undefined ? parseVersionToken(input.ifVersion) : null;
    const expectedVersionLabel =
      input.ifVersion ??
      (input.expectedRev !== undefined
        ? input.expectedRev === 0
          ? "new"
          : `v${input.expectedRev}`
        : undefined);
    const ts = this.now();
    const contentHash = await sha256Hex(input.body);
    const tags = [...new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean))];
    const tagsJson = JSON.stringify(tags);
    const tagsText = tags.join(" ");
    const backlinks = extractWikiLinks(input.body);
    const message = input.message?.trim() ?? "";

    // 预查询匹配订阅，并在写入同一 SQLite 事务中原子写入 outbox（含因果链防环）
    const priorChain = input.causalChain ?? [];
    const nextChain = originTarget
      ? [...new Set([...priorChain, originTarget])]
      : [...priorChain];
    const allSubs = await this.listSubscriptions();
    const matchedSubs =
      nextChain.length >= MAX_CAUSAL_DEPTH
        ? []
        : allSubs.filter(
            (sub) =>
              sub.target !== originTarget &&
              !nextChain.includes(sub.target) &&
              matchesSubscription(sub.pattern, cleanUri, tags),
          );

    const existing = await this.db.first<BbRow>(`SELECT * FROM bb_entries WHERE uri = ?`, [
      cleanUri,
    ]);

    if (existing) {
      const currentVersion = formatVersionToken(existing.rev, existing.content_hash);
      const versionMismatch =
        (parsedIfVersion !== null &&
          (parsedIfVersion.kind === "new" ||
            existing.rev !== parsedIfVersion.rev ||
            !existing.content_hash.toLowerCase().startsWith(parsedIfVersion.hashPrefix))) ||
        (input.expectedRev !== undefined && existing.rev !== input.expectedRev);
      if (versionMismatch) {
        return {
          ok: false,
          conflict: true,
          uri: cleanUri,
          latestRev: existing.rev,
          latestBody: existing.body,
          updatedBy: existing.updated_by,
          expectedVersion: expectedVersionLabel,
          currentVersion,
          updatedAt: existing.updated_at,
        };
      }
      const nextRev = existing.rev + 1;
      const title = input.title?.trim() || existing.title || deriveTitle(cleanUri, input.body);
      const projectId =
        input.projectId !== undefined ? input.projectId : existing.project_id;
      const docKind = input.docKind ?? existing.doc_kind ?? inferDocKind(cleanUri);
      const eventId = ulid();
      const eventPayload = {
        uri: cleanUri,
        title,
        rev: nextRev,
        contentHash,
        tags,
        projectId,
        docKind,
        updatedBy: input.updatedBy,
        originTarget: originTarget ?? null,
        causalChain: nextChain,
      };

      const existsClause = `EXISTS (SELECT 1 FROM bb_entries WHERE uri = ? AND rev = ? AND content_hash = ?)`;
      const existsParams = [cleanUri, existing.rev, existing.content_hash];
      const stmts: SqlStatement[] = [
        {
          sql: `UPDATE meta_counters SET value = value + 1 WHERE key = 'bb_seq' AND ${existsClause}`,
          params: existsParams,
        },
        {
          sql: `INSERT INTO bb_revisions (uri, rev, body, content_hash, message, updated_by, created_at)
                SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${existsClause}`,
          params: [
            cleanUri,
            nextRev,
            input.body,
            contentHash,
            message,
            input.updatedBy,
            ts,
            ...existsParams,
          ],
        },
        {
          sql: `DELETE FROM bb_fts WHERE uri = ? AND ${existsClause}`,
          params: [cleanUri, ...existsParams],
        },
        {
          sql: `INSERT INTO bb_fts (uri, title, body, tags)
                SELECT ?, ?, ?, ? WHERE ${existsClause}`,
          params: [cleanUri, title, input.body, tagsText, ...existsParams],
        },
        {
          sql: `DELETE FROM bb_backlinks WHERE from_uri = ? AND ${existsClause}`,
          params: [cleanUri, ...existsParams],
        },
        ...backlinks.map((toUri) => ({
          sql: `INSERT OR IGNORE INTO bb_backlinks (from_uri, to_uri)
                SELECT ?, ? WHERE ${existsClause}`,
          params: [cleanUri, toUri, ...existsParams],
        })),
        {
          sql: `INSERT INTO events (id, type, target, payload, created_at)
                SELECT ?, 'bb.written', NULL, ?, ? WHERE ${existsClause}`,
          params: [eventId, JSON.stringify(eventPayload), ts, ...existsParams],
        },
        ...matchedSubs.map((sub) =>
          buildOutboxInsertStatement({
            idempotencyKey: `bb:${eventId}:${sub.target}`,
            eventType: "bb.written.fanout",
            target: sub.target,
            payload: {
              eventId,
              subscription: sub,
              eventPayload,
              causalChain: nextChain,
            },
            createdAt: ts,
            whereClause: existsClause,
            whereParams: existsParams,
          }),
        ),
        {
          sql: `UPDATE bb_entries
                SET title = ?, body = ?, tags = ?, rev = ?,
                    bb_seq = (SELECT value FROM meta_counters WHERE key = 'bb_seq'),
                    content_hash = ?, project_id = ?, doc_kind = ?, updated_by = ?, updated_at = ?
                WHERE uri = ? AND rev = ? AND content_hash = ?`,
          params: [
            title,
            input.body,
            tagsJson,
            nextRev,
            contentHash,
            projectId,
            docKind,
            input.updatedBy,
            ts,
            ...existsParams,
          ],
        },
      ];
      const casRes = await this.db.batch(stmts);
      const updateResult = casRes[casRes.length - 1];

      if ((updateResult?.changes ?? 0) === 0) {
        const latest = await this.db.first<BbRow>(`SELECT * FROM bb_entries WHERE uri = ?`, [
          cleanUri,
        ]);
        return {
          ok: false,
          conflict: true,
          uri: cleanUri,
          latestRev: latest?.rev ?? existing.rev,
          latestBody: latest?.body ?? existing.body,
          updatedBy: latest?.updated_by ?? existing.updated_by,
          expectedVersion: expectedVersionLabel,
          currentVersion: latest
            ? formatVersionToken(latest.rev, latest.content_hash)
            : currentVersion,
          updatedAt: latest?.updated_at ?? existing.updated_at,
        };
      }

      const updated = (await this.db.first<BbRow>(`SELECT * FROM bb_entries WHERE uri = ?`, [
        cleanUri,
      ]))!;
      const entry = rowToEntry(updated);
      await this.dispatchPostWrite(eventId, entry, matchedSubs, originTarget, nextChain);
      return { ok: true, entry, backlinks };
    }

    const expectsExisting =
      (parsedIfVersion !== null && parsedIfVersion.kind === "version") ||
      (input.expectedRev !== undefined && input.expectedRev !== 0);
    if (expectsExisting) {
      return {
        ok: false,
        conflict: true,
        uri: cleanUri,
        latestRev: 0,
        latestBody: "",
        updatedBy: "",
        expectedVersion: expectedVersionLabel,
        currentVersion: "new",
      };
    }

    const title = input.title?.trim() || deriveTitle(cleanUri, input.body);
    const projectId = input.projectId ?? null;
    const docKind = inferDocKind(cleanUri, input.docKind);
    const eventId = ulid();
    const eventPayload = {
      uri: cleanUri,
      title,
      rev: 1,
      contentHash,
      tags,
      projectId,
      docKind,
      updatedBy: input.updatedBy,
      originTarget: originTarget ?? null,
      causalChain: nextChain,
    };

    const rev1Absent = `NOT EXISTS (SELECT 1 FROM bb_revisions WHERE uri = ? AND rev = 1)`;
    const stmts: SqlStatement[] = [
      {
        sql: `UPDATE meta_counters SET value = value + 1 WHERE key = 'bb_seq' AND NOT EXISTS (SELECT 1 FROM bb_entries WHERE uri = ?)`,
        params: [cleanUri],
      },
      {
        sql: `INSERT OR IGNORE INTO bb_entries (uri, title, body, tags, rev, bb_seq, content_hash, project_id, doc_kind, updated_by, updated_at)
              VALUES (?, ?, ?, ?, 1, (SELECT value FROM meta_counters WHERE key = 'bb_seq'), ?, ?, ?, ?, ?)`,
        params: [
          cleanUri,
          title,
          input.body,
          tagsJson,
          contentHash,
          projectId,
          docKind,
          input.updatedBy,
          ts,
        ],
      },
      {
        sql: `INSERT INTO bb_fts (uri, title, body, tags)
              SELECT ?, ?, ?, ? WHERE ${rev1Absent}`,
        params: [cleanUri, title, input.body, tagsText, cleanUri],
      },
      ...backlinks.map((toUri) => ({
        sql: `INSERT OR IGNORE INTO bb_backlinks (from_uri, to_uri)
              SELECT ?, ? WHERE ${rev1Absent}`,
        params: [cleanUri, toUri, cleanUri],
      })),
      {
        sql: `INSERT INTO events (id, type, target, payload, created_at)
              SELECT ?, 'bb.written', NULL, ?, ? WHERE ${rev1Absent}`,
        params: [eventId, JSON.stringify(eventPayload), ts, cleanUri],
      },
      ...matchedSubs.map((sub) =>
        buildOutboxInsertStatement({
          idempotencyKey: `bb:${eventId}:${sub.target}`,
          eventType: "bb.written.fanout",
          target: sub.target,
          payload: {
            eventId,
            subscription: sub,
            eventPayload,
            causalChain: nextChain,
          },
          createdAt: ts,
          whereClause: rev1Absent,
          whereParams: [cleanUri],
        }),
      ),
      {
        sql: `INSERT OR IGNORE INTO bb_revisions (uri, rev, body, content_hash, message, updated_by, created_at)
              VALUES (?, 1, ?, ?, ?, ?, ?)`,
        params: [cleanUri, input.body, contentHash, message, input.updatedBy, ts],
      },
    ];
    const insertBatch = await this.db.batch(stmts);
    if ((insertBatch[1]?.changes ?? 0) === 0) {
      const latest = await this.db.first<BbRow>(`SELECT * FROM bb_entries WHERE uri = ?`, [
        cleanUri,
      ]);
      return {
        ok: false,
        conflict: true,
        uri: cleanUri,
        latestRev: latest?.rev ?? 0,
        latestBody: latest?.body ?? "",
        updatedBy: latest?.updated_by ?? "",
        expectedVersion: expectedVersionLabel ?? "new",
        currentVersion: latest ? formatVersionToken(latest.rev, latest.content_hash) : "new",
        updatedAt: latest?.updated_at,
      };
    }

    const inserted = (await this.db.first<BbRow>(`SELECT * FROM bb_entries WHERE uri = ?`, [
      cleanUri,
    ]))!;
    const entry = rowToEntry(inserted);
    await this.dispatchPostWrite(eventId, entry, matchedSubs, originTarget, nextChain);
    return { ok: true, entry, backlinks };
  }

  /**
   * 混合检索（FTS5 + LIKE 并行融合去重）：
   * 即使 FTS5 已有命中，也同时跑 LIKE 子串召回，彻底解决 unicode61 对中文连续词切分导致的子串漏召回。
   */
  async search(opts: {
    query: string;
    tags?: string[];
    prefix?: string;
    projectId?: string;
    limit?: number;
  }): Promise<BbSearchHit[]> {
    const limit = Math.min(50, Math.max(1, opts.limit ?? 10));
    const trimmed = opts.query.trim();
    const ftsQuery = toSafeFtsQuery(trimmed);

    const byUri = new Map<
      string,
      {
        row: BbRow;
        snippet: string;
        score: number;
        matchSource: "fts" | "like" | "hybrid";
      }
    >();

    if (trimmed) {
      const [ftsRows, likeRows] = await Promise.all([
        ftsQuery
          ? this.db.query<BbRow & { snippet: string; rank: number }>(
              `SELECT e.*, snippet(bb_fts, 2, '[', ']', '…', 20) AS snippet, bm25(bb_fts) AS rank
               FROM bb_fts
               JOIN bb_entries e ON e.uri = bb_fts.uri
               WHERE bb_fts MATCH ?
               ORDER BY rank ASC
               LIMIT ?`,
              [ftsQuery, limit * 4],
            )
          : Promise.resolve([]),
        (() => {
          const escaped = escapeLikePattern(trimmed);
          const pattern = `%${escaped}%`;
          return this.db.query<BbRow>(
            `SELECT * FROM bb_entries
             WHERE title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\'
             ORDER BY updated_at DESC
             LIMIT ?`,
            [pattern, pattern, pattern, limit * 4],
          );
        })(),
      ]);

      for (const r of ftsRows) {
        const ftsScore = 1 / (1 + Math.abs(r.rank ?? 0));
        byUri.set(r.uri, {
          row: r,
          snippet: r.snippet || buildSubstringSnippet(r.body, trimmed),
          score: ftsScore,
          matchSource: "fts",
        });
      }

      for (const r of likeRows) {
        const titleHit = r.title.toLowerCase().includes(trimmed.toLowerCase());
        const likeScore = titleHit ? 0.92 : 0.72;
        const existing = byUri.get(r.uri);
        if (existing) {
          existing.score = Math.min(1, existing.score + 0.2);
          existing.matchSource = "hybrid";
        } else {
          byUri.set(r.uri, {
            row: r,
            snippet: buildSubstringSnippet(r.body, trimmed),
            score: likeScore,
            matchSource: "like",
          });
        }
      }
    } else {
      const recentRows = await this.db.query<BbRow>(
        `SELECT * FROM bb_entries ORDER BY updated_at DESC LIMIT ?`,
        [limit * 4],
      );
      for (const r of recentRows) {
        byUri.set(r.uri, {
          row: r,
          snippet: r.body.slice(0, 180),
          score: 0.5,
          matchSource: "like",
        });
      }
    }

    const wantedTags = (opts.tags ?? []).map((t) => t.toLowerCase());
    const merged = [...byUri.values()].sort(
      (a, b) => b.score - a.score || b.row.updated_at - a.row.updated_at,
    );

    const hits: BbSearchHit[] = [];
    for (const item of merged) {
      const r = item.row;
      if (opts.prefix && !r.uri.startsWith(opts.prefix)) continue;
      if (opts.projectId && r.project_id !== opts.projectId) continue;
      const entryTags = safeParseStringArray(r.tags);
      if (
        wantedTags.length > 0 &&
        !wantedTags.every((wt) => entryTags.some((et) => et.toLowerCase() === wt))
      ) {
        continue;
      }
      hits.push({
        uri: r.uri,
        title: r.title,
        rev: r.rev,
        tags: entryTags,
        snippet: item.snippet,
        score: item.score,
        matchSource: item.matchSource,
      });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  async delta(
    sinceBbSeq: number,
    limit = 100,
  ): Promise<{ headBbSeq: number; entries: BbEntrySummary[] }> {
    const headRow = await this.db.first<{ value: number }>(
      `SELECT value FROM meta_counters WHERE key = 'bb_seq'`,
    );
    const rows = await this.db.query<BbRow>(
      `SELECT uri, title, tags, rev, bb_seq, content_hash, project_id, doc_kind, updated_by, updated_at
       FROM bb_entries
       WHERE bb_seq > ?
       ORDER BY bb_seq ASC
       LIMIT ?`,
      [sinceBbSeq, limit],
    );
    return {
      headBbSeq: headRow?.value ?? 0,
      entries: rows.map((r) => rowToSummary(r, false)),
    };
  }

  async subscribe(target: string, pattern: string, reason = ""): Promise<Subscription> {
    const ts = this.now();
    const existing = await this.db.first<SubRow>(
      `SELECT * FROM subscriptions WHERE target = ? AND pattern = ?`,
      [target, pattern],
    );
    if (existing) {
      return {
        id: existing.id,
        target: existing.target,
        pattern: existing.pattern,
        reason: existing.reason,
        createdAt: existing.created_at,
      };
    }
    const id = ulid();
    await this.db.run(
      `INSERT INTO subscriptions (id, target, pattern, reason, created_at) VALUES (?, ?, ?, ?, ?)`,
      [id, target, pattern, reason, ts],
    );
    return { id, target, pattern, reason, createdAt: ts };
  }

  async unsubscribe(target: string, pattern: string): Promise<boolean> {
    const res = await this.db.run(
      `DELETE FROM subscriptions WHERE target = ? AND pattern = ?`,
      [target, pattern],
    );
    return res.changes > 0;
  }

  async listSubscriptions(target?: string): Promise<Subscription[]> {
    const rows = target
      ? await this.db.query<SubRow>(
          `SELECT * FROM subscriptions WHERE target = ? ORDER BY created_at ASC`,
          [target],
        )
      : await this.db.query<SubRow>(`SELECT * FROM subscriptions ORDER BY created_at ASC`);
    return rows.map((r) => ({
      id: r.id,
      target: r.target,
      pattern: r.pattern,
      reason: r.reason,
      createdAt: r.created_at,
    }));
  }

  private async dispatchPostWrite(
    eventId: string,
    entry: BbEntry,
    matched: Subscription[],
    originTarget?: string,
    causalChain: string[] = [],
  ): Promise<void> {
    if (!this.opts.onEvent) return;
    const event: DomainEvent = {
      id: eventId,
      type: "bb.written",
      target: null,
      payload: {
        uri: entry.uri,
        title: entry.title,
        rev: entry.rev,
        bbSeq: entry.bbSeq,
        contentHash: entry.contentHash,
        tags: entry.tags,
        projectId: entry.projectId,
        docKind: entry.docKind,
        updatedBy: entry.updatedBy,
        originTarget: originTarget ?? null,
        causalChain,
      },
      createdAt: entry.updatedAt,
    };

    if (this.opts.deferFanoutToOutbox) {
      // 延迟模式：只发实时通知事件，订阅扇出留待 outbox.drain() 统一投递
      await this.opts.onEvent(event, []);
      return;
    }

    await this.opts.onEvent(event, matched);
    // 即时投递成功后将对应 outbox 标记为 delivered，防止重复补送
    const ts = this.now();
    for (const sub of matched) {
      await this.db.run(
        `UPDATE outbox SET status = 'delivered', attempts = attempts + 1, delivered_at = ?
         WHERE idempotency_key = ? AND status != 'delivered'`,
        [ts, `bb:${eventId}:${sub.target}`],
      );
    }
  }
}
