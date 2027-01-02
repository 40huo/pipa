// 分层 Grader：必选确定性 Code Grader + 可选主观 Model Grader（仅 live 模式启用）
import type { RuntimeModelRef, RuntimeModels } from "../src/runtime/src/index.ts";
import type {
  CodeGraderOutcome,
  GraderAssertion,
  ModelGraderDimensionScore,
  ModelGraderOutcome,
  SubjectiveSample,
} from "./types.ts";
import { roundNum } from "./metrics.ts";

/** Code Grader 断言构造器：聚焦最终可观测状态而非脆弱字符串全等 */
export class CodeGrader {
  private readonly assertions: GraderAssertion[] = [];

  check(
    name: string,
    condition: boolean,
    detail: string,
    extra?: { expected?: unknown; actual?: unknown },
  ): this {
    this.assertions.push({
      name,
      passed: Boolean(condition),
      detail,
      ...(extra?.expected !== undefined ? { expected: extra.expected } : {}),
      ...(extra?.actual !== undefined ? { actual: extra.actual } : {}),
    });
    return this;
  }

  equal<T>(name: string, actual: T, expected: T, detail?: string): this {
    const passed = Object.is(actual, expected);
    return this.check(
      name,
      passed,
      detail ?? (passed ? `${name} 符合预期` : `${name} 不符合预期`),
      { expected, actual },
    );
  }

  closeTo(name: string, actual: number, expected: number, tolerance = 1e-4, detail?: string): this {
    const passed =
      typeof actual === "number" &&
      Number.isFinite(actual) &&
      Math.abs(actual - expected) <= tolerance;
    return this.check(
      name,
      passed,
      detail ?? (passed ? `${name} 数值在允许误差内` : `${name} 数值偏离预期`),
      { expected, actual },
    );
  }

  build(): GraderAssertion[] {
    return [...this.assertions];
  }
}

export function evaluateCodeGrader(assertions: readonly GraderAssertion[]): CodeGraderOutcome {
  return {
    passed: assertions.length > 0 && assertions.every((a) => a.passed),
    assertions: [...assertions],
  };
}

export interface ModelGraderRequest {
  caseId: string;
  caseTitle: string;
  sample: SubjectiveSample;
}

export type ModelGraderFn = (req: ModelGraderRequest) => Promise<ModelGraderOutcome>;

const MODEL_GRADER_SYSTEM_PROMPT = [
  "你是 PiPa 个人 AI 管家的客观评测裁判（Model Grader）。",
  "请仅根据提供的场景上下文与实际输出，从三个主观维度按 1-5 分打分（5 为最佳，3 为及格线）：",
  "1. tone（语气）：自然、克制、专业，不冗长讨好、不机械官腔；",
  "2. signalToNoise（信噪比）：结论前置、信息密度高，无废话堆砌或重复；",
  "3. silenceRestraint（沉默克制）：无需发言时果断静默，需要回复时点到为止不刷屏。",
  "请严格输出单个合法 JSON 对象（不要使用 Markdown 代码块之外的多余文字），格式：",
  '{"tone":{"score":4,"rationale":"..."},"signalToNoise":{"score":4,"rationale":"..."},"silenceRestraint":{"score":5,"rationale":"..."},"summary":"一句话总评"}',
].join("\n");

function clampScore(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return 3;
  return Math.max(1, Math.min(5, roundNum(n, 2)));
}

function parseDimension(raw: unknown, fallbackRationale: string): ModelGraderDimensionScore {
  if (raw && typeof raw === "object") {
    const obj = raw as { score?: unknown; rationale?: unknown };
    return {
      score: clampScore(obj.score),
      rationale:
        typeof obj.rationale === "string" && obj.rationale.trim()
          ? obj.rationale.trim()
          : fallbackRationale,
    };
  }
  return { score: 3, rationale: fallbackRationale };
}

/** 从模型文本中容错提取 JSON 对象并规范化为 ModelGraderOutcome */
export function parseModelGraderResponse(
  rawText: string,
  opts?: { passThreshold?: number; modelRef?: string },
): ModelGraderOutcome {
  const threshold = opts?.passThreshold ?? 3.5;
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace <= firstBrace) {
    throw new Error("MODEL_GRADER_INVALID_JSON: 模型未返回可解析的 JSON 评分对象");
  }
  const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
  const tone = parseDimension(parsed.tone, "未提供语气说明");
  const signalToNoise = parseDimension(parsed.signalToNoise, "未提供信噪比说明");
  const silenceRestraint = parseDimension(parsed.silenceRestraint, "未提供沉默克制说明");
  const overallScore = roundNum((tone.score + signalToNoise.score + silenceRestraint.score) / 3, 3);
  const summary =
    typeof parsed.summary === "string" && parsed.summary.trim()
      ? parsed.summary.trim()
      : `综合得分 ${overallScore}/5`;

  return {
    passed: overallScore >= threshold,
    overallScore,
    dimensions: { tone, signalToNoise, silenceRestraint },
    summary,
    ...(opts?.modelRef ? { modelRef: opts.modelRef } : {}),
  };
}

/** 创建基于 RuntimeModels 的可选 Live Model Grader（绝不引入新 SDK 依赖） */
export function createLiveModelGrader(input: {
  models: RuntimeModels;
  modelRef: RuntimeModelRef;
  passThreshold?: number;
}): ModelGraderFn {
  const modelRefLabel = `${input.modelRef.provider}/${input.modelRef.modelId}`;
  return async (req: ModelGraderRequest): Promise<ModelGraderOutcome> => {
    const model = input.models.getModel(input.modelRef.provider, input.modelRef.modelId);
    if (!model) {
      throw new Error(`MODEL_GRADER_UNAVAILABLE: 未找到裁判模型 ${modelRefLabel}`);
    }
    const userPrompt = [
      `用例：${req.caseId} — ${req.caseTitle}`,
      `场景：${req.sample.scenario}`,
      `是否显式沉默：${req.sample.silent ? "是（no_reply_needed）" : "否"}`,
      `实际输出：\n${req.sample.assistantOutput || "（无显式输出）"}`,
      ...(req.sample.observations && req.sample.observations.length > 0
        ? [`可观测事实：\n- ${req.sample.observations.join("\n- ")}`]
        : []),
    ].join("\n\n");

    const response = await input.models.completeSimple(
      model as never,
      {
        messages: [
          { role: "system", content: MODEL_GRADER_SYSTEM_PROMPT, timestamp: Date.now() } as never,
          { role: "user", content: userPrompt, timestamp: Date.now() },
        ],
      },
      { cacheRetention: "none" },
    );

    const text = response.content
      .flatMap((c) => (c.type === "text" ? [c.text] : []))
      .join("\n")
      .trim();
    return parseModelGraderResponse(text, {
      passThreshold: input.passThreshold ?? 3.5,
      modelRef: modelRefLabel,
    });
  };
}
