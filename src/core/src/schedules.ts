// 一等公民时间与主动唤醒引擎（PiPa v3）：
// - 网格锚定防漂移、起止边界 [start_at, end_at]、IANA 时区
// - 业务推进与 outbox 同事务原子提交，崩溃重启后自动补送不丢唤醒
import type {
  DomainEvent,
  MisfirePolicy,
  ScheduleFireMeta,
  ScheduleKind,
  ScheduleRecord,
  ScheduleSpec,
  ScheduleStatus,
} from "@pipa/protocol";
import type { AlarmHost, PrecheckResult, SandboxHost, UnifiedDB } from "@pipa/platform";
import { Cron } from "croner";
import { ulid } from "ulid";
import { buildOutboxInsertStatement } from "./outbox.ts";

const MIN_INTERVAL_MS = 60_000; // 硬下限 1 分钟，防死循环刷费

interface ScheduleRow {
  id: string;
  target: string;
  task_id: string | null;
  role_id: string | null;
  title: string;
  kind: ScheduleKind;
  expr: string;
  timezone: string;
  start_at: number | null;
  end_at: number | null;
  active_window: string | null;
  max_runs: number | null;
  runs_count: number;
  next_fire_at: number | null;
  last_fired_at: number | null;
  misfire_policy: MisfirePolicy;
  grace_sec: number;
  script_uri: string | null;
  wake_prompt: string;
  status: ScheduleStatus;
  created_by: string;
  created_at: number;
  updated_at: number;
}

function rowToSchedule(r: ScheduleRow): ScheduleRecord {
  return {
    id: r.id,
    target: r.target,
    taskId: r.task_id,
    roleId: r.role_id ?? null,
    title: r.title,
    kind: r.kind,
    expr: r.expr,
    timezone: r.timezone,
    startAt: r.start_at,
    endAt: r.end_at,
    activeWindow: r.active_window,
    maxRuns: r.max_runs,
    runsCount: r.runs_count,
    nextFireAt: r.next_fire_at,
    lastFiredAt: r.last_fired_at,
    misfirePolicy: r.misfire_policy,
    graceSec: r.grace_sec,
    scriptUri: r.script_uri,
    wakePrompt: r.wake_prompt,
    status: r.status,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function parseIntervalMs(expr: string): number {
  const match = expr.trim().match(/^(\d+)\s*(m|h|d)$/i);
  if (!match) {
    throw new Error(`无效间隔表达式 "${expr}"，请使用如 1m / 15m / 1h / 1d`);
  }
  const n = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  const mult = unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
  const ms = n * mult;
  if (ms < MIN_INTERVAL_MS) {
    throw new Error(`定时间隔不得小于 1 分钟（收到 ${expr}）`);
  }
  return ms;
}

export function parseTimestampMs(value: string | number | undefined): number | null {
  if (value === undefined) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`无效时间戳：${value}`);
    return Math.trunc(value);
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new Error(`无法解析时间字符串 "${value}"，请使用带时区偏移的 ISO-8601 格式`);
  }
  return ms;
}

/** 校验 IANA 时区合法性 */
export function assertTimezone(tz: string): void {
  try {
    Intl.DateTimeFormat("en-US", { timeZone: tz }).format(0);
  } catch {
    throw new Error(`无效 IANA 时区：${tz}`);
  }
}

