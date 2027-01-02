// 总管家显式沉默、结构化消息投影、三态在场感知与三类防打扰唤醒状态机（PiPa v3.3 Phase 3）
import type {
  ActorKind,
  ChatAttachmentSummary,
  ChatCompactionSummary,
  CompactionTrigger,
  ConciergeMessageCategory,
  ConciergeMessageItem,
  ConciergeMessageKind,
  ConciergeNextWakeHint,
  PresenceState,
  PushNotification,
  SilentReason,
  WakeKind,
} from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import { ulid } from "ulid";
import { buildOutboxInsertStatement } from "./outbox.ts";

export const ACTIVE_THRESHOLD_MS = 60_000;
export const AWAY_THRESHOLD_MS = 30 * 60_000;
export const QUIET_WINDOW_MS = 2 * 60_000;
export const TIME_LIMIT_HOLD_MS = 10 * 60_000;
export const MAX_POST_MESSAGE_BYTES = 8192;

/** 解析聊天输入框中的手动 `/compact` 或 `/compact <focus>` 命令（严格边界匹配，不误伤 `/compaction`） */
export function parseCompactCommand(text: string): { focus: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/compact")) return null;
  const rest = trimmed.slice("/compact".length);
  if (rest.length > 0 && !/^\s/.test(rest)) return null;
  return { focus: rest.trim() };
}

export type ImQuickCommand =
  | { kind: "status" }
  | { kind: "abort" }
  | { kind: "compact"; focus: string };

/**
 * 解析 IM 侧确定性快捷命令（严格边界匹配，不误伤普通文本或前缀相似词）：
 * - `/status`（仅允许精确匹配，可带首尾空白）
 * - `/abort`（仅允许精确匹配，可带首尾空白）
 * - `/compact` 或 `/compact <focus>`
 */
export function parseImQuickCommand(text: string): ImQuickCommand | null {
  const trimmed = text.trim();
  if (trimmed === "/status") return { kind: "status" };
  if (trimmed === "/abort") return { kind: "abort" };
  const compact = parseCompactCommand(trimmed);
  if (compact) return { kind: "compact", focus: compact.focus };
  return null;
}

export const SILENT_REASONS: readonly SilentReason[] = [
  "nothing_to_add",
  "not_for_me",
  "asked_to_be_quiet",
  "holding_updates",
];

export const MESSAGE_CATEGORIES: readonly ConciergeMessageCategory[] = [
  "needs_you",
  "finished",
  "failed",
  "general",
];

export interface AggregatedPresenceContext {
  anyVisible: boolean;
  conciergeOpen: boolean;
  activeView: "chat" | "projects" | "now" | "docs" | "tasks" | "studio" | null;
  activeUri: string | null;
  activeTaskId: string | null;
}

export interface ConciergeWakeSnapshot {
  presenceState: PresenceState;
  lastUserActivityAt: number | null;
  sessionTurnCount: number;
  holdingUpdatesCount: number;
  holdingSince: number | null;
  quietDeadlineAt: number | null;
  timeLimitDeadlineAt: number | null;
  wakeSeq: number;
  nextWakeHint: ConciergeNextWakeHint | null;
  lastSilentReason: SilentReason | null;
  lastSilentAt: number | null;
  lastSilentUserInitiated: boolean;
}

export interface HeldUpdateRecord {
  id: string;
  sourceKind: string;
  sourceRef: string;
  taskId: string | null;
  summary: string;
  severity: "info" | "needs_you" | "finished" | "failed";
  createdAt: number;
  flushedAt: number | null;
}

export interface ConciergeStateOptions {
  now?: () => number;
  activeThresholdMs?: number;
  awayThresholdMs?: number;
  quietWindowMs?: number;
  timeLimitHoldMs?: number;
}

export type CriticalBypassKind = "action_gate" | "unknown_halt" | "budget_limit";

interface WakeStateRow {
  id: string;
  last_user_activity_at: number | null;
  session_turn_count: number;
  holding_since: number | null;
  quiet_deadline_at: number | null;
  time_limit_deadline_at: number | null;
  wake_seq: number;
  last_silent_reason: SilentReason | null;
  last_silent_at: number | null;
  last_silent_user_initiated: number;
  updated_at: number;
}

