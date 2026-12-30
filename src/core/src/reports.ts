// 用户可配置的级联汇报周期引擎（report_cadences & reports）：
// - 首次启动不写周期，预设按需安装，已配置的周期永远由用户维护
// - raw_tasks 周期：严格按成果实际发生日 outcome_at 归期，同一 task_id 重跑仅计 1 次成果，0-Token 漏档核对
// - upstream_cadence 周期：物理 SQL 约束只消费指定下级周期 status='approved' 的已锁版定稿快照（校验 rev + sha256）
// - 两步交付验收：0-Token 代码硬核对 + 可选模型语义复核；生效 review_rules 自动注入
import type {
  ActorKind,
  CadenceProjectScope,
  CadencePreset,
  CadenceReviewPolicy,
  CadenceScheduleConfig,
  CadenceSourcePolicy,
  ReportAuditGap,
  ReportAuditResult,
  ReportCadence,
  ReportCadenceUpsertInput,
  ReportRecord,
  ReportSemanticReview,
  ReportStatus,
  ReviewRule,
  TaskRun,
  UpstreamReportRef,
} from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import { Cron } from "croner";
import { ulid } from "ulid";
import type { UnifiedBlackboard } from "./blackboard.ts";
import { sha256Hex } from "./crypto.ts";
import type { DocCommentService } from "./doc-comments.ts";
import { formatActiveRulesForPrompt, type ReviewRuleService } from "./review-rules.ts";
import { deduplicateTaskOutcomes, type TaskRunService } from "./task-runs.ts";

