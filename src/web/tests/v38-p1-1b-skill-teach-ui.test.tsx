import { describe, expect, test } from "bun:test";
import type { AgentRole, InboxItem, NowSnapshot, SkillProposalPayload } from "@pipa/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { SkillProposalCard, type SkillProposalConflict } from "../src/components/SkillProposalCard.tsx";
import { TeachRecorderStepsPreview } from "../src/components/studio/TeachRecorderDialog.tsx";
import {
  computeDecisionCount,
  computeInboxBadgeState,
  INBOX_SOURCE_LABEL,
  parseSkillProposal,
} from "../src/lib/workflows-view.ts";

function makeSkillProposalItem(overrides: Partial<InboxItem> = {}): InboxItem {
  const payload: SkillProposalPayload = {
    kind: "skill_proposal",
    slug: "release-checklist",
    name: "发布前检查清单",
    description: "统一执行类型检查、构建、单测与 Evals 回归",
    triggerScenarios: ["版本发布前", "合并 feature/v3 前"],
    injectMode: "on_demand",
    targetUri: "bb://skills/release-checklist.md",
    operation: "create",
    baseVersionToken: "new",
    baseRev: 0,
    rationale: "近期 3 次成功任务重复执行相同的发布验证步骤。",
    contentMd:
      "---\nslug: release-checklist\nname: 发布前检查清单\n---\n\n# 发布前检查清单\n\n1. `bun run check`\n2. `bun run eval`",
    sourceRefs: ["run_rel_1", "run_rel_2", "bb://scratch/demo-01.md"],
    diffLines: [
      { kind: "added", text: "# 发布前检查清单" },
      { kind: "added", text: "1. `bun run check`" },
    ],
    triggerKind: "idle_schedule",
    dismissalFingerprint: "skillfp:release-checklist:1234567890abcdef",
    adoption: null,
    dismissal: null,
  };

  return {
    id: "sp_01",
    collectorId: null,
    sourceKind: "skill_proposal",
    sourceRef: payload.targetUri,
    dedupeKey: "skill:release-checklist:1234567890abcdef",
    title: payload.name,
    bodyMd: payload.rationale,
    externalUrl: null,
    trustLevel: "external_untrusted",
    suggestedProjectId: null,
    suggestedPriority: "none",
    status: "new",
    snoozeUntil: null,
    promotedTaskId: null,
    planId: null,
    rawPayload: payload,
    createdAt: Date.parse("2027-01-02T11:30:00+08:00"),
    updatedAt: Date.parse("2027-01-02T11:30:00+08:00"),
    ...overrides,
  };
}

function makeSnapshot(partial?: Partial<NowSnapshot>): NowSnapshot {
  return {
    headEventSeq: 1,
    headBbSeq: 1,
    projects: [],
    pendingTasks: [],
    gates: [],
    activeSchedules: [],
    pendingReports: [],
    proposedRules: [],
    memoryProposals: [],
    skillProposals: [],
    unknownReceipts: [],
    auditAlerts: [],
    ...partial,
  };
}

const sampleRoles: AgentRole[] = [
  {
    id: "researcher",
    slug: "researcher",
    name: "调研分析员",
    kind: "worker",
    description: "",
    enabled: true,
    isBuiltin: true,
    systemPrompt: "",
    runtimeId: "pi-durable",
    executionTarget: "server",
    modelRef: null,
    thinkingLevel: "off",
    builtinTools: [],
    skillIds: [],
    mcpServerIds: [],
    policy: {
      allowShell: false,
      allowedWorkdirs: [],
      allowExternalActions: false,
      maxRunMinutes: 30,
      maxCostUsd: 5,
    },
  },
];

