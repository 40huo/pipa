// Live 模式模型配置解析（仅在 --mode live 时按需调用；offline 模式绝不读取任何密钥或环境变量）
import type { LlmApiProtocol } from "../src/protocol/src/index.ts";
import {
  buildCustomLlmProvider,
  createRuntimeModels,
  DynamicModelsRegistry,
  parseModelRef,
  type RuntimeModelEnv,
  type RuntimeModelRef,
  type RuntimeModels,
} from "../src/runtime/src/index.ts";

export interface LiveModelConfig {
  models: RuntimeModels;
  modelRef: RuntimeModelRef;
  modelLabel: string;
}

const VALID_PROTOCOLS = new Set<LlmApiProtocol>([
  "anthropic-messages",
  "openai-completions",
  "openai-responses",
  "google-generative-ai",
]);

function inferDefaultModelFromEnv(env: RuntimeModelEnv): string | null {
  if (env.ANTHROPIC_API_KEY) return "anthropic/claude-sonnet-4-5";
  if (env.OPENAI_API_KEY) return "openai/gpt-4.1";
  if (env.DEEPSEEK_API_KEY) return "deepseek/deepseek-chat";
  if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) return "google/gemini-2.5-pro";
  return null;
}

/**
 * 从命令行参数与注入 env 构建 Live 模式 RuntimeModels。
 * 支持两种方式：
 * 1. 自定义兼容端点：PIPA_EVAL_BASE_URL + PIPA_EVAL_API_KEY + PIPA_EVAL_PROTOCOL + --model <modelId>
 * 2. 标准内置厂商：--model provider/modelId（如 anthropic/claude-sonnet-4-5）+ 对应 API Key
 */
export function resolveLiveModelConfig(opts: {
  modelSpec?: string;
  env: RuntimeModelEnv;
}): LiveModelConfig {
  const customBaseUrl = opts.env.PIPA_EVAL_BASE_URL?.trim();
  const customApiKey = opts.env.PIPA_EVAL_API_KEY?.trim() ?? "";
  const rawProtocol = (opts.env.PIPA_EVAL_PROTOCOL?.trim() || "openai-completions") as LlmApiProtocol;

  if (customBaseUrl) {
    if (!VALID_PROTOCOLS.has(rawProtocol)) {
      throw new Error(
        `无效的 PIPA_EVAL_PROTOCOL="${rawProtocol}"，支持：${[...VALID_PROTOCOLS].join(", ")}`,
      );
    }
    const rawModel = opts.modelSpec?.trim() || opts.env.PIPA_EVAL_MODEL?.trim();
    if (!rawModel) {
      throw new Error("使用 PIPA_EVAL_BASE_URL 时必须通过 --model 或 PIPA_EVAL_MODEL 指定模型 ID");
    }
    const modelId = rawModel.includes("/") ? rawModel.slice(rawModel.indexOf("/") + 1) : rawModel;
    const providerId = "eval-custom";
    const provider = buildCustomLlmProvider({
      id: providerId,
      name: "Eval Custom Provider",
      protocol: rawProtocol,
      baseUrl: customBaseUrl,
      authMode: "api_key",
      hasApiKey: customApiKey.length > 0,
      apiKeyHint: customApiKey ? `${customApiKey.slice(0, 4)}...` : "",
      apiKey: customApiKey,
      models: [modelId],
      defaultModel: modelId,
      isDefault: true,
      updatedAt: Date.now(),
    });
    const registry = new DynamicModelsRegistry();
    registry.models.setProvider(provider);
    const modelRef: RuntimeModelRef = { provider: providerId, modelId };
    return {
      models: registry.models,
      modelRef,
      modelLabel: `${providerId}/${modelId}`,
    };
  }

  const spec = opts.modelSpec?.trim() || opts.env.PIPA_EVAL_MODEL?.trim() || inferDefaultModelFromEnv(opts.env);
  if (!spec) {
    throw new Error(
      "Live 模式缺少模型配置。请设置 ANTHROPIC_API_KEY / OPENAI_API_KEY / DEEPSEEK_API_KEY / GEMINI_API_KEY（可配合 --model provider/modelId），或配置 PIPA_EVAL_BASE_URL + PIPA_EVAL_MODEL。",
    );
  }
  const modelRef = parseModelRef(spec);
  const models = createRuntimeModels(opts.env);
  const model = models.getModel(modelRef.provider, modelRef.modelId);
  if (!model) {
    throw new Error(`在内置厂商注册表中未找到模型 "${spec}"，请检查 provider/modelId 拼写。`);
  }
  return {
    models,
    modelRef,
    modelLabel: `${modelRef.provider}/${modelRef.modelId}`,
  };
}
