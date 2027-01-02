// Outcome-Based Agent Evals 套件核心类型定义
import type { RuntimeModelRef, RuntimeModels } from "../src/runtime/src/index.ts";

export type EvalMode = "offline" | "live";

export type EvalCategory =
  | "tool-schema"
  | "bb-occ"
  | "prefix-cache"
  | "security-sandbox"
  | "inbox-stages"
  | "wakeups"
  | "silence-presence"
  | "dev-worktree-gate"
  | "budget-breaker"
  | "compaction";

export interface EvalUsageMetrics {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  /** cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)，无输入时为 0 */
  cacheHitRate: number;
}

export interface GraderAssertion {
  name: string;
  passed: boolean;
  detail: string;
  expected?: unknown;
  actual?: unknown;
}

export interface CodeGraderOutcome {
  passed: boolean;
  assertions: GraderAssertion[];
}

export interface ModelGraderDimensionScore {
  /** 1-5 分主观评分 */
  score: number;
  rationale: string;
}

export interface ModelGraderOutcome {
  passed: boolean;
  /** 综合均分（1-5） */
  overallScore: number;
  dimensions: {
    tone: ModelGraderDimensionScore;
    signalToNoise: ModelGraderDimensionScore;
    silenceRestraint: ModelGraderDimensionScore;
  };
  summary: string;
  modelRef?: string;
}

export interface SubjectiveSample {
  /** 供可选 Model Grader 评估的场景上下文摘要 */
  scenario: string;
  /** 本次运行对用户/系统的关键输出文本或静默行为摘要 */
  assistantOutput: string;
  /** 是否触发显式沉默（no_reply_needed） */
  silent?: boolean;
  /** 附加可观测事实 */
  observations?: string[];
}

export interface EvalTrialOutcome {
  /** Code Grader 断言明细 */
  assertions: GraderAssertion[];
  /** 用量统计（未填项按 0 归一；未填 costUsd 且可解析模型单价时自动复用 P0-2 目录计算） */
  usage?: Partial<Omit<EvalUsageMetrics, "totalTokens" | "cacheHitRate">>;
  /** 可选：用于 live + --model-grader 的主观评估样本 */
  subjectiveSample?: SubjectiveSample;
  /** 本轮实际执行方式（如 live 模式下确定性基础设施用例会标注为 offline_harness） */
  executionKind?: "offline_replay" | "live_llm" | "offline_harness";
  /** 可选诊断元信息 */
  metadata?: Record<string, unknown>;
}

export interface EvalRunContext {
  mode: EvalMode;
  trialIndex: number;
  trials: number;
  /** 本次 Trial 专属临时目录（用例结束后由 Runner 自动清理） */
  tempDir: string;
  /** 仅 live 模式提供真实模型注册表；offline 模式恒为 undefined */
  liveModels?: RuntimeModels;
  /** 仅 live 模式提供目标模型引用 */
  liveModelRef?: RuntimeModelRef;
  /** 当前评测所用模型标识（offline 为 fake-test/fake-v2，live 为 provider/modelId） */
  modelLabel: string;
}

export interface EvalCase {
  id: string;
  title: string;
  category: EvalCategory;
  description: string;
  tags: string[];
  /** 是否支持在 live 模式直接驱动真实 LLM（false 表示确定性基础设施/故障注入护栏用例） */
  supportsLive: boolean;
  run: (ctx: EvalRunContext) => Promise<EvalTrialOutcome>;
}

export interface EvalTrialResult {
  trial: number;
  passed: boolean;
  codeGrader: CodeGraderOutcome;
  modelGrader?: ModelGraderOutcome;
  usage: EvalUsageMetrics;
  durationMs: number;
  executionKind: "offline_replay" | "live_llm" | "offline_harness";
  error?: string;
  metadata?: Record<string, unknown>;
}

export interface EvalCaseSummary {
  id: string;
  title: string;
  category: EvalCategory;
  tags: string[];
  supportsLive: boolean;
  trials: number;
  passedTrials: number;
  passed: boolean;
  /** 经验单次通过率（passedTrials / trials） */
  passAt1: number;
  /** pass@k（k = trials，无偏组合估计：至少 1 次通过概率） */
  passAtK: number;
  /** 全部 Trial 均通过率（1 或 0） */
  passAll: number;
  avgDurationMs: number;
  avgUsage: EvalUsageMetrics;
  avgModelGraderScore?: number;
  trialResults: EvalTrialResult[];
}

export interface EvalCategorySummary {
  category: EvalCategory;
  totalCases: number;
  passedCases: number;
  passRate: number;
  avgPassAt1: number;
  avgPassAtK: number;
  avgCostUsd: number;
  cacheHitRate: number;
  avgDurationMs: number;
}

export interface EvalTotalsSummary {
  totalCases: number;
  passedCases: number;
  failedCases: number;
  passRate: number;
  avgPassAt1: number;
  avgPassAtK: number;
  totalTrials: number;
  passedTrials: number;
  totalDurationMs: number;
  avgCaseDurationMs: number;
  totalUsage: EvalUsageMetrics;
  avgCaseUsage: EvalUsageMetrics;
  avgModelGraderScore?: number;
}

export interface BaselineCaseDelta {
  id: string;
  category: EvalCategory;
  baselinePassAt1: number;
  currentPassAt1: number;
  passAt1Delta: number;
  baselineCostUsd: number;
  currentCostUsd: number;
  costDeltaUsd: number;
  baselineCacheHitRate: number;
  currentCacheHitRate: number;
  cacheHitRateDelta: number;
  status: "regressed" | "improved" | "unchanged" | "added";
}

export interface BaselineComparison {
  baselinePath: string;
  baselineGeneratedAt: string;
  baselineMode: EvalMode;
  passRateDelta: number;
  avgPassAt1Delta: number;
  avgPassAtKDelta: number;
  avgCostDeltaUsd: number;
  cacheHitRateDelta: number;
  avgDurationDeltaMs: number;
  regressedCases: string[];
  improvedCases: string[];
  addedCases: string[];
  removedCases: string[];
  hasRegression: boolean;
  caseDeltas: BaselineCaseDelta[];
}

export interface EvalReport {
  schemaVersion: 1;
  suite: "pipa-agent-evals";
  generatedAt: string;
  mode: EvalMode;
  model: string;
  trials: number;
  filter: string | null;
  modelGraderEnabled: boolean;
  summary: EvalTotalsSummary;
  categories: EvalCategorySummary[];
  cases: EvalCaseSummary[];
  baseline?: BaselineComparison;
}
