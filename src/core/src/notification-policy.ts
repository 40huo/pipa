// 全局免打扰时段（Quiet Hours）、三级对人打断门控（L0/L1/L2）与通知策略持久化服务
import type {
  NotificationInterruptionLevel,
  NotificationPolicy,
  NotificationPolicyInput,
  PresenceState,
  PushNotification,
} from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import type { CriticalBypassKind } from "./concierge-state.ts";
import { assertTimezone } from "./schedules.ts";

export const DEFAULT_QUIET_HOURS_START = "23:00";
export const DEFAULT_QUIET_HOURS_END = "08:00";
export const DEFAULT_NOTIFICATION_TIMEZONE = "Asia/Shanghai";
export const DEFAULT_TYPING_YIELD_TTL_MS = 15_000;
export const MIN_TYPING_YIELD_TTL_MS = 3_000;
export const MAX_TYPING_YIELD_TTL_MS = 60_000;

export const DEFAULT_NOTIFICATION_POLICY: NotificationPolicy = {
  quietHoursEnabled: false,
  quietHoursStart: DEFAULT_QUIET_HOURS_START,
  quietHoursEnd: DEFAULT_QUIET_HOURS_END,
  quietHoursTimezone: DEFAULT_NOTIFICATION_TIMEZONE,
  suppressImWhenWebActive: true,
  typingYieldTtlMs: DEFAULT_TYPING_YIELD_TTL_MS,
  updatedAt: 0,
};

interface NotificationSettingsRow {
  id: string;
  quiet_hours_enabled: number;
  quiet_hours_start: string;
  quiet_hours_end: string;
  quiet_hours_timezone: string;
  suppress_im_when_web_active: number;
  typing_yield_ttl_ms: number;
  updated_at: number;
}

const HH_MM_RE = /^(\d{2}):(\d{2})$/;

/** 解析严格 HH:mm 时刻并返回当日分钟数（0..1439） */
export function parseHhMm(value: string): number {
  const trimmed = value.trim();
  const match = HH_MM_RE.exec(trimmed);
  if (!match) {
    throw new Error(`INVALID_TIME：时间格式必须为 HH:mm（例如 23:00），当前值：${value}`);
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new Error(`INVALID_TIME：时间超出合法范围 00:00–23:59，当前值：${value}`);
  }
  return hour * 60 + minute;
}

function getLocalMinutesOfDay(epochMs: number, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(epochMs));
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0) % 24;
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return hour * 60 + minute;
}

/** 判定给定时间戳是否位于全局免打扰时段（正确支持跨午夜区间，如 23:00–08:00） */
export function isInQuietHours(
  policy: Pick<
    NotificationPolicy,
    "quietHoursEnabled" | "quietHoursStart" | "quietHoursEnd" | "quietHoursTimezone"
  >,
  nowMs: number,
): boolean {
  if (!policy.quietHoursEnabled) return false;
  let startMin: number;
  let endMin: number;
  try {
    startMin = parseHhMm(policy.quietHoursStart);
    endMin = parseHhMm(policy.quietHoursEnd);
  } catch {
    return false;
  }
  if (startMin === endMin) return false;
  let nowMin: number;
  try {
    nowMin = getLocalMinutesOfDay(nowMs, policy.quietHoursTimezone || DEFAULT_NOTIFICATION_TIMEZONE);
  } catch {
    nowMin = getLocalMinutesOfDay(nowMs, DEFAULT_NOTIFICATION_TIMEZONE);
  }
  if (startMin < endMin) {
    return nowMin >= startMin && nowMin < endMin;
  }
  // 跨午夜时段：23:00–08:00 表示 [23:00, 24:00) ∪ [00:00, 08:00)
  return nowMin >= startMin || nowMin < endMin;
}

/** 是否属于可穿透 Away 静默的强制关键旁路（与 v3.3/v3.7 兼容） */
export function isAwayBypassPush(msg: PushNotification, bypassKind?: CriticalBypassKind): boolean {
  return (
    Boolean(msg.gateId) ||
    bypassKind === "action_gate" ||
    bypassKind === "unknown_halt" ||
    bypassKind === "budget_limit"
  );
}

/** 是否属于 L2 主动打断（可穿透 Quiet Hours、在场静默与打字礼让直达外部 IM） */
export function isL2CriticalPush(msg: PushNotification, bypassKind?: CriticalBypassKind): boolean {
  return (
    isAwayBypassPush(msg, bypassKind) ||
    msg.urgency === "critical" ||
    msg.level === "L2"
  );
}

