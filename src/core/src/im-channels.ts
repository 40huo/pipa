// IM 推送与无公网入站通道配置存储（飞书 / 钉钉 / Telegram / Generic Webhook），与 LLM 配置同构采用静态加密 + 脱敏返回
import type {
  ImChannelKind,
  ImChannelProfile,
  ImChannelUpsertInput,
  ImIngressMode,
} from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import { ulid } from "ulid";
import { maskApiKey } from "./llm-config.ts";

interface ImChannelRow {
  id: string;
  name: string;
  kind: ImChannelKind;
  endpoint_url: string;
  chat_id: string;
  secret_enc: string;
  secret_hint: string;
  enabled: number;
  ingress_mode?: string | null;
  app_id?: string | null;
  allowed_sender_ids_json?: string | null;
  ingress_cursor?: string | null;
  updated_at: number;
}

export interface StoredImChannel extends ImChannelProfile {
  secret: string;
}

function normalizeIngressMode(kind: ImChannelKind, raw?: string | null): ImIngressMode {
  const mode = (raw?.trim() || "webhook") as ImIngressMode;
  if (mode !== "webhook" && mode !== "polling" && mode !== "stream") {
    throw new Error(`INVALID_INGRESS_MODE：不支持的入站模式 "${String(raw)}"`);
  }
  if (mode === "polling" && kind !== "telegram") {
    throw new Error(`INVALID_INGRESS_MODE：仅 Telegram 通道支持 polling 长轮询模式`);
  }
  if (mode === "stream" && kind !== "feishu" && kind !== "dingtalk") {
    throw new Error(`INVALID_INGRESS_MODE：仅飞书与钉钉通道支持 stream 长连接模式`);
  }
  return mode;
}

function parseAllowedSenderIds(raw?: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.map((item) => String(item).trim()).filter(Boolean))];
  } catch {
    return [];
  }
}

function sanitizeAllowedSenderIds(input?: string[]): string[] {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.map((item) => String(item).trim()).filter(Boolean))];
}

function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  return btoa(s);
}

function base64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function deriveKey(secret: string): Promise<CryptoKey> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", hash, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function encryptSecret(plain: string, secret?: string): Promise<string> {
  if (!plain) return "";
  if (!secret) return `plain:${bytesToBase64(new TextEncoder().encode(plain))}`;
  const key = await deriveKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(plain),
  );
  return `aesgcm:${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(ct))}`;
}

async function decryptSecret(stored: string, secret?: string): Promise<string> {
  if (!stored) return "";
  if (stored.startsWith("plain:")) {
    return new TextDecoder().decode(base64ToBytes(stored.slice("plain:".length)));
  }
  if (stored.startsWith("aesgcm:")) {
    if (!secret) return "";
    const parts = stored.split(":");
    if (parts.length !== 3) return "";
    const key = await deriveKey(secret);
    const iv = base64ToBytes(parts[1]!);
    const ct = base64ToBytes(parts[2]!);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      ct as BufferSource,
    );
    return new TextDecoder().decode(plain);
  }
  return stored;
}

function rowToProfile(r: ImChannelRow): ImChannelProfile {
  const mode = (r.ingress_mode === "polling" || r.ingress_mode === "stream"
    ? r.ingress_mode
    : "webhook") as ImIngressMode;
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    endpointUrl: r.endpoint_url,
    chatId: r.chat_id,
    hasSecret: Boolean(r.secret_enc),
    secretHint: r.secret_hint,
    enabled: Boolean(r.enabled),
    ingressMode: mode,
    appId: r.app_id ?? "",
    allowedSenderIds: parseAllowedSenderIds(r.allowed_sender_ids_json),
    ingressCursor: r.ingress_cursor ?? null,
    updatedAt: r.updated_at,
  };
}

export class ImChannelService {
  private readonly db: UnifiedDB;
  private readonly encryptionSecret?: string;
  private readonly now: () => number;

  constructor(
    db: UnifiedDB,
    opts: { encryptionSecret?: string; now?: () => number } = {},
  ) {
    this.db = db;
    this.encryptionSecret = opts.encryptionSecret;
    this.now = opts.now ?? (() => Date.now());
  }

