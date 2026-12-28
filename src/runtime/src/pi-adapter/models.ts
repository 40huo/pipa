// 多协议动态 LLM 供应商工厂：支持用户在产品内配置任意端点、协议、密钥与模型，并热生效（零环境变量依赖）
import type { LlmApiProtocol, LlmProbeResult } from "@pipa/protocol";
import type { StoredLlmProvider } from "@pipa/core";
import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  lazyApi,
  type AssistantMessage,
  type Model,
  type Models,
  type MutableModels,
  type Provider,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { cloudflareAIGatewayProvider } from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import type { ModelRef } from "@earendil-works/pi-durable";

export interface RuntimeModelEnv {
  ANTHROPIC_API_KEY?: string;
  OPENAI_API_KEY?: string;
  DEEPSEEK_API_KEY?: string;
  GEMINI_API_KEY?: string;
  GOOGLE_API_KEY?: string;
  CLOUDFLARE_AI_GATEWAY_API_KEY?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_AI_GATEWAY_ID?: string;
  [key: string]: string | undefined;
}

export const UNCONFIGURED_MODEL_REF: ModelRef = {
  provider: "pipa-unconfigured",
  modelId: "setup-required",
};

/** 解析 "provider/modelId" 格式，如 "anthropic/claude-sonnet-4-5" 或 "deepseek/deepseek-chat" */
export function parseModelRef(spec: string): ModelRef {
  const idx = spec.indexOf("/");
  if (idx <= 0 || idx === spec.length - 1) {
    throw new Error(`无效模型标识 "${spec}"，请使用 "provider/modelId" 格式`);
  }
  return {
    provider: spec.slice(0, idx).trim(),
    modelId: spec.slice(idx + 1).trim(),
  };
}

function apiForProtocol(protocol: LlmApiProtocol): ProviderStreams {
  switch (protocol) {
    case "anthropic-messages":
      return lazyApi(() => import("@earendil-works/pi-ai/api/anthropic-messages"));
    case "openai-completions":
      return lazyApi(() => import("@earendil-works/pi-ai/api/openai-completions"));
    case "openai-responses":
      return lazyApi(() => import("@earendil-works/pi-ai/api/openai-responses"));
    case "google-generative-ai":
      return lazyApi(() => import("@earendil-works/pi-ai/api/google-generative-ai"));
  }
}

function isLoopbackEndpoint(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl);
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
  } catch {
    return false;
  }
}

/** 将用户在产品中配置的任意端点/协议/密钥/模型编译为 pi-ai Provider */
export function buildCustomLlmProvider(record: StoredLlmProvider): Provider {
  const modelsList: Model<LlmApiProtocol>[] = record.models.map((modelId) => ({
    id: modelId,
    name: `${record.name} · ${modelId}`,
    api: record.protocol,
    provider: record.id,
    baseUrl: record.baseUrl,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 16_384,
  }));

  const allowKeyless = isLoopbackEndpoint(record.baseUrl);

  return createProvider({
    id: record.id,
    name: record.name,
    baseUrl: record.baseUrl,
    auth: {
      apiKey: {
        name: `${record.name} API Key`,
        resolve: async () => {
          if (record.apiKey.trim()) {
            return { auth: { apiKey: record.apiKey.trim() }, source: "in-app-config" };
          }
          if (allowKeyless) {
            return { auth: { apiKey: "local-no-key" }, source: "local-endpoint" };
          }
          return undefined;
        },
      },
    },
    models: modelsList,
    api: apiForProtocol(record.protocol),
  });
}

function buildUnconfiguredGuidanceProvider(): Provider {
  const modelDef: Model<"openai-completions"> = {
    id: UNCONFIGURED_MODEL_REF.modelId,
    name: "尚未配置模型 API",
    api: "openai-completions",
    provider: UNCONFIGURED_MODEL_REF.provider,
    baseUrl: "http://pipa.local",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 1024,
  };

  const runStream = () => {
    const s = createAssistantMessageEventStream();
    queueMicrotask(() => {
      const msg: AssistantMessage = {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "当前尚未配置 LLM 模型 API。请点击界面中的「设置 → 模型 API」，选择或填写端点、协议、API Key 与模型后保存，即可立即生效（无需环境变量或重启）。",
          },
        ],
        api: "openai-completions",
        provider: UNCONFIGURED_MODEL_REF.provider,
        model: UNCONFIGURED_MODEL_REF.modelId,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
      };
      s.push({ type: "start", partial: msg });
      s.push({ type: "done", reason: "stop", message: msg });
    });
    return s;
  };

  return createProvider({
    id: UNCONFIGURED_MODEL_REF.provider,
    name: "Pipa 初始引导",
    auth: {
      apiKey: {
        name: "No key required",
        resolve: async () => ({ auth: { apiKey: "unconfigured" } }),
      },
    },
    models: [modelDef],
    api: { stream: runStream, streamSimple: runStream },
  });
}

