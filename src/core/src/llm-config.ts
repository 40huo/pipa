import { decryptSecret, encryptSecret } from "./secret-store.ts";
import {
  BUILTIN_MODEL_CATALOG,
  calculateModelUsageCost,
  isLoopbackBaseUrl,
  matchBuiltinModelCatalog,
  resolveModelMetadata,
  sanitizeModelOverrides,
} from "./model-catalog.ts";
// 产品内置 LLM API 供应商配置服务（不进黑板/Vault，支持自定义端点、协议、密钥、模型与自定义单价/窗口覆盖）
import type {
  LlmApiProtocol,
  LlmAuthMode,
  LlmConfigSnapshot,
  LlmFetchModelsInput,
  LlmModelOverride,
  LlmProviderProfile,
  LlmProviderUpsertInput,
  LlmResolvedModelMetadata,
} from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import { ulid } from "ulid";

export {
  BUILTIN_MODEL_CATALOG,
  calculateModelUsageCost,
  isLoopbackBaseUrl,
  matchBuiltinModelCatalog,
  resolveModelMetadata,
  sanitizeModelOverrides,
};

const VALID_PROTOCOLS = new Set<LlmApiProtocol>([
  "anthropic-messages",
  "openai-completions",
  "openai-responses",
  "google-generative-ai",
]);

export interface StoredLlmProvider extends LlmProviderProfile {
  /** 仅限后端 Runtime 内存调用，严禁通过 RPC 或日志暴露 */
  apiKey: string;
}

export interface LlmProviderPreset {
  key: string;
  label: string;
  protocol: LlmApiProtocol;
  baseUrl: string;
  defaultModel: string;
  models: string[];
  requiresKey: boolean;
}

export const LLM_PROVIDER_PRESETS: readonly LlmProviderPreset[] = [
  {
    key: "anthropic",
    label: "Anthropic",
    protocol: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    defaultModel: "claude-sonnet-4-5",
    models: ["claude-sonnet-4-5", "claude-opus-4-5", "claude-haiku-4-5"],
    requiresKey: true,
  },
  {
    key: "openai",
    label: "OpenAI",
    protocol: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1",
    models: ["gpt-4.1", "gpt-4.1-mini", "o4-mini"],
    requiresKey: true,
  },
  {
    key: "deepseek",
    label: "DeepSeek",
    protocol: "openai-completions",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
    requiresKey: true,
  },
  {
    key: "gemini",
    label: "Google Gemini",
    protocol: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.5-pro",
    models: ["gemini-2.5-pro", "gemini-2.5-flash"],
    requiresKey: true,
  },
  {
    key: "openrouter",
    label: "OpenRouter",
    protocol: "openai-completions",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "anthropic/claude-sonnet-4.5",
    models: ["anthropic/claude-sonnet-4.5", "openai/gpt-4.1", "deepseek/deepseek-chat-v3-0324"],
    requiresKey: true,
  },
  {
    key: "ollama",
    label: "本机 Ollama",
    protocol: "openai-completions",
    baseUrl: "http://127.0.0.1:11434/v1",
    defaultModel: "qwen2.5:14b",
    models: ["qwen2.5:14b", "llama3.3:70b", "deepseek-r1:14b"],
    requiresKey: false,
  },
];

interface LlmProviderRow {
  id: string;
  name: string;
  protocol: LlmApiProtocol;
  base_url: string;
  auth_mode: LlmAuthMode;
  api_key_enc: string;
  api_key_hint: string;
  models_json: string;
  model_overrides_json?: string;
  default_model: string;
  is_default: number;
  updated_at: number;
}

export function maskApiKey(rawKey: string): string {
  const key = rawKey.trim();
  if (!key) return "";
  if (key.length <= 8) return `${key.slice(0, 2)}...${key.slice(-2)}`;
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}

function normalizeEndpoint(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("无效的 API 端点地址，请输入完整的 http(s):// URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`仅支持 http:// 或 https:// 协议端点，当前为 ${parsed.protocol}`);
  }
  return trimmed;
}

