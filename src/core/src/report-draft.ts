import type { ReportCadence, ReviewRule, TaskRun, UpstreamReportRef } from "@pipa/protocol";
import type { UnifiedBlackboard } from "./blackboard.ts";
import { deduplicateTaskOutcomes } from "./task-runs.ts";
import { formatDateIso } from "./report-cadences.ts";

interface DraftContext {
  cadence: ReportCadence;
  periodKey: string;
  periodStart: number;
  periodEnd: number;
  activeRules: ReviewRule[];
}

function appendRules(lines: string[], activeRules: ReviewRule[], heading: string) {
  if (activeRules.length > 0) {
    lines.push(heading, "");
    for (const rule of activeRules) {
      lines.push(`- **[${rule.scope}] ${rule.title}**：${rule.ruleText}`);
    }
    lines.push("");
  }
}

export async function renderTaskDraft(
  { cadence, periodKey, periodStart, periodEnd, activeRules }: DraftContext,
  allRunsForAudit: TaskRun[],
  bb: UnifiedBlackboard,
) {
  const { uniqueOutcomes, cancelledOrFailedRuns } = deduplicateTaskOutcomes(allRunsForAudit);
  const lines: string[] = [
    `# ${cadence.name} · ${periodKey}`,
    "",
    `> 归属周期：${formatDateIso(periodStart)} ~ ${formatDateIso(periodEnd - 1)}（按成果实际发生日归期）`,
    `> 统计口径：总执行 ${allRunsForAudit.length} 次 · 去重业务成果 ${uniqueOutcomes.length} 项 · 取消/失败留档 ${cancelledOrFailedRuns.length} 次`,
    "",
  ];

  appendRules(lines, activeRules, "## 生效汇报口径");

  if (cadence.templateDocUri) {
    const tpl = await bb.read(cadence.templateDocUri);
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

  return `${lines.join("\n")}\n`;
}

export function renderUpstreamDraft(
  { cadence, periodKey, periodStart, periodEnd, activeRules }: DraftContext,
  upstreamSnapshots: Array<{ ref: UpstreamReportRef; body: string }>,
  sourceRunIds: string[],
) {
  const lines: string[] = [
    `# ${cadence.name} · ${periodKey}`,
    "",
    `> 归属周期：${formatDateIso(periodStart)} ~ ${formatDateIso(periodEnd - 1)}`,
    `> 物理数据来源：仅消费已锁版下级周期快照（共 ${upstreamSnapshots.length} 期，溯源 ${sourceRunIds.length} 条 TaskRun）`,
    "",
  ];

  appendRules(lines, activeRules, "## 生效汇报口径（强约束注入）");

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
  return `${lines.join("\n")}\n`;
}
