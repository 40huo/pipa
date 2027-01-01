// 内置主流模型元数据目录（真实 contextWindow / maxTokens 与 $/1M token 单价）+ 用户自定义覆盖解析与精确费用核算
import type {
  LlmCatalogEntry,
  LlmModelCost,
  LlmModelMetadata,
  LlmModelOverride,
  LlmResolvedModelMetadata,
} from "@pipa/protocol";

export const DEFAULT_FALLBACK_MODEL_METADATA: Readonly<LlmModelMetadata> = {
  contextWindow: 128_000,
  maxTokens: 16_384,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: true,
  input: ["text", "image"],
};

const ZERO_COST: LlmModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/**
 * 常见模型默认元数据目录（单位：cost 为 USD / 1M tokens，与 pi-ai Model.cost 完全一致）。
 * 数组按前缀特异性降序排列，避免短前缀（如 gpt-4.1）吞掉长前缀（如 gpt-4.1-mini）。
 */
export const BUILTIN_MODEL_CATALOG: readonly LlmCatalogEntry[] = [
  // ============================================================
  // Anthropic Claude
  // ============================================================
  {
    id: "claude-opus-4-6",
    family: "anthropic",
    label: "Claude Opus 4.6",
    contextWindow: 200_000,
    maxTokens: 64_000,
    cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    reasoning: true,
    input: ["text", "image"],
  },
  {
    id: "claude-opus-4-5",
    family: "anthropic",
    label: "Claude Opus 4.5",
    contextWindow: 200_000,
    maxTokens: 64_000,
    cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    reasoning: true,
    input: ["text", "image"],
  },
  {
    id: "claude-opus-4-1",
    family: "anthropic",
    label: "Claude Opus 4.1",
    contextWindow: 200_000,
    maxTokens: 32_000,
    cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
    reasoning: true,
    input: ["text", "image"],
  },
  {
    id: "claude-opus-4",
    family: "anthropic",
    label: "Claude Opus 4",
    contextWindow: 200_000,
    maxTokens: 32_000,
    cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
    reasoning: true,
    input: ["text", "image"],
  },
  {
    id: "claude-sonnet-4-6",
    family: "anthropic",
    label: "Claude Sonnet 4.6",
    contextWindow: 200_000,
    maxTokens: 64_000,
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    reasoning: true,
    input: ["text", "image"],
  },
  {
    id: "claude-sonnet-4-5",
    family: "anthropic",
    label: "Claude Sonnet 4.5",
    contextWindow: 200_000,
    maxTokens: 64_000,
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    reasoning: true,
    input: ["text", "image"],
  },
  {
    id: "claude-sonnet-4",
    family: "anthropic",
    label: "Claude Sonnet 4",
    contextWindow: 200_000,
    maxTokens: 64_000,
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    reasoning: true,
    input: ["text", "image"],
  },
  {
    id: "claude-haiku-4-5",
    family: "anthropic",
    label: "Claude Haiku 4.5",
    contextWindow: 200_000,
    maxTokens: 64_000,
    cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
    reasoning: true,
    input: ["text", "image"],
  },
  {
    id: "claude-3-7-sonnet",
    family: "anthropic",
    label: "Claude 3.7 Sonnet",
    contextWindow: 200_000,
    maxTokens: 64_000,
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    reasoning: true,
    input: ["text", "image"],
  },
  {
    id: "claude-3-5-sonnet",
    family: "anthropic",
    label: "Claude 3.5 Sonnet",
    contextWindow: 200_000,
    maxTokens: 8_192,
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    reasoning: false,
    input: ["text", "image"],
  },
  {
    id: "claude-3-5-haiku",
    family: "anthropic",
    label: "Claude 3.5 Haiku",
    contextWindow: 200_000,
    maxTokens: 8_192,
    cost: { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
    reasoning: false,
    input: ["text", "image"],
  },
  {
    id: "claude-3-opus",
    family: "anthropic",
    label: "Claude 3 Opus",
    contextWindow: 200_000,
    maxTokens: 4_096,
    cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
    reasoning: false,
    input: ["text", "image"],
  },
  {
    id: "claude-3-haiku",
    family: "anthropic",
    label: "Claude 3 Haiku",
    contextWindow: 200_000,
    maxTokens: 4_096,
    cost: { input: 0.25, output: 1.25, cacheRead: 0.03, cacheWrite: 0.3 },
    reasoning: false,
    input: ["text", "image"],
  },

  // ============================================================
  // OpenAI GPT & o 系列
  // ============================================================
  {
    id: "gpt-5.2",
    family: "openai",
    label: "GPT-5.2",
    contextWindow: 400_000,
    maxTokens: 128_000,
    cost: { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
    reasoning: true,
    input: ["text", "image"],
  },
  {
    id: "gpt-5.1",
    family: "openai",
    label: "GPT-5.1",
    contextWindow: 400_000,
    maxTokens: 128_000,
    cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
    reasoning: true,
    input: ["text", "image"],
  },
  {
    id: "gpt-5-mini",
    family: "openai",
    label: "GPT-5 Mini",
    contextWindow: 400_000,
    maxTokens: 128_000,
    cost: { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0 },
    reasoning: true,
    input: ["text", "image"],
  },
  {
    id: "gpt-5-nano",
    family: "openai",
    label: "GPT-5 Nano",
    contextWindow: 400_000,
    maxTokens: 128_000,
    cost: { input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0 },
    reasoning: true,
    input: ["text", "image"],
  },
  {
    id: "gpt-5",
    family: "openai",
    label: "GPT-5",
    contextWindow: 400_000,
    maxTokens: 128_000,
    cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
    reasoning: true,
    input: ["text", "image"],
  },
  {
    id: "gpt-4.1-mini",
    family: "openai",
    label: "GPT-4.1 Mini",
    contextWindow: 1_047_576,
    maxTokens: 32_768,
    cost: { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0 },
    reasoning: false,
    input: ["text", "image"],
  },
  {
    id: "gpt-4.1-nano",
    family: "openai",
    label: "GPT-4.1 Nano",
    contextWindow: 1_047_576,
    maxTokens: 32_768,
    cost: { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0 },
    reasoning: false,
    input: ["text", "image"],
  },
  {
    id: "gpt-4.1",
    family: "openai",
    label: "GPT-4.1",
    contextWindow: 1_047_576,
    maxTokens: 32_768,
    cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
    reasoning: false,
    input: ["text", "image"],
  },
  {
    id: "gpt-4o-mini",
    family: "openai",
    label: "GPT-4o Mini",
    contextWindow: 128_000,
    maxTokens: 16_384,
    cost: { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0 },
    reasoning: false,
    input: ["text", "image"],
  },
  {
    id: "gpt-4o",
    family: "openai",
    label: "GPT-4o",
    contextWindow: 128_000,
    maxTokens: 16_384,
    cost: { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 0 },
    reasoning: false,
    input: ["text", "image"],
  },
  {
    id: "o4-mini",
    family: "openai",
    label: "OpenAI o4-mini",
    contextWindow: 200_000,
    maxTokens: 100_000,
    cost: { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 0 },
    reasoning: true,
    input: ["text", "image"],
  },
  {
    id: "o3-mini",
    family: "openai",
    label: "OpenAI o3-mini",
    contextWindow: 200_000,
    maxTokens: 100_000,
    cost: { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 0 },
    reasoning: true,
    input: ["text"],
  },
  {
    id: "o3",
    family: "openai",
    label: "OpenAI o3",
    contextWindow: 200_000,
    maxTokens: 100_000,
    cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
    reasoning: true,
    input: ["text", "image"],
  },
  {
    id: "o1-mini",
    family: "openai",
    label: "OpenAI o1-mini",
    contextWindow: 128_000,
    maxTokens: 65_536,
    cost: { input: 1.1, output: 4.4, cacheRead: 0.55, cacheWrite: 0 },
    reasoning: true,
    input: ["text"],
  },
  {
    id: "o1",
    family: "openai",
    label: "OpenAI o1",
    contextWindow: 200_000,
    maxTokens: 100_000,
    cost: { input: 15, output: 60, cacheRead: 7.5, cacheWrite: 0 },
    reasoning: true,
    input: ["text", "image"],
  },

  // ============================================================
  // Google Gemini
  // ============================================================
  {
    id: "gemini-2.5-pro",
    family: "google",
    label: "Gemini 2.5 Pro",
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    cost: { input: 1.25, output: 10, cacheRead: 0.3125, cacheWrite: 0 },
    reasoning: true,
    input: ["text", "image"],
  },
  {
    id: "gemini-2.5-flash-lite",
    family: "google",
    label: "Gemini 2.5 Flash Lite",
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    cost: { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0 },
    reasoning: true,
    input: ["text", "image"],
  },
  {
    id: "gemini-2.5-flash",
    family: "google",
    label: "Gemini 2.5 Flash",
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    cost: { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 },
    reasoning: true,
    input: ["text", "image"],
  },
  {
    id: "gemini-2.0-flash-lite",
    family: "google",
    label: "Gemini 2.0 Flash Lite",
    contextWindow: 1_048_576,
    maxTokens: 8_192,
    cost: { input: 0.075, output: 0.3, cacheRead: 0.01875, cacheWrite: 0 },
    reasoning: false,
    input: ["text", "image"],
  },
  {
    id: "gemini-2.0-flash",
    family: "google",
    label: "Gemini 2.0 Flash",
    contextWindow: 1_048_576,
    maxTokens: 8_192,
    cost: { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0 },
    reasoning: false,
    input: ["text", "image"],
  },
  {
    id: "gemini-1.5-pro",
    family: "google",
    label: "Gemini 1.5 Pro",
    contextWindow: 2_097_152,
    maxTokens: 8_192,
    cost: { input: 1.25, output: 5, cacheRead: 0.3125, cacheWrite: 0 },
    reasoning: false,
    input: ["text", "image"],
  },
  {
    id: "gemini-1.5-flash",
    family: "google",
    label: "Gemini 1.5 Flash",
    contextWindow: 1_048_576,
    maxTokens: 8_192,
    cost: { input: 0.075, output: 0.3, cacheRead: 0.01875, cacheWrite: 0 },
    reasoning: false,
    input: ["text", "image"],
  },

  // ============================================================
  // DeepSeek
  // ============================================================
  {
    id: "deepseek-reasoner",
    family: "deepseek",
    label: "DeepSeek Reasoner (R1)",
    contextWindow: 128_000,
    maxTokens: 64_000,
    cost: { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0 },
    reasoning: true,
    input: ["text"],
  },
  {
    id: "deepseek-r1",
    family: "deepseek",
    label: "DeepSeek R1",
    contextWindow: 128_000,
    maxTokens: 64_000,
    cost: { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0 },
    reasoning: true,
    input: ["text"],
  },
  {
    id: "deepseek-chat",
    family: "deepseek",
    label: "DeepSeek Chat (V3)",
    contextWindow: 128_000,
    maxTokens: 8_192,
    cost: { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0 },
    reasoning: false,
    input: ["text"],
  },
  {
    id: "deepseek-v3",
    family: "deepseek",
    label: "DeepSeek V3",
    contextWindow: 128_000,
    maxTokens: 8_192,
    cost: { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0 },
    reasoning: false,
    input: ["text"],
  },

  // ============================================================
  // Qwen（通义千问 / DashScope / OpenRouter）
  // ============================================================
  {
    id: "qwen3-max",
    family: "qwen",
    label: "Qwen3 Max",
    contextWindow: 128_000,
    maxTokens: 16_384,
    cost: { input: 1.6, output: 6.4, cacheRead: 0.32, cacheWrite: 0 },
    reasoning: true,
    input: ["text"],
  },
  {
    id: "qwen-max",
    family: "qwen",
    label: "Qwen Max",
    contextWindow: 128_000,
    maxTokens: 8_192,
    cost: { input: 1.6, output: 6.4, cacheRead: 0.32, cacheWrite: 0 },
    reasoning: false,
    input: ["text"],
  },
  {
    id: "qwen3-coder",
    family: "qwen",
    label: "Qwen3 Coder",
    contextWindow: 256_000,
    maxTokens: 65_536,
    cost: { input: 0.4, output: 1.6, cacheRead: 0.08, cacheWrite: 0 },
    reasoning: false,
    input: ["text"],
  },
  {
    id: "qwen2.5-coder",
    family: "qwen",
    label: "Qwen2.5 Coder",
    contextWindow: 131_072,
    maxTokens: 8_192,
    cost: { input: 0.2, output: 0.6, cacheRead: 0.05, cacheWrite: 0 },
    reasoning: false,
    input: ["text"],
  },
  {
    id: "qwen3-plus",
    family: "qwen",
    label: "Qwen3 Plus",
    contextWindow: 131_072,
    maxTokens: 16_384,
    cost: { input: 0.4, output: 1.2, cacheRead: 0.08, cacheWrite: 0 },
    reasoning: true,
    input: ["text"],
  },
  {
    id: "qwen-plus",
    family: "qwen",
    label: "Qwen Plus",
    contextWindow: 131_072,
    maxTokens: 16_384,
    cost: { input: 0.4, output: 1.2, cacheRead: 0.08, cacheWrite: 0 },
    reasoning: false,
    input: ["text"],
  },
  {
    id: "qwen-turbo",
    family: "qwen",
    label: "Qwen Turbo",
    contextWindow: 1_000_000,
    maxTokens: 16_384,
    cost: { input: 0.05, output: 0.2, cacheRead: 0.01, cacheWrite: 0 },
    reasoning: false,
    input: ["text"],
  },
  {
    id: "qwen-flash",
    family: "qwen",
    label: "Qwen Flash",
    contextWindow: 1_000_000,
    maxTokens: 16_384,
    cost: { input: 0.05, output: 0.2, cacheRead: 0.01, cacheWrite: 0 },
    reasoning: false,
    input: ["text"],
  },
  {
    id: "qwq-32b",
    family: "qwen",
    label: "QwQ 32B",
    contextWindow: 131_072,
    maxTokens: 16_384,
    cost: { input: 0.2, output: 0.6, cacheRead: 0.05, cacheWrite: 0 },
    reasoning: true,
    input: ["text"],
  },
  {
    id: "qwen3-235b",
    family: "qwen",
    label: "Qwen3 235B",
    contextWindow: 131_072,
    maxTokens: 16_384,
    cost: { input: 0.2, output: 0.6, cacheRead: 0.05, cacheWrite: 0 },
    reasoning: true,
    input: ["text"],
  },
  {
    id: "qwen2.5",
    family: "qwen",
    label: "Qwen 2.5",
    contextWindow: 131_072,
    maxTokens: 8_192,
    cost: { input: 0.2, output: 0.6, cacheRead: 0.05, cacheWrite: 0 },
    reasoning: false,
    input: ["text"],
  },

  // ============================================================
  // Meta Llama（常用于 Ollama / OpenRouter）
  // ============================================================
  {
    id: "llama-3.3",
    family: "meta",
    label: "Llama 3.3",
    contextWindow: 128_000,
    maxTokens: 8_192,
    cost: { input: 0.2, output: 0.6, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    input: ["text"],
  },
];

/** 常见网关别名归一化（如 claude-4-5-sonnet / llama3.3） */
const ALIAS_REWRITES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^claude-([4-9]\d*)[-.](\d+)-(opus|sonnet|haiku)(.*)$/, "claude-$3-$1-$2$4"],
  [/^claude-(opus|sonnet|haiku)-(\d+)\.(\d+)(.*)$/, "claude-$1-$2-$3$4"],
  [/^claude-3\.(\d+)-(opus|sonnet|haiku)(.*)$/, "claude-3-$1-$2$3"],
  [/^llama(\d+)\.(\d+)(.*)$/, "llama-$1.$2$3"],
  [/^qwen-?3\.(\d+)(.*)$/, "qwen3-$1$2"],
];

function normalizeCatalogKey(rawModelId: string): string {
  let id = rawModelId.trim().toLowerCase();
  // 去掉聚合网关厂商前缀（如 anthropic/claude-sonnet-4.5、models/gemini-2.5-pro）
  if (id.includes("/")) {
    id = id.slice(id.lastIndexOf("/") + 1);
  }
  // 去掉 Ollama / OpenRouter 标签后缀（如 :14b、:free、:thinking）
  if (id.includes(":")) {
    id = id.slice(0, id.indexOf(":"));
  }
  for (const [pattern, replacement] of ALIAS_REWRITES) {
    if (pattern.test(id)) {
      id = id.replace(pattern, replacement);
      break;
    }
  }
  return id;
}

const CATALOG_BY_ID = new Map<string, LlmCatalogEntry>(
  BUILTIN_MODEL_CATALOG.map((entry) => [entry.id, entry]),
);

const CATALOG_SORTED_FOR_PREFIX = [...BUILTIN_MODEL_CATALOG].sort(
  (a, b) => b.id.length - a.id.length,
);

/** 根据原始模型 ID 匹配内置目录（兼容厂商前缀、版本号点/横杠、日期后缀与标签） */
export function matchBuiltinModelCatalog(rawModelId: string): LlmCatalogEntry | null {
  const normalized = normalizeCatalogKey(rawModelId);
  if (!normalized) return null;

  const exact = CATALOG_BY_ID.get(normalized);
  if (exact) return exact;

  // 去掉常见快照后缀（-20250929 / -2025-04-14 / -latest / -preview / -exp）后再次精确匹配
  const stripped = normalized
    .replace(/-(?:20\d{2}-\d{2}-\d{2}|20\d{6})(?:-.*)?$/, "")
    .replace(/-(?:latest|preview|exp)$/, "");
  const exactStripped = CATALOG_BY_ID.get(stripped);
  if (exactStripped) return exactStripped;

  // 按最具体前缀匹配（要求边界为结尾或 '-' / '.' / '_'）
  for (const entry of CATALOG_SORTED_FOR_PREFIX) {
    if (
      normalized === entry.id ||
      normalized.startsWith(`${entry.id}-`) ||
      normalized.startsWith(`${entry.id}.`) ||
      normalized.startsWith(`${entry.id}_`)
    ) {
      return entry;
    }
  }
  return null;
}

export function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl);
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
  } catch {
    return false;
  }
}

