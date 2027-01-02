// 评测指标聚合（pass@1 / pass@k、复用 P0-2 模型费用目录核算、复用 P0-1 缓存命中率）与 Baseline 回归对比
import { calculateModelUsageCost, resolveModelMetadata } from "../src/core/src/index.ts";
import type {
  BaselineCaseDelta,
  BaselineComparison,
  EvalCaseSummary,
  EvalCategory,
  EvalCategorySummary,
  EvalReport,
  EvalTotalsSummary,
  EvalTrialResult,
  EvalUsageMetrics,
} from "./types.ts";

function safeNonNeg(n: number | undefined): number {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
}

export function roundNum(value: number, digits = 6): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** 计算 Prompt Cache 命中率：cacheRead / (input + cacheRead + cacheWrite) */
export function computeCacheHitRate(input: {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}): number {
  const cacheRead = safeNonNeg(input.cacheReadTokens);
  const denom = safeNonNeg(input.inputTokens) + cacheRead + safeNonNeg(input.cacheWriteTokens);
  if (denom <= 0) return 0;
  return roundNum(cacheRead / denom, 6);
}

/**
 * 归一单次 Trial 用量：
 * 若未显式传入 costUsd，且给定模型在 P0-2 内置目录（resolveModelMetadata）存在非零单价，则自动按同一口径精确核算费用。
 */
export function normalizeEvalUsage(
  raw?: Partial<Omit<EvalUsageMetrics, "totalTokens" | "cacheHitRate">>,
  modelId?: string,
): EvalUsageMetrics {
  const inputTokens = Math.round(safeNonNeg(raw?.inputTokens));
  const outputTokens = Math.round(safeNonNeg(raw?.outputTokens));
  const cacheReadTokens = Math.round(safeNonNeg(raw?.cacheReadTokens));
  const cacheWriteTokens = Math.round(safeNonNeg(raw?.cacheWriteTokens));
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;

  let costUsd = safeNonNeg(raw?.costUsd);
  if (costUsd === 0 && modelId && totalTokens > 0) {
    const cleanModelId = modelId.includes("/") ? modelId.slice(modelId.indexOf("/") + 1) : modelId;
    const meta = resolveModelMetadata(cleanModelId);
    const computed = calculateModelUsageCost(meta.cost, {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
    });
    costUsd = computed.total;
  }

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    costUsd: roundNum(costUsd, 8),
    cacheHitRate: computeCacheHitRate({ inputTokens, cacheReadTokens, cacheWriteTokens }),
  };
}

export function sumUsage(items: readonly EvalUsageMetrics[]): EvalUsageMetrics {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let costUsd = 0;
  for (const u of items) {
    inputTokens += safeNonNeg(u.inputTokens);
    outputTokens += safeNonNeg(u.outputTokens);
    cacheReadTokens += safeNonNeg(u.cacheReadTokens);
    cacheWriteTokens += safeNonNeg(u.cacheWriteTokens);
    costUsd += safeNonNeg(u.costUsd);
  }
  return {
    inputTokens: Math.round(inputTokens),
    outputTokens: Math.round(outputTokens),
    cacheReadTokens: Math.round(cacheReadTokens),
    cacheWriteTokens: Math.round(cacheWriteTokens),
    totalTokens: Math.round(inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens),
    costUsd: roundNum(costUsd, 8),
    cacheHitRate: computeCacheHitRate({ inputTokens, cacheReadTokens, cacheWriteTokens }),
  };
}

export function averageUsage(items: readonly EvalUsageMetrics[]): EvalUsageMetrics {
  if (items.length === 0) return normalizeEvalUsage();
  const total = sumUsage(items);
  const n = items.length;
  const inputTokens = total.inputTokens / n;
  const outputTokens = total.outputTokens / n;
  const cacheReadTokens = total.cacheReadTokens / n;
  const cacheWriteTokens = total.cacheWriteTokens / n;
  return {
    inputTokens: roundNum(inputTokens, 2),
    outputTokens: roundNum(outputTokens, 2),
    cacheReadTokens: roundNum(cacheReadTokens, 2),
    cacheWriteTokens: roundNum(cacheWriteTokens, 2),
    totalTokens: roundNum(total.totalTokens / n, 2),
    costUsd: roundNum(total.costUsd / n, 8),
    cacheHitRate: computeCacheHitRate({
      inputTokens: total.inputTokens,
      cacheReadTokens: total.cacheReadTokens,
      cacheWriteTokens: total.cacheWriteTokens,
    }),
  };
}

/**
 * 标准无偏 pass@k 估计器（Chen et al., Codex）：
 * pass@k = 1 - C(n - c, k) / C(n, k)
 * 当 n - c < k 时必有至少一次通过，返回 1。
 */