/** 连通探测与模型选择共用协议适配。HTTP 成功但无模型仍可视为端点可达。 */
export async function requestProviderModels(
  input: LlmFetchModelsInput,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000,
  cancel?: AbortSignal,
): Promise<string[]> {
  if (!VALID_PROTOCOLS.has(input.protocol)) throw new Error("不支持的模型协议");
  const base = normalizeEndpoint(input.baseUrl);
  const endpoint = new URL(base);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("请使用不含凭证、查询参数与片段的 Base URL");
  }
  const key = input.apiKey?.trim();
  const headers: Record<string, string> = { accept: "application/json" };
  let url = `${base}/models`;
  if (input.protocol === "anthropic-messages") {
    if (!base.endsWith("/v1")) url = `${base}/v1/models`;
    headers["anthropic-version"] = "2023-06-01";
    if (key) headers["x-api-key"] = key;
  } else if (input.protocol === "google-generative-ai") {
    if (key) headers["x-goog-api-key"] = key;
  } else if (key) {
    headers.authorization = `Bearer ${key}`;
  }

  // 整个请求共用一个截止时间，包括已返回响应头但正文卡住的情况。
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
  const interrupted = Promise.withResolvers<never>();
  const onAbort = () => interrupted.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  let body: unknown;
  let response: Response;
  try {
    signal.throwIfAborted();
    response = await Promise.race([
      fetchImpl(url, { method: "GET", headers, redirect: "error", signal }), interrupted.promise,
    ]);
    if (response.ok) body = await Promise.race([response.json(), interrupted.promise]);
  } catch (error) {
    if (cancel?.aborted) throw new Error("已取消拉取模型");
    if (signal.aborted || (error instanceof Error && error.name === "TimeoutError")) {
      throw new Error("拉取模型超时，请检查端点连通性后重试");
    }
    if (error instanceof SyntaxError) return [];
    // 上游异常可能携带请求头、凭证或完整端点，不直接回显。
    throw new Error("无法连接模型端点，请检查 Base URL 和网络连接");
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error(`鉴权失败（HTTP ${response.status}），请检查 API Key 与协议`);
    }
    throw new Error(`模型端点返回 HTTP ${response.status}，请确认支持模型列表接口或手动填写`);
  }
  const payload = body as { data?: unknown; models?: unknown } | null;
  const items = Array.isArray(body) ? body : payload?.data ?? payload?.models;
  if (!Array.isArray(items)) return [];
  const models = new Set<string>();
  for (const item of items) {
    const raw = typeof item === "string" ? item : item?.id ?? item?.name;
    if (typeof raw !== "string") continue;
    const id = input.protocol === "google-generative-ai" ? raw.trim().replace(/^models\//, "") : raw.trim();
    // 网关可能回显鉴权头。只返回可作为单个模型 ID 的字段。
    if (id && !/[\r\n,，]/.test(id) && !(key && id.includes(key))) models.add(id);
  }
  return [...models];
}

function normalizeModels(models: string[], defaultModel: string): { models: string[]; defaultModel: string } {
  const def = defaultModel.trim();
  if (!def) throw new Error("请填写默认模型 ID（例如 claude-sonnet-4-5、gpt-4.1、deepseek-chat）");
  const list = [...new Set([def, ...models.map((m) => m.trim()).filter(Boolean)])];
  return { models: list, defaultModel: def };
}

function parseStoredOverrides(raw: string | undefined): Record<string, LlmModelOverride> {
  if (!raw || raw === "{}") return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return sanitizeModelOverrides(parsed as Record<string, LlmModelOverride>);
  } catch {
    return {};
  }
}

function rowToProfile(r: LlmProviderRow): LlmProviderProfile {
  let models: string[] = [];
  try {
    const parsed = JSON.parse(r.models_json);
    if (Array.isArray(parsed)) models = parsed.map(String).filter(Boolean);
  } catch {
    models = [];
  }
  if (!models.includes(r.default_model)) {
    models.unshift(r.default_model);
  }
  const modelOverrides = parseStoredOverrides(r.model_overrides_json);
  const localEndpoint = isLoopbackBaseUrl(r.base_url);
  const resolvedModels: Record<string, LlmResolvedModelMetadata> = {};
  for (const modelId of models) {
    resolvedModels[modelId] = resolveModelMetadata(modelId, {
      override: modelOverrides[modelId],
      localEndpoint,
    });
  }
  return {
    id: r.id,
    name: r.name,
    protocol: r.protocol,
    baseUrl: r.base_url,
    authMode: r.auth_mode,
    hasApiKey: r.api_key_enc.length > 0,
    apiKeyHint: r.api_key_hint,
    models,
    defaultModel: r.default_model,
    isDefault: r.is_default === 1,
    ...(Object.keys(modelOverrides).length > 0 ? { modelOverrides } : {}),
    resolvedModels,
    updatedAt: r.updated_at,
  };
}

