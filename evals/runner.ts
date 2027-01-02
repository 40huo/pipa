// Evals 执行器：用例筛选、多 Trial 采样、临时目录隔离、分层 Grader 与结构化报告格式化
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeModelRef, RuntimeModels } from "../src/runtime/src/index.ts";
import { FAKE_MODEL_REF } from "../src/runtime/src/index.ts";
import { evaluateCodeGrader, type ModelGraderFn } from "./grader.ts";
import {
  compareWithBaseline,
  normalizeEvalUsage,
  roundNum,
  summarizeCaseTrials,
  summarizeCategories,
  summarizeTotals,
} from "./metrics.ts";
import type {
  EvalCase,
  EvalCaseSummary,
  EvalMode,
  EvalReport,
  EvalTrialResult,
} from "./types.ts";

export interface RunEvalsOptions {
  cases: readonly EvalCase[];
  mode?: EvalMode;
  trials?: number;
  filter?: string;
  baselinePath?: string;
  baselineReport?: EvalReport;
  liveModels?: RuntimeModels;
  liveModelRef?: RuntimeModelRef;
  modelLabel?: string;
  /** 仅 live 模式启用主观 Model Grader，offline 模式绝不阻塞 */
  modelGraderEnabled?: boolean;
  modelGrader?: ModelGraderFn;
  onCaseProgress?: (summary: EvalCaseSummary, index: number, total: number) => void;
}

export function filterEvalCases(cases: readonly EvalCase[], filter?: string): EvalCase[] {
  const trimmed = filter?.trim();
  if (!trimmed) return [...cases];

  let regex: RegExp | null = null;
  if (trimmed.startsWith("/") && trimmed.endsWith("/") && trimmed.length > 2) {
    regex = new RegExp(trimmed.slice(1, -1), "i");
  } else {
    try {
      regex = new RegExp(trimmed, "i");
    } catch {
      regex = null;
    }
  }
  const needle = trimmed.toLowerCase();

  return cases.filter((c) => {
    const haystack = [c.id, c.category, c.title, ...c.tags].join(" ");
    if (regex) return regex.test(haystack);
    return haystack.toLowerCase().includes(needle);
  });
}

export async function loadBaselineReport(filePath: string): Promise<EvalReport> {
  const raw = await readFile(filePath, "utf8");
  const parsed = JSON.parse(raw) as Partial<EvalReport>;
  if (
    parsed.suite !== "pipa-agent-evals" ||
    !parsed.summary ||
    !Array.isArray(parsed.cases)
  ) {
    throw new Error(`无效的基线报告文件（缺少 suite/summary/cases）：${filePath}`);
  }
  return parsed as EvalReport;
}