export interface PushDeliveryDecision {
  level: NotificationInterruptionLevel;
  deliverWeb: boolean;
  deliverIm: boolean;
  deferToHeld: boolean;
  reason:
    | "silent_l0"
    | "critical_bypass_l2"
    | "typing_yield"
    | "quiet_hours"
    | "away_deferred"
    | "web_active_suppress_im"
    | "l1_chat_only"
    | "deliver_all";
}

/**
 * 三级对人打断门控与打字礼让纯决策函数：
 * - L0：静默，仅落账本/后台脉冲，不进主对话也不推 IM
 * - L1：只进主对话/Web 或暂缓进 held_updates，不发外部 IM 强打扰
 * - L2：主动打断（bypass_critical / urgency=critical），穿透 Quiet Hours、Web Active 与打字礼让直达 IM
 */
export function classifyPushDelivery(input: {
  msg: PushNotification;
  presenceState: PresenceState;
  policy: NotificationPolicy;
  quietHoursActive: boolean;
  typingActive: boolean;
  bypassKind?: CriticalBypassKind;
}): PushDeliveryDecision {
  const { msg, presenceState, policy, quietHoursActive, typingActive, bypassKind } = input;

  if (msg.urgency === "silent" || msg.level === "L0") {
    return {
      level: "L0",
      deliverWeb: false,
      deliverIm: false,
      deferToHeld: false,
      reason: "silent_l0",
    };
  }

  // Quiet Hours 内仅放行 L2 critical（含 gateId / action_gate / unknown_halt / budget_limit / urgency=critical）
  if (quietHoursActive) {
    if (isL2CriticalPush(msg, bypassKind)) {
      return {
        level: "L2",
        deliverWeb: true,
        deliverIm: true,
        deferToHeld: false,
        reason: "critical_bypass_l2",
      };
    }
    return {
      level: "L1",
      deliverWeb: false,
      deliverIm: false,
      deferToHeld: true,
      reason: "quiet_hours",
    };
  }

  if (isL2CriticalPush(msg, bypassKind)) {
    // 保留 v3.3/v3.7 既有契约：非免打扰且 Away 时，仅带 gateId/bypassKind 的关键告警穿透 Away
    if (presenceState === "away" && !isAwayBypassPush(msg, bypassKind)) {
      return {
        level: "L1",
        deliverWeb: false,
        deliverIm: false,
        deferToHeld: true,
        reason: "away_deferred",
      };
    }
    return {
      level: "L2",
      deliverWeb: true,
      deliverIm: true,
      deferToHeld: false,
      reason: "critical_bypass_l2",
    };
  }

  // 非紧急推送遇到 Web 输入框正在打字：自动礼让暂缓进 held_updates，避免打断输入
  if (typingActive) {
    return {
      level: "L1",
      deliverWeb: false,
      deliverIm: false,
      deferToHeld: true,
      reason: "typing_yield",
    };
  }

  // 保留 v3.3 既有 Away 暂缓策略（普通进展在 Away 时进入 held_updates 等待回归汇总）
  if (presenceState === "away") {
    return {
      level: "L1",
      deliverWeb: false,
      deliverIm: false,
      deferToHeld: true,
      reason: "away_deferred",
    };
  }

  // 显式指定 L1 时仅展示于 Web / 主对话，不发外部 IM
  if (msg.level === "L1") {
    return {
      level: "L1",
      deliverWeb: true,
      deliverIm: false,
      deferToHeld: false,
      reason: "l1_chat_only",
    };
  }

  // Web active 且开启抑制重复 IM：仍保留 Web 站内展示，但抑制外部 IM 推送
  if (presenceState === "active" && policy.suppressImWhenWebActive) {
    return {
      level: "L1",
      deliverWeb: true,
      deliverIm: false,
      deferToHeld: false,
      reason: "web_active_suppress_im",
    };
  }

  return {
    level: "L2",
    deliverWeb: true,
    deliverIm: true,
    deferToHeld: false,
    reason: "deliver_all",
  };
}

function clampTypingTtl(raw: number): number {
  if (!Number.isFinite(raw)) return DEFAULT_TYPING_YIELD_TTL_MS;
  return Math.max(MIN_TYPING_YIELD_TTL_MS, Math.min(MAX_TYPING_YIELD_TTL_MS, Math.round(raw)));
}