interface CadenceRow {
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

interface ReportRow {
  id: string;
  cadence_id: string;
  period_key: string;
  period_start: number;
  period_end: number;
  doc_uri: string;
  status: ReportStatus;
  approved_rev: number | null;
  approved_sha256: string | null;
  approved_by: string | null;
  approved_at: number | null;
  source_run_ids_json: string;
  source_report_refs_json: string;
  audit_gaps_json: string | null;
  semantic_review_json: string | null;
  created_at: number;
  updated_at: number;
}

function safeJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToCadence(r: CadenceRow): ReportCadence {
  const schedule = safeJson<CadenceScheduleConfig>(r.schedule_config_json, {
    kind: "interval_days",
    intervalDays: 14,
    anchorDate: "2026-01-01",
    timezone: "Asia/Shanghai",
  });
  const projectScope = safeJson<CadenceProjectScope>(r.project_scope_json, { mode: "all" });
  const sourcePolicy: CadenceSourcePolicy =
    r.source_policy_kind === "upstream_cadence" && r.upstream_cadence_id
      ? { kind: "upstream_cadence", upstreamCadenceId: r.upstream_cadence_id }
      : { kind: "raw_tasks" };
  const reviewPolicy = safeJson<CadenceReviewPolicy>(r.review_policy_json, {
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

function rowToReport(r: ReportRow): ReportRecord {
  return {
    id: r.id,
    cadenceId: r.cadence_id,
    periodKey: r.period_key,
    periodStart: r.period_start,
    periodEnd: r.period_end,
    docUri: r.doc_uri,
    status: r.status,
    approvedRev: r.approved_rev,
    approvedSha256: r.approved_sha256,
    approvedBy: r.approved_by,
    approvedAt: r.approved_at,
    sourceRunIds: safeJson<string[]>(r.source_run_ids_json, []),
    sourceReportRefs: safeJson<UpstreamReportRef[]>(r.source_report_refs_json, []),
    auditResult: safeJson<ReportAuditResult | null>(r.audit_gaps_json, null),
    semanticReview: safeJson<ReportSemanticReview | null>(r.semantic_review_json, null),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function formatDateIso(ms: number): string {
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

export type SemanticReviewerFn = (input: {
  cadence: ReportCadence;
  draftBody: string;
  rules: ReviewRule[];
  runs: TaskRun[];
  upstreamSnapshots: Array<{ ref: UpstreamReportRef; body: string }>;
}) => Promise<ReportSemanticReview>;

export interface ReportCadenceServiceOptions {
  now?: () => number;
  onReportReadyForReview?: (report: ReportRecord, cadence: ReportCadence) => Promise<void> | void;
}

export class ReportCadenceService {
  private readonly db: UnifiedDB;
  private readonly bb: UnifiedBlackboard;
  private readonly taskRuns: TaskRunService;
  private readonly comments: DocCommentService;
  private readonly rules: ReviewRuleService;
  private readonly now: () => number;
  private readonly opts: ReportCadenceServiceOptions;

  constructor(
    deps: {
      db: UnifiedDB;
      bb: UnifiedBlackboard;
      taskRuns: TaskRunService;
      comments: DocCommentService;
      rules: ReviewRuleService;
    },
    opts: ReportCadenceServiceOptions = {},
  ) {
    this.db = deps.db;
    this.bb = deps.bb;
    this.taskRuns = deps.taskRuns;
    this.comments = deps.comments;
    this.rules = deps.rules;
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
  }

  listPresets(): CadencePreset[] {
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

  async installPreset(presetId: string): Promise<ReportCadence[]> {
    const preset = this.listPresets().find(p => p.id === presetId);
    if (!preset) throw new Error("汇报预设不存在");
    const ts = this.now();
    // 相同标识的已有周期可能已被手改或停用。只补缺项，slug 冲突则整组回滚。
    await this.db.batch(preset.cadences.map(c => ({
      sql: `INSERT INTO report_cadences
        (id,slug,name,enabled,schedule_kind,schedule_config_json,project_scope_json,
        source_policy_kind,upstream_cadence_id,template_doc_uri,review_policy_json,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
      params: [c.id, c.slug, c.name, c.enabled ? 1 : 0, c.schedule.kind, JSON.stringify(c.schedule),
        JSON.stringify(c.projectScope), c.sourcePolicy.kind,
        c.sourcePolicy.kind === "upstream_cadence" ? c.sourcePolicy.upstreamCadenceId : null, null,
        JSON.stringify({ requireHumanApproval: true, imChannels: [], overdueRemindHours: 24, ...c.reviewPolicy }), ts, ts],
    })));
    return Promise.all(preset.cadences.map(async c => (await this.getCadence(c.id!))!));
  }

  /** 仅向显式调用旧接口的脚本提供原有预设。 */
  async ensureDefaultCadences(): Promise<ReportCadence[]> {
    const existing = await this.listCadences();
    return existing.length ? existing : this.installPreset("cascade");
  }

  async upsertCadence(input: ReportCadenceUpsertInput): Promise<ReportCadence> {
    const ts = this.now();
    const existing = input.id
      ? await this.getCadence(input.id)
      : await this.getCadenceBySlug(input.slug);
    const id = existing?.id ?? input.id ?? ulid();

    if (input.sourcePolicy.kind === "upstream_cadence") {
      if (input.sourcePolicy.upstreamCadenceId === id) {
        throw new Error("级联周期配置错误：上游周期不能指向自身");
      }
      const upstream = await this.getCadence(input.sourcePolicy.upstreamCadenceId);
      if (!upstream) {
        throw new Error(`级联周期配置错误：找不到上游周期 ${input.sourcePolicy.upstreamCadenceId}`);
      }
    }

    const reviewPolicy: CadenceReviewPolicy = {
      requireHumanApproval: input.reviewPolicy?.requireHumanApproval ?? true,
      imChannels: input.reviewPolicy?.imChannels ?? [],
      overdueRemindHours: input.reviewPolicy?.overdueRemindHours ?? 24,
    };

    const enabled = input.enabled ?? existing?.enabled ?? true;
    const upstreamId =
      input.sourcePolicy.kind === "upstream_cadence"
        ? input.sourcePolicy.upstreamCadenceId
        : null;

    if (existing) {
      await this.db.run(
        `UPDATE report_cadences
         SET slug = ?, name = ?, enabled = ?, schedule_kind = ?, schedule_config_json = ?,
             project_scope_json = ?, source_policy_kind = ?, upstream_cadence_id = ?,
             template_doc_uri = ?, review_policy_json = ?, updated_at = ?
         WHERE id = ?`,
        [
          input.slug.trim(),
          input.name.trim(),
          enabled ? 1 : 0,
          input.schedule.kind,
          JSON.stringify(input.schedule),
          JSON.stringify(input.projectScope),
          input.sourcePolicy.kind,
          upstreamId,
          input.templateDocUri ?? null,
          JSON.stringify(reviewPolicy),
          ts,
          id,
        ],
      );
    } else {
      await this.db.run(
        `INSERT INTO report_cadences (
          id, slug, name, enabled, schedule_kind, schedule_config_json,
          project_scope_json, source_policy_kind, upstream_cadence_id,
          template_doc_uri, review_policy_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.slug.trim(),
          input.name.trim(),
          enabled ? 1 : 0,
          input.schedule.kind,
          JSON.stringify(input.schedule),
          JSON.stringify(input.projectScope),
          input.sourcePolicy.kind,
          upstreamId,
          input.templateDocUri ?? null,
          JSON.stringify(reviewPolicy),
          ts,
          ts,
        ],
      );
    }

    return (await this.getCadence(id))!;
  }

  async getCadence(id: string): Promise<ReportCadence | null> {
    const row = await this.db.first<CadenceRow>(`SELECT * FROM report_cadences WHERE id = ?`, [id]);
    return row ? rowToCadence(row) : null;
  }

  async getCadenceBySlug(slug: string): Promise<ReportCadence | null> {
    const row = await this.db.first<CadenceRow>(`SELECT * FROM report_cadences WHERE slug = ?`, [
      slug,
    ]);
    return row ? rowToCadence(row) : null;
  }

  async listCadences(): Promise<ReportCadence[]> {
    const rows = await this.db.query<CadenceRow>(
      `SELECT * FROM report_cadences ORDER BY created_at ASC`,
    );
    return rows.map(rowToCadence);
  }

  async deleteCadence(id: string, actor: ActorKind): Promise<boolean> {
    if (actor !== "human") {
      throw new Error("FORBIDDEN_AGENT_DELETE：汇报周期配置仅允许人类修改或删除");
    }
    const downstream = await this.db.first<{ id: string }>(
      `SELECT id FROM report_cadences WHERE upstream_cadence_id = ? LIMIT 1`,
      [id],
    );
    if (downstream) {
      throw new Error(`无法删除：仍有下级汇报周期依赖此周期（${downstream.id}）`);
    }
    const existingReports = await this.db.first<{ id: string }>(
      `SELECT id FROM reports WHERE cadence_id = ? LIMIT 1`,
      [id],
    );
    if (existingReports) {
      // 若已产生历史报告，仅禁用而不删除历史报告关联
      await this.db.run(`UPDATE report_cadences SET enabled = 0, updated_at = ? WHERE id = ?`, [
        this.now(),
        id,
      ]);
      return true;
    }
    const res = await this.db.run(`DELETE FROM report_cadences WHERE id = ?`, [id]);
    return res.changes > 0;
  }

  /**
   * 生成或刷新一期周期汇报：
   * - raw_tasks：按 outcome_at 归期、task_id 去重计成果、0-Token 漏档核对
   * - upstream_cadence：物理限定仅消费下级周期 status='approved' 的已锁版快照（rev + sha256 强校验）
   * - 生效中的 review_rules 自动强制注入草稿与语义复核
   */
  async generateReport(input: {
    cadenceId: string;
    periodKey?: string;
    periodStart?: number;
    periodEnd?: number;
    refMs?: number;
    author?: string;
    customBody?: string;
    submitForReview?: boolean;
    semanticReviewer?: SemanticReviewerFn;
  }): Promise<{ report: ReportRecord; body: string; appliedRules: ReviewRule[] }> {
    const cadence = await this.getCadence(input.cadenceId);
    if (!cadence) throw new Error(`未找到汇报周期配置：${input.cadenceId}`);

    const ts = this.now();
    const computed = computeCadencePeriodWindow(cadence, input.refMs ?? ts);
    const periodKey = input.periodKey ?? computed.periodKey;
    const periodStart = input.periodStart ?? computed.periodStart;
    const periodEnd = input.periodEnd ?? computed.periodEnd;
    const docUri = `bb://reports/${cadence.slug}/${periodKey}.md`;

    const existing = await this.db.first<ReportRow>(
      `SELECT * FROM reports WHERE cadence_id = ? AND period_key = ?`,
      [cadence.id, periodKey],
    );
    if (existing && existing.status === "approved") {
      throw new Error(
        `REPORT_ALREADY_LOCKED：报告 ${periodKey} 已锁版（v${existing.approved_rev}），禁止覆盖已定稿版本`,
      );
    }

    const scopedProjectIds =
      cadence.projectScope.mode === "projects" ? cadence.projectScope.projectIds : undefined;
    const activeRules = await this.rules.listEffectiveActive(scopedProjectIds);

    let sourceRunIds: string[] = [];
    let sourceReportRefs: UpstreamReportRef[] = [];
    let allRunsForAudit: TaskRun[] = [];
    const upstreamSnapshots: Array<{ ref: UpstreamReportRef; body: string }> = [];
    let generatedBody = input.customBody;

    if (cadence.sourcePolicy.kind === "raw_tasks") {
      allRunsForAudit = await this.taskRuns.listRuns({
        projectIds: scopedProjectIds,
        fromOutcomeAt: periodStart,
        toOutcomeAt: periodEnd,
      });
      const { uniqueOutcomes, cancelledOrFailedRuns } = deduplicateTaskOutcomes(allRunsForAudit);
      sourceRunIds = allRunsForAudit.map((r) => r.id);

      if (!generatedBody) {
        const lines: string[] = [
          `# ${cadence.name} · ${periodKey}`,
          "",
          `> 归属周期：${formatDateIso(periodStart)} ~ ${formatDateIso(periodEnd - 1)}（按成果实际发生日归期）`,
          `> 统计口径：总执行 ${allRunsForAudit.length} 次 · 去重业务成果 ${uniqueOutcomes.length} 项 · 取消/失败留档 ${cancelledOrFailedRuns.length} 次`,
          "",
        ];

        if (activeRules.length > 0) {
          lines.push("## 生效汇报口径", "");
          for (const rule of activeRules) {
            lines.push(`- **[${rule.scope}] ${rule.title}**：${rule.ruleText}`);
          }
          lines.push("");
        }

        if (cadence.templateDocUri) {
          const tpl = await this.bb.read(cadence.templateDocUri);
          if (tpl) {
            lines.push("## 模板指引", "", tpl.entry.body.trim(), "");
          }
        }

        lines.push("## 本期核心成果（按 task_id 去重）", "");
        if (uniqueOutcomes.length === 0) {
          lines.push("- 本期暂无已完工任务成果。");
        } else {
          for (const run of uniqueOutcomes) {
            const evText =
              run.evidenceRefs.length > 0
                ? run.evidenceRefs
                    .map((e) => `\`${e.uri}@v${e.rev}#${e.sha256.slice(0, 8)}\``)
                    .join(", ")
                : "（待补证）";
            const artText =
              run.artifactUris.length > 0 ? ` · 产物：${run.artifactUris.join(", ")}` : "";
            lines.push(
              `- **任务 \`${run.taskId}\`**（发生日 ${formatDateIso(run.outcomeAt)} · \`run_id=${run.id}\`）：${run.summary || run.requestText}${artText} · 证据：${evText}`,
            );
          }
        }

        lines.push("", "## 全量执行留档对账（含取消/失败）", "");
        if (allRunsForAudit.length === 0) {
          lines.push("- 无执行记录。");
        } else {
          for (const run of allRunsForAudit) {
            lines.push(
              `- \`${run.id}\` | task=\`${run.taskId}\` | status=\`${run.status}\` | outcome=${formatDateIso(run.outcomeAt)} | ${run.summary || run.requestText}`,
            );
          }
        }

        generatedBody = `${lines.join("\n")}\n`;
      }
    } else {
      // upstream_cadence：物理限定只消费指定下级周期 status='approved' 的已锁版定稿快照！
      const upstreamId = cadence.sourcePolicy.upstreamCadenceId;
      const approvedRows = await this.db.query<ReportRow>(
        `SELECT * FROM reports
         WHERE cadence_id = ?
           AND status = 'approved'
           AND approved_rev IS NOT NULL
           AND approved_sha256 IS NOT NULL
           AND period_start >= ?
           AND period_start < ?
         ORDER BY period_start ASC`,
        [upstreamId, periodStart, periodEnd],
      );

      const allRunIdSet = new Set<string>();
      for (const row of approvedRows) {
        const up = rowToReport(row);
        const revSnap = await this.bb.getRevision(up.docUri, up.approvedRev!);
        if (!revSnap) {
          throw new Error(
            `UPSTREAM_SNAPSHOT_MISSING：找不到已锁版上游快照 ${up.docUri}@v${up.approvedRev}`,
          );
        }
        const computedHash = revSnap.contentHash || (await sha256Hex(revSnap.body));
        if (computedHash !== up.approvedSha256) {
          throw new Error(
            `UPSTREAM_SNAPSHOT_TAMPERED：上游锁版快照哈希校验失败（${up.docUri}@v${up.approvedRev}）`,
          );
        }
        const ref: UpstreamReportRef = {
          reportId: up.id,
          cadenceId: up.cadenceId,
          periodKey: up.periodKey,
          docUri: up.docUri,
          approvedRev: up.approvedRev!,
          approvedSha256: up.approvedSha256!,
        };
        sourceReportRefs.push(ref);
        upstreamSnapshots.push({ ref, body: revSnap.body });
        for (const rid of up.sourceRunIds) allRunIdSet.add(rid);
      }
      sourceRunIds = [...allRunIdSet];

      if (!generatedBody) {
        const lines: string[] = [
          `# ${cadence.name} · ${periodKey}`,
          "",
          `> 归属周期：${formatDateIso(periodStart)} ~ ${formatDateIso(periodEnd - 1)}`,
          `> 物理数据来源：仅消费已锁版下级周期快照（共 ${upstreamSnapshots.length} 期，溯源 ${sourceRunIds.length} 条 TaskRun）`,
          "",
        ];

        if (activeRules.length > 0) {
          lines.push("## 生效汇报口径（强约束注入）", "");
          for (const rule of activeRules) {
            lines.push(`- **[${rule.scope}] ${rule.title}**：${rule.ruleText}`);
          }
          lines.push("");
        }

        lines.push("## 引用已锁版下级定稿快照", "");
        if (upstreamSnapshots.length === 0) {
          lines.push("- 当前周期内暂无已锁版的下级汇报。");
        } else {
          for (const item of upstreamSnapshots) {
            lines.push(
              `### ${item.ref.periodKey} · 快照 \`${item.ref.docUri}@v${item.ref.approvedRev}#${item.ref.approvedSha256.slice(0, 8)}\``,
              "",
              item.body.trim(),
              "",
            );
          }
        }
        generatedBody = `${lines.join("\n")}\n`;
      }
    }

    const writeRes = await this.bb.write({
      uri: docUri,
      title: `${cadence.name} · ${periodKey}`,
      body: generatedBody,
      tags: ["report", `cadence:${cadence.slug}`, periodKey],
      docKind: "report",
      updatedBy: input.author ?? "system",
      message: existing ? `更新周期汇报草稿 ${periodKey}` : `生成周期汇报草稿 ${periodKey}`,
    });
    if (!writeRes.ok) {
      throw new Error(`写入周期汇报文档发生版本冲突：${docUri}`);
    }

    const reportId = existing?.id ?? ulid();
    const initialStatus: ReportStatus = input.submitForReview ? "in_review" : "draft";

    if (existing) {
      await this.db.run(
        `UPDATE reports
         SET period_start = ?, period_end = ?, doc_uri = ?, status = ?,
             source_run_ids_json = ?, source_report_refs_json = ?, updated_at = ?
         WHERE id = ?`,
        [
          periodStart,
          periodEnd,
          docUri,
          initialStatus,
          JSON.stringify(sourceRunIds),
          JSON.stringify(sourceReportRefs),
          ts,
          reportId,
        ],
      );
    } else {
      await this.db.run(
        `INSERT INTO reports (
          id, cadence_id, period_key, period_start, period_end, doc_uri, status,
          approved_rev, approved_sha256, approved_by, approved_at,
          source_run_ids_json, source_report_refs_json,
          audit_gaps_json, semantic_review_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, NULL, NULL, ?, ?)`,
        [
          reportId,
          cadence.id,
          periodKey,
          periodStart,
          periodEnd,
          docUri,
          initialStatus,
          JSON.stringify(sourceRunIds),
          JSON.stringify(sourceReportRefs),
          ts,
          ts,
        ],
      );
    }

    // 两步交付验收 Step 1：0-Token 规则查漏与结构核对
    await this.auditReport(reportId);

    // 两步交付验收 Step 2：可选模型语义复核
    if (input.semanticReviewer) {
      const sem = await input.semanticReviewer({
        cadence,
        draftBody: generatedBody,
        rules: activeRules,
        runs: allRunsForAudit,
        upstreamSnapshots,
      });
      await this.db.run(
        `UPDATE reports SET semantic_review_json = ?, updated_at = ? WHERE id = ?`,
        [JSON.stringify(sem), this.now(), reportId],
      );
    }

    await this.db.run(
      `INSERT INTO events (id, type, target, payload, created_at)
       VALUES (?, 'report.generated', 'hub', ?, ?)`,
      [
        ulid(),
        JSON.stringify({ reportId, cadenceId: cadence.id, periodKey, docUri }),
        this.now(),
      ],
    );

    const finalReport = (await this.getReport(reportId))!;
    if (finalReport.status === "in_review") {
      await this.opts.onReportReadyForReview?.(finalReport, cadence);
    }
    return { report: finalReport, body: generatedBody, appliedRules: activeRules };
  }

  /** Step 1: 0-Token 确定性漏档与结构核对（不消耗任何 Token） */
  async auditReport(reportId: string): Promise<ReportAuditResult> {
    const report = await this.getReport(reportId);
    if (!report) throw new Error(`未找到汇报实例：${reportId}`);
    const cadence = await this.getCadence(report.cadenceId);
    if (!cadence) throw new Error(`未找到汇报周期：${report.cadenceId}`);

    const gaps: ReportAuditGap[] = [];
    let totalRunsInPeriod = 0;
    let uniqueTaskOutcomes = 0;
    const referencedRunSet = new Set(report.sourceRunIds);
    const docRes = await this.bb.read(report.docUri);
    const docBody = docRes?.entry.body ?? "";

    if (cadence.sourcePolicy.kind === "raw_tasks") {
      const scopedProjectIds =
        cadence.projectScope.mode === "projects" ? cadence.projectScope.projectIds : undefined;
      const runs = await this.taskRuns.listRuns({
        projectIds: scopedProjectIds,
        fromOutcomeAt: report.periodStart,
        toOutcomeAt: report.periodEnd,
      });
      totalRunsInPeriod = runs.length;
      const dedup = deduplicateTaskOutcomes(runs);
      uniqueTaskOutcomes = dedup.uniqueOutcomes.length;

      for (const run of runs) {
        if (!referencedRunSet.has(run.id) || (docBody && !docBody.includes(run.id))) {
          gaps.push({
            kind: "missing_run",
            severity: "error",
            refId: run.id,
            message: `漏档告警：执行记录 ${run.id}（task=${run.taskId}，status=${run.status}）未纳入本期汇报对账`,
          });
        }
        if (run.status === "done" && run.evidenceRefs.length === 0 && run.artifactUris.length === 0) {
          gaps.push({
            kind: "missing_evidence",
            severity: "warning",
            refId: run.id,
            message: `证据不足：已完成执行 ${run.id} 缺少产物链接或证据快照引用`,
          });
        }
      }
    } else {
      const upstreamId = cadence.sourcePolicy.upstreamCadenceId;
      const allUpstream = await this.db.query<ReportRow>(
        `SELECT * FROM reports
         WHERE cadence_id = ? AND period_start >= ? AND period_start < ?
         ORDER BY period_start ASC`,
        [upstreamId, report.periodStart, report.periodEnd],
      );
      totalRunsInPeriod = report.sourceRunIds.length;
      uniqueTaskOutcomes = report.sourceReportRefs.length;

      for (const row of allUpstream) {
        if (row.status !== "approved") {
          gaps.push({
            kind: "unapproved_upstream",
            severity: "error",
            refId: row.id,
            message: `上游未锁版：下级汇报 ${row.period_key} 仍为 ${row.status}，已被物理排除在本期上级汇总之外`,
          });
        }
      }
    }

    const openComments = await this.comments.listOpenRoots(report.docUri);
    if (openComments.length > 0) {
      gaps.push({
        kind: "open_review_comments",
        severity: "warning",
        refId: report.docUri,
        message: `仍有 ${openComments.length} 条未解决的划词审阅批注`,
      });
    }

    const result: ReportAuditResult = {
      checkedAt: this.now(),
      totalRunsInPeriod,
      uniqueTaskOutcomes,
      referencedRunCount: report.sourceRunIds.length,
      gaps,
      clean: gaps.every((g) => g.severity !== "error"),
    };

    await this.db.run(
      `UPDATE reports SET audit_gaps_json = ?, updated_at = ? WHERE id = ?`,
      [JSON.stringify(result), this.now(), reportId],
    );
    return result;
  }

  async submitForReview(reportId: string): Promise<ReportRecord> {
    const report = await this.getReport(reportId);
    if (!report) throw new Error(`未找到汇报：${reportId}`);
    if (report.status === "approved") {
      throw new Error("汇报已锁版，无需再次送审");
    }
    await this.auditReport(reportId);
    await this.db.run(
      `UPDATE reports SET status = 'in_review', updated_at = ? WHERE id = ?`,
      [this.now(), reportId],
    );
    const updated = (await this.getReport(reportId))!;
    const cadence = await this.getCadence(updated.cadenceId);
    if (cadence) {
      await this.opts.onReportReadyForReview?.(updated, cadence);
    }
    return updated;
  }

  /** 退回修订流：状态回到 draft，保留划词评论供 Bot 读取修订 */
  async requestRevision(reportId: string): Promise<ReportRecord> {
    const report = await this.getReport(reportId);
    if (!report) throw new Error(`未找到汇报：${reportId}`);
    if (report.status === "approved") {
      throw new Error("REPORT_ALREADY_LOCKED：已锁版定稿汇报不可退回修改");
    }
    await this.db.run(
      `UPDATE reports SET status = 'draft', updated_at = ? WHERE id = ?`,
      [this.now(), reportId],
    );
    return (await this.getReport(reportId))!;
  }

  /**
   * 人工确认锁版（不可逆定稿快照）：
   * - 物理禁止 Agent 锁版
   * - 锁定当前文档 rev 与 sha256 到 reports.approved_rev / approved_sha256
   * - 后续上级周期报告仅从此定稿快照取材
   */
  async approveReport(
    reportId: string,
    input: { actor: ActorKind; approvedBy?: string; expectedRev?: number },
  ): Promise<ReportRecord> {
    if (input.actor !== "human") {
      throw new Error("FORBIDDEN_AGENT_APPROVE_REPORT：周期汇报锁版（approved）仅允许人类拍板");
    }
    const report = await this.getReport(reportId);
    if (!report) throw new Error(`未找到汇报：${reportId}`);
    if (report.status === "approved") {
      return report;
    }

    const docRes = await this.bb.read(report.docUri);
    if (!docRes) {
      throw new Error(`找不到汇报文档正文：${report.docUri}`);
    }
    if (input.expectedRev !== undefined && docRes.entry.rev !== input.expectedRev) {
      throw new Error(
        `REPORT_REV_CONFLICT：期望锁版 v${input.expectedRev}，但当前最新版本为 v${docRes.entry.rev}`,
      );
    }

    const ts = this.now();
    const approvedBy = input.approvedBy ?? "human";
    const approvedRev = docRes.entry.rev;
    const approvedSha256 = docRes.entry.contentHash;

    await this.db.batch([
      {
        sql: `UPDATE reports
              SET status = 'approved',
                  approved_rev = ?,
                  approved_sha256 = ?,
                  approved_by = ?,
                  approved_at = ?,
                  updated_at = ?
              WHERE id = ?`,
        params: [approvedRev, approvedSha256, approvedBy, ts, ts, reportId],
      },
      {
        sql: `INSERT INTO events (id, type, target, payload, created_at)
              VALUES (?, 'report.approved', 'hub', ?, ?)`,
        params: [
          ulid(),
          JSON.stringify({
            reportId,
            cadenceId: report.cadenceId,
            periodKey: report.periodKey,
            docUri: report.docUri,
            approvedRev,
            approvedSha256,
            approvedBy,
          }),
          ts,
        ],
      },
    ]);

    return (await this.getReport(reportId))!;
  }

  async getReport(id: string): Promise<ReportRecord | null> {
    const row = await this.db.first<ReportRow>(`SELECT * FROM reports WHERE id = ?`, [id]);
    return row ? rowToReport(row) : null;
  }

  async getReportByDocUri(docUri: string): Promise<ReportRecord | null> {
    const row = await this.db.first<ReportRow>(`SELECT * FROM reports WHERE doc_uri = ?`, [docUri]);
    return row ? rowToReport(row) : null;
  }

  async listReports(filter?: { cadenceId?: string; status?: ReportStatus }): Promise<ReportRecord[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.cadenceId) {
      clauses.push(`cadence_id = ?`);
      params.push(filter.cadenceId);
    }
    if (filter?.status) {
      clauses.push(`status = ?`);
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = await this.db.query<ReportRow>(
      `SELECT * FROM reports ${where} ORDER BY period_start DESC`,
      params,
    );
    return rows.map(rowToReport);
  }
}