export function computePassAtK(n: number, c: number, k: number): number {
  if (n <= 0 || k <= 0 || c <= 0) return 0;
  const clampedC = Math.min(c, n);
  const clampedK = Math.min(k, n);
  if (n - clampedC < clampedK) return 1;
  let failProb = 1;
  for (let i = 0; i < clampedK; i++) {
    failProb *= (n - clampedC - i) / (n - i);
  }
  return roundNum(1 - failProb, 6);
}

export function summarizeCaseTrials(input: {
  id: string;
  title: string;
  category: EvalCategory;
  tags: string[];
  supportsLive: boolean;
  trialResults: EvalTrialResult[];
}): EvalCaseSummary {
  const trials = input.trialResults.length;
  const passedTrials = input.trialResults.filter((t) => t.passed).length;
  const passAt1 = computePassAtK(trials, passedTrials, 1);
  const passAtK = computePassAtK(trials, passedTrials, trials);
  const passAll = trials > 0 && passedTrials === trials ? 1 : 0;
  const avgDurationMs =
    trials > 0
      ? roundNum(
          input.trialResults.reduce((acc, t) => acc + safeNonNeg(t.durationMs), 0) / trials,
          2,
        )
      : 0;
  const avgUsage = averageUsage(input.trialResults.map((t) => t.usage));

  const graderScores = input.trialResults
    .map((t) => t.modelGrader?.overallScore)
    .filter((s): s is number => typeof s === "number" && Number.isFinite(s));
  const avgModelGraderScore =
    graderScores.length > 0
      ? roundNum(graderScores.reduce((a, b) => a + b, 0) / graderScores.length, 3)
      : undefined;

  return {
    id: input.id,
    title: input.title,
    category: input.category,
    tags: [...input.tags],
    supportsLive: input.supportsLive,
    trials,
    passedTrials,
    passed: passedTrials === trials && trials > 0,
    passAt1,
    passAtK,
    passAll,
    avgDurationMs,
    avgUsage,
    ...(avgModelGraderScore !== undefined ? { avgModelGraderScore } : {}),
    trialResults: input.trialResults,
  };
}

export function summarizeCategories(cases: readonly EvalCaseSummary[]): EvalCategorySummary[] {
  const groups = new Map<EvalCategory, EvalCaseSummary[]>();
  for (const c of cases) {
    const arr = groups.get(c.category);
    if (arr) arr.push(c);
    else groups.set(c.category, [c]);
  }
  const out: EvalCategorySummary[] = [];
  for (const [category, items] of groups) {
    const totalCases = items.length;
    const passedCases = items.filter((i) => i.passed).length;
    const totalUsage = sumUsage(items.map((i) => i.avgUsage));
    out.push({
      category,
      totalCases,
      passedCases,
      passRate: totalCases > 0 ? roundNum(passedCases / totalCases, 6) : 0,
      avgPassAt1:
        totalCases > 0
          ? roundNum(items.reduce((a, i) => a + i.passAt1, 0) / totalCases, 6)
          : 0,
      avgPassAtK:
        totalCases > 0
          ? roundNum(items.reduce((a, i) => a + i.passAtK, 0) / totalCases, 6)
          : 0,
      avgCostUsd: totalCases > 0 ? roundNum(totalUsage.costUsd / totalCases, 8) : 0,
      cacheHitRate: totalUsage.cacheHitRate,
      avgDurationMs:
        totalCases > 0
          ? roundNum(items.reduce((a, i) => a + i.avgDurationMs, 0) / totalCases, 2)
          : 0,
    });
  }
  return out;
}

export function summarizeTotals(cases: readonly EvalCaseSummary[]): EvalTotalsSummary {
  const totalCases = cases.length;
  const passedCases = cases.filter((c) => c.passed).length;
  const failedCases = totalCases - passedCases;
  const totalTrials = cases.reduce((a, c) => a + c.trials, 0);
  const passedTrials = cases.reduce((a, c) => a + c.passedTrials, 0);
  const allTrialUsages = cases.flatMap((c) => c.trialResults.map((t) => t.usage));
  const totalUsage = sumUsage(allTrialUsages);
  const avgCaseUsage = averageUsage(cases.map((c) => c.avgUsage));
  const totalDurationMs = roundNum(
    cases.reduce(
      (a, c) => a + c.trialResults.reduce((ta, t) => ta + safeNonNeg(t.durationMs), 0),
      0,
    ),
    2,
  );
  const avgCaseDurationMs =
    totalCases > 0
      ? roundNum(cases.reduce((a, c) => a + c.avgDurationMs, 0) / totalCases, 2)
      : 0;

  const graderScores = cases
    .map((c) => c.avgModelGraderScore)
    .filter((s): s is number => typeof s === "number" && Number.isFinite(s));
  const avgModelGraderScore =
    graderScores.length > 0
      ? roundNum(graderScores.reduce((a, b) => a + b, 0) / graderScores.length, 3)
      : undefined;

  return {
    totalCases,
    passedCases,
    failedCases,
    passRate: totalCases > 0 ? roundNum(passedCases / totalCases, 6) : 0,
    avgPassAt1:
      totalCases > 0
        ? roundNum(cases.reduce((a, c) => a + c.passAt1, 0) / totalCases, 6)
        : 0,
    avgPassAtK:
      totalCases > 0
        ? roundNum(cases.reduce((a, c) => a + c.passAtK, 0) / totalCases, 6)
        : 0,
    totalTrials,
    passedTrials,
    totalDurationMs,
    avgCaseDurationMs,
    totalUsage,
    avgCaseUsage,
    ...(avgModelGraderScore !== undefined ? { avgModelGraderScore } : {}),
  };
}