export interface LlmConfigServiceOptions {
  /** 可选加密主密钥（如 MASTER_SECRET）；设置后使用 Web Crypto AES-256-GCM 静态加密存储 API Key */
  encryptionSecret?: string;
  now?: () => number;
  fetchImpl?: typeof fetch;
  fetchTimeoutMs?: number;
}

export class LlmConfigService {
  private readonly db: UnifiedDB;
  private readonly encryptionSecret?: string;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly fetchTimeoutMs: number;

  constructor(db: UnifiedDB, opts: LlmConfigServiceOptions = {}) {
    this.db = db;
    this.encryptionSecret = opts.encryptionSecret;
    this.now = opts.now ?? (() => Date.now());
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.fetchTimeoutMs = opts.fetchTimeoutMs ?? 10_000;
  }

  async getSnapshot(): Promise<LlmConfigSnapshot> {
    const rows = await this.db.query<LlmProviderRow>(
      `SELECT * FROM llm_providers ORDER BY is_default DESC, updated_at DESC`,
    );
    const providers = rows.map(rowToProfile);
    const active = providers.find((p) => p.isDefault) ?? providers[0] ?? null;
    return {
      providers,
      activeProviderId: active?.id ?? null,
      activeModel: active ? `${active.id}/${active.defaultModel}` : null,
    };
  }

  async listStored(): Promise<StoredLlmProvider[]> {
    const rows = await this.db.query<LlmProviderRow>(
      `SELECT * FROM llm_providers ORDER BY is_default DESC, updated_at DESC`,
    );
    const out: StoredLlmProvider[] = [];
    for (const r of rows) {
      out.push({
        ...rowToProfile(r),
        apiKey: await decryptSecret(r.api_key_enc, this.encryptionSecret),
      });
    }
    return out;
  }

  async getStored(id: string): Promise<StoredLlmProvider | null> {
    const row = await this.db.first<LlmProviderRow>(
      `SELECT * FROM llm_providers WHERE id = ?`,
      [id],
    );
    if (!row) return null;
    return {
      ...rowToProfile(row),
      apiKey: await decryptSecret(row.api_key_enc, this.encryptionSecret),
    };
  }

  /** 仅供服务端探测使用。编辑时不能把旧端点的密钥转发到任意地址。 */
  async resolveProbeKey(input: LlmFetchModelsInput): Promise<string> {
    const key = input.apiKey?.trim();
    if (key || !input.id) return key ?? "";
    const stored = await this.getStored(input.id);
    if (!stored) throw new Error("未找到该模型供应商，请刷新后重试");
    if (stored.apiKey && new URL(normalizeEndpoint(input.baseUrl)).href !== new URL(stored.baseUrl).href) {
      throw new Error("Base URL 已改变，请为新端点输入 API Key 后再拉取模型");
    }
    return stored.apiKey;
  }

  async fetchModels(
    input: LlmFetchModelsInput, fetchImpl = this.fetchImpl, signal?: AbortSignal,
  ): Promise<{ models: string[] }> {
    const apiKey = await this.resolveProbeKey(input);
    const models = await requestProviderModels({ ...input, apiKey }, fetchImpl, this.fetchTimeoutMs, signal);
    if (!models.length) throw new Error("端点未返回可用的模型列表，请检查协议或手动填写模型 ID");
    return { models };
  }