interface ConciergeMessageRow {
  thread_id: string;
  id: string;
  origin_message_id: string | null;
  role: "user" | "assistant" | "system";
  kind: ConciergeMessageKind;
  category: ConciergeMessageCategory | null;
  silent_reason: SilentReason | null;
  body: string;
  attached_outputs_json: string;
  attachments_json?: string;
  notify: number;
  is_user_initiated: number;
  turn_id: string | null;
  created_at: number;
}

interface HeldUpdateRow {
  id: string;
  source_kind: string;
  source_ref: string;
  task_id: string | null;
  summary: string;
  severity: "info" | "needs_you" | "finished" | "failed";
  created_at: number;
  flushed_at: number | null;
}

interface ChatCompactionRow {
  id: string;
  thread_id: string;
  trigger: CompactionTrigger;
  focus: string;
  summary: string;
  pre_tokens: number;
  post_tokens: number;
  context_window: number;
  compacted_messages: number;
  kept_messages: number;
  created_at: number;
}

function rowToCompaction(r: ChatCompactionRow): ChatCompactionSummary {
  return {
    id: r.id,
    threadId: r.thread_id,
    trigger: r.trigger,
    focus: r.focus.trim() ? r.focus : null,
    summary: r.summary,
    preTokens: Number(r.pre_tokens ?? 0),
    postTokens: Number(r.post_tokens ?? 0),
    contextWindow: Number(r.context_window ?? 0),
    compactedMessages: Number(r.compacted_messages ?? 0),
    keptMessages: Number(r.kept_messages ?? 0),
    createdAt: r.created_at,
  };
}

function safeStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function safeAttachmentsArray(raw: string | undefined): ChatAttachmentSummary[] {
  if (!raw || raw === "[]") return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is ChatAttachmentSummary =>
        Boolean(x) &&
        typeof x === "object" &&
        typeof (x as ChatAttachmentSummary).id === "string" &&
        typeof (x as ChatAttachmentSummary).filename === "string",
    );
  } catch {
    return [];
  }
}