/** 支持运行时热重载的动态模型注册中心（前端保存配置后秒级生效，无需重启服务） */
export class DynamicModelsRegistry {
  readonly models: MutableModels;
  private activeRef: ModelRef = UNCONFIGURED_MODEL_REF;
  private activeLabel = "未配置模型";
  private configured = false;

  constructor() {
    this.models = createModels({
      authContext: {
        env: async () => undefined,
        fileExists: async () => false,
      },
    });
    this.models.setProvider(buildUnconfiguredGuidanceProvider());
  }

  syncProviders(records: StoredLlmProvider[]): ModelRef {
    this.models.clearProviders();
    this.models.setProvider(buildUnconfiguredGuidanceProvider());

    for (const r of records) {
      this.models.setProvider(buildCustomLlmProvider(r));
    }

    const active = records.find((r) => r.isDefault) ?? records[0] ?? null;
    if (active) {
      this.activeRef = { provider: active.id, modelId: active.defaultModel };
      this.activeLabel = `${active.name} / ${active.defaultModel}`;
      this.configured = true;
    } else {
      this.activeRef = UNCONFIGURED_MODEL_REF;
      this.activeLabel = "未配置模型";
      this.configured = false;
    }
    return this.activeRef;
  }

  getActiveModelRef(): ModelRef {
    return this.activeRef;
  }

  getActiveLabel(): string {
    return this.activeLabel;
  }

  hasConfiguredProvider(): boolean {
    return this.configured;
  }
}

/** 轻量探测用户填写的 LLM 端点连通性并自动拉取可用模型列表 */
export async function probeLlmProvider(
  input: {
    protocol: LlmApiProtocol;
    baseUrl: string;
    apiKey?: string;
    model?: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<LlmProbeResult> {
  const base = input.baseUrl.trim().replace(/\/+$/, "");
  const key = (input.apiKey ?? "").trim();
  const started = Date.now();

  let url = "";
  const headers: Record<string, string> = {};

  switch (input.protocol) {
    case "openai-completions":
    case "openai-responses":
      url = `${base}/models`;
      if (key) headers.authorization = `Bearer ${key}`;
      break;
    case "anthropic-messages":
      url = base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
      if (key) headers["x-api-key"] = key;
      headers["anthropic-version"] = "2023-06-01";
      break;
    case "google-generative-ai":
      url = key ? `${base}/models?key=${encodeURIComponent(key)}` : `${base}/models`;
      break;
  }

  try {
    const resp = await fetchImpl(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(8_000),
    });
    const latencyMs = Date.now() - started;

    if (resp.status === 401 || resp.status === 403) {
      return {
        ok: false,
        latencyMs,
        message: `鉴权失败（HTTP ${resp.status}），请检查 API Key 与协议是否匹配`,
      };
    }
    if (!resp.ok) {
      return {
        ok: false,
        latencyMs,
        message: `端点返回 HTTP ${resp.status}（部分中转站不支持 /models 列表，仍可直接保存后对话验证）`,
      };
    }

    let discoveredModels: string[] = [];
    try {
      const json = (await resp.json()) as {
        data?: Array<{ id?: string }>;
        models?: Array<{ name?: string; id?: string }>;
      };
      if (Array.isArray(json.data)) {
        discoveredModels = json.data
          .map((m) => m.id)
          .filter((id): id is string => typeof id === "string" && id.length > 0)
          .slice(0, 40);
      } else if (Array.isArray(json.models)) {
        discoveredModels = json.models
          .map((m) => (m.id ?? m.name ?? "").replace(/^models\//, ""))
          .filter((id) => id.length > 0)
          .slice(0, 40);
      }
    } catch {
      // 响应非 JSON 时仅判定 HTTP 连通性
    }

    return {
      ok: true,
      latencyMs,
      discoveredModels,
      message:
        discoveredModels.length > 0
          ? `连接成功（${latencyMs}ms），发现 ${discoveredModels.length} 个可用模型`
          : `连接成功（${latencyMs}ms）`,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      message: `无法连接端点：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** 兼容层：按注入 env 构造内置厂商集合（保留给测试与 CLI 无头自动化场景） */
export function createRuntimeModels(env: RuntimeModelEnv): Models {
  const models = createModels({
    authContext: {
      env: async (name: string) => env[name],
      fileExists: async () => false,
    },
  });
  models.setProvider(anthropicProvider());
  models.setProvider(openaiProvider());
  models.setProvider(deepseekProvider());
  models.setProvider(googleProvider());
  models.setProvider(cloudflareAIGatewayProvider());
  return models;
}

export function hasConfiguredModelKey(env: RuntimeModelEnv): boolean {
  return Boolean(
    env.ANTHROPIC_API_KEY ||
      env.OPENAI_API_KEY ||
      env.DEEPSEEK_API_KEY ||
      env.GEMINI_API_KEY ||
      env.GOOGLE_API_KEY ||
      env.CLOUDFLARE_AI_GATEWAY_API_KEY,
  );
}
