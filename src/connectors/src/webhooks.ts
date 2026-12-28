// 全渠道 Webhook 与 IM 适配器（HMAC-SHA256 验签 + Telegram + 通用 Webhook，纯 Web Crypto 实现）
import { constantTimeEqual } from "@pipa/core";

export interface ExternalSignal {
  source: string; // 'email' | 'telegram' | 'github' | 'webhook:<name>'
  idempotencyKey: string;
  sender: string;
  title: string;
  body: string;
  /** 可选明确目标项目 slug（如邮件子地址或 webhook ?project=xxx） */
  projectSlug?: string | null;
  tags: string[];
  rawMeta?: Record<string, unknown>;
}

/** Web Crypto HMAC-SHA256 验签（兼容 GitHub X-Hub-Signature-256 与自定义 X-Pipa-Signature） */
export async function verifyHmacSha256(
  rawBody: string,
  signatureHeader: string | null | undefined,
  secret: string,
): Promise<boolean> {
  if (!signatureHeader || !secret) return false;
  const provided = signatureHeader.trim().replace(/^sha256=/i, "").toLowerCase();
  if (!provided) return false;

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(rawBody));
  const expected = Array.from(new Uint8Array(mac))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return constantTimeEqual(provided, expected);
}

/** 生成 HMAC-SHA256 签名（用于测试与出站 Webhook 签名） */
export async function signHmacSha256(rawBody: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(rawBody));
  const hex = Array.from(new Uint8Array(mac))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256=${hex}`;
}

/** 解析 Telegram Bot Webhook Update */
export function normalizeTelegramUpdate(payload: unknown): ExternalSignal | null {
  if (!payload || typeof payload !== "object") return null;
  const u = payload as {
    update_id?: number;
    message?: {
      message_id?: number;
      text?: string;
      caption?: string;
      chat?: { id?: number | string; title?: string };
      from?: { username?: string; first_name?: string };
    };
  };
  const msg = u.message;
  const text = (msg?.text ?? msg?.caption ?? "").trim();
  if (!text) return null;

  // 支持前缀 "#<project-slug> 内容" 快速定向到某项目
  let projectSlug: string | null = null;
  let cleaned = text;
  const tagMatch = text.match(/^#([a-z0-9_-]+)\s+([\s\S]+)$/i);
  if (tagMatch) {
    projectSlug = tagMatch[1]!.toLowerCase();
    cleaned = tagMatch[2]!.trim();
  }

  const sender = msg?.from?.username
    ? `@${msg.from.username}`
    : (msg?.from?.first_name ?? `chat:${String(msg?.chat?.id ?? "unknown")}`);

  return {
    source: "telegram",
    idempotencyKey: `tg:${u.update_id ?? msg?.message_id ?? Date.now()}`,
    sender,
    title: `Telegram 来自 ${sender}`,
    body: cleaned,
    projectSlug,
    tags: ["inbox", "telegram"],
    rawMeta: { chatId: msg?.chat?.id },
  };
}

/** 归一化通用 Webhook（支持 GitHub / Linear / Stripe / 自定义） */
export function normalizeGenericWebhook(input: {
  source: string;
  rawBody: string;
  deliveryId?: string | null;
  eventHeader?: string | null;
  projectSlug?: string | null;
}): ExternalSignal {
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(input.rawBody) as Record<string, unknown>;
  } catch {
    parsed = null;
  }

  const eventName = input.eventHeader ?? (typeof parsed?.action === "string" ? parsed.action : "event");
  const title = `[${input.source}] ${eventName}`;
  const body = parsed ? "```json\n" + JSON.stringify(parsed, null, 2) + "\n```" : input.rawBody;
  const idem =
    input.deliveryId ??
    (typeof parsed?.id === "string" || typeof parsed?.id === "number"
      ? `${input.source}:${String(parsed.id)}`
      : `${input.source}:${eventName}:${input.rawBody.slice(0, 64)}`);

  return {
    source: `webhook:${input.source}`,
    idempotencyKey: idem,
    sender: input.source,
    title,
    body,
    projectSlug: input.projectSlug ?? null,
    tags: ["inbox", "webhook", input.source],
    rawMeta: { event: eventName },
  };
}
