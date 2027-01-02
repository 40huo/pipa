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
  BbWriteInput,
  BbWriteResult,
  DocDiffLine,
  DocKind,
  DomainEvent,
  MemoryLayer,
  Subscription,
} from "@pipa/protocol";
import type { SqlStatement, UnifiedDB } from "@pipa/platform";
import { ulid } from "ulid";
import { sha256Hex } from "./crypto.ts";
import { buildOutboxInsertStatement } from "./outbox.ts";
import {
  formatVersionToken,
  isMemoryLayer,
  parseVersionToken,
  resolveMemoryLayer,
} from "./bb-memory.ts";
import {
  type BbRow,
  type RevisionRow,
  normalizeBbUri,
  extractWikiLinks,
  deriveTitle,
  inferDocKind,
  rowToEntry,
  rowToSummary,
  rowToRevision,
  diffMarkdownLines,
} from "./bb-entries.ts";
import { escapeLikePattern, searchBlackboard, type BbSearchOptions } from "./bb-search.ts";

export { normalizeBbUri, extractWikiLinks, diffMarkdownLines } from "./bb-entries.ts";

const MAX_CAUSAL_DEPTH = 8;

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

function matchesSubscription(pattern: string, uri: string, tags: readonly string[]): boolean {
  if (pattern === "*" || pattern === "bb://") return true;
  if (pattern.startsWith("tag:")) {
    const tag = pattern.slice(4).trim().toLowerCase();
    return tags.some((t) => t.toLowerCase() === tag);
  }
  const normalizedPrefix = pattern.endsWith("*") ? pattern.slice(0, -1) : pattern;
  return uri.startsWith(normalizedPrefix);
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
    memoryLayer?: MemoryLayer;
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
    const effectivePrefix =
      filter?.prefix ?? (filter?.memoryLayer ? "bb://memory/" : undefined);
    if (effectivePrefix) {
      clauses.push(`uri LIKE ? ESCAPE '\\'`);
      params.push(`${escapeLikePattern(effectivePrefix)}%`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(500, Math.max(1, filter?.limit ?? 200));
    const queryLimit = filter?.memoryLayer ? 500 : limit;
    const rows = await this.db.query<BbRow>(
      `SELECT * FROM bb_entries ${where} ORDER BY updated_at DESC LIMIT ?`,
      [...params, queryLimit],
    );
    const summaries = rows.map((r) => rowToSummary(r, Boolean(filter?.includePreview)));
    if (filter?.memoryLayer && isMemoryLayer(filter.memoryLayer)) {
      return summaries
        .filter((s) => resolveMemoryLayer(s.uri, s.frontmatter) === filter.memoryLayer)
        .slice(0, limit);
    }
    return summaries;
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

    // 新建与更新分别沿用各自的 CAS 条件，事件和每条订阅投递必须一同提交。
    function fanout(eventId: string, eventPayload: Record<string, unknown>, whereClause: string, whereParams: unknown[]) {
      return matchedSubs.map((sub) =>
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
          whereClause,
          whereParams,
        }),
      );
    }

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
        ...fanout(eventId, eventPayload, existsClause, existsParams),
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
      ...fanout(eventId, eventPayload, rev1Absent, [cleanUri]),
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

  search(opts: BbSearchOptions) {
    return searchBlackboard(this.db, opts);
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
