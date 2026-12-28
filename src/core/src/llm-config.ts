// 产品内置 LLM API 供应商配置服务（不进黑板/Vault，支持自定义端点、协议、密钥、模型，预留 OAuth 扩展）
import type {
  LlmApiProtocol,
  LlmAuthMode,
  LlmConfigSnapshot,
  LlmProviderProfile,
  LlmProviderUpsertInput,
} from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import { ulid } from "ulid";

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

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function deriveAesKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function encryptSecret(plain: string, secret?: string): Promise<string> {
  if (!plain) return "";
  if (!secret) return `plain:${plain}`;
  const key = await deriveAesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plain)),
  );
  return `aesgcm:v1:${toBase64(iv)}.${toBase64(cipher)}`;
}

async function decryptSecret(stored: string, secret?: string): Promise<string> {
  if (!stored) return "";
  if (stored.startsWith("plain:")) return stored.slice("plain:".length);
  if (stored.startsWith("aesgcm:v1:")) {
    if (!secret) {
      throw new Error("无法解密已加密的模型 API Key：缺少后端主密钥");
    }
    const body = stored.slice("aesgcm:v1:".length);
    const [ivB64, dataB64] = body.split(".");
    if (!ivB64 || !dataB64) throw new Error("已损坏的加密模型密钥格式");
    const key = await deriveAesKey(secret);
    const iv = new Uint8Array(fromBase64(ivB64));
    const data = new Uint8Array(fromBase64(dataB64));
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, data);
    return new TextDecoder().decode(plain);
  }
  return stored;
}

function normalizeEndpoint(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的 API 端点地址："${raw}"，请输入完整的 http(s):// URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`仅支持 http:// 或 https:// 协议端点，当前为 ${parsed.protocol}`);
  }
  return trimmed;
}

function normalizeModels(models: string[], defaultModel: string): { models: string[]; defaultModel: string } {
  const def = defaultModel.trim();
  if (!def) throw new Error("请填写默认模型 ID（例如 claude-sonnet-4-5、gpt-4.1、deepseek-chat）");
  const list = [...new Set([def, ...models.map((m) => m.trim()).filter(Boolean)])];
  return { models: list, defaultModel: def };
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
    updatedAt: r.updated_at,
  };
}

export interface LlmConfigServiceOptions {
  /** 可选加密主密钥（如 MASTER_SECRET）；设置后使用 Web Crypto AES-256-GCM 静态加密存储 API Key */
  encryptionSecret?: string;
  now?: () => number;
}

export class LlmConfigService {
  private readonly db: UnifiedDB;
  private readonly encryptionSecret?: string;
  private readonly now: () => number;

  constructor(db: UnifiedDB, opts: LlmConfigServiceOptions = {}) {
    this.db = db;
    this.encryptionSecret = opts.encryptionSecret;
    this.now = opts.now ?? (() => Date.now());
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
        models_json, default_model, is_default, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        protocol = excluded.protocol,
        base_url = excluded.base_url,
        auth_mode = excluded.auth_mode,
        api_key_enc = excluded.api_key_enc,
        api_key_hint = excluded.api_key_hint,
        models_json = excluded.models_json,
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