function validateNonNegativeNumber(value: unknown, fieldLabel: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${fieldLabel}必须为非负数字`);
  }
  return value;
}

function validatePositiveInteger(value: unknown, fieldLabel: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${fieldLabel}必须为正整数`);
  }
  return Math.trunc(value);
}

/** 校验并清洗用户传入的按模型覆盖配置（剥离空对象，拦截非法负数/NaN） */
export function sanitizeModelOverrides(
  raw: Record<string, LlmModelOverride> | undefined,
): Record<string, LlmModelOverride> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const cleaned: Record<string, LlmModelOverride> = {};
  for (const [rawModelId, entry] of Object.entries(raw)) {
    const modelId = rawModelId.trim();
    if (!modelId || !entry || typeof entry !== "object") continue;
    const out: LlmModelOverride = {};
    if (entry.contextWindow !== undefined) {
      out.contextWindow = validatePositiveInteger(entry.contextWindow, `模型 ${modelId} 的上下文窗口`);
    }
    if (entry.maxTokens !== undefined) {
      out.maxTokens = validatePositiveInteger(entry.maxTokens, `模型 ${modelId} 的最大输出 Token`);
    }
    if (entry.reasoning !== undefined) {
      out.reasoning = Boolean(entry.reasoning);
    }
    if (entry.input !== undefined) {
      if (!Array.isArray(entry.input) || entry.input.length === 0) {
        throw new Error(`模型 ${modelId} 的输入模态必须为非空数组`);
      }
      const valid = entry.input.filter((m): m is "text" | "image" => m === "text" || m === "image");
      if (valid.length === 0) {
        throw new Error(`模型 ${modelId} 至少需要支持 text 输入`);
      }
      out.input = [...new Set(valid)];
    }
    if (entry.cost && typeof entry.cost === "object") {
      const cost: Partial<LlmModelCost> = {};
      if (entry.cost.input !== undefined) {
        cost.input = validateNonNegativeNumber(entry.cost.input, `模型 ${modelId} 的输入单价`);
      }
      if (entry.cost.output !== undefined) {
        cost.output = validateNonNegativeNumber(entry.cost.output, `模型 ${modelId} 的输出单价`);
      }
      if (entry.cost.cacheRead !== undefined) {
        cost.cacheRead = validateNonNegativeNumber(entry.cost.cacheRead, `模型 ${modelId} 的缓存读取单价`);
      }
      if (entry.cost.cacheWrite !== undefined) {
        cost.cacheWrite = validateNonNegativeNumber(entry.cost.cacheWrite, `模型 ${modelId} 的缓存写入单价`);
      }
      if (Object.keys(cost).length > 0) {
        out.cost = cost;
      }
    }
    if (Object.keys(out).length > 0) {
      cleaned[modelId] = out;
    }
  }
  return cleaned;
}

