import type {
  CadenceProjectScope,
  CadencePreset,
  CadenceReviewPolicy,
  CadenceScheduleConfig,
  CadenceSourcePolicy,
  ReportCadence,
  ReportCadenceUpsertInput,
} from "@pipa/protocol";
import { Cron } from "croner";
import { parseStoredJson } from "./stored-json.ts";

export interface CadenceRow {
  id: string;
  slug: string;
  name: string;
  enabled: number;
  schedule_kind: string;
  schedule_config_json: string;
  project_scope_json: string;
  source_policy_kind: string;
  upstream_cadence_id: string | null;
  template_doc_uri: string | null;
  review_policy_json: string;
  created_at: number;
  updated_at: number;
}

export function rowToCadence(r: CadenceRow): ReportCadence {
  const schedule = parseStoredJson<CadenceScheduleConfig>(r.schedule_config_json, {
    kind: "interval_days",
    intervalDays: 14,
    anchorDate: "2026-01-01",
    timezone: "Asia/Shanghai",
  });
  const projectScope = parseStoredJson<CadenceProjectScope>(r.project_scope_json, { mode: "all" });
  const sourcePolicy: CadenceSourcePolicy =
    r.source_policy_kind === "upstream_cadence" && r.upstream_cadence_id
      ? { kind: "upstream_cadence", upstreamCadenceId: r.upstream_cadence_id }
      : { kind: "raw_tasks" };
  const reviewPolicy = parseStoredJson<CadenceReviewPolicy>(r.review_policy_json, {
    requireHumanApproval: true,
    imChannels: [],
    overdueRemindHours: 24,
  });
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    enabled: Boolean(r.enabled),
    schedule,
    projectScope,
    sourcePolicy,
    templateDocUri: r.template_doc_uri,
    reviewPolicy,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function formatDateIso(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** 纯函数：根据周期配置与参考时刻计算 [periodStart, periodEnd) 与 periodKey */
export function computeCadencePeriodWindow(
  cadence: Pick<ReportCadence, "slug" | "schedule">,
  refMs: number,
): { periodKey: string; periodStart: number; periodEnd: number } {
  const sched = cadence.schedule;
  if (sched.kind === "interval_days") {
    const days = Math.max(1, Math.trunc(sched.intervalDays));
    const stepMs = days * 86_400_000;
    const anchorMs = Date.parse(`${sched.anchorDate}T00:00:00.000Z`);
    const base = Number.isNaN(anchorMs) ? Date.parse("2026-01-01T00:00:00.000Z") : anchorMs;
    const idx = Math.floor((refMs - base) / stepMs);
    const periodStart = base + idx * stepMs;
    const periodEnd = periodStart + stepMs;
    const year = new Date(periodStart).getUTCFullYear();
    const num = String(Math.max(1, idx + 1)).padStart(2, "0");
    return {
      periodKey: `${year}-${cadence.slug.toUpperCase()}-${num}`,
      periodStart,
      periodEnd,
    };
  }

  if (sched.kind === "calendar") {
    const d = new Date(refMs);
    const year = d.getUTCFullYear();
    const month = d.getUTCMonth() + 1; // 1..12
    const fiscalStart = Math.min(12, Math.max(1, sched.fiscalStartMonth ?? 1));

    if (sched.unit === "month") {
      const start = Date.UTC(year, month - 1, 1);
      const end = Date.UTC(year, month, 1);
      return {
        periodKey: `${year}-${String(month).padStart(2, "0")}`,
        periodStart: start,
        periodEnd: end,
      };
    }

    if (sched.unit === "quarter") {
      const shifted = (month - fiscalStart + 12) % 12;
      const qIdx = Math.floor(shifted / 3); // 0..3
      const fiscalYear = month >= fiscalStart ? year : year - 1;
      const startMonth0 = fiscalStart - 1 + qIdx * 3;
      const start = Date.UTC(fiscalYear, startMonth0, 1);
      const end = Date.UTC(fiscalYear, startMonth0 + 3, 1);
      return {
        periodKey: `${fiscalYear}-Q${qIdx + 1}`,
        periodStart: start,
        periodEnd: end,
      };
    }

    if (sched.unit === "half_year") {
      const shifted = (month - fiscalStart + 12) % 12;
      const hIdx = shifted < 6 ? 0 : 1;
      const fiscalYear = month >= fiscalStart ? year : year - 1;
      const startMonth0 = fiscalStart - 1 + hIdx * 6;
      const start = Date.UTC(fiscalYear, startMonth0, 1);
      const end = Date.UTC(fiscalYear, startMonth0 + 6, 1);
      return {
        periodKey: `${fiscalYear}-H${hIdx + 1}`,
        periodStart: start,
        periodEnd: end,
      };
    }

    // year（支持自定义财年起始月）
    const fiscalYear = month >= fiscalStart ? year : year - 1;
    const start = Date.UTC(fiscalYear, fiscalStart - 1, 1);
    const end = Date.UTC(fiscalYear + 1, fiscalStart - 1, 1);
    return {
      periodKey: fiscalStart === 1 ? `${fiscalYear}` : `FY${fiscalYear}`,
      periodStart: start,
      periodEnd: end,
    };
  }

  // cron：以过去 7 天作为默认窗口（也可由调用方显式传 periodStart/periodEnd）
  new Cron(sched.expr, { timezone: sched.timezone });
  const end = refMs;
  const start = refMs - 7 * 86_400_000;
  return {
    periodKey: `${formatDateIso(start)}_to_${formatDateIso(end)}`,
    periodStart: start,
    periodEnd: end,
  };
}

export function cadencePresets(): CadencePreset[] {
  const period = (slug: string, name: string, days: number, anchorDate = "2026-01-01"): ReportCadenceUpsertInput => ({
    id: `cadence-${slug}`, slug, name, enabled: true,
    schedule: { kind: "interval_days", intervalDays: days, anchorDate, timezone: "Asia/Shanghai", runTime: "09:00" },
    projectScope: { mode: "all" }, sourcePolicy: { kind: "raw_tasks" },
  });
  const rollup = (slug: string, name: string, upstream: string, unit: "quarter" | "year"): ReportCadenceUpsertInput => ({
    id: `cadence-${slug}`, slug, name, enabled: true,
    schedule: { kind: "calendar", unit, fiscalStartMonth: 1, timezone: "Asia/Shanghai",
      runTime: unit === "quarter" ? "09:30" : "10:00" },
    projectScope: { mode: "all" },
    sourcePolicy: { kind: "upstream_cadence", upstreamCadenceId: `cadence-${upstream}` },
    reviewPolicy: { overdueRemindHours: unit === "quarter" ? 48 : 72 },
  });
  return [
    { id: "cascade", name: "双周 → 季 → 年三级汇总链", cadences: [
      period("biweekly", "双周包（14天）", 14),
      rollup("quarterly", "季度汇报", "biweekly", "quarter"),
      rollup("annual", "年度总结", "quarterly", "year"),
    ] },
    { id: "weekly", name: "每周工作周报", cadences: [period("weekly", "工作周报", 7, "2026-01-05")] },
    { id: "daily", name: "每日简报", cadences: [period("daily", "每日简报", 1)] },
    { id: "custom", name: "自定义单周期汇总", cadences: [
      { ...period("custom", "自定义汇总", 30), enabled: false },
    ] },
  ];
}