describe("PiPa v3.8 P1-1b: 技能沉淀提案与示教录制前端组件", () => {
  test("INBOX_SOURCE_LABEL / parseSkillProposal / 待决徽标准确计入 skillProposals", () => {
    expect(INBOX_SOURCE_LABEL.skill_proposal).toBe("技能提案");

    const item = makeSkillProposalItem();
    const parsed = parseSkillProposal(item);
    expect(parsed?.slug).toBe("release-checklist");
    expect(parsed?.targetUri).toBe("bb://skills/release-checklist.md");
    expect(parsed?.triggerScenarios).toEqual(["版本发布前", "合并 feature/v3 前"]);

    const snap = makeSnapshot({ skillProposals: [item] });
    expect(computeDecisionCount(snap)).toBe(1);
    const badge = computeInboxBadgeState(snap);
    expect(badge.kind).toBe("decision");
    expect(badge.count).toBe(1);
  });

  test("SkillProposalCard 展示技能名、触发场景、证据引用、SKILL.md 全文预览、角色绑定与采纳/忽略按钮", () => {
    const item = makeSkillProposalItem();
    const html = renderToStaticMarkup(
      <SkillProposalCard
        item={item}
        roles={sampleRoles}
        defaultExpanded
        onAdopt={() => {}}
        onDismiss={() => {}}
      />,
    );
    expect(html).toContain("技能提案");
    expect(html).toContain("按需披露");
    expect(html).toContain("闲时沉淀");
    expect(html).toContain("发布前检查清单");
    expect(html).toContain("bb://skills/release-checklist.md");
    expect(html).toContain("版本发布前");
    expect(html).toContain("run_rel_1");
    expect(html).toContain("bb://scratch/demo-01.md");
    expect(html).toContain("SKILL.md 全文预览");
    expect(html).toContain("bun run eval");
    expect(html).toContain("采纳后绑定角色");
    expect(html).toContain("调研分析员");
    expect(html).toContain("采纳写入");
    expect(html).toContain("忽略");
  });

  test("SkillProposalCard 在更新态显示 Diff 统计，在 OCC 冲突时显示冲突提示，在已处理态隐藏操作按钮", () => {
    const base = makeSkillProposalItem();
    const updateItem = makeSkillProposalItem({
      rawPayload: {
        ...(base.rawPayload as SkillProposalPayload),
        operation: "update",
        baseVersionToken: "v1-deadbeef",
        baseRev: 1,
        diffLines: [
          { kind: "same", text: "# 标题" },
          { kind: "removed", text: "- 旧步骤" },
          { kind: "added", text: "- 新步骤" },
        ],
      },
    });
    const conflict: SkillProposalConflict = {
      ok: false,
      conflict: true,
      code: "VERSION_CONFLICT",
      item: updateItem,
      uri: "bb://skills/release-checklist.md",
      expectedVersion: "v1-deadbeef",
      currentVersion: "v2-cafebabe",
      latestRev: 2,
      updatedBy: "human",
      latestBodyPreview: "",
      latestDiffLines: [{ kind: "added", text: "- 新步骤" }],
    };
    const conflictHtml = renderToStaticMarkup(
      <SkillProposalCard item={updateItem} conflict={conflict} defaultExpanded />,
    );
    expect(conflictHtml).toContain("OCC 冲突保护");
    expect(conflictHtml).toContain("v1-deadbeef");
    expect(conflictHtml).toContain("v2-cafebabe");
    expect(conflictHtml).toContain("SKILL.md 变更与全文预览");

    const adoptedHtml = renderToStaticMarkup(
      <SkillProposalCard
        item={makeSkillProposalItem({
          status: "promoted",
          rawPayload: {
            ...(base.rawPayload as SkillProposalPayload),
            adoption: {
              adoptedAt: Date.now(),
              adoptedBy: "human",
              rev: 1,
              versionToken: "v1-12345678",
              skillId: "sk_1",
            },
          },
        })}
      />,
    );
    expect(adoptedHtml).toContain("已采纳");
    expect(adoptedHtml).not.toContain("采纳写入");
  });

  test("TeachRecorderStepsPreview 正确渲染空态与多类型示教步骤", () => {
    const emptyHtml = renderToStaticMarkup(<TeachRecorderStepsPreview steps={[]} />);
    expect(emptyHtml).toContain("尚未记录操作步骤");

    const filledHtml = renderToStaticMarkup(
      <TeachRecorderStepsPreview
        steps={[
          { kind: "navigate", target: "https://expense.internal/invoices" },
          { kind: "type", target: "input[name=month]", value: "2027-01" },
          { kind: "api_call", target: "GET /api/v1/invoices", detail: "导出 CSV" },
        ]}
      />,
    );
    expect(filledHtml).toContain("navigate");
    expect(filledHtml).toContain("https://expense.internal/invoices");
    expect(filledHtml).toContain("2027-01");
    expect(filledHtml).toContain("api_call");
    expect(filledHtml).toContain("导出 CSV");
  });
});