export async function runEvalSuite(options: RunEvalsOptions): Promise<EvalReport> {
  const mode: EvalMode = options.mode ?? "offline";
  const trials = Math.max(1, Math.floor(options.trials ?? 1));
  const selectedCases = filterEvalCases(options.cases, options.filter);

  if (selectedCases.length === 0) {
    throw new Error(
      options.filter
        ? `未匹配到任何评测用例（--filter "${options.filter}"）`
        : "评测用例列表为空",
    );
  }

  const effectiveModelLabel =
    options.modelLabel ??
    (mode === "live" && options.liveModelRef
      ? `${options.liveModelRef.provider}/${options.liveModelRef.modelId}`
      : `${FAKE_MODEL_REF.provider}/${FAKE_MODEL_REF.modelId}`);

  // Model Grader 仅在 live 模式显式开启时生效，永不阻塞离线 CI
  const useModelGrader = mode === "live" && Boolean(options.modelGraderEnabled && options.modelGrader);

  const caseSummaries: EvalCaseSummary[] = [];

  for (let idx = 0; idx < selectedCases.length; idx++) {
    const evalCase = selectedCases[idx]!;
    const trialResults: EvalTrialResult[] = [];

    for (let trial = 1; trial <= trials; trial++) {
      const tempDir = await mkdtemp(join(tmpdir(), `pipa-eval-${evalCase.id.slice(0, 20)}-`));
      const started = performance.now();
      try {
        const outcome = await evalCase.run({
          mode,
          trialIndex: trial,
          trials,
          tempDir,
          liveModels: mode === "live" ? options.liveModels : undefined,
          liveModelRef: mode === "live" ? options.liveModelRef : undefined,
          modelLabel: effectiveModelLabel,
        });
        const durationMs = roundNum(performance.now() - started, 2);
        const codeGrader = evaluateCodeGrader(outcome.assertions);
        const usage = normalizeEvalUsage(
          outcome.usage,
          mode === "live" ? effectiveModelLabel : undefined,
        );

        let modelGraderOutcome = undefined;
        if (useModelGrader && outcome.subjectiveSample && options.modelGrader) {
          modelGraderOutcome = await options.modelGrader({
            caseId: evalCase.id,
            caseTitle: evalCase.title,
            sample: outcome.subjectiveSample,
          });
        }

        const passed =
          codeGrader.passed && (modelGraderOutcome ? modelGraderOutcome.passed : true);

        trialResults.push({
          trial,
          passed,
          codeGrader,
          ...(modelGraderOutcome ? { modelGrader: modelGraderOutcome } : {}),
          usage,
          durationMs,
          executionKind:
            outcome.executionKind ??
            (mode === "live" && evalCase.supportsLive ? "live_llm" : "offline_replay"),
          ...(outcome.metadata ? { metadata: outcome.metadata } : {}),
        });
      } catch (err) {
        const durationMs = roundNum(performance.now() - started, 2);
        const message = err instanceof Error ? err.message : String(err);
        trialResults.push({
          trial,
          passed: false,
          codeGrader: {
            passed: false,
            assertions: [
              {
                name: "unexpected_exception",
                passed: false,
                detail: `执行抛出未捕获异常: ${message}`,
              },
            ],
          },
          usage: normalizeEvalUsage(),
          durationMs,
          executionKind: mode === "live" && evalCase.supportsLive ? "live_llm" : "offline_replay",
          error: message,
        });
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    }

    const summary = summarizeCaseTrials({
      id: evalCase.id,
      title: evalCase.title,
      category: evalCase.category,
      tags: evalCase.tags,
      supportsLive: evalCase.supportsLive,
      trialResults,
    });
    caseSummaries.push(summary);
    options.onCaseProgress?.(summary, idx + 1, selectedCases.length);
  }

  const summary = summarizeTotals(caseSummaries);
  const categories = summarizeCategories(caseSummaries);

  let baselineComparison = undefined;
  if (options.baselineReport) {
    baselineComparison = compareWithBaseline(
      { summary, cases: caseSummaries },
      options.baselineReport,
      options.baselinePath ?? "<in-memory>",
    );
  } else if (options.baselinePath) {
    const base = await loadBaselineReport(options.baselinePath);
    baselineComparison = compareWithBaseline(
      { summary, cases: caseSummaries },
      base,
      options.baselinePath,
    );
  }

  return {
    schemaVersion: 1,
    suite: "pipa-agent-evals",
    generatedAt: new Date().toISOString(),
    mode,
    model: effectiveModelLabel,
    trials,
    filter: options.filter?.trim() || null,
    modelGraderEnabled: useModelGrader,
    summary,
    categories,
    cases: caseSummaries,
    ...(baselineComparison ? { baseline: baselineComparison } : {}),
  };
}

function pct(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

function signedPct(delta: number): string {
  const sign = delta > 0 ? "+" : "";
  return `${sign}${(delta * 100).toFixed(1)}%`;
}

function usd(amount: number): string {
  return `$${amount.toFixed(6)}`;
}

function signedUsd(delta: number): string {
  const sign = delta > 0 ? "+" : "";
  return `${sign}$${delta.toFixed(6)}`;
}

/** 渲染终端可读汇总报告 */
export function formatEvalReportText(report: EvalReport): string {
  const lines: string[] = [];
  lines.push("====================================================================");
  lines.push(`PiPa Agent Evals 回归报告 (${report.mode.toUpperCase()})`);
  lines.push(
    `模型: ${report.model} | Trials: ${report.trials} | Model Grader: ${report.modelGraderEnabled ? "ON" : "OFF"}${report.filter ? ` | Filter: ${report.filter}` : ""}`,
  );
  lines.push("====================================================================");
  lines.push("");

  lines.push("用例明细:");
  for (const c of report.cases) {
    const icon = c.passed ? "PASS" : "FAIL";
    const passInfo =
      c.trials > 1
        ? `pass@1=${pct(c.passAt1)} pass@${c.trials}=${pct(c.passAtK)} (${c.passedTrials}/${c.trials})`
        : `${c.passedTrials}/${c.trials}`;
    const cacheInfo =
      c.avgUsage.cacheReadTokens > 0 || c.avgUsage.cacheWriteTokens > 0
        ? ` cache=${pct(c.avgUsage.cacheHitRate)}`
        : "";
    const mgInfo =
      c.avgModelGraderScore !== undefined ? ` mg=${c.avgModelGraderScore.toFixed(2)}/5` : "";
    lines.push(
      `  [${icon}] ${c.id.padEnd(44)} | ${c.category.padEnd(18)} | ${passInfo} | ${c.avgDurationMs.toFixed(0)}ms | tok=${Math.round(c.avgUsage.totalTokens)}${cacheInfo}${mgInfo}`,
    );
    if (!c.passed) {
      for (const tr of c.trialResults) {
        if (tr.passed) continue;
        const failedAsserts = tr.codeGrader.assertions.filter((a) => !a.passed);
        for (const a of failedAsserts) {
          lines.push(`         ↳ trial #${tr.trial} [${a.name}] ${a.detail}`);
        }
        if (tr.modelGrader && !tr.modelGrader.passed) {
          lines.push(
            `         ↳ trial #${tr.trial} [model-grader] ${tr.modelGrader.overallScore}/5 — ${tr.modelGrader.summary}`,
          );
        }
      }
    }
  }

  lines.push("");
  lines.push("分类统计:");
  for (const cat of report.categories) {
    lines.push(
      `  - ${cat.category.padEnd(18)} ${String(cat.passedCases).padStart(2)}/${String(cat.totalCases).padEnd(2)} (${pct(cat.passRate).padStart(6)}) | pass@1=${pct(cat.avgPassAt1)} | avgCost=${usd(cat.avgCostUsd)} | cacheHit=${pct(cat.cacheHitRate)} | avg=${cat.avgDurationMs.toFixed(0)}ms`,
    );
  }

  lines.push("");
  const s = report.summary;
  lines.push("总体汇总:");
  lines.push(
    report.trials > 1
      ? `  通过用例: ${s.passedCases}/${s.totalCases} (${pct(s.passRate)}) | pass@1=${pct(s.avgPassAt1)} | pass@${report.trials}=${pct(s.avgPassAtK)}`
      : `  通过用例: ${s.passedCases}/${s.totalCases} (${pct(s.passRate)}) | pass@1=${pct(s.avgPassAt1)}`,
  );
  lines.push(
    `  Token 统计: total=${s.totalUsage.totalTokens} (in=${s.totalUsage.inputTokens}, out=${s.totalUsage.outputTokens}, cacheRead=${s.totalUsage.cacheReadTokens}, cacheWrite=${s.totalUsage.cacheWriteTokens})`,
  );
  lines.push(
    `  成本与缓存: totalCost=${usd(s.totalUsage.costUsd)} | avgCaseCost=${usd(s.avgCaseUsage.costUsd)} | cacheHitRate=${pct(s.totalUsage.cacheHitRate)}`,
  );
  lines.push(
    `  耗时统计: total=${s.totalDurationMs.toFixed(0)}ms | avgCase=${s.avgCaseDurationMs.toFixed(0)}ms${s.avgModelGraderScore !== undefined ? ` | avgModelGrader=${s.avgModelGraderScore.toFixed(2)}/5` : ""}`,
  );

  if (report.baseline) {
    const b = report.baseline;
    lines.push("");
    lines.push(`基线对比 (${b.baselinePath} · ${b.baselineGeneratedAt}):`);
    lines.push(
      `  passRate: ${signedPct(b.passRateDelta)} | pass@1: ${signedPct(b.avgPassAt1Delta)} | avgCost: ${signedUsd(b.avgCostDeltaUsd)} | cacheHit: ${signedPct(b.cacheHitRateDelta)} | avgDuration: ${b.avgDurationDeltaMs >= 0 ? "+" : ""}${b.avgDurationDeltaMs.toFixed(1)}ms`,
    );
    lines.push(
      `  回归用例 (${b.regressedCases.length}): ${b.regressedCases.length > 0 ? b.regressedCases.join(", ") : "无"}`,
    );
    lines.push(
      `  修复用例 (${b.improvedCases.length}): ${b.improvedCases.length > 0 ? b.improvedCases.join(", ") : "无"}`,
    );
    if (b.addedCases.length > 0) {
      lines.push(`  新增用例 (${b.addedCases.length}): ${b.addedCases.join(", ")}`);
    }
    if (b.removedCases.length > 0) {
      lines.push(`  移除用例 (${b.removedCases.length}): ${b.removedCases.join(", ")}`);
    }
    lines.push(`  基线判定: ${b.hasRegression ? "REGRESSION DETECTED" : "OK (无回归)"}`);
  }

  lines.push("====================================================================");
  return lines.join("\n");
}
