// 全局日/月费用预算护栏、多级软告警/硬熔断状态机与 Token / Prompt Cache 聚合分析服务
import type {
  BudgetConfig,
  BudgetConfigInput,
  BudgetGuardState,
  BudgetPeriodStatus,
  BudgetStatusLevel,
  TaskRunUsage,
  UsageAnalyticsSnapshot,
  UsageBucketItem,
  UsageMetrics,
} from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import { assertTimezone } from "./schedules.ts";
import { parseStoredJson } from "./stored-json.ts";

export const DEFAULT_BUDGET_SOFT_WARN_RATIO = 0.8;
export const DEFAULT_BUDGET_TIMEZONE = "Asia/Shanghai";

interface BudgetSettingsRow {
  id: string;
  enabled: number;
  daily_limit_usd: number | null;
  monthly_limit_usd: number | null;
  soft_warn_ratio: number;
  timezone: string;
  allow_manual_when_exceeded: number;
  allow_critical_alerts_when_exceeded: number;
  updated_at: number;
}

interface UsageEventSample {
  ts: number;
  projectId: string;
  roleId: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

export interface TriggeredBudgetAlert {
  alertKey: string;
  periodKind: "daily" | "monthly";
  periodKey: string;
  level: "soft_warn" | "hard_limit";
  spentUsd: number;
  limitUsd: number;
  ratio: number;
  title: string;
  body: string;
}

function getZonedDateParts(epochMs: number, timezone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(epochMs));
  const map = new Map(parts.map((p) => [p.type, p.value]));
  return {
    year: Number(map.get("year") ?? 1970),
    month: Number(map.get("month") ?? 1),
    day: Number(map.get("day") ?? 1),
    hour: Number(map.get("hour") ?? 0),
    minute: Number(map.get("minute") ?? 0),
    second: Number(map.get("second") ?? 0),
  };
}

/** 将指定时区的本地日期 00:00:00 精确转换为 UTC Epoch 毫秒（兼容夏令时跳变） */
export function localDateMidnightToUtcMs(
  year: number,
  month: number,
  day: number,
  timezone: string,
): number {
  const norm = new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
  const targetUtc = norm.getTime();
  let candidate = targetUtc;
  for (let i = 0; i < 2; i++) {
    const p = getZonedDateParts(candidate, timezone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const offset = asUtc - candidate;
    candidate = targetUtc - offset;
  }
  return candidate;
}

export function formatLocalDayKey(epochMs: number, timezone: string): string {
  const p = getZonedDateParts(epochMs, timezone);
  return `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

export function formatLocalMonthKey(epochMs: number, timezone: string): string {
  const p = getZonedDateParts(epochMs, timezone);
  return `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}`;
}

export function getBudgetPeriodWindows(nowMs: number, timezone: string): {
  dayKey: string;
  dayStart: number;
  dayEnd: number;
  monthKey: string;
  monthStart: number;
  monthEnd: number;
} {
  const p = getZonedDateParts(nowMs, timezone);
  const dayKey = `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
  const monthKey = `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}`;
  return {
    dayKey,
    dayStart: localDateMidnightToUtcMs(p.year, p.month, p.day, timezone),
    dayEnd: localDateMidnightToUtcMs(p.year, p.month, p.day + 1, timezone),
    monthKey,
    monthStart: localDateMidnightToUtcMs(p.year, p.month, 1, timezone),
    monthEnd: localDateMidnightToUtcMs(p.year, p.month + 1, 1, timezone),
  };
}

function emptyMetrics(): UsageMetrics {
  return {
    runCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    cacheHitRate: 0,
    costUsd: 0,
  };
}

function addSample(target: UsageMetrics, sample: UsageEventSample): void {
  target.runCount += 1;
  target.inputTokens += sample.inputTokens;
  target.outputTokens += sample.outputTokens;
  target.cacheReadTokens += sample.cacheReadTokens;
  target.cacheWriteTokens += sample.cacheWriteTokens;
  target.totalTokens +=
    sample.inputTokens + sample.outputTokens + sample.cacheReadTokens + sample.cacheWriteTokens;
  target.costUsd += sample.costUsd;
}