function rowToPolicy(row: NotificationSettingsRow): NotificationPolicy {
  return {
    quietHoursEnabled: row.quiet_hours_enabled === 1,
    quietHoursStart: row.quiet_hours_start || DEFAULT_QUIET_HOURS_START,
    quietHoursEnd: row.quiet_hours_end || DEFAULT_QUIET_HOURS_END,
    quietHoursTimezone: row.quiet_hours_timezone || DEFAULT_NOTIFICATION_TIMEZONE,
    suppressImWhenWebActive: row.suppress_im_when_web_active === 1,
    typingYieldTtlMs: clampTypingTtl(row.typing_yield_ttl_ms),
    updatedAt: row.updated_at,
  };
}

export interface NotificationPolicyServiceOptions {
  now?: () => number;
  defaultTimezone?: string;
}

export class NotificationPolicyService {
  private readonly db: UnifiedDB;
  private readonly now: () => number;
  private readonly defaultTimezone: string;

  constructor(db: UnifiedDB, opts: NotificationPolicyServiceOptions = {}) {
    this.db = db;
    this.now = opts.now ?? (() => Date.now());
    this.defaultTimezone = opts.defaultTimezone ?? DEFAULT_NOTIFICATION_TIMEZONE;
  }

  private async ensureRow(): Promise<NotificationSettingsRow> {
    await this.db.run(
      `INSERT OR IGNORE INTO notification_settings (id, quiet_hours_timezone, updated_at)
       VALUES ('singleton', ?, 0)`,
      [this.defaultTimezone],
    );
    return (await this.db.first<NotificationSettingsRow>(
      `SELECT * FROM notification_settings WHERE id = 'singleton'`,
    ))!;
  }

  async getPolicy(): Promise<NotificationPolicy> {
    return rowToPolicy(await this.ensureRow());
  }

  async isQuietHoursActive(nowMs = this.now()): Promise<boolean> {
    return isInQuietHours(await this.getPolicy(), nowMs);
  }

  async updatePolicy(input: NotificationPolicyInput): Promise<NotificationPolicy> {
    const prev = await this.getPolicy();
    const quietHoursEnabled =
      input.quietHoursEnabled !== undefined
        ? Boolean(input.quietHoursEnabled)
        : prev.quietHoursEnabled;

    let quietHoursStart = prev.quietHoursStart;
    if (input.quietHoursStart !== undefined) {
      parseHhMm(input.quietHoursStart);
      quietHoursStart = input.quietHoursStart.trim();
    }

    let quietHoursEnd = prev.quietHoursEnd;
    if (input.quietHoursEnd !== undefined) {
      parseHhMm(input.quietHoursEnd);
      quietHoursEnd = input.quietHoursEnd.trim();
    }

    let quietHoursTimezone = prev.quietHoursTimezone;
    if (input.quietHoursTimezone !== undefined) {
      const tz = input.quietHoursTimezone.trim();
      if (!tz) throw new Error("免打扰时区不能为空");
      assertTimezone(tz);
      quietHoursTimezone = tz;
    }

    const suppressImWhenWebActive =
      input.suppressImWhenWebActive !== undefined
        ? Boolean(input.suppressImWhenWebActive)
        : prev.suppressImWhenWebActive;

    let typingYieldTtlMs = prev.typingYieldTtlMs;
    if (input.typingYieldTtlMs !== undefined) {
      if (
        typeof input.typingYieldTtlMs !== "number" ||
        !Number.isFinite(input.typingYieldTtlMs) ||
        input.typingYieldTtlMs < MIN_TYPING_YIELD_TTL_MS ||
        input.typingYieldTtlMs > MAX_TYPING_YIELD_TTL_MS
      ) {
        throw new Error(
          `打字礼让超时需在 ${MIN_TYPING_YIELD_TTL_MS / 1000}s 到 ${MAX_TYPING_YIELD_TTL_MS / 1000}s 之间`,
        );
      }
      typingYieldTtlMs = Math.round(input.typingYieldTtlMs);
    }

    const ts = this.now();
    await this.db.run(
      `UPDATE notification_settings
       SET quiet_hours_enabled = ?,
           quiet_hours_start = ?,
           quiet_hours_end = ?,
           quiet_hours_timezone = ?,
           suppress_im_when_web_active = ?,
           typing_yield_ttl_ms = ?,
           updated_at = ?
       WHERE id = 'singleton'`,
      [
        quietHoursEnabled ? 1 : 0,
        quietHoursStart,
        quietHoursEnd,
        quietHoursTimezone,
        suppressImWhenWebActive ? 1 : 0,
        typingYieldTtlMs,
        ts,
      ],
    );
    return this.getPolicy();
  }
}
