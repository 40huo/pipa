import { expect, test } from "bun:test";
import type { ChatCompactionSummary, ThreadContextUsage } from "@pipa/protocol";
import { QueryClient } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { CompactionBoundaryDivider } from "../src/pages/chat/ChatMessages.tsx";
import { ContextUsageIndicator } from "../src/pages/chat/ContextUsageIndicator.tsx";
import { COMPACTION_TRIGGER_LABEL, formatContextUsagePercent } from "../src/lib/format.ts";
import { invalidateQueriesForFrame, qk } from "../src/lib/query.ts";

const sampleCompaction: ChatCompactionSummary = {
  id: "cmp_01",
  threadId: "concierge",
  trigger: "manual",
  focus: "聚焦鉴权与 SQLite 迁移",
  summary: "[Segment-Opening Handoff]\n## 当前目标\n- 完成鉴权迁移",
  preTokens: 172_000,
  postTokens: 14_200,
  contextWindow: 200_000,
  compactedMessages: 18,
  keptMessages: 2,
  createdAt: Date.parse("2027-01-02T11:30:00+08:00"),
};

function makeUsage(overrides: Partial<ThreadContextUsage> = {}): ThreadContextUsage {
  return {
    threadId: "concierge",
    modelRef: "anthropic/claude-sonnet-4-6",
    contextTokens: 32_000,
    contextWindow: 200_000,
    ratio: 0.16,
    source: "measured",
    softThresholdRatio: 0.7,
    hardThresholdRatio: 0.85,
    level: "normal",
    activeMessageCount: 6,
    hasCompaction: false,
    compactionCount: 0,
    lastCompaction: null,
    updatedAt: Date.parse("2027-01-02T11:30:00+08:00"),
    ...overrides,
  };
}

test("formatContextUsagePercent 与 COMPACTION_TRIGGER_LABEL 格式化准确", () => {
  expect(formatContextUsagePercent(0)).toBe("0%");
  expect(formatContextUsagePercent(0.164)).toBe("16%");
  expect(formatContextUsagePercent(0.852)).toBe("85%");
  expect(COMPACTION_TRIGGER_LABEL.manual).toBe("手动 /compact");
  expect(COMPACTION_TRIGGER_LABEL.hard_threshold).toBe("硬阈值自动压缩");
  expect(COMPACTION_TRIGGER_LABEL.soft_threshold).toBe("软阈值自动压缩");
});

test("ContextUsageIndicator 按 normal / soft_warn / hard_limit 渲染非打扰式轻提示", () => {
  const normalHtml = renderToStaticMarkup(
    <ContextUsageIndicator usage={makeUsage()} onCompact={() => {}} />,
  );
  expect(normalHtml).toContain("16%");
  expect(normalHtml).not.toContain("建议压缩");

  const softHtml = renderToStaticMarkup(
    <ContextUsageIndicator
      usage={makeUsage({ contextTokens: 148_000, ratio: 0.74, level: "soft_warn" })}
      onCompact={() => {}}
    />,
  );
  expect(softHtml).toContain("74% · 建议压缩");

  const hardHtml = renderToStaticMarkup(
    <ContextUsageIndicator
      usage={makeUsage({ contextTokens: 176_000, ratio: 0.88, level: "hard_limit" })}
      onCompact={() => {}}
    />,
  );
  expect(hardHtml).toContain("88% · 即将压缩");
});

test("CompactionBoundaryDivider 清晰展示「已压缩早期上下文」分隔标记、触发源、Token 缩减与焦点", () => {
  const html = renderToStaticMarkup(
    <CompactionBoundaryDivider
      compaction={sampleCompaction}
      summaryText={sampleCompaction.summary}
      createdAt={sampleCompaction.createdAt}
      onOpenDoc={() => {}}
    />,
  );

  expect(html).toContain("已压缩早期上下文");
  expect(html).toContain("手动 /compact");
  expect(html).toContain("172.0k → 14.2k");
  expect(html).toContain("焦点：聚焦鉴权与 SQLite 迁移");
});

test("invalidateQueriesForFrame 收到 chat.context 帧时直接刷新线程上下文占用缓存", () => {
  const qc = new QueryClient();
  const nextUsage = makeUsage({
    contextTokens: 14_200,
    ratio: 0.071,
    hasCompaction: true,
    compactionCount: 1,
    lastCompaction: sampleCompaction,
  });

  invalidateQueriesForFrame(qc, {
    type: "chat.context",
    contextUsage: nextUsage,
  });

  expect(qc.getQueryData<ThreadContextUsage>(qk.chatContext("concierge"))).toEqual(nextUsage);
});