/** 格式化为带本地墙钟与星期的可读时间头 */
export function formatLocalWallClock(epochMs: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(new Date(epochMs));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}:${get("second")} (${get("weekday")}) ${timezone}`;
}

function getLocalMinuteOfDay(epochMs: number, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(epochMs));
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return (h % 24) * 60 + m;
}

function isInActiveWindow(epochMs: number, windowStr: string, timezone: string): boolean {
  const m = windowStr.trim().match(/^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/);
  if (!m) return true;
  const startMin = Number(m[1]) * 60 + Number(m[2]);
  const endMin = Number(m[3]) * 60 + Number(m[4]);
  const cur = getLocalMinuteOfDay(epochMs, timezone);
  if (startMin <= endMin) {
    return cur >= startMin && cur <= endMin;
  }
  return cur >= startMin || cur <= endMin;
}

export interface NextFireInput {
  kind: ScheduleKind;
  expr: string;
  timezone: string;
  startAt: number | null;
  endAt: number | null;
  activeWindow: string | null;
  maxRuns: number | null;
  runsCount: number;
  createdAt: number;
  /** 仅 kind === "idle" 使用：最近一次人工活跃时间戳（epoch ms），缺省时回退 startAt ?? createdAt */
  lastUserActivityAt?: number | null;
}

export function computeNextFireAt(
  spec: NextFireInput,
  refMs: number,
  opts: { inclusive?: boolean } = {},
): number | null {
  if (spec.maxRuns !== null && spec.runsCount >= spec.maxRuns) {
    return null;
  }

  if (spec.kind === "at") {
    if (spec.runsCount >= 1) return null;
    const target = parseTimestampMs(spec.expr);
    if (target === null) return null;
    if (spec.endAt !== null && target > spec.endAt) return null;
    return target;
  }

  if (spec.kind === "every") {
    const stepMs = parseIntervalMs(spec.expr);
    const anchor = spec.startAt ?? spec.createdAt;
    let candidate: number;

    if (refMs < anchor) {
      candidate = anchor;
    } else if (opts.inclusive && refMs === anchor) {
      candidate = anchor;
    } else {
      const elapsed = refMs - anchor;
      const k = opts.inclusive
        ? Math.ceil(elapsed / stepMs)
        : Math.floor(elapsed / stepMs) + 1;
      candidate = anchor + k * stepMs;
    }

    if (spec.activeWindow) {
      let guard = 0;
      while (!isInActiveWindow(candidate, spec.activeWindow, spec.timezone)) {
        candidate += stepMs;
        guard++;
        if (guard > 2000) return null;
        if (spec.endAt !== null && candidate > spec.endAt) return null;
      }
    }

    if (spec.endAt !== null && candidate > spec.endAt) return null;
    return candidate;
  }

  if (spec.kind === "cron") {
    const floorMs =
      spec.startAt !== null
        ? Math.max(refMs, spec.startAt - (opts.inclusive ? 1 : 0))
        : refMs;
    const job = new Cron(spec.expr, { timezone: spec.timezone });
    let searchFrom = new Date(opts.inclusive ? floorMs - 1 : floorMs);
    for (let i = 0; i < 500; i++) {
      const next = job.nextRun(searchFrom);
      if (!next) return null;
      const ms = next.getTime();
      if (spec.endAt !== null && ms > spec.endAt) return null;
      if (spec.startAt !== null && ms < spec.startAt) {
        searchFrom = new Date(ms);
        continue;
      }
      if (spec.activeWindow && !isInActiveWindow(ms, spec.activeWindow, spec.timezone)) {
        searchFrom = new Date(ms);
        continue;
      }
      return ms;
    }
    return null;
  }

  if (spec.kind === "idle") {
    const idleMs = parseIntervalMs(spec.expr);
    const activityBase =
      spec.lastUserActivityAt !== null && spec.lastUserActivityAt !== undefined
        ? spec.lastUserActivityAt
        : (spec.startAt ?? spec.createdAt);
    // inclusive === false 表示刚触发/跳过后推进下一轮：以当前触发时刻与最近活跃时刻较晚者重新计时，避免热循环连发
    const base = opts.inclusive === false ? Math.max(activityBase, refMs) : activityBase;
    let candidate = base + idleMs;
    if (spec.startAt !== null && candidate < spec.startAt) {
      candidate = spec.startAt;
    }
    if (opts.inclusive !== false && candidate < refMs) {
      candidate = refMs;
    }
    if (spec.activeWindow) {
      let guard = 0;
      const stepMs = 60_000;
      while (!isInActiveWindow(candidate, spec.activeWindow, spec.timezone)) {
        candidate += stepMs;
        guard++;
        if (guard > 2000) return null;
        if (spec.endAt !== null && candidate > spec.endAt) return null;
      }
    }
    if (spec.endAt !== null && candidate > spec.endAt) return null;
    return candidate;
  }

  return null;
}

export function estimateTotalRuns(spec: NextFireInput): number | undefined {
  if (spec.maxRuns !== null) return spec.maxRuns;
  if (spec.kind === "at") return 1;
  if (
    spec.kind === "every" &&
    spec.startAt !== null &&
    spec.endAt !== null &&
    !spec.activeWindow
  ) {
    const stepMs = parseIntervalMs(spec.expr);
    if (spec.endAt < spec.startAt) return 0;
    return Math.floor((spec.endAt - spec.startAt) / stepMs) + 1;
  }
  return undefined;
}

export interface AlarmMultiplexerOptions {
  target: string;
  db: UnifiedDB;
  alarmHost: AlarmHost;
  now?: () => number;
  sandbox?: SandboxHost;
  readBlackboardScript?: (uri: string) => Promise<string | null>;
  /** 可选读取最近用户活跃时间（供 kind === "idle" 调度计算；未注入时回退读取 concierge_wake_state） */
  getLastUserActivityAt?: () => Promise<number | null>;
  /** 若为 true，到点仅将待投递事实同事务写入 outbox，交由外层 drainOutbox() 统一投递 */
  deferDeliveryToOutbox?: boolean;
  onFire?: (meta: ScheduleFireMeta, event: DomainEvent) => Promise<void>;
}

/**
 * 定时日程多路复用器：
 * 不变量：本 target 永远把最近一个活跃 next_fire_at 武装到 AlarmHost；
 * 到点触发时「推进游标 + 写 events + 写 outbox」三者在同一 SQLite 事务中原子提交，崩溃重启后通过 outbox 补送绝不丢唤醒。
 */
export class AlarmMultiplexer {
  private readonly opts: AlarmMultiplexerOptions;
  private readonly now: () => number;

  constructor(opts: AlarmMultiplexerOptions) {
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
  }

  private async readLastUserActivityAt(): Promise<number | null> {
    if (this.opts.getLastUserActivityAt) {
      return this.opts.getLastUserActivityAt();
    }
    const row = await this.opts.db.first<{ last_user_activity_at: number | null }>(
      `SELECT last_user_activity_at FROM concierge_wake_state WHERE id = 'singleton'`,
    );
    return row?.last_user_activity_at ?? null;
  }

  /** 用户发生真实活跃时，立即将本 target 下所有活跃 idle 日程向后顺延并重设闹钟 */
  async deferIdleSchedules(activityMs = this.now()): Promise<number> {
    const rows = await this.opts.db.query<ScheduleRow>(
      `SELECT * FROM schedules WHERE target = ? AND status = 'active' AND kind = 'idle'`,
      [this.opts.target],
    );
    if (rows.length === 0) return 0;
    let updated = 0;
    for (const row of rows) {
      const sched = rowToSchedule(row);
      const nextFire = computeNextFireAt(
        { ...sched, lastUserActivityAt: activityMs },
        activityMs,
        { inclusive: true },
      );
      if (nextFire === null) {
        await this.opts.db.run(
          `UPDATE schedules SET next_fire_at = NULL, status = 'completed', updated_at = ? WHERE id = ?`,
          [activityMs, sched.id],
        );
        updated += 1;
      } else if (sched.nextFireAt !== nextFire) {
        await this.opts.db.run(
          `UPDATE schedules SET next_fire_at = ?, updated_at = ? WHERE id = ?`,
          [nextFire, activityMs, sched.id],
        );
        updated += 1;
      }
    }
    if (updated > 0) {
      await this.armNext();
    }
    return updated;
  }

  async create(spec: ScheduleSpec, createdBy: string, id = ulid()): Promise<ScheduleRecord> {
    assertTimezone(spec.timezone);
    const ts = this.now();
    const startAt = parseTimestampMs(spec.startAt);
    const endAt = parseTimestampMs(spec.endAt);
    if (startAt !== null && endAt !== null && endAt < startAt) {
      throw new Error("日程结束时刻 endAt 不能早于开始时刻 startAt");
    }

    if (spec.kind === "every" || spec.kind === "idle") parseIntervalMs(spec.expr);
    if (spec.kind === "cron") new Cron(spec.expr, { timezone: spec.timezone });
    if (spec.kind === "at") parseTimestampMs(spec.expr);

    const lastUserActivityAt =
      spec.kind === "idle" ? await this.readLastUserActivityAt() : null;
    const nextFireAt = computeNextFireAt(
      {
        kind: spec.kind,
        expr: spec.expr,
        timezone: spec.timezone,
        startAt,
        endAt,
        activeWindow: spec.activeWindow ?? null,
        maxRuns: spec.maxRuns ?? null,
        runsCount: 0,
        createdAt: ts,
        lastUserActivityAt,
      },
      ts,
      { inclusive: true },
    );

    const status: ScheduleStatus = nextFireAt === null ? "completed" : "active";

    await this.opts.db.run(
      `INSERT INTO schedules (
        id, target, task_id, role_id, title, kind, expr, timezone,
        start_at, end_at, active_window, max_runs, runs_count,
        next_fire_at, last_fired_at, misfire_policy, grace_sec,
        script_uri, wake_prompt, status, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        this.opts.target,
        spec.taskId ?? null,
        spec.roleId ?? null,
        spec.title,
        spec.kind,
        spec.expr,
        spec.timezone,
        startAt,
        endAt,
        spec.activeWindow ?? null,
        spec.maxRuns ?? null,
        nextFireAt,
        spec.misfirePolicy ?? "fire_once_late",
        spec.graceSec ?? 7200,
        spec.scriptUri ?? null,
        spec.wakePrompt,
        status,
        createdBy,
        ts,
        ts,
      ],
    );

    await this.armNext();
    const row = (await this.opts.db.first<ScheduleRow>(`SELECT * FROM schedules WHERE id = ?`, [
      id,
    ]))!;
    return rowToSchedule(row);
  }

  async setStatus(id: string, status: ScheduleStatus): Promise<ScheduleRecord | null> {
    const ts = this.now();
    const row = await this.opts.db.first<ScheduleRow>(
      `SELECT * FROM schedules WHERE id = ? AND target = ?`,
      [id, this.opts.target],
    );
    if (!row) return null;

    let nextFire = row.next_fire_at;
    if (status === "active") {
      const lastUserActivityAt =
        row.kind === "idle" ? await this.readLastUserActivityAt() : null;
      nextFire = computeNextFireAt(
        { ...rowToSchedule(row), lastUserActivityAt },
        ts,
        { inclusive: true },
      );
    }
    await this.opts.db.run(
      `UPDATE schedules SET status = ?, next_fire_at = ?, updated_at = ? WHERE id = ?`,
      [status, nextFire, ts, id],
    );
    await this.armNext();
    const updated = (await this.opts.db.first<ScheduleRow>(`SELECT * FROM schedules WHERE id = ?`, [
      id,
    ]))!;
    return rowToSchedule(updated);
  }

  async list(status?: ScheduleStatus): Promise<ScheduleRecord[]> {
    const rows = status
      ? await this.opts.db.query<ScheduleRow>(
          `SELECT * FROM schedules WHERE target = ? AND status = ? ORDER BY next_fire_at ASC`,
          [this.opts.target, status],
        )
      : await this.opts.db.query<ScheduleRow>(
          `SELECT * FROM schedules WHERE target = ? ORDER BY created_at DESC`,
          [this.opts.target],
        );
    return rows.map(rowToSchedule);
  }

  async armNext(): Promise<number | null> {
    const row = await this.opts.db.first<{ min_fire: number | null }>(
      `SELECT MIN(next_fire_at) AS min_fire FROM schedules
       WHERE target = ? AND status = 'active' AND next_fire_at IS NOT NULL`,
      [this.opts.target],
    );
    const minFire = row?.min_fire ?? null;
    if (minFire !== null) {
      await this.opts.alarmHost.setAlarm(Math.max(minFire, this.now()));
    } else {
      await this.opts.alarmHost.deleteAlarm();
    }
    return minFire;
  }

  async onAlarm(currentMs = this.now()): Promise<ScheduleFireMeta[]> {
    const dueRows = await this.opts.db.query<ScheduleRow>(
      `SELECT * FROM schedules
       WHERE target = ? AND status = 'active' AND next_fire_at IS NOT NULL AND next_fire_at <= ?
       ORDER BY next_fire_at ASC`,
      [this.opts.target, currentMs],
    );

    const fired: ScheduleFireMeta[] = [];

    for (const row of dueRows) {
      const sched = rowToSchedule(row);
      const scheduledFor = sched.nextFireAt!;
      let lastUserActivityAt: number | null = null;
      if (sched.kind === "idle") {
        lastUserActivityAt = await this.readLastUserActivityAt();
        const recomputed = computeNextFireAt(
          { ...sched, lastUserActivityAt },
          currentMs,
          { inclusive: true },
        );
        if (recomputed === null) {
          await this.opts.db.run(
            `UPDATE schedules SET next_fire_at = NULL, status = 'completed', updated_at = ? WHERE id = ?`,
            [currentMs, sched.id],
          );
          continue;
        }
        if (recomputed > currentMs) {
          // 触发前二次核验最近活跃时间：用户尚在活跃期内则推后，不提前触发
          await this.opts.db.run(
            `UPDATE schedules SET next_fire_at = ?, updated_at = ? WHERE id = ?`,
            [recomputed, currentMs, sched.id],
          );
          continue;
        }
      }
      const lagMs = Math.max(0, currentMs - scheduledFor);
      const beyondGrace = lagMs > sched.graceSec * 1000;
      const shouldSkip = beyondGrace && sched.misfirePolicy === "skip";

      const nextRuns = shouldSkip ? sched.runsCount : sched.runsCount + 1;
      const advanceBase =
        sched.kind === "idle" ? Math.max(scheduledFor, currentMs) : beyondGrace ? currentMs : scheduledFor;
      const nextFire = computeNextFireAt(
        { ...sched, runsCount: nextRuns, lastUserActivityAt },
        advanceBase,
        { inclusive: false },
      );
      const isFinal = nextFire === null;
      const nextStatus: ScheduleStatus = isFinal ? "completed" : "active";

      if (shouldSkip) {
        await this.opts.db.run(
          `UPDATE schedules SET next_fire_at = ?, status = ?, updated_at = ? WHERE id = ?`,
          [nextFire, nextStatus, currentMs, sched.id],
        );
        continue;
      }

      let precheck: PrecheckResult = { wakeLlm: true };
      if (sched.scriptUri && this.opts.sandbox && this.opts.readBlackboardScript) {
        const code = await this.opts.readBlackboardScript(sched.scriptUri);
        if (code) {
          const res = await this.opts.sandbox.runScript(code, {
            schedule: sched,
            scheduledFor,
            isFinal,
            runIndex: nextRuns,
          });
          if (res.ok && res.output && typeof res.output === "object") {
            const out = res.output as Record<string, unknown>;
            precheck = {
              wakeLlm: out.wakeLlm !== false || isFinal,
              summary: typeof out.summary === "string" ? out.summary : undefined,
            };
          }
        }
      }

      const idemKey = `sched:${sched.id}:${scheduledFor}`;
      const outboxKey = `outbox:${idemKey}`;
      const eventId = ulid();
      const meta: ScheduleFireMeta = {
        scheduleId: sched.id,
        taskId: sched.taskId,
        roleId: sched.roleId,
        title: sched.title,
        scheduledFor,
        firedAt: currentMs,
        lagMs,
        runIndex: nextRuns,
        estimatedTotal: estimateTotalRuns(sched),
        isFinal,
        startAt: sched.startAt,
        endAt: sched.endAt,
        timezone: sched.timezone,
        wakePrompt: sched.wakePrompt,
        precheckSummary: precheck.summary,
      };
      const event: DomainEvent = {
        id: eventId,
        type: "schedule.fired",
        target: this.opts.target,
        idempotencyKey: idemKey,
        payload: meta as unknown as Record<string, unknown>,
        createdAt: currentMs,
      };

      // 单事务原子提交：推进日程游标 + 写不可变事件 + 写待投递 Outbox
      const batchRes = await this.opts.db.batch([
        {
          sql: `UPDATE schedules
                SET runs_count = ?, last_fired_at = ?, next_fire_at = ?, status = ?, updated_at = ?
                WHERE id = ?`,
          params: [nextRuns, currentMs, nextFire, nextStatus, currentMs, sched.id],
        },
        ...(precheck.wakeLlm
          ? [
              {
                sql: `INSERT OR IGNORE INTO events (id, type, target, idempotency_key, payload, created_at)
                      VALUES (?, 'schedule.fired', ?, ?, ?, ?)`,
                params: [eventId, this.opts.target, idemKey, JSON.stringify(meta), currentMs],
              },
              buildOutboxInsertStatement({
                idempotencyKey: outboxKey,
                eventType: "schedule.fired",
                target: this.opts.target,
                payload: { meta, event },
                createdAt: currentMs,
              }),
            ]
          : []),
      ]);

      const insertedEvent = precheck.wakeLlm && (batchRes[1]?.changes ?? 0) === 1;
      if (insertedEvent) {
        fired.push(meta);
        if (!this.opts.deferDeliveryToOutbox && this.opts.onFire) {
          try {
            await this.opts.onFire(meta, event);
            await this.opts.db.run(
              `UPDATE outbox SET status = 'delivered', attempts = attempts + 1, delivered_at = ?
               WHERE idempotency_key = ? AND status != 'delivered'`,
              [this.now(), outboxKey],
            );
          } catch (err) {
            // 投递异常时不丢失唤醒：outbox 保持 pending 并记录错误，待后续 drainOutbox 自动补送
            const errMsg = err instanceof Error ? err.message : String(err);
            await this.opts.db.run(
              `UPDATE outbox SET attempts = attempts + 1, last_error = ?
               WHERE idempotency_key = ?`,
              [errMsg, outboxKey],
            );
          }
        }
      }
    }

    await this.armNext();
    return fired;
  }
}