function rowToMessage(r: ConciergeMessageRow): ConciergeMessageItem {
  const attachments = safeAttachmentsArray(r.attachments_json);
  return {
    id: r.id,
    role: r.role,
    text: r.body,
    threadId: r.thread_id,
    turnId: r.turn_id,
    createdAt: r.created_at,
    kind: r.kind,
    ...(r.category ? { category: r.category } : {}),
    ...(r.silent_reason ? { silentReason: r.silent_reason } : {}),
    ...(r.attached_outputs_json && r.attached_outputs_json !== "[]"
      ? { attachedOutputs: safeStringArray(r.attached_outputs_json) }
      : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    notify: Boolean(r.notify),
    originMessageId: r.origin_message_id ?? null,
    isUserInitiated: Boolean(r.is_user_initiated),
  };
}

function rowToHeld(r: HeldUpdateRow): HeldUpdateRecord {
  return {
    id: r.id,
    sourceKind: r.source_kind,
    sourceRef: r.source_ref,
    taskId: r.task_id ?? null,
    summary: r.summary,
    severity: r.severity,
    createdAt: r.created_at,
    flushedAt: r.flushed_at ?? null,
  };
}

export class ConciergeStateService {
  private readonly db: UnifiedDB;
  private readonly now: () => number;
  private readonly activeThresholdMs: number;
  private readonly awayThresholdMs: number;
  private readonly quietWindowMs: number;
  private readonly timeLimitHoldMs: number;
  private viewContext: AggregatedPresenceContext = {
    anyVisible: false,
    conciergeOpen: false,
    activeView: null,
    activeUri: null,
    activeTaskId: null,
  };
  /** Web 输入框打字礼让心跳（内存态，按 threadId 映射到期时间戳，默认 15s 自动过期） */
  private readonly typingExpiries = new Map<string, number>();

  readonly threadId: string;

  constructor(db: UnifiedDB, opts: ConciergeStateOptions = {}, threadId = "concierge") {
    this.threadId = threadId;
    this.db = db;
    this.now = opts.now ?? (() => Date.now());
    this.activeThresholdMs = opts.activeThresholdMs ?? ACTIVE_THRESHOLD_MS;
    this.awayThresholdMs = opts.awayThresholdMs ?? AWAY_THRESHOLD_MS;
    this.quietWindowMs = opts.quietWindowMs ?? QUIET_WINDOW_MS;
    this.timeLimitHoldMs = opts.timeLimitHoldMs ?? TIME_LIMIT_HOLD_MS;
  }

  computePresenceState(lastUserActivityAt: number | null, nowMs = this.now()): PresenceState {
    if (lastUserActivityAt === null || lastUserActivityAt === undefined) return "away";
    const idleMs = Math.max(0, nowMs - lastUserActivityAt);
    if (idleMs < this.activeThresholdMs) return "active";
    if (idleMs <= this.awayThresholdMs) return "present";
    return "away";
  }

  /** 更新聚合后的前端视角上下文（绝不刷新 last_user_activity_at，防止标签页挂着永不进入 Away） */
  setViewContext(ctx: AggregatedPresenceContext): void {
    this.viewContext = { ...ctx };
  }

  getViewContext(): AggregatedPresenceContext {
    return { ...this.viewContext };
  }

  private pruneExpiredTyping(nowMs = this.now()): void {
    for (const [key, expiresAt] of this.typingExpiries) {
      if (expiresAt <= nowMs) this.typingExpiries.delete(key);
    }
  }

  /** 更新 Web 聊天输入态心跳（短 TTL 自动过期，不落库避免每次按键写 SQLite） */
  setTyping(
    input: { threadId?: string | null; typing: boolean; ttlMs?: number },
    nowMs = this.now(),
  ): { typingActive: boolean; expiresAt: number | null; wasTyping: boolean } {
    this.pruneExpiredTyping(nowMs);
    const wasTyping = this.typingExpiries.size > 0;
    const key = input.threadId?.trim() || "__global__";
    if (!input.typing) {
      this.typingExpiries.delete(key);
      if (key === "__global__") this.typingExpiries.clear();
    } else {
      const ttl = Math.max(3_000, Math.min(60_000, Math.round(input.ttlMs ?? 15_000)));
      this.typingExpiries.set(key, nowMs + ttl);
    }
    const maxExpiry =
      this.typingExpiries.size > 0 ? Math.max(...this.typingExpiries.values()) : null;
    return {
      typingActive: maxExpiry !== null,
      expiresAt: maxExpiry,
      wasTyping,
    };
  }

  isTypingActive(nowMs = this.now(), threadId?: string | null): boolean {
    this.pruneExpiredTyping(nowMs);
    if (this.typingExpiries.size === 0) return false;
    if (threadId && threadId.trim()) {
      return this.typingExpiries.has(threadId.trim()) || this.typingExpiries.has("__global__");
    }
    return true;
  }

  clearTyping(threadId?: string | null): boolean {
    const hadAny = this.typingExpiries.size > 0;
    if (threadId && threadId.trim()) {
      this.typingExpiries.delete(threadId.trim());
    } else {
      this.typingExpiries.clear();
    }
    return hadAny;
  }

  /** 落实 bypass_critical：Away 时普通进展/完工/一般 needs_human 全暂缓，仅 ActionGate 待批、unknown_halt 与预算硬熔断穿透提醒 */
  shouldDeliverPushNow(
    presenceState: PresenceState,
    msg: PushNotification,
    bypassKind?: CriticalBypassKind,
  ): boolean {
    if (msg.urgency === "silent") return false;
    if (presenceState !== "away") return true;
    return (
      Boolean(msg.gateId) ||
      bypassKind === "action_gate" ||
      bypassKind === "unknown_halt" ||
      bypassKind === "budget_limit"
    );
  }

  private async ensureSingleton(): Promise<WakeStateRow> {
    await this.db.run(
      `INSERT OR IGNORE INTO concierge_wake_state (id, updated_at) VALUES ('singleton', 0)`,
    );
    return (await this.db.first<WakeStateRow>(
      `SELECT * FROM concierge_wake_state WHERE id = 'singleton'`,
    ))!;
  }

  async getSnapshot(nowMs = this.now()): Promise<ConciergeWakeSnapshot> {
    const [row, countRow] = await Promise.all([
      this.ensureSingleton(),
      this.db.first<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM concierge_held_updates WHERE flushed_at IS NULL`,
      ),
    ]);
    const holdingUpdatesCount = Number(countRow?.cnt ?? 0);
    const presenceState = this.computePresenceState(row.last_user_activity_at, nowMs);

    let nextWakeHint: ConciergeNextWakeHint | null = null;
    if (holdingUpdatesCount > 0) {
      if (presenceState === "away") {
        nextWakeHint =
          row.time_limit_deadline_at != null
            ? { kind: "time_limit", scheduledAt: row.time_limit_deadline_at }
            : { kind: "catch_up" };
      } else if (row.quiet_deadline_at != null && row.time_limit_deadline_at != null) {
        nextWakeHint =
          row.time_limit_deadline_at <= row.quiet_deadline_at
            ? { kind: "time_limit", scheduledAt: row.time_limit_deadline_at }
            : { kind: "quiet", scheduledAt: row.quiet_deadline_at };
      } else if (row.quiet_deadline_at != null) {
        nextWakeHint = { kind: "quiet", scheduledAt: row.quiet_deadline_at };
      } else if (row.time_limit_deadline_at != null) {
        nextWakeHint = { kind: "time_limit", scheduledAt: row.time_limit_deadline_at };
      }
    }

    return {
      presenceState,
      lastUserActivityAt: row.last_user_activity_at ?? null,
      sessionTurnCount: row.session_turn_count,
      holdingUpdatesCount,
      holdingSince: row.holding_since ?? null,
      quietDeadlineAt: row.quiet_deadline_at ?? null,
      timeLimitDeadlineAt: row.time_limit_deadline_at ?? null,
      wakeSeq: row.wake_seq,
      nextWakeHint,
      lastSilentReason: row.last_silent_reason ?? null,
      lastSilentAt: row.last_silent_at ?? null,
      lastSilentUserInitiated: Boolean(row.last_silent_user_initiated),
    };
  }

  /** 记录真实人工操作；若由 Away 回归且存在暂存进展，单飞触发 Catch-up Wake（不重置 time_limit_deadline） */
  async recordUserActivity(
    nowMs = this.now(),
  ): Promise<{ snapshot: ConciergeWakeSnapshot; triggeredWake: WakeKind | null }> {
    const prev = await this.ensureSingleton();
    const wasAway = this.computePresenceState(prev.last_user_activity_at, nowMs) === "away";
    const heldRow = await this.db.first<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM concierge_held_updates WHERE flushed_at IS NULL`,
    );
    const holdingCount = Number(heldRow?.cnt ?? 0);

    let triggeredWake: WakeKind | null = null;
    if (wasAway && holdingCount > 0) {
      const nextSeq = prev.wake_seq + 1;
      const res = await this.db.batch([
        {
          sql: `UPDATE concierge_wake_state
                SET last_user_activity_at = ?, wake_seq = ?, quiet_deadline_at = NULL,
                    time_limit_deadline_at = NULL, updated_at = ?
                WHERE id = 'singleton' AND wake_seq = ?`,
          params: [nowMs, nextSeq, nowMs, prev.wake_seq],
        },
        buildOutboxInsertStatement({
          idempotencyKey: `wake:catch_up:${nextSeq}`,
          eventType: "concierge.wake",
          target: "hub",
          payload: {
            kind: "catch_up" satisfies WakeKind,
            wakeSeq: nextSeq,
            holdingCount,
            triggeredAt: nowMs,
          },
          createdAt: nowMs,
          whereClause: `changes() = 1`,
        }),
      ]);
      if ((res[0]?.changes ?? 0) === 1) {
        triggeredWake = "catch_up";
      } else {
        await this.db.run(
          `UPDATE concierge_wake_state SET last_user_activity_at = ?, updated_at = ? WHERE id = 'singleton'`,
          [nowMs, nowMs],
        );
      }
    } else if (holdingCount > 0) {
      await this.db.run(
        `UPDATE concierge_wake_state
         SET last_user_activity_at = ?, quiet_deadline_at = ?, updated_at = ?
         WHERE id = 'singleton'`,
        [nowMs, nowMs + this.quietWindowMs, nowMs],
      );
    } else {
      await this.db.run(
        `UPDATE concierge_wake_state SET last_user_activity_at = ?, updated_at = ? WHERE id = 'singleton'`,
        [nowMs, nowMs],
      );
    }

    return { snapshot: await this.getSnapshot(nowMs), triggeredWake };
  }

  async incrementTurnCount(nowMs = this.now()): Promise<number> {
    await this.ensureSingleton();
    await this.db.run(
      `UPDATE concierge_wake_state SET session_turn_count = session_turn_count + 1, updated_at = ? WHERE id = 'singleton'`,
      [nowMs],
    );
    const row = await this.db.first<{ session_turn_count: number }>(
      `SELECT session_turn_count FROM concierge_wake_state WHERE id = 'singleton'`,
    );
    return row?.session_turn_count ?? 0;
  }

  async appendMessage(input: {
    id?: string;
    originMessageId?: string | null;
    role: "user" | "assistant" | "system";
    kind?: ConciergeMessageKind;
    category?: ConciergeMessageCategory | null;
    silentReason?: SilentReason | null;
    body: string;
    attachedOutputs?: string[];
    attachments?: ChatAttachmentSummary[];
    bindAttachmentIds?: string[];
    notify?: boolean;
    isUserInitiated?: boolean;
    turnId?: string | null;
    createdAt?: number;
  }): Promise<ConciergeMessageItem> {
    const id = input.id ?? `cm_${ulid()}`;
    const createdAt = input.createdAt ?? this.now();
    const boundAttachments = (input.attachments ?? []).map((att) => ({
      ...att,
      messageId: id,
    }));
    const bindIds = input.bindAttachmentIds ?? [];
    const insertStmt = {
      sql: `INSERT INTO concierge_messages (
         id, origin_message_id, role, kind, category, silent_reason,
         body, attached_outputs_json, attachments_json, notify, is_user_initiated, turn_id, created_at, thread_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        id,
        input.originMessageId ?? null,
        input.role,
        input.kind ?? "message",
        input.category ?? null,
        input.silentReason ?? null,
        input.body,
        JSON.stringify(input.attachedOutputs ?? []),
        JSON.stringify(boundAttachments),
        input.notify ? 1 : 0,
        input.isUserInitiated ? 1 : 0,
        input.turnId ?? null,
        createdAt,
        this.threadId,
      ],
    };
    if (bindIds.length > 0) {
      await this.db.batch([
        insertStmt,
        ...bindIds.map((attId) => ({
          sql: `UPDATE chat_attachments SET message_id = ? WHERE id = ? AND message_id IS NULL AND thread_id = ?`,
          params: [id, attId, this.threadId],
        })),
      ]);
    } else {
      await this.db.run(insertStmt.sql, insertStmt.params);
    }
    const row = (await this.db.first<ConciergeMessageRow>(
      `SELECT * FROM concierge_messages WHERE id = ?`,
      [id],
    ))!;
    return rowToMessage(row);
  }

  async listMessages(limit = 50): Promise<ConciergeMessageItem[]> {
    const capped = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = await this.db.query<ConciergeMessageRow>(
      `SELECT * FROM (
         SELECT *, rowid AS _rid FROM concierge_messages WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
       ) ORDER BY created_at ASC, _rid ASC`,
      [this.threadId, capped],
    );
    return rows.map(rowToMessage);
  }

  /** 追加不可变阶段压缩分段记录（幂等 ID，绝不修改或删除 concierge_messages） */
  async recordCompaction(input: {
    id?: string;
    trigger: CompactionTrigger;
    focus?: string | null;
    summary: string;
    preTokens: number;
    postTokens: number;
    contextWindow: number;
    compactedMessages: number;
    keptMessages: number;
    createdAt?: number;
  }): Promise<ChatCompactionSummary> {
    const id = input.id ?? `cmp_${ulid()}`;
    const createdAt = input.createdAt ?? this.now();
    await this.db.run(
      `INSERT OR IGNORE INTO chat_compactions (
         id, thread_id, trigger, focus, summary, pre_tokens, post_tokens,
         context_window, compacted_messages, kept_messages, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        this.threadId,
        input.trigger,
        (input.focus ?? "").trim(),
        input.summary,
        Math.max(0, Math.round(input.preTokens)),
        Math.max(0, Math.round(input.postTokens)),
        Math.max(0, Math.round(input.contextWindow)),
        Math.max(0, Math.round(input.compactedMessages)),
        Math.max(0, Math.round(input.keptMessages)),
        createdAt,
      ],
    );
    const row = (await this.db.first<ChatCompactionRow>(
      `SELECT * FROM chat_compactions WHERE id = ?`,
      [id],
    ))!;
    return rowToCompaction(row);
  }

  async listCompactions(limit = 50): Promise<ChatCompactionSummary[]> {
    const capped = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = await this.db.query<ChatCompactionRow>(
      `SELECT * FROM (
         SELECT *, rowid AS _rid FROM chat_compactions WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
       ) ORDER BY created_at ASC, _rid ASC`,
      [this.threadId, capped],
    );
    return rows.map(rowToCompaction);
  }

  async getCompactionStats(): Promise<{ count: number; latest: ChatCompactionSummary | null }> {
    const [countRow, latestRow] = await Promise.all([
      this.db.first<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM chat_compactions WHERE thread_id = ?`,
        [this.threadId],
      ),
      this.db.first<ChatCompactionRow>(
        `SELECT * FROM chat_compactions WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        [this.threadId],
      ),
    ]);
    return {
      count: Number(countRow?.cnt ?? 0),
      latest: latestRow ? rowToCompaction(latestRow) : null,
    };
  }

  /** 按时间序合并不可变原始消息与阶段压缩边界标记（无压缩记录时与 listMessages 完全一致） */
  async listMessagesWithCompactions(limit = 50): Promise<ConciergeMessageItem[]> {
    const [messages, compactions] = await Promise.all([
      this.listMessages(limit),
      this.listCompactions(50),
    ]);
    if (compactions.length === 0) return messages;
    const minTs = messages.length > 0 ? messages[0]!.createdAt : Number.NEGATIVE_INFINITY;
    const timeline: Array<{ ts: number; order: number; item: ConciergeMessageItem }> = [];
    for (let i = 0; i < messages.length; i++) {
      timeline.push({ ts: messages[i]!.createdAt, order: i * 2, item: messages[i]! });
    }
    for (let i = 0; i < compactions.length; i++) {
      const c = compactions[i]!;
      // 若压缩边界晚于窗口内首条消息或当前线程仅保留最新压缩边界，则一并展示
      if (messages.length > 0 && c.createdAt < minTs && i < compactions.length - 1) continue;
      timeline.push({
        ts: c.createdAt,
        order: messages.length * 2 + i * 2 + 1,
        item: {
          id: c.id,
          role: "system",
          text: c.summary,
          threadId: c.threadId,
          turnId: null,
          createdAt: c.createdAt,
          kind: "compaction_boundary",
          compaction: c,
        },
      });
    }
    timeline.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.order - b.order));
    return timeline.map((entry) => entry.item);
  }

  async deleteMessage(id: string, actor: ActorKind): Promise<never> {
    if (actor !== "human") {
      throw new Error(`FORBIDDEN_AGENT_DELETE：物理安全边界禁止 Agent 删除总管家消息（id=${id}）`);
    }
    throw new Error(`IMMUTABLE_ARCHIVE：concierge_messages 为不可变账本，禁止物理删除（id=${id}）`);
  }

  /** 幂等入队暂存进展，武装 Quiet / Time Limit 截止线（绝不重置已有的 holding_since / time_limit_deadline_at） */
  async enqueueHeldUpdate(input: {
    sourceKind: string;
    sourceRef: string;
    taskId?: string | null;
    summary: string;
    severity?: "info" | "needs_you" | "finished" | "failed";
    nowMs?: number;
  }): Promise<{ inserted: boolean; snapshot: ConciergeWakeSnapshot }> {
    const nowMs = input.nowMs ?? this.now();
    await this.ensureSingleton();
    const trimmed = input.summary.trim().slice(0, 500) || "后台有新进展";
    const res = await this.db.batch([
      {
        sql: `INSERT OR IGNORE INTO concierge_held_updates (
                id, source_kind, source_ref, task_id, summary, severity, created_at, flushed_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
        params: [
          `hu_${ulid()}`,
          input.sourceKind,
          input.sourceRef,
          input.taskId ?? null,
          trimmed,
          input.severity ?? "info",
          nowMs,
        ],
      },
      {
        sql: `UPDATE concierge_wake_state
              SET holding_since = COALESCE(holding_since, ?),
                  quiet_deadline_at = ?,
                  time_limit_deadline_at = COALESCE(time_limit_deadline_at, ?),
                  updated_at = ?
              WHERE id = 'singleton'`,
        params: [nowMs, nowMs + this.quietWindowMs, nowMs + this.timeLimitHoldMs, nowMs],
      },
    ]);
    return {
      inserted: (res[0]?.changes ?? 0) === 1,
      snapshot: await this.getSnapshot(nowMs),
    };
  }

  async recordSilentAck(input: {
    reason: SilentReason;
    isUserInitiated: boolean;
    originMessageId?: string | null;
    turnId?: string | null;
    heldUpdate?: {
      sourceKind: string;
      sourceRef: string;
      taskId?: string | null;
      summary: string;
      severity?: "info" | "needs_you" | "finished" | "failed";
    };
    nowMs?: number;
  }): Promise<{ snapshot: ConciergeWakeSnapshot; message: ConciergeMessageItem | null }> {
    if (!SILENT_REASONS.includes(input.reason)) {
      throw new Error(`INVALID_SILENT_REASON：不支持的静默原因 ${String(input.reason)}`);
    }
    const nowMs = input.nowMs ?? this.now();
    await this.ensureSingleton();

    // 独立对话的静默不得进入全局暂存池或修改总管家沉默状态。
    if (this.threadId !== "concierge") {
      const message = await this.appendMessage({
        role: "system", kind: "silent_ack", silentReason: input.reason, body: "",
        originMessageId: input.originMessageId, turnId: input.turnId,
        isUserInitiated: input.isUserInitiated, createdAt: nowMs,
      });
      return { snapshot: await this.getSnapshot(nowMs), message };
    }
    if (input.reason === "holding_updates" && input.heldUpdate) {
      await this.enqueueHeldUpdate({ ...input.heldUpdate, nowMs });
    }

    await this.db.run(
      `UPDATE concierge_wake_state
       SET last_silent_reason = ?, last_silent_at = ?, last_silent_user_initiated = ?, updated_at = ?
       WHERE id = 'singleton'`,
      [input.reason, nowMs, input.isUserInitiated ? 1 : 0, nowMs],
    );

    let message: ConciergeMessageItem | null = null;
    if (input.isUserInitiated) {
      message = await this.appendMessage({
        role: "system",
        kind: "silent_ack",
        silentReason: input.reason,
        originMessageId: input.originMessageId ?? null,
        turnId: input.turnId ?? null,
        body: "",
        notify: false,
        isUserInitiated: true,
        createdAt: nowMs,
      });
    }

    return { snapshot: await this.getSnapshot(nowMs), message };
  }

  async listUnflushedUpdates(limit = 50): Promise<HeldUpdateRecord[]> {
    const rows = await this.db.query<HeldUpdateRow>(
      `SELECT * FROM concierge_held_updates WHERE flushed_at IS NULL ORDER BY created_at ASC LIMIT ?`,
      [Math.max(1, Math.min(200, limit))],
    );
    return rows.map(rowToHeld);
  }

  async markUpdatesFlushed(ids: readonly string[], nowMs = this.now()): Promise<number> {
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => "?").join(",");
    const [res] = await this.db.batch([
      {
        sql: `UPDATE concierge_held_updates SET flushed_at = ? WHERE id IN (${placeholders}) AND flushed_at IS NULL`,
        params: [nowMs, ...ids],
      },
      {
        sql: `UPDATE concierge_wake_state
              SET holding_since = CASE
                    WHEN EXISTS (SELECT 1 FROM concierge_held_updates WHERE flushed_at IS NULL)
                      THEN holding_since
                    ELSE NULL
                  END,
                  quiet_deadline_at = CASE
                    WHEN EXISTS (SELECT 1 FROM concierge_held_updates WHERE flushed_at IS NULL)
                      THEN quiet_deadline_at
                    ELSE NULL
                  END,
                  time_limit_deadline_at = CASE
                    WHEN EXISTS (SELECT 1 FROM concierge_held_updates WHERE flushed_at IS NULL)
                      THEN time_limit_deadline_at
                    ELSE NULL
                  END,
                  updated_at = ?
              WHERE id = 'singleton'`,
        params: [nowMs],
      },
    ]);
    return res?.changes ?? 0;
  }

  /** tickAlarms 调用：单飞 CAS（wake_seq）检查并入队 Quiet Wake / Time Limit Wake 至 Outbox */
  async checkAndEnqueueDueWake(
    nowMs = this.now(),
    opts?: { quietHoursActive?: boolean; typingActive?: boolean; forceFlushQuiet?: boolean },
  ): Promise<{ kind: WakeKind; wakeSeq: number; holdingCount: number } | null> {
    const snap = await this.getSnapshot(nowMs);
    if (snap.holdingUpdatesCount === 0) return null;
    // 免打扰时段内暂停非紧急合批唤醒，等待时段结束后统一吐出
    if (opts?.quietHoursActive) return null;
    const typingActive = opts?.typingActive ?? this.isTypingActive(nowMs);

    let kind: WakeKind | null = null;
    if (snap.timeLimitDeadlineAt !== null && nowMs >= snap.timeLimitDeadlineAt) {
      kind = "time_limit";
    } else if (
      !typingActive &&
      snap.presenceState !== "away" &&
      (opts?.forceFlushQuiet || (snap.quietDeadlineAt !== null && nowMs >= snap.quietDeadlineAt))
    ) {
      kind = "quiet";
    }
    if (!kind) return null;

    const nextSeq = snap.wakeSeq + 1;
    const res = await this.db.batch([
      {
        sql: `UPDATE concierge_wake_state
              SET wake_seq = ?, quiet_deadline_at = NULL, time_limit_deadline_at = NULL, updated_at = ?
              WHERE id = 'singleton' AND wake_seq = ?`,
        params: [nextSeq, nowMs, snap.wakeSeq],
      },
      buildOutboxInsertStatement({
        idempotencyKey: `wake:${kind}:${nextSeq}`,
        eventType: "concierge.wake",
        target: "hub",
        payload: {
          kind,
          wakeSeq: nextSeq,
          holdingCount: snap.holdingUpdatesCount,
          triggeredAt: nowMs,
        },
        createdAt: nowMs,
        whereClause: `changes() = 1`,
      }),
    ]);
    if ((res[0]?.changes ?? 0) !== 1) return null;
    return { kind, wakeSeq: nextSeq, holdingCount: snap.holdingUpdatesCount };
  }

  /** 手动立即查看暂存进展（队列空时零副作用返回 flushed: 0，绝不调 LLM） */
  async triggerManualFlush(
    nowMs = this.now(),
  ): Promise<{ flushed: number; wakeEnqueued: boolean; wakeKind?: WakeKind; wakeSeq?: number }> {
    const snap = await this.getSnapshot(nowMs);
    if (snap.holdingUpdatesCount === 0) {
      return { flushed: 0, wakeEnqueued: false };
    }
    const nextSeq = snap.wakeSeq + 1;
    const res = await this.db.batch([
      {
        sql: `UPDATE concierge_wake_state
              SET wake_seq = ?, quiet_deadline_at = NULL, time_limit_deadline_at = NULL, updated_at = ?
              WHERE id = 'singleton' AND wake_seq = ?`,
        params: [nextSeq, nowMs, snap.wakeSeq],
      },
      buildOutboxInsertStatement({
        idempotencyKey: `wake:catch_up:${nextSeq}`,
        eventType: "concierge.wake",
        target: "hub",
        payload: {
          kind: "catch_up" satisfies WakeKind,
          wakeSeq: nextSeq,
          holdingCount: snap.holdingUpdatesCount,
          triggeredAt: nowMs,
        },
        createdAt: nowMs,
        whereClause: `changes() = 1`,
      }),
    ]);
    if ((res[0]?.changes ?? 0) !== 1) {
      return { flushed: 0, wakeEnqueued: false };
    }
    return {
      flushed: snap.holdingUpdatesCount,
      wakeEnqueued: true,
      wakeKind: "catch_up",
      wakeSeq: nextSeq,
    };
  }

  /** 生成注入 pipa-frame 的轻量在场与视角上下文行 */
  async formatPresenceHeader(nowMs = this.now()): Promise<string> {
    const snap = await this.getSnapshot(nowMs);
    const idleSec =
      snap.lastUserActivityAt !== null
        ? Math.max(0, Math.floor((nowMs - snap.lastUserActivityAt) / 1000))
        : "unknown";
    const parts = [
      `state=${snap.presenceState}`,
      `idle=${idleSec}${typeof idleSec === "number" ? "s" : ""}`,
      `session_turns=${snap.sessionTurnCount}`,
      `holding=${snap.holdingUpdatesCount}`,
    ];
    const ctx = this.viewContext;
    if (ctx.activeView) parts.push(`active_view=${ctx.activeView}`);
    if (ctx.activeUri) parts.push(`active_uri=${ctx.activeUri}`);
    if (ctx.activeTaskId) parts.push(`active_task=${ctx.activeTaskId}`);
    if (ctx.conciergeOpen) parts.push(`concierge_open=true`);
    if (this.isTypingActive(nowMs)) parts.push(`typing=true`);
    return `[PRESENCE] ${parts.join(" ")}`;
  }
}