  async upsert(input: ImChannelUpsertInput): Promise<ImChannelProfile> {
    const id = input.id?.trim() || ulid();
    const existing = await this.db.first<ImChannelRow>(
      `SELECT * FROM im_channels WHERE id = ?`,
      [id],
    );
    const ts = this.now();

    let secretEnc = existing?.secret_enc ?? "";
    let secretHint = existing?.secret_hint ?? "";
    if (input.secret !== undefined && input.secret.trim().length > 0) {
      const clean = input.secret.trim();
      secretEnc = await encryptSecret(clean, this.encryptionSecret);
      secretHint = maskApiKey(clean);
    }

    const enabled = input.enabled ?? (existing ? Boolean(existing.enabled) : true);
    const ingressMode = normalizeIngressMode(
      input.kind,
      input.ingressMode ?? (existing?.kind === input.kind ? existing.ingress_mode : "webhook"),
    );
    const appId = input.appId !== undefined ? input.appId.trim() : (existing?.app_id ?? "");
    const allowedSenderIds =
      input.allowedSenderIds !== undefined
        ? sanitizeAllowedSenderIds(input.allowedSenderIds)
        : parseAllowedSenderIds(existing?.allowed_sender_ids_json);
    const allowedSenderIdsJson = JSON.stringify(allowedSenderIds);

    if (existing) {
      await this.db.run(
        `UPDATE im_channels
         SET name = ?, kind = ?, endpoint_url = ?, chat_id = ?,
             secret_enc = ?, secret_hint = ?, enabled = ?,
             ingress_mode = ?, app_id = ?, allowed_sender_ids_json = ?, updated_at = ?
         WHERE id = ?`,
        [
          input.name.trim(),
          input.kind,
          input.endpointUrl.trim(),
          input.chatId?.trim() ?? existing.chat_id,
          secretEnc,
          secretHint,
          enabled ? 1 : 0,
          ingressMode,
          appId,
          allowedSenderIdsJson,
          ts,
          id,
        ],
      );
    } else {
      await this.db.run(
        `INSERT INTO im_channels (
          id, name, kind, endpoint_url, chat_id, secret_enc, secret_hint, enabled,
          ingress_mode, app_id, allowed_sender_ids_json, ingress_cursor, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        [
          id,
          input.name.trim(),
          input.kind,
          input.endpointUrl.trim(),
          input.chatId?.trim() ?? "",
          secretEnc,
          secretHint,
          enabled ? 1 : 0,
          ingressMode,
          appId,
          allowedSenderIdsJson,
          ts,
        ],
      );
    }

    const row = (await this.db.first<ImChannelRow>(`SELECT * FROM im_channels WHERE id = ?`, [id]))!;
    return rowToProfile(row);
  }

  async listProfiles(): Promise<ImChannelProfile[]> {
    const rows = await this.db.query<ImChannelRow>(
      `SELECT * FROM im_channels ORDER BY updated_at DESC`,
    );
    return rows.map(rowToProfile);
  }

  async listStored(onlyEnabled = true): Promise<StoredImChannel[]> {
    const rows = onlyEnabled
      ? await this.db.query<ImChannelRow>(
          `SELECT * FROM im_channels WHERE enabled = 1 ORDER BY updated_at DESC`,
        )
      : await this.db.query<ImChannelRow>(`SELECT * FROM im_channels ORDER BY updated_at DESC`);
    const out: StoredImChannel[] = [];
    for (const r of rows) {
      out.push({
        ...rowToProfile(r),
        secret: await decryptSecret(r.secret_enc, this.encryptionSecret),
      });
    }
    return out;
  }

  async getStored(id: string): Promise<StoredImChannel | null> {
    const row = await this.db.first<ImChannelRow>(`SELECT * FROM im_channels WHERE id = ?`, [id]);
    if (!row) return null;
    return {
      ...rowToProfile(row),
      secret: await decryptSecret(row.secret_enc, this.encryptionSecret),
    };
  }

  /** 持久化入站轮询/流式断点游标（如 Telegram getUpdates offset），崩溃重启后幂等续传 */
  async updateIngressCursor(id: string, cursor: string | null): Promise<void> {
    await this.db.run(
      `UPDATE im_channels SET ingress_cursor = ?, updated_at = ? WHERE id = ?`,
      [cursor, this.now(), id],
    );
  }

  async delete(id: string): Promise<boolean> {
    const res = await this.db.run(`DELETE FROM im_channels WHERE id = ?`, [id]);
    return res.changes > 0;
  }
}