/** 将本次报告与历史基准 JSON 对比，输出结构化回归差异 */
export function compareWithBaseline(
  current: Pick<EvalReport, "summary" | "cases">,
  baseline: EvalReport,
  baselinePath: string,
): BaselineComparison {
  const baseById = new Map(baseline.cases.map((c) => [c.id, c]));
  const currById = new Map(current.cases.map((c) => [c.id, c]));

  const caseDeltas: BaselineCaseDelta[] = [];
  const regressedCases: string[] = [];
  const improvedCases: string[] = [];
  const addedCases: string[] = [];
  const removedCases: string[] = [];

  for (const curr of current.cases) {
    const prev = baseById.get(curr.id);
    if (!prev) {
      addedCases.push(curr.id);
      caseDeltas.push({
        id: curr.id,
        category: curr.category,
        baselinePassAt1: 0,
        currentPassAt1: curr.passAt1,
        passAt1Delta: curr.passAt1,
        baselineCostUsd: 0,
        currentCostUsd: curr.avgUsage.costUsd,
        costDeltaUsd: curr.avgUsage.costUsd,
        baselineCacheHitRate: 0,
        currentCacheHitRate: curr.avgUsage.cacheHitRate,
        cacheHitRateDelta: curr.avgUsage.cacheHitRate,
        status: "added",
      });
      continue;
    }

    const passAt1Delta = roundNum(curr.passAt1 - prev.passAt1, 6);
    const costDeltaUsd = roundNum(curr.avgUsage.costUsd - prev.avgUsage.costUsd, 8);
    const cacheHitRateDelta = roundNum(
      curr.avgUsage.cacheHitRate - prev.avgUsage.cacheHitRate,
      6,
    );

    let status: BaselineCaseDelta["status"] = "unchanged";
    if (passAt1Delta < -1e-6 || (prev.passed && !curr.passed)) {
      status = "regressed";
      regressedCases.push(curr.id);
    } else if (passAt1Delta > 1e-6 || (!prev.passed && curr.passed)) {
      status = "improved";
      improvedCases.push(curr.id);
    }

    caseDeltas.push({
      id: curr.id,
      category: curr.category,
      baselinePassAt1: prev.passAt1,
      currentPassAt1: curr.passAt1,
      passAt1Delta,
      baselineCostUsd: prev.avgUsage.costUsd,
      currentCostUsd: curr.avgUsage.costUsd,
      costDeltaUsd,
      baselineCacheHitRate: prev.avgUsage.cacheHitRate,
      currentCacheHitRate: curr.avgUsage.cacheHitRate,
      cacheHitRateDelta,
      status,
    });
  }

  for (const prev of baseline.cases) {
    if (!currById.has(prev.id)) {
      removedCases.push(prev.id);
    }
  }

  const passRateDelta = roundNum(current.summary.passRate - baseline.summary.passRate, 6);
  const avgPassAt1Delta = roundNum(current.summary.avgPassAt1 - baseline.summary.avgPassAt1, 6);
  const avgPassAtKDelta = roundNum(current.summary.avgPassAtK - baseline.summary.avgPassAtK, 6);
  const avgCostDeltaUsd = roundNum(
    current.summary.avgCaseUsage.costUsd - baseline.summary.avgCaseUsage.costUsd,
    8,
  );
  const cacheHitRateDelta = roundNum(
    current.summary.totalUsage.cacheHitRate - baseline.summary.totalUsage.cacheHitRate,
    6,
  );
  const avgDurationDeltaMs = roundNum(
    current.summary.avgCaseDurationMs - baseline.summary.avgCaseDurationMs,
    2,
  );

  return {
    baselinePath,
    baselineGeneratedAt: baseline.generatedAt,
    baselineMode: baseline.mode,
    passRateDelta,
    avgPassAt1Delta,
    avgPassAtKDelta,
    avgCostDeltaUsd,
    cacheHitRateDelta,
    avgDurationDeltaMs,
    regressedCases,
    improvedCases,
    addedCases,
    removedCases,
    hasRegression: regressedCases.length > 0 || passRateDelta < -1e-6,
    caseDeltas,
  };
}
