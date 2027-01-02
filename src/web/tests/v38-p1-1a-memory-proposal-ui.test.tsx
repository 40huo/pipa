import { describe, expect, test } from "bun:test";
import type { InboxItem, MemoryProposalPayload, NowSnapshot } from "@pipa/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryProposalCard, type MemoryProposalConflict } from "../src/components/MemoryProposalCard.tsx";
import {
  computeDecisionCount,
  computeInboxBadgeState,
  INBOX_SOURCE_LABEL,
  MEMORY_LAYER_META,
  parseMemoryProposal,
  summarizeDiffLines,
} from "../src/lib/workflows-view.ts";

function makeMemoryProposalItem(overrides: Partial<InboxItem> = {}): InboxItem {
  const payload: MemoryProposalPayload = {
    kind: "memory_proposal",
    targetUri: "bb://memory/profile/work-style.md",
    layer: "profile",
    operation: "update",
    baseVersionToken: "v1-a1b2c3d4",
    baseRev: 1,
    rationale: "用户多次在审阅批注中强调周报需结论前置并列出风险项。",
    proposedBody: "---\nname: work-style\ndescription: 工作与汇报风格偏好\nlayer: profile\n---\n- 结论前置",
    sourceRefs: ["cm_001", "comment_042"],
    diffLines: [
      { kind: "same", text: "# 工作偏好" },
      { kind: "removed", text: "- 按时间顺序罗列进度" },
      { kind: "added", text: "- 结论前置，优先列出风险与阻塞项" },
    ],
    triggerKind: "idle_schedule",
    adoption: null,
    dismissal: null,
  };

  return {
    id: "mp_01",
    collectorId: null,
    sourceKind: "memory_proposal",
    sourceRef: payload.targetUri,
    dedupeKey: "mem:bb://memory/profile/work-style.md:1234567890abcdef",
    title: "更新用户周报偏好档案",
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
    unknownReceipts: [],
    auditAlerts: [],
    ...partial,
  };
}

describe("PiPa v3.8 P1-1a: 记忆更新提案前端视图与卡片渲染", () => {
  test("INBOX_SOURCE_LABEL / MEMORY_LAYER_META / parseMemoryProposal / summarizeDiffLines 准确投影", () => {
    expect(INBOX_SOURCE_LABEL.memory_proposal).toBe("记忆提案");
    expect(MEMORY_LAYER_META.profile.label).toBe("偏好档案");
    expect(MEMORY_LAYER_META.semantic.label).toBe("领域知识");
    expect(MEMORY_LAYER_META.episodic.label).toBe("阶段复盘");

    const item = makeMemoryProposalItem();
    const parsed = parseMemoryProposal(item);
    expect(parsed?.targetUri).toBe("bb://memory/profile/work-style.md");
    expect(parsed?.layer).toBe("profile");
    expect(summarizeDiffLines(parsed!.diffLines)).toEqual({ added: 1, removed: 1 });

    // 待审记忆提案计入待决数量，驱动红底徽标提醒人审
    const snap = makeSnapshot({ memoryProposals: [item] });
    expect(computeDecisionCount(snap)).toBe(1);
    const badge = computeInboxBadgeState(snap);
    expect(badge.kind).toBe("decision");
    expect(badge.count).toBe(1);
  });

  test("MemoryProposalCard 展示分层徽标、目标 URI、来源引用、Diff 预览与采纳/忽略按钮", () => {
    const item = makeMemoryProposalItem();
    const html = renderToStaticMarkup(
      <MemoryProposalCard item={item} defaultExpanded onAdopt={() => {}} onDismiss={() => {}} />,
    );
    expect(html).toContain("记忆提案");
    expect(html).toContain("偏好档案");
    expect(html).toContain("更新 v1-a1b2c3d4");
    expect(html).toContain("bb://memory/profile/work-style.md");
    expect(html).toContain("cm_001");
    expect(html).toContain("comment_042");
    expect(html).toContain("Diff 预览");
    expect(html).toContain("+1");
    expect(html).toContain("-1");
    expect(html).toContain("结论前置，优先列出风险与阻塞项");
    expect(html).toContain("采纳写入");
    expect(html).toContain("忽略");
  });

  test("MemoryProposalCard 在 OCC 冲突时展示冲突保护提示，在已采纳/已忽略态隐藏操作按钮", () => {
    const item = makeMemoryProposalItem();
    const conflict: MemoryProposalConflict = {
      ok: false,
      conflict: true,
      code: "VERSION_CONFLICT",
      item,
      uri: "bb://memory/profile/work-style.md",
      expectedVersion: "v1-a1b2c3d4",
      currentVersion: "v2-deadbeef",
      latestRev: 2,
      updatedBy: "human",
      latestBodyPreview: "最新内容",
      latestDiffLines: [{ kind: "added", text: "+ 新行" }],
    };

    const conflictHtml = renderToStaticMarkup(
      <MemoryProposalCard item={item} conflict={conflict} onAdopt={() => {}} onDismiss={() => {}} />,
    );
    expect(conflictHtml).toContain("OCC 冲突保护");
    expect(conflictHtml).toContain("v1-a1b2c3d4");
    expect(conflictHtml).toContain("v2-deadbeef");

    const dismissedHtml = renderToStaticMarkup(
      <MemoryProposalCard item={makeMemoryProposalItem({ status: "dismissed" })} />,
    );
    expect(dismissedHtml).toContain("已忽略");
    expect(dismissedHtml).not.toContain("采纳写入");
  });
});