function finalizeMetrics(m: UsageMetrics): UsageMetrics {
  const totalPrompt = m.inputTokens + m.cacheReadTokens + m.cacheWriteTokens;
  return {
    ...m,
    cacheHitRate: totalPrompt > 0 ? Math.min(1, m.cacheReadTokens / totalPrompt) : 0,
    costUsd: Number(m.costUsd.toFixed(8)),
  };
}

function safeNonNegative(n: unknown): number {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
}

function evaluatePeriodLevel(
  enabled: boolean,
  spentUsd: number,
  limitUsd: number | null,
  softWarnRatio: number,
): { ratio: number | null; level: BudgetStatusLevel } {
  if (!enabled || limitUsd === null || !Number.isFinite(limitUsd) || limitUsd <= 0) {
    return { ratio: null, level: "ok" };
  }
  const ratio = spentUsd / limitUsd;
  if (ratio >= 1) return { ratio, level: "hard_limit" };
  if (ratio >= softWarnRatio) return { ratio, level: "soft_warn" };
  return { ratio, level: "ok" };
}

function formatUsd(n: number): string {
  if (n >= 10) return `$${n.toFixed(2)}`;
  if (n >= 0.01) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(4)}`;
}

function buildWarningMessage(
  config: BudgetConfig,
  daily: BudgetPeriodStatus,
  monthly: BudgetPeriodStatus,
): string | null {
  if (!config.enabled) return null;
  const parts: string[] = [];
  if (daily.level === "hard_limit" && daily.limitUsd !== null) {
    parts.push(`今日费用已达上限（${formatUsd(daily.spentUsd)} / ${formatUsd(daily.limitUsd)}）`);
  } else if (daily.level === "soft_warn" && daily.limitUsd !== null) {
    parts.push(
      `今日费用已达预算 ${Math.round((daily.ratio ?? 0) * 100)}%（${formatUsd(daily.spentUsd)} / ${formatUsd(daily.limitUsd)}）`,
    );
  }
  if (monthly.level === "hard_limit" && monthly.limitUsd !== null) {
    parts.push(`本月费用已达上限（${formatUsd(monthly.spentUsd)} / ${formatUsd(monthly.limitUsd)}）`);
  } else if (monthly.level === "soft_warn" && monthly.limitUsd !== null) {
    parts.push(
      `本月费用已达预算 ${Math.round((monthly.ratio ?? 0) * 100)}%（${formatUsd(monthly.spentUsd)} / ${formatUsd(monthly.limitUsd)}）`,
    );
  }
  if (parts.length === 0) return null;
  const isHard = daily.level === "hard_limit" || monthly.level === "hard_limit";
  return isHard
    ? `${parts.join("；")}，已暂停非关键后台采集与非紧急自动提醒`
    : parts.join("；");
}

function rowToBudgetConfig(row: BudgetSettingsRow): BudgetConfig {
  return {
    enabled: row.enabled === 1,
    dailyLimitUsd: row.daily_limit_usd ?? null,
    monthlyLimitUsd: row.monthly_limit_usd ?? null,
    softWarnRatio:
      Number.isFinite(row.soft_warn_ratio) && row.soft_warn_ratio > 0 && row.soft_warn_ratio < 1
        ? row.soft_warn_ratio
        : DEFAULT_BUDGET_SOFT_WARN_RATIO,
    timezone: row.timezone || DEFAULT_BUDGET_TIMEZONE,
    allowManualWhenExceeded: row.allow_manual_when_exceeded === 1,
    allowCriticalAlertsWhenExceeded: row.allow_critical_alerts_when_exceeded === 1,
    updatedAt: row.updated_at,
  };
}

export interface BudgetServiceOptions {
  now?: () => number;
  defaultTimezone?: string;
}

export class BudgetService {
  private readonly db: UnifiedDB;
  private readonly now: () => number;
  private readonly defaultTimezone: string;

  constructor(db: UnifiedDB, opts: BudgetServiceOptions = {}) {
    this.db = db;
    this.now = opts.now ?? (() => Date.now());
    this.defaultTimezone = opts.defaultTimezone ?? DEFAULT_BUDGET_TIMEZONE;
  }

  private async ensureRow(): Promise<BudgetSettingsRow> {
    await this.db.run(
      `INSERT OR IGNORE INTO budget_settings (id, timezone, updated_at) VALUES ('singleton', ?, 0)`,
      [this.defaultTimezone],
    );
    return (await this.db.first<BudgetSettingsRow>(
      `SELECT * FROM budget_settings WHERE id = 'singleton'`,
    ))!;
  }

  async getConfig(): Promise<BudgetConfig> {
    return rowToBudgetConfig(await this.ensureRow());
  }

  async updateConfig(input: BudgetConfigInput): Promise<BudgetGuardState> {
    const prev = await this.getConfig();
    const enabled = input.enabled !== undefined ? Boolean(input.enabled) : prev.enabled;

    let dailyLimitUsd = prev.dailyLimitUsd;
    if (input.dailyLimitUsd !== undefined) {
      if (input.dailyLimitUsd === null) {
        dailyLimitUsd = null;
      } else if (
        typeof input.dailyLimitUsd !== "number" ||
        !Number.isFinite(input.dailyLimitUsd) ||
        input.dailyLimitUsd <= 0
      ) {
        throw new Error("日预算上限必须为正数（或留空表示不限制）");
      } else {
        dailyLimitUsd = input.dailyLimitUsd;
      }
    }

    let monthlyLimitUsd = prev.monthlyLimitUsd;
    if (input.monthlyLimitUsd !== undefined) {
      if (input.monthlyLimitUsd === null) {
        monthlyLimitUsd = null;
      } else if (
        typeof input.monthlyLimitUsd !== "number" ||
        !Number.isFinite(input.monthlyLimitUsd) ||
        input.monthlyLimitUsd <= 0
      ) {
        throw new Error("月预算上限必须为正数（或留空表示不限制）");
      } else {
        monthlyLimitUsd = input.monthlyLimitUsd;
      }
    }

    let softWarnRatio = prev.softWarnRatio;
    if (input.softWarnRatio !== undefined) {
      if (
        typeof input.softWarnRatio !== "number" ||
        !Number.isFinite(input.softWarnRatio) ||
        input.softWarnRatio <= 0 ||
        input.softWarnRatio >= 1
      ) {
        throw new Error("软告警比例必须位于 0 到 1 之间（例如 0.8 表示 80%）");
      }
      softWarnRatio = input.softWarnRatio;
    }

    let timezone = prev.timezone;
    if (input.timezone !== undefined) {
      const tz = input.timezone.trim();
      if (!tz) throw new Error("预算归期时区不能为空");
      assertTimezone(tz);
      timezone = tz;
    }

    const allowManualWhenExceeded =
      input.allowManualWhenExceeded !== undefined
        ? Boolean(input.allowManualWhenExceeded)
        : prev.allowManualWhenExceeded;
    const allowCriticalAlertsWhenExceeded =
      input.allowCriticalAlertsWhenExceeded !== undefined
        ? Boolean(input.allowCriticalAlertsWhenExceeded)
        : prev.allowCriticalAlertsWhenExceeded;

    const ts = this.now();
    await this.db.run(
      `UPDATE budget_settings
       SET enabled = ?,
           daily_limit_usd = ?,
           monthly_limit_usd = ?,
           soft_warn_ratio = ?,
           timezone = ?,
           allow_manual_when_exceeded = ?,
           allow_critical_alerts_when_exceeded = ?,
           updated_at = ?
       WHERE id = 'singleton'`,
      [
        enabled ? 1 : 0,
        dailyLimitUsd,
        monthlyLimitUsd,
        softWarnRatio,
        timezone,
        allowManualWhenExceeded ? 1 : 0,
        allowCriticalAlertsWhenExceeded ? 1 : 0,
        ts,
      ],
    );
    return this.getGuardState(ts);
  }

  /**
   * 统一读取 `task_runs.usage_json`（Worker 执行）与 `execution_traces`（对话轮次总管家/主管执行）
   * 两路不可变账本，杜绝漏算对话花费或重复计算中间流式快照。
   */
  private async loadUsageSamples(sinceMs: number): Promise<UsageEventSample[]> {
    const samples: UsageEventSample[] = [];

    const runRows = await this.db.query<{
      project_id: string;
      role_id: string | null;
      ts: number;
      usage_json: string;
    }>(
      `SELECT project_id, role_id, COALESCE(ended_at, started_at) AS ts, usage_json
       FROM task_runs
       WHERE usage_json IS NOT NULL AND usage_json != '{}' AND usage_json != ''
         AND COALESCE(ended_at, started_at) >= ?`,
      [sinceMs],
    );

    for (const row of runRows) {
      const u = parseStoredJson<TaskRunUsage>(row.usage_json, {});
      const inputTokens = safeNonNegative(u.inputTokens);
      const outputTokens = safeNonNegative(u.outputTokens);
      const cacheReadTokens = safeNonNegative(u.cacheReadTokens);
      const cacheWriteTokens = safeNonNegative(u.cacheWriteTokens);
      const costUsd = safeNonNegative(u.costUsd);
      if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens === 0 && costUsd === 0) {
        continue;
      }
      samples.push({
        ts: row.ts,
        projectId: row.project_id || "personal-ops",
        roleId: row.role_id || "worker",
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        costUsd,
      });
    }

    const traceRows = await this.db.query<{
      seq: number;
      thread_id: string;
      turn_id: string;
      ts: number;
      data_json: string;
      thread_project_id: string | null;
      project_lead_role_id: string | null;
    }>(
      `SELECT e.seq, e.thread_id, e.turn_id, e.created_at AS ts, e.data_json,
              ct.project_id AS thread_project_id, p.lead_role_id AS project_lead_role_id
       FROM execution_traces e
       LEFT JOIN chat_threads ct ON ct.id = e.thread_id
       LEFT JOIN projects p ON p.id = ct.project_id
       WHERE e.thread_id IS NOT NULL AND e.turn_id IS NOT NULL AND e.kind = 'usage'
         AND e.created_at >= ?
       ORDER BY e.seq ASC`,
      [sinceMs],
    );

    // 同一 (thread_id, turn_id) 若出现多条 usage 快照，仅保留最后一条最终核算值避免重复累计。
    const latestTurnTrace = new Map<string, (typeof traceRows)[number]>();
    for (const row of traceRows) {
      latestTurnTrace.set(`${row.thread_id}::${row.turn_id}`, row);
    }

    for (const row of latestTurnTrace.values()) {
      const parsed = parseStoredJson<{ usage?: TaskRunUsage }>(row.data_json, {});
      const u = parsed.usage ?? {};
      const inputTokens = safeNonNegative(u.inputTokens);
      const outputTokens = safeNonNegative(u.outputTokens);
      const cacheReadTokens = safeNonNegative(u.cacheReadTokens);
      const cacheWriteTokens = safeNonNegative(u.cacheWriteTokens);
      const costUsd = safeNonNegative(u.costUsd);
      if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens === 0 && costUsd === 0) {
        continue;
      }
      samples.push({
        ts: row.ts,
        projectId: row.thread_project_id ?? "global",
        roleId: row.project_lead_role_id || "concierge",
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        costUsd,
      });
    }

    return samples;
  }

  private computeGuardFromSamples(
    config: BudgetConfig,
    samples: readonly UsageEventSample[],
    nowMs: number,
  ): BudgetGuardState {
    const win = getBudgetPeriodWindows(nowMs, config.timezone);
    let dailySpent = 0;
    let monthlySpent = 0;
    for (const s of samples) {
      if (s.ts >= win.monthStart && s.ts < win.monthEnd) {
        monthlySpent += s.costUsd;
      }
      if (s.ts >= win.dayStart && s.ts < win.dayEnd) {
        dailySpent += s.costUsd;
      }
    }
    dailySpent = Number(dailySpent.toFixed(8));
    monthlySpent = Number(monthlySpent.toFixed(8));

    const dailyEval = evaluatePeriodLevel(
      config.enabled,
      dailySpent,
      config.dailyLimitUsd,
      config.softWarnRatio,
    );
    const monthlyEval = evaluatePeriodLevel(
      config.enabled,
      monthlySpent,
      config.monthlyLimitUsd,
      config.softWarnRatio,
    );

    const daily: BudgetPeriodStatus = {
      periodKey: win.dayKey,
      periodStart: win.dayStart,
      periodEnd: win.dayEnd,
      spentUsd: dailySpent,
      limitUsd: config.dailyLimitUsd,
      ratio: dailyEval.ratio,
      level: dailyEval.level,
    };
    const monthly: BudgetPeriodStatus = {
      periodKey: win.monthKey,
      periodStart: win.monthStart,
      periodEnd: win.monthEnd,
      spentUsd: monthlySpent,
      limitUsd: config.monthlyLimitUsd,
      ratio: monthlyEval.ratio,
      level: monthlyEval.level,
    };

    const hardCircuitOpen =
      config.enabled && (daily.level === "hard_limit" || monthly.level === "hard_limit");
    const level: BudgetStatusLevel = hardCircuitOpen
      ? "hard_limit"
      : config.enabled && (daily.level === "soft_warn" || monthly.level === "soft_warn")
        ? "soft_warn"
        : "ok";

    return {
      config,
      level,
      hardCircuitOpen,
      daily,
      monthly,
      warningMessage: buildWarningMessage(config, daily, monthly),
    };
  }

  async getGuardState(nowMs = this.now()): Promise<BudgetGuardState> {
    const config = await this.getConfig();
    const win = getBudgetPeriodWindows(nowMs, config.timezone);
    const since = Math.min(win.dayStart, win.monthStart);
    const samples = await this.loadUsageSamples(since);
    return this.computeGuardFromSamples(config, samples, nowMs);
  }

  /**
   * 评估当前日/月预算并在首次跨越软告警（如 80%）或硬熔断（100%）阈值时写入去重账本，
   * 仅返回本次新触发的告警事件，避免每轮对话重复刷屏。
   */
  async evaluateAndRecordAlerts(nowMs = this.now()): Promise<{
    state: BudgetGuardState;
    triggered: TriggeredBudgetAlert[];
  }> {
    const state = await this.getGuardState(nowMs);
    if (!state.config.enabled) {
      return { state, triggered: [] };
    }
    const triggered: TriggeredBudgetAlert[] = [];
    const checks: Array<{
      periodKind: "daily" | "monthly";
      periodLabel: string;
      status: BudgetPeriodStatus;
    }> = [
      { periodKind: "daily", periodLabel: "日预算", status: state.daily },
      { periodKind: "monthly", periodLabel: "月预算", status: state.monthly },
    ];

    for (const item of checks) {
      const { periodKind, periodLabel, status } = item;
      if (status.level === "ok" || status.limitUsd === null || status.ratio === null) continue;
      const alertKey = `${periodKind}:${status.periodKey}:${status.level}`;
      const res = await this.db.run(
        `INSERT OR IGNORE INTO budget_alert_log (
           alert_key, period_kind, period_key, level, spent_usd, limit_usd, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [alertKey, periodKind, status.periodKey, status.level, status.spentUsd, status.limitUsd, nowMs],
      );
      if ((res.changes ?? 0) === 1) {
        const pct = Math.round(status.ratio * 100);
        const isHard = status.level === "hard_limit";
        triggered.push({
          alertKey,
          periodKind,
          periodKey: status.periodKey,
          level: status.level,
          spentUsd: status.spentUsd,
          limitUsd: status.limitUsd,
          ratio: status.ratio,
          title: isHard
            ? `全局${periodLabel}已触发硬熔断（${pct}%）`
            : `全局${periodLabel}软告警（已用 ${pct}%）`,
          body: isHard
            ? `周期 ${status.periodKey} 累计费用 ${formatUsd(status.spentUsd)} 已达上限 ${formatUsd(status.limitUsd)}，已自动暂停非关键后台采集与非紧急提醒。`
            : `周期 ${status.periodKey} 累计费用 ${formatUsd(status.spentUsd)} 已超过 ${Math.round(state.config.softWarnRatio * 100)}% 预警线（上限 ${formatUsd(status.limitUsd)}）。`,
        });
      }
    }

    return { state, triggered };
  }

  /** Studio 只读聚合视图：按日 / 月 / 项目 / 角色汇总 Token、费用与 Prompt Cache 命中率 */
  async getAnalytics(opts: { days?: number; nowMs?: number } = {}): Promise<UsageAnalyticsSnapshot> {
    const nowMs = opts.nowMs ?? this.now();
    const rawDays = typeof opts.days === "number" && Number.isFinite(opts.days) ? Math.trunc(opts.days) : 30;
    const days = Math.max(1, Math.min(365, rawDays));
    const config = await this.getConfig();
    const tz = config.timezone;
    const win = getBudgetPeriodWindows(nowMs, tz);
    const p = getZonedDateParts(nowMs, tz);

    const rangeStart = localDateMidnightToUtcMs(p.year, p.month, p.day - (days - 1), tz);
    // 月维度至少覆盖近 6 个月，确保跨月趋势有据可查
    const sixMonthsStart = localDateMidnightToUtcMs(p.year, p.month - 5, 1, tz);
    const querySince = Math.min(rangeStart, sixMonthsStart, win.monthStart, win.dayStart);

    const [samples, projectRows, roleRows] = await Promise.all([
      this.loadUsageSamples(querySince),
      this.db.query<{ id: string; title: string; slug: string }>(`SELECT id, title, slug FROM projects`),
      this.db.query<{ id: string; name: string; slug: string }>(`SELECT id, name, slug FROM agent_roles`),
    ]);

    const projectNames = new Map(projectRows.map((r) => [r.id, { label: r.title, subtitle: r.slug }]));
    const roleNames = new Map(roleRows.map((r) => [r.id, { label: r.name, subtitle: r.slug }]));

    const budget = this.computeGuardFromSamples(config, samples, nowMs);
    const today = emptyMetrics();
    const thisMonth = emptyMetrics();
    const rangeTotal = emptyMetrics();

    const dayMap = new Map<string, UsageMetrics>();
    const monthMap = new Map<string, UsageMetrics>();
    const projectMap = new Map<string, UsageMetrics>();
    const roleMap = new Map<string, UsageMetrics>();

    for (const s of samples) {
      if (s.ts >= win.dayStart && s.ts < win.dayEnd) {
        addSample(today, s);
      }
      if (s.ts >= win.monthStart && s.ts < win.monthEnd) {
        addSample(thisMonth, s);
      }
      if (s.ts >= sixMonthsStart && s.ts < win.monthEnd) {
        const mk = formatLocalMonthKey(s.ts, tz);
        let bucket = monthMap.get(mk);
        if (!bucket) {
          bucket = emptyMetrics();
          monthMap.set(mk, bucket);
        }
        addSample(bucket, s);
      }
      if (s.ts >= rangeStart && s.ts < win.dayEnd) {
        addSample(rangeTotal, s);

        const dk = formatLocalDayKey(s.ts, tz);
        let dBucket = dayMap.get(dk);
        if (!dBucket) {
          dBucket = emptyMetrics();
          dayMap.set(dk, dBucket);
        }
        addSample(dBucket, s);

        let pBucket = projectMap.get(s.projectId);
        if (!pBucket) {
          pBucket = emptyMetrics();
          projectMap.set(s.projectId, pBucket);
        }
        addSample(pBucket, s);

        let rBucket = roleMap.get(s.roleId);
        if (!rBucket) {
          rBucket = emptyMetrics();
          roleMap.set(s.roleId, rBucket);
        }
        addSample(rBucket, s);
      }
    }

    const byDay: UsageBucketItem[] = [...dayMap.entries()]
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([key, metrics]) => ({
        key,
        label: key,
        ...finalizeMetrics(metrics),
      }));

    const byMonth: UsageBucketItem[] = [...monthMap.entries()]
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([key, metrics]) => ({
        key,
        label: key,
        ...finalizeMetrics(metrics),
      }));

    const byProject: UsageBucketItem[] = [...projectMap.entries()]
      .map(([key, metrics]) => {
        const info = projectNames.get(key);
        return {
          key,
          label: key === "global" ? "全局对话" : (info?.label ?? key),
          subtitle: key === "global" ? "concierge" : info?.subtitle,
          ...finalizeMetrics(metrics),
        };
      })
      .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens || a.key.localeCompare(b.key));

    const byRole: UsageBucketItem[] = [...roleMap.entries()]
      .map(([key, metrics]) => {
        const info = roleNames.get(key);
        return {
          key,
          label: info?.label ?? (key === "concierge" ? "总管家" : key),
          subtitle: info?.subtitle,
          ...finalizeMetrics(metrics),
        };
      })
      .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens || a.key.localeCompare(b.key));

    return {
      generatedAt: nowMs,
      timezone: tz,
      days,
      budget,
      today: finalizeMetrics(today),
      thisMonth: finalizeMetrics(thisMonth),
      rangeTotal: finalizeMetrics(rangeTotal),
      byDay,
      byMonth,
      byProject,
      byRole,
    };
  }
}