/** 合并内置目录、本地端点零费默认与用户自定义覆盖，输出最终有效模型元数据 */
export function resolveModelMetadata(
  modelId: string,
  opts?: {
    override?: LlmModelOverride;
    localEndpoint?: boolean;
  },
): LlmResolvedModelMetadata {
  const catalog = matchBuiltinModelCatalog(modelId);
  const base: LlmModelMetadata = catalog
    ? {
        contextWindow: catalog.contextWindow,
        maxTokens: catalog.maxTokens,
        cost: opts?.localEndpoint ? { ...ZERO_COST } : { ...catalog.cost },
        reasoning: catalog.reasoning,
        input: catalog.input ? [...catalog.input] : ["text", "image"],
      }
    : {
        contextWindow: DEFAULT_FALLBACK_MODEL_METADATA.contextWindow,
        maxTokens: DEFAULT_FALLBACK_MODEL_METADATA.maxTokens,
        cost: { ...ZERO_COST },
        reasoning: DEFAULT_FALLBACK_MODEL_METADATA.reasoning,
        input: [...(DEFAULT_FALLBACK_MODEL_METADATA.input ?? ["text", "image"])],
      };

  const override = opts?.override;
  const hasOverride = Boolean(
    override &&
      (override.contextWindow !== undefined ||
        override.maxTokens !== undefined ||
        override.reasoning !== undefined ||
        override.input !== undefined ||
        (override.cost && Object.keys(override.cost).length > 0)),
  );

  const cost: LlmModelCost = {
    input: override?.cost?.input ?? base.cost.input,
    output: override?.cost?.output ?? base.cost.output,
    cacheRead: override?.cost?.cacheRead ?? base.cost.cacheRead,
    cacheWrite: override?.cost?.cacheWrite ?? base.cost.cacheWrite,
  };

  return {
    modelId,
    contextWindow: override?.contextWindow ?? base.contextWindow,
    maxTokens: override?.maxTokens ?? base.maxTokens,
    cost,
    reasoning: override?.reasoning ?? base.reasoning ?? true,
    input: override?.input ? [...override.input] : (base.input ?? ["text", "image"]),
    source: hasOverride ? "custom" : catalog ? "catalog" : "fallback",
    catalogMatch: catalog?.id ?? null,
  };
}

/** 按 pi-ai 同一口径精确核算含 cacheRead / cacheWrite 的费用（cost 单位 USD / 1M tokens） */
export function calculateModelUsageCost(
  cost: LlmModelCost,
  usage: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  },
): { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } {
  const safe = (n?: number) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);
  const input = (safe(cost.input) / 1_000_000) * safe(usage.inputTokens);
  const output = (safe(cost.output) / 1_000_000) * safe(usage.outputTokens);
  const cacheRead = (safe(cost.cacheRead) / 1_000_000) * safe(usage.cacheReadTokens);
  const cacheWrite = (safe(cost.cacheWrite) / 1_000_000) * safe(usage.cacheWriteTokens);
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total: input + output + cacheRead + cacheWrite,
  };
}