  async upsert(input: LlmProviderUpsertInput): Promise<LlmConfigSnapshot> {
    const authMode: LlmAuthMode = input.authMode ?? "api_key";
    if (authMode === "oauth") {
      throw new Error("OAuth 登录将在后续版本开放，当前请先使用 API Key 配置");
    }
    if (!VALID_PROTOCOLS.has(input.protocol)) {
      throw new Error(`不支持的模型协议：${String(input.protocol)}`);
    }
    const name = input.name.trim();
    if (!name) {
      throw new Error("请填写供应商显示名称（例如 Anthropic、DeepSeek 或公司网关）");
    }
    const baseUrl = normalizeEndpoint(input.baseUrl);
    const { models, defaultModel } = normalizeModels(input.models ?? [], input.defaultModel);

    const existing = input.id
      ? await this.db.first<LlmProviderRow>(`SELECT * FROM llm_providers WHERE id = ?`, [input.id])
      : null;

    // 未显式传入 modelOverrides 时保留既有覆盖，避免仅改名/切模型时静默丢失自定义单价。
    const rawOverrides =
      input.modelOverrides !== undefined
        ? sanitizeModelOverrides(input.modelOverrides)
        : parseStoredOverrides(existing?.model_overrides_json);
    const activeModelSet = new Set(models);
    const modelOverrides: Record<string, LlmModelOverride> = {};
    for (const [mid, ov] of Object.entries(rawOverrides)) {
      if (activeModelSet.has(mid)) modelOverrides[mid] = ov;
    }

    const id = existing?.id ?? (input.id?.trim() || `llm-${ulid().toLowerCase()}`);
    const newKeyProvided = typeof input.apiKey === "string" && input.apiKey.trim().length > 0;
    const apiKeyEnc = newKeyProvided
      ? await encryptSecret(input.apiKey!.trim(), this.encryptionSecret)
      : (existing?.api_key_enc ?? "");
    const apiKeyHint = newKeyProvided
      ? maskApiKey(input.apiKey!.trim())
      : (existing?.api_key_hint ?? "");

    const existingCountRow = await this.db.first<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM llm_providers`,
    );
    const isFirst = (existingCountRow?.cnt ?? 0) === 0;
    const makeDefault = Boolean(input.setAsDefault || isFirst || existing?.is_default === 1);
    const ts = this.now();

    const stmts: Array<{ sql: string; params?: unknown[] }> = [];
    if (makeDefault) {
      stmts.push({ sql: `UPDATE llm_providers SET is_default = 0 WHERE id != ?`, params: [id] });
    }
    stmts.push({
      sql: `INSERT INTO llm_providers (
        id, name, protocol, base_url, auth_mode, api_key_enc, api_key_hint,
        models_json, model_overrides_json, default_model, is_default, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        protocol = excluded.protocol,
        base_url = excluded.base_url,
        auth_mode = excluded.auth_mode,
        api_key_enc = excluded.api_key_enc,
        api_key_hint = excluded.api_key_hint,
        models_json = excluded.models_json,
        model_overrides_json = excluded.model_overrides_json,
        default_model = excluded.default_model,
        is_default = excluded.is_default,
        updated_at = excluded.updated_at`,
      params: [
        id,
        name,
        input.protocol,
        baseUrl,
        authMode,
        apiKeyEnc,
        apiKeyHint,
        JSON.stringify(models),
        JSON.stringify(modelOverrides),
        defaultModel,
        makeDefault ? 1 : 0,
        ts,
      ],
    });
    await this.db.batch(stmts);
    return this.getSnapshot();
  }

  async setDefault(providerId: string, model?: string): Promise<LlmConfigSnapshot> {
    const existing = await this.db.first<LlmProviderRow>(
      `SELECT * FROM llm_providers WHERE id = ?`,
      [providerId],
    );
    if (!existing) {
      throw new Error(`未找到模型供应商：${providerId}`);
    }
    const profile = rowToProfile(existing);
    const nextModel = model?.trim() || profile.defaultModel;
    const nextModels = profile.models.includes(nextModel)
      ? profile.models
      : [nextModel, ...profile.models];

    await this.db.batch([
      { sql: `UPDATE llm_providers SET is_default = 0` },
      {
        sql: `UPDATE llm_providers
              SET is_default = 1, default_model = ?, models_json = ?, updated_at = ?
              WHERE id = ?`,
        params: [nextModel, JSON.stringify(nextModels), this.now(), providerId],
      },
    ]);
    return this.getSnapshot();
  }

  async delete(providerId: string): Promise<LlmConfigSnapshot> {
    const existing = await this.db.first<LlmProviderRow>(
      `SELECT * FROM llm_providers WHERE id = ?`,
      [providerId],
    );
    if (!existing) return this.getSnapshot();

    await this.db.run(`DELETE FROM llm_providers WHERE id = ?`, [providerId]);
    if (existing.is_default === 1) {
      const next = await this.db.first<{ id: string }>(
        `SELECT id FROM llm_providers ORDER BY updated_at DESC LIMIT 1`,
      );
      if (next) {
        await this.db.run(`UPDATE llm_providers SET is_default = 1 WHERE id = ?`, [next.id]);
      }
    }
    return this.getSnapshot();
  }
}
