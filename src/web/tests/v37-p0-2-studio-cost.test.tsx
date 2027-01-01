import { expect, test } from "bun:test";
import type { UsageAnalyticsSnapshot } from "@pipa/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { BudgetUsagePanel, selectBreakdownRows } from "../src/components/studio/BudgetUsagePanel.tsx";
import { formatContextWindow, formatUsd } from "../src/lib/format.ts";

const sampleSummary: UsageAnalyticsSnapshot = {
  generatedAt: Date.parse("2027-01-02T12:00:00+08:00"),
  timezone: "Asia/Shanghai",
  days: 30,
  budget: {
    config: {
      enabled: true,
      dailyLimitUsd: 2,
      monthlyLimitUsd: 20,
      softWarnRatio: 0.8,
      timezone: "Asia/Shanghai",
      allowManualWhenExceeded: true,
      allowCriticalAlertsWhenExceeded: true,
      updatedAt: 1000,
    },
    level: "soft_warn",
    hardCircuitOpen: false,
    daily: {
      periodKey: "2027-01-02",
      periodStart: 0,
      periodEnd: 1,
      spentUsd: 1.72,
      limitUsd: 2,
      ratio: 0.86,
      level: "soft_warn",
    },
    monthly: {
      periodKey: "2027-01",
      periodStart: 0,
      periodEnd: 1,
      spentUsd: 4.5,
      limitUsd: 20,
      ratio: 0.225,
      level: "ok",
    },
    warningMessage: "今日费用已达预算 86%（$1.720 / $2.000）",
  },
  today: {
    runCount: 4,
    inputTokens: 120_000,
    outputTokens: 30_000,
    cacheReadTokens: 480_000,
    cacheWriteTokens: 40_000,
    totalTokens: 670_000,
    cacheHitRate: 0.75,
    costUsd: 1.72,
  },
  thisMonth: {
    runCount: 15,
    inputTokens: 300_000,
    outputTokens: 80_000,
    cacheReadTokens: 1_200_000,
    cacheWriteTokens: 100_000,
    totalTokens: 1_680_000,
    cacheHitRate: 0.75,
    costUsd: 4.5,
  },
  rangeTotal: {
    runCount: 15,
    inputTokens: 300_000,
    outputTokens: 80_000,
    cacheReadTokens: 1_200_000,
    cacheWriteTokens: 100_000,
    totalTokens: 1_680_000,
    cacheHitRate: 0.75,
    costUsd: 4.5,
  },
  byDay: [
    {
      key: "2027-01-02",
      label: "2027-01-02",
      runCount: 4,
      inputTokens: 120_000,
      outputTokens: 30_000,
      cacheReadTokens: 480_000,
      cacheWriteTokens: 40_000,
      totalTokens: 670_000,
      cacheHitRate: 0.75,
      costUsd: 1.72,
    },
  ],
  byMonth: [
    {
      key: "2027-01",
      label: "2027-01",
      runCount: 15,
      inputTokens: 300_000,
      outputTokens: 80_000,
      cacheReadTokens: 1_200_000,
      cacheWriteTokens: 100_000,
      totalTokens: 1_680_000,
      cacheHitRate: 0.75,
      costUsd: 4.5,
    },
  ],
  byProject: [
    {
      key: "p-alpha",
      label: "Alpha 研发",
      subtitle: "alpha",
      runCount: 10,
      inputTokens: 200_000,
      outputTokens: 50_000,
      cacheReadTokens: 900_000,
      cacheWriteTokens: 60_000,
      totalTokens: 1_210_000,
      cacheHitRate: 0.78,
      costUsd: 3.1,
    },
  ],
  byRole: [
    {
      key: "concierge",
      label: "总管家",
      subtitle: "concierge",
      runCount: 5,
      inputTokens: 100_000,
      outputTokens: 30_000,
      cacheReadTokens: 300_000,
      cacheWriteTokens: 40_000,
      totalTokens: 470_000,
      cacheHitRate: 0.68,
      costUsd: 1.4,
    },
  ],
};

test("formatUsd 与 formatContextWindow 按精度格式化费用和上下文窗口", () => {
  expect(formatUsd(0)).toBe("$0.00");
  expect(formatUsd(0.0025)).toBe("$0.0025");
  expect(formatUsd(1.72)).toBe("$1.720");
  expect(formatUsd(12.345)).toBe("$12.35");

  expect(formatContextWindow(200_000)).toBe("200k");
  expect(formatContextWindow(1_048_576)).toBe("1.0M");
  expect(formatContextWindow(1_000_000)).toBe("1M");
  expect(formatContextWindow(0)).toBe("-");
});

test("selectBreakdownRows 正确映射日/月/项目/角色四维聚合行", () => {
  expect(selectBreakdownRows(sampleSummary, "day")[0]?.key).toBe("2027-01-02");
  expect(selectBreakdownRows(sampleSummary, "month")[0]?.key).toBe("2027-01");
  expect(selectBreakdownRows(sampleSummary, "project")[0]?.label).toBe("Alpha 研发");
  expect(selectBreakdownRows(sampleSummary, "role")[0]?.label).toBe("总管家");
  expect(selectBreakdownRows(undefined, "day")).toEqual([]);
});

test("BudgetUsagePanel 渲染今日/本月费用、软告警横幅、Prompt Cache 命中率与明细表", () => {
  const qc = new QueryClient();
  const html = renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <BudgetUsagePanel
        summary={sampleSummary}
        isLoading={false}
        days={30}
        onDaysChange={() => {}}
        onNotice={() => {}}
      />
    </QueryClientProvider>,
  );

  expect(html).toContain("费用账本、预算护栏与缓存命中率");
  expect(html).toContain("已触发软告警");
  expect(html).toContain("今日费用已达预算 86%");
  expect(html).toContain("$1.720");
  expect(html).toContain("$4.500");
  expect(html).toContain("75%");
  expect(html).toContain("2027-01-02");
  expect(html).toContain("按日");
  expect(html).toContain("按月");
  expect(html).toContain("按项目");
  expect(html).toContain("按角色");
});
