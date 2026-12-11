// 真实多供应商模型工厂（Cloudflare AI Gateway / Anthropic / OpenAI / DeepSeek / Google），全走注入 env 零 process.env 耦合
import { createModels, type Models } from "@earendil-works/pi-ai";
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

/** 创建支持主流云厂商与 Cloudflare AI Gateway 的统一 Models 实例（Cloudflare Workers 与 Bun 通用） */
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
