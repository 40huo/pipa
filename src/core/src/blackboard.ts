// 用户级统一黑板引擎：原子 CAS 写入、单一 bb_seq 游标、FTS5 全文检索、[[WikiLink]] 反向链接与跨项目订阅扇出
import type {
  BbEntry,
  BbEntrySummary,
  BbSearchHit,
  BbWriteInput,
  BbWriteResult,
  DomainEvent,
  Subscription,
} from "@pipa/protocol";
import type { SqlStatement, UnifiedDB } from "@pipa/platform";
import { ulid } from "ulid";
import { sha256Hex } from "./crypto.ts";

interface BbRow {
  uri: string;
  title: string;
  body: string;
  tags: string;
  rev: number;
  bb_seq: number;
  content_hash: string;
  updated_by: string;
  updated_at: number;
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
  /** 黑板提交后触发跨项目订阅扇出与客户端增量推送 */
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

function rowToEntry(row: BbRow): BbEntry {
  return {
    uri: row.uri,
    title: row.title,
    body: row.body,
    tags: safeParseStringArray(row.tags),
    rev: row.rev,
    bbSeq: row.bb_seq,
    contentHash: row.content_hash,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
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

/** 构造安全的 FTS5 MATCH 查询串，避免特殊标点触发 SQLite 语法错误 */
function toSafeFtsQuery(query: string): string {
  const tokens = query
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'*:^()]/g, ""))
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"`).join(" OR ");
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

  async write(input: BbWriteInput, originTarget?: string): Promise<BbWriteResult> {
    const cleanUri = normalizeBbUri(input.uri);
    const ts = this.now();
    const contentHash = await sha256Hex(input.body);
    const tags = [...new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean))];
    const tagsJson = JSON.stringify(tags);
    const tagsText = tags.join(" ");
    const backlinks = extractWikiLinks(input.body);

    const existing = await this.db.first<BbRow>(`SELECT * FROM bb_entries WHERE uri = ?`, [
      cleanUri,
    ]);

    if (existing) {
      if (input.expectedRev !== undefined && existing.rev !== input.expectedRev) {
        return {
          ok: false,
          conflict: true,
          uri: cleanUri,
          latestRev: existing.rev,
          latestBody: existing.body,
          updatedBy: existing.updated_by,
        };
      }
      const nextRev = existing.rev + 1;
      const title = input.title?.trim() || existing.title || deriveTitle(cleanUri, input.body);
      const eventId = ulid();
      const eventPayload = {
        uri: cleanUri,
        title,
        rev: nextRev,
        tags,
        updatedBy: input.updatedBy,
        originTarget: originTarget ?? null,
        humanAnnotation: input.humanAnnotation ?? false,
      };

      // 单事务原子 CAS 提交：所有辅助表先以 WHERE EXISTS(uri, existing.rev) 条件写入，最后更新 bb_entries 推进 rev；
      // 任何并发冲突或中途异常都会整批原子回滚，杜绝正文、bb_seq、FTS5、修订历史与事件日志脱节。
      const existsClause = `EXISTS (SELECT 1 FROM bb_entries WHERE uri = ? AND rev = ?)`;
      const stmts: SqlStatement[] = [
        {
          sql: `UPDATE meta_counters SET value = value + 1 WHERE key = 'bb_seq' AND ${existsClause}`,
          params: [cleanUri, existing.rev],
        },
        {
          sql: `INSERT INTO bb_revisions (uri, rev, body, updated_by, created_at)
                SELECT ?, ?, ?, ?, ? WHERE ${existsClause}`,
          params: [cleanUri, nextRev, input.body, input.updatedBy, ts, cleanUri, existing.rev],
        },
        {
          sql: `DELETE FROM bb_fts WHERE uri = ? AND ${existsClause}`,
          params: [cleanUri, cleanUri, existing.rev],
        },
        {
          sql: `INSERT INTO bb_fts (uri, title, body, tags)
                SELECT ?, ?, ?, ? WHERE ${existsClause}`,
          params: [cleanUri, title, input.body, tagsText, cleanUri, existing.rev],
        },
        {
          sql: `DELETE FROM bb_backlinks WHERE from_uri = ? AND ${existsClause}`,
          params: [cleanUri, cleanUri, existing.rev],
        },
        ...backlinks.map((toUri) => ({
          sql: `INSERT OR IGNORE INTO bb_backlinks (from_uri, to_uri)
                SELECT ?, ? WHERE ${existsClause}`,
          params: [cleanUri, toUri, cleanUri, existing.rev],
        })),
        {
          sql: `INSERT INTO events (id, type, target, payload, created_at)
                SELECT ?, 'bb.written', NULL, ?, ? WHERE ${existsClause}`,
          params: [eventId, JSON.stringify(eventPayload), ts, cleanUri, existing.rev],
        },
        {
          sql: `UPDATE bb_entries
                SET title = ?, body = ?, tags = ?, rev = ?,
                    bb_seq = (SELECT value FROM meta_counters WHERE key = 'bb_seq'),
                    content_hash = ?, updated_by = ?, updated_at = ?
                WHERE uri = ? AND rev = ?`,
          params: [
            title,
            input.body,
            tagsJson,
            nextRev,
            contentHash,
            input.updatedBy,
            ts,
            cleanUri,
            existing.rev,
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
        };
      }

      const updated = (await this.db.first<BbRow>(`SELECT * FROM bb_entries WHERE uri = ?`, [
        cleanUri,
      ]))!;
      const entry = rowToEntry(updated);
      await this.fanoutSubscriptions(eventId, entry, originTarget, input.humanAnnotation);
      return { ok: true, entry, backlinks };
    }

    // 新建条目：若调用方要求 expectedRev > 0 说明预期已存在，报冲突
    if (input.expectedRev !== undefined && input.expectedRev !== 0) {
      return {
        ok: false,
        conflict: true,
        uri: cleanUri,
        latestRev: 0,
        latestBody: "",
        updatedBy: "",
      };
    }

    const title = input.title?.trim() || deriveTitle(cleanUri, input.body);
    const eventId = ulid();
    const eventPayload = {
      uri: cleanUri,
      title,
      rev: 1,
      tags,
      updatedBy: input.updatedBy,
      originTarget: originTarget ?? null,
      humanAnnotation: input.humanAnnotation ?? false,
    };

    const stmts: SqlStatement[] = [
      { sql: `UPDATE meta_counters SET value = value + 1 WHERE key = 'bb_seq'` },
      {
        sql: `INSERT INTO bb_entries (uri, title, body, tags, rev, bb_seq, content_hash, updated_by, updated_at)
              VALUES (?, ?, ?, ?, 1, (SELECT value FROM meta_counters WHERE key = 'bb_seq'), ?, ?, ?)`,
        params: [cleanUri, title, input.body, tagsJson, contentHash, input.updatedBy, ts],
      },
      {
        sql: `INSERT INTO bb_revisions (uri, rev, body, updated_by, created_at) VALUES (?, 1, ?, ?, ?)`,
        params: [cleanUri, input.body, input.updatedBy, ts],
      },
      {
        sql: `INSERT INTO bb_fts (uri, title, body, tags) VALUES (?, ?, ?, ?)`,
        params: [cleanUri, title, input.body, tagsText],
      },
      ...backlinks.map((toUri) => ({
        sql: `INSERT OR IGNORE INTO bb_backlinks (from_uri, to_uri) VALUES (?, ?)`,
        params: [cleanUri, toUri],
      })),
      {
        sql: `INSERT INTO events (id, type, target, payload, created_at) VALUES (?, 'bb.written', NULL, ?, ?)`,
        params: [eventId, JSON.stringify(eventPayload), ts],
      },
    ];
    await this.db.batch(stmts);

    const inserted = (await this.db.first<BbRow>(`SELECT * FROM bb_entries WHERE uri = ?`, [
      cleanUri,
    ]))!;
    const entry = rowToEntry(inserted);
    await this.fanoutSubscriptions(eventId, entry, originTarget, input.humanAnnotation);
    return { ok: true, entry, backlinks };
  }

  async search(opts: {
    query: string;
    tags?: string[];
    prefix?: string;
    limit?: number;
  }): Promise<BbSearchHit[]> {
    const limit = Math.min(50, Math.max(1, opts.limit ?? 10));
    const ftsQuery = toSafeFtsQuery(opts.query);
    let rows: Array<BbRow & { snippet?: string; rank?: number }> = [];

    if (ftsQuery) {
      rows = await this.db.query<BbRow & { snippet: string; rank: number }>(
        `SELECT e.*, snippet(bb_fts, 2, '[', ']', '…', 20) AS snippet, bm25(bb_fts) AS rank
         FROM bb_fts
         JOIN bb_entries e ON e.uri = bb_fts.uri
         WHERE bb_fts MATCH ?
         ORDER BY rank ASC
         LIMIT ?`,
        [ftsQuery, limit * 3],
      );
      // CJK 短词在 unicode61 下可能不被空格切分，零命中时自动回退 LIKE 检索保证中文召回
      if (rows.length === 0) {
        const like = `%${opts.query.trim()}%`;
        rows = await this.db.query<BbRow>(
          `SELECT * FROM bb_entries
           WHERE title LIKE ? OR body LIKE ? OR tags LIKE ?
           ORDER BY updated_at DESC
           LIMIT ?`,
          [like, like, like, limit * 3],
        );
      }
    } else {
      rows = await this.db.query<BbRow>(
        `SELECT * FROM bb_entries ORDER BY updated_at DESC LIMIT ?`,
        [limit * 3],
      );
    }

    const wantedTags = (opts.tags ?? []).map((t) => t.toLowerCase());
    const hits: BbSearchHit[] = [];
    for (const r of rows) {
      if (opts.prefix && !r.uri.startsWith(opts.prefix)) continue;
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
        snippet: r.snippet ?? r.body.slice(0, 180),
        score: r.rank !== undefined ? 1 / (1 + Math.abs(r.rank)) : 0.5,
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
      `SELECT uri, title, tags, rev, bb_seq, updated_by, updated_at
       FROM bb_entries
       WHERE bb_seq > ?
       ORDER BY bb_seq ASC
       LIMIT ?`,
      [sinceBbSeq, limit],
    );
    return {
      headBbSeq: headRow?.value ?? 0,
      entries: rows.map((r) => ({
        uri: r.uri,
        title: r.title,
        tags: safeParseStringArray(r.tags),
        rev: r.rev,
        bbSeq: r.bb_seq,
        updatedBy: r.updated_by,
        updatedAt: r.updated_at,
      })),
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

  private async fanoutSubscriptions(
    eventId: string,
    entry: BbEntry,
    originTarget?: string,
    humanAnnotation?: boolean,
  ): Promise<void> {
    if (!this.opts.onEvent) return;
    const allSubs = await this.listSubscriptions();
    const matched = allSubs.filter(
      (sub) =>
        sub.target !== originTarget && matchesSubscription(sub.pattern, entry.uri, entry.tags),
    );
    const event: DomainEvent = {
      id: eventId,
      type: "bb.written",
      target: null,
      payload: {
        uri: entry.uri,
        title: entry.title,
        rev: entry.rev,
        bbSeq: entry.bbSeq,
        tags: entry.tags,
        updatedBy: entry.updatedBy,
        originTarget: originTarget ?? null,
        humanAnnotation: humanAnnotation ?? false,
      },
      createdAt: entry.updatedAt,
    };
    await this.opts.onEvent(event, matched);
  }
}
