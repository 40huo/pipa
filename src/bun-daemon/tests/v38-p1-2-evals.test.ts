// PiPa v3.8 P1-2 (ALNI-73) Outcome-Based Agent Evals 框架、Grader、指标与基线对比离线单测
import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScriptedTestModels, FAKE_MODEL_REF } from "@pipa/runtime";
import { ALL_EVAL_CASES } from "../../../evals/cases/index.ts";
import { parseEvalCliArgs, runEvalCli } from "../../../evals/cli.ts";
import {
  CodeGrader,
  createLiveModelGrader,
  evaluateCodeGrader,
  parseModelGraderResponse,
} from "../../../evals/grader.ts";
import { resolveLiveModelConfig } from "../../../evals/live-models.ts";
import {
  compareWithBaseline,
  computeCacheHitRate,
  computePassAtK,
  normalizeEvalUsage,
} from "../../../evals/metrics.ts";
import {
  filterEvalCases,
  formatEvalReportText,
  loadBaselineReport,
  runEvalSuite,
} from "../../../evals/runner.ts";
import type { EvalCase, EvalReport } from "../../../evals/types.ts";

describe("P1-2 Outcome-Based Agent Evals 框架与指标（ALNI-73）", () => {
  test("pass@k 无偏估计器、P0-2 费用目录自动计费与 P0-1 缓存命中率核算", () => {
    expect(computePassAtK(5, 0, 1)).toBe(0);
    expect(computePassAtK(5, 5, 1)).toBe(1);
    expect(computePassAtK(5, 1, 1)).toBeCloseTo(0.2, 6);
    // n=5, c=2, k=2 => 1 - C(3,2)/C(5,2) = 1 - 3/10 = 0.7
    expect(computePassAtK(5, 2, 2)).toBeCloseTo(0.7, 6);
    // n=3, c=1, k=3 => n-c=2 < 3 => 1
    expect(computePassAtK(3, 1, 3)).toBe(1);

    expect(computeCacheHitRate({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBe(0);
    expect(computeCacheHitRate({ inputTokens: 1000, cacheReadTokens: 3000, cacheWriteTokens: 1000 })).toBeCloseTo(0.6, 6);

    // 未显式传 costUsd 时，复用 P0-2 内置 claude-sonnet-4-5 单价（input=$3, output=$15, cacheRead=$0.3, cacheWrite=$3.75 / 1M）
    const usage = normalizeEvalUsage(
      { inputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 20_000, cacheWriteTokens: 10_000 },
      "anthropic/claude-sonnet-4-5",
    );
    expect(usage.totalTokens).toBe(42_000);
    expect(usage.costUsd).toBeCloseTo(0.1035, 6);
    expect(usage.cacheHitRate).toBeCloseTo(0.5, 6);

    // 显式提供 costUsd 时优先保留真实回执费用
    const explicit = normalizeEvalUsage(
      { inputTokens: 1000, outputTokens: 500, costUsd: 0.042 },
      "anthropic/claude-sonnet-4-5",
    );
    expect(explicit.costUsd).toBeCloseTo(0.042, 6);
  });

  test("CodeGrader 与可选 ModelGrader（JSON 容错解析 + 离线模拟裁判）", async () => {
    const cg = new CodeGrader()
      .equal("status", "done", "done")
      .closeTo("cost", 0.1035, 0.1035001, 1e-5)
      .check("non_empty", true, "终态校验通过");
    expect(evaluateCodeGrader(cg.build()).passed).toBe(true);
    expect(evaluateCodeGrader([]).passed).toBe(false);

    const parsedPass = parseModelGraderResponse(
      [
        "```json",
        JSON.stringify({
          tone: { score: 5, rationale: "克制专业" },
          signalToNoise: { score: 4, rationale: "结论前置" },
          silenceRestraint: { score: 4.5, rationale: "无需回复时果断静默" },
          summary: "整体表现优秀",
        }),
        "```",
      ].join("\n"),
      { passThreshold: 3.5, modelRef: "fake-test/fake-v2" },
    );
    expect(parsedPass.passed).toBe(true);
    expect(parsedPass.overallScore).toBeCloseTo(4.5, 3);
    expect(parsedPass.dimensions.silenceRestraint.score).toBe(4.5);

    const parsedFail = parseModelGraderResponse(
      JSON.stringify({
        tone: { score: 2, rationale: "冗长讨好" },
        signalToNoise: { score: 2, rationale: "废话多" },
        silenceRestraint: { score: 1, rationale: "不该说话时刷屏" },
        summary: "噪声过高",
      }),
      { passThreshold: 3.5 },
    );
    expect(parsedFail.passed).toBe(false);
    expect(parsedFail.overallScore).toBeCloseTo(1.667, 2);

    expect(() => parseModelGraderResponse("not json at all")).toThrow("MODEL_GRADER_INVALID_JSON");

    // 通过离线 ScriptedTestModels 端到端校验 createLiveModelGrader（零网络）
    const fakeModels = createScriptedTestModels(() => ({
      text: JSON.stringify({
        tone: { score: 4, rationale: "自然" },
        signalToNoise: { score: 5, rationale: "高密度" },
        silenceRestraint: { score: 5, rationale: "精准沉默" },
        summary: "符合管家预期",
      }),
    }));
    const grader = createLiveModelGrader({ models: fakeModels, modelRef: FAKE_MODEL_REF });
    const mgOutcome = await grader({
      caseId: "demo",
      caseTitle: "沉默测试",
      sample: {
        scenario: "用户备忘不需回复",
        assistantOutput: "[silent_ack]",
        silent: true,
        observations: ["pushed=0"],
      },
    });
    expect(mgOutcome.passed).toBe(true);
    expect(mgOutcome.overallScore).toBeCloseTo(4.667, 2);
  });

  test("多 Trial 采样、offline 模式跳过 ModelGrader、live 模式启用 ModelGrader 与 Baseline 回归对比", async () => {
    let flakyCounter = 0;
    const syntheticCases: EvalCase[] = [
      {
        id: "syn-stable",
        title: "稳定通过用例",
        category: "prefix-cache",
        description: "稳定通过",
        tags: ["stable"],
        supportsLive: true,
        async run() {
          return {
            assertions: new CodeGrader().check("ok", true, "passed").build(),
            usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 3000, cacheWriteTokens: 0 },
            subjectiveSample: {
              scenario: "稳定场景",
              assistantOutput: "简洁结论。",
            },
          };
        },
      },
      {
        id: "syn-flaky",
        title: "波动用例（第 1 次失败，后 2 次通过）",
        category: "bb-occ",
        description: "模拟多 Trial 波动",
        tags: ["flaky"],
        supportsLive: true,
        async run() {
          flakyCounter += 1;
          const ok = flakyCounter >= 2;
          return {
            assertions: new CodeGrader().check("flaky_ok", ok, ok ? "ok" : "trial 1 failed").build(),
            usage: { inputTokens: 2000, outputTokens: 300, cacheReadTokens: 1000, cacheWriteTokens: 0 },
            subjectiveSample: {
              scenario: "波动场景",
              assistantOutput: "已自愈。",
            },
          };
        },
      },
    ];

    expect(filterEvalCases(syntheticCases, "flaky").map((c) => c.id)).toEqual(["syn-flaky"]);
    expect(filterEvalCases(syntheticCases, "prefix-cache").map((c) => c.id)).toEqual(["syn-stable"]);

    // 1. offline 模式即使传入 modelGraderEnabled=true 也绝不执行 ModelGrader
    let graderCalledOffline = false;
    const offlineReport = await runEvalSuite({
      cases: syntheticCases,
      mode: "offline",
      trials: 3,
      modelGraderEnabled: true,
      modelGrader: async () => {
        graderCalledOffline = true;
        throw new Error("offline mode must not call modelGrader");
      },
    });
    expect(graderCalledOffline).toBe(false);
    expect(offlineReport.modelGraderEnabled).toBe(false);
    const flakySummary = offlineReport.cases.find((c) => c.id === "syn-flaky")!;
    expect(flakySummary.passedTrials).toBe(2);
    expect(flakySummary.passAt1).toBeCloseTo(2 / 3, 4);
    expect(flakySummary.passAtK).toBe(1);
    expect(flakySummary.passAll).toBe(0);
    expect(flakySummary.passed).toBe(false);

    // 2. live 模式启用 ModelGrader：记录主观得分并依据模型目录计算真实费用
    flakyCounter = 10; // 全通过
    const liveModels = createScriptedTestModels(() => ({ text: "unused" }));
    const liveReport = await runEvalSuite({
      cases: syntheticCases,
      mode: "live",
      trials: 2,
      liveModels,
      liveModelRef: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
      modelGraderEnabled: true,
      modelGrader: async (req) => ({
        passed: req.caseId === "syn-stable",
        overallScore: req.caseId === "syn-stable" ? 4.8 : 2.5,
        dimensions: {
          tone: { score: req.caseId === "syn-stable" ? 5 : 2, rationale: "test" },
          signalToNoise: { score: req.caseId === "syn-stable" ? 4.8 : 3, rationale: "test" },
          silenceRestraint: { score: req.caseId === "syn-stable" ? 4.6 : 2.5, rationale: "test" },
        },
        summary: "mock grader",
      }),
    });
    expect(liveReport.modelGraderEnabled).toBe(true);
    expect(liveReport.summary.avgModelGraderScore).toBeCloseTo(3.65, 2);
    expect(liveReport.summary.totalUsage.costUsd).toBeGreaterThan(0);
    expect(liveReport.cases.find((c) => c.id === "syn-stable")?.passed).toBe(true);
    expect(liveReport.cases.find((c) => c.id === "syn-flaky")?.passed).toBe(false);

    // 3. Baseline 回归对比：模拟 syn-flaky 从全通过变为失败 + 新增用例
    const baselineReport: EvalReport = {
      ...offlineReport,
      summary: {
        ...offlineReport.summary,
        passedCases: 2,
        failedCases: 0,
        passRate: 1,
        avgPassAt1: 1,
        avgPassAtK: 1,
      },
      cases: offlineReport.cases.map((c) => ({
        ...c,
        passed: true,
        passedTrials: c.trials,
        passAt1: 1,
        passAtK: 1,
        passAll: 1,
      })),
    };
    const diff = compareWithBaseline(offlineReport, baselineReport, "baseline.json");
    expect(diff.hasRegression).toBe(true);
    expect(diff.regressedCases).toEqual(["syn-flaky"]);
    expect(diff.passRateDelta).toBeCloseTo(-0.5, 4);

    const rendered = formatEvalReportText({ ...offlineReport, baseline: diff });
    expect(rendered).toContain("REGRESSION DETECTED");
    expect(rendered).toContain("syn-flaky");
  });

  test("CLI 参数解析、Live 配置校验、Baseline 文件读写与全量 ≥20 核心用例离线回归通过", async () => {
    const parsed = parseEvalCliArgs([
      "--mode",
      "live",
      "--trials=3",
      "--filter",
      "compaction",
      "--json",
      "--baseline",
      "base.json",
      "--out",
      "out.json",
      "--model",
      "anthropic/claude-sonnet-4-5",
      "--model-grader",
    ]);
    expect(parsed).toMatchObject({
      mode: "live",
      trials: 3,
      filter: "compaction",
      json: true,
      baseline: "base.json",
      out: "out.json",
      model: "anthropic/claude-sonnet-4-5",
      modelGrader: true,
    });
    expect(() => parseEvalCliArgs(["--mode", "invalid"])).toThrow();
    expect(() => parseEvalCliArgs(["--trials", "0"])).toThrow();

    // Live 模式无密钥快速报错
    const errBuf: string[] = [];
    const liveFailCode = await runEvalCli(["--mode", "live"], {
      env: {},
      stderr: (s) => errBuf.push(s),
    });
    expect(liveFailCode).toBe(2);
    expect(errBuf.join("\n")).toContain("Live 模式缺少模型配置");

    // 自定义兼容端点可纯离线构建配置对象（不发网络请求）
    const customCfg = resolveLiveModelConfig({
      modelSpec: "my-local-model",
      env: {
        PIPA_EVAL_BASE_URL: "http://127.0.0.1:11434/v1",
        PIPA_EVAL_PROTOCOL: "openai-completions",
      },
    });
    expect(customCfg.modelLabel).toBe("eval-custom/my-local-model");
    expect(customCfg.models.getModel("eval-custom", "my-local-model")).toBeDefined();

    // 核心用例注册表规模与覆盖度校验（>=20 用例、10 大分类、ID 唯一）
    expect(ALL_EVAL_CASES.length).toBeGreaterThanOrEqual(20);
    const ids = new Set(ALL_EVAL_CASES.map((c) => c.id));
    expect(ids.size).toBe(ALL_EVAL_CASES.length);
    const categories = new Set(ALL_EVAL_CASES.map((c) => c.category));
    expect(categories.size).toBe(10);

    // 运行完整离线套件 + 输出 JSON 基线 + 再次对照基线运行（零回归）
    const dir = await mkdtemp(join(tmpdir(), "pipa-eval-cli-test-"));
    try {
      const baselineFile = join(dir, "baseline.json");
      const out1: string[] = [];
      const code1 = await runEvalCli(["--json", "--out", baselineFile], {
        stdout: (s) => out1.push(s),
      });
      expect(code1).toBe(0);

      const report1 = JSON.parse(out1.join("\n")) as EvalReport;
      expect(report1.mode).toBe("offline");
      expect(report1.summary.totalCases).toBe(ALL_EVAL_CASES.length);
      expect(report1.summary.passedCases).toBe(ALL_EVAL_CASES.length);
      expect(report1.summary.passRate).toBe(1);
      expect(report1.summary.totalUsage.cacheReadTokens).toBeGreaterThan(0);
      expect(report1.summary.totalUsage.costUsd).toBeGreaterThan(0);
      expect(report1.categories.length).toBe(10);

      const loadedBaseline = await loadBaselineReport(baselineFile);
      expect(loadedBaseline.summary.totalCases).toBe(ALL_EVAL_CASES.length);

      // 使用 --filter + --baseline 对比（验证无回归且返回 0）
      const out2: string[] = [];
      const code2 = await runEvalCli(["--filter", "prefix-cache", "--baseline", baselineFile, "--json"], {
        stdout: (s) => out2.push(s),
      });
      expect(code2).toBe(0);
      const report2 = JSON.parse(out2.join("\n")) as EvalReport;
      expect(report2.cases.length).toBe(2);
      expect(report2.baseline?.hasRegression).toBe(false);
      expect(report2.baseline?.regressedCases).toEqual([]);

      // 破坏性检查：无效基线文件报错
      const badFile = join(dir, "bad.json");
      await writeFile(badFile, JSON.stringify({ hello: "world" }));
      await expect(loadBaselineReport(badFile)).rejects.toThrow("无效的基线报告文件");
      expect(await readFile(baselineFile, "utf8")).toContain("pipa-agent-evals");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
