// 全渠道 Webhook 与 IM 适配器（HMAC-SHA256 验签 + 飞书 / 钉钉 / Telegram / 通用 Webhook，纯 Web Crypto 实现）
import { constantTimeEqual } from "@pipa/core";

export interface ImReplyTarget {
  channelKind: "feishu" | "dingtalk" | "telegram";
  chatId?: string;
  replyToMessageId?: string;
  senderId?: string;
}

export interface ExternalSignal {
  source: string; // 'email' | 'feishu' | 'dingtalk' | 'telegram' | 'github' | 'webhook:<name>'
  idempotencyKey: string;
  sender: string;
  title: string;
  body: string;
  /** 可选明确目标项目 slug（如邮件子地址、#slug 前缀或 webhook ?project=xxx） */
  projectSlug?: string | null;
  tags: string[];
  rawMeta?: Record<string, unknown>;
  /** IM 双向回推目标元数据（仅通过本机已配置的 im_channels 投递，绝不盲调外部回调 URL） */
  replyTarget?: ImReplyTarget;
}

function extractProjectPrefix(text: string): { projectSlug: string | null; cleaned: string } {
  const tagMatch = text.match(/^#([a-z0-9_-]+)\s+([\s\S]+)$/i);
  if (!tagMatch) return { projectSlug: null, cleaned: text };
  return { projectSlug: tagMatch[1]!.toLowerCase(), cleaned: tagMatch[2]!.trim() };
}

async function hmacBase64(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  const bytes = new Uint8Array(mac);
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  return btoa(s);
}

/** 校验钉钉机器人回调签名（HMAC-SHA256 Base64 over `${timestamp}\n${secret}`） */
export async function verifyDingtalkTimestampSign(
  timestamp: string | null | undefined,
  sign: string | null | undefined,
  secret: string,
): Promise<boolean> {
  if (!timestamp || !sign || !secret) return false;
  const expected = await hmacBase64(secret, `${timestamp}\n${secret}`);
  return constantTimeEqual(sign.trim(), expected);
}

/** 校验飞书事件回调 verification token（兼容 v1 token 与 v2 header.token） */
export function verifyFeishuToken(payload: unknown, expectedToken: string): boolean {
  if (!payload || typeof payload !== "object" || !expectedToken) return false;
  const obj = payload as { token?: unknown; header?: { token?: unknown } };
  const token =
    typeof obj.header?.token === "string"
      ? obj.header.token
      : typeof obj.token === "string"
        ? obj.token
        : "";
  if (!token) return false;
  return constantTimeEqual(token, expectedToken);
}

/** 校验飞书事件回调 Encrypt Key 签名（SHA-256 over timestamp + nonce + encryptKey + rawBody） */
export async function verifyFeishuSignature(
  timestamp: string | null | undefined,
  nonce: string | null | undefined,
  rawBody: string,
  signature: string | null | undefined,
  encryptKey: string,
): Promise<boolean> {
  if (!timestamp || !nonce || !signature || !encryptKey) return false;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${timestamp}${nonce}${encryptKey}${rawBody}`),
  );
  const expected = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return constantTimeEqual(signature.trim().toLowerCase(), expected);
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

/** 解析飞书事件回调（支持 URL verification challenge 与 im.message.receive_v1 文本消息） */
export function normalizeFeishuEvent(payload: unknown): {
  challenge?: string;
  signal: ExternalSignal | null;
} {
  if (!payload || typeof payload !== "object") return { signal: null };
  const p = payload as {
    type?: string;
    challenge?: string;
    header?: { event_id?: string; event_type?: string };
    event?: {
      sender?: { sender_id?: { open_id?: string; user_id?: string } };
      message?: {
        message_id?: string;
        chat_id?: string;
        message_type?: string;
        content?: string;
        parent_id?: string;
        root_id?: string;
      };
    };
  };

  if (p.type === "url_verification" && typeof p.challenge === "string") {
    return { challenge: p.challenge, signal: null };
  }

  const eventType = p.header?.event_type;
  if (eventType && eventType !== "im.message.receive_v1") {
    return { signal: null };
  }

  const msg = p.event?.message;
  if (!msg) return { signal: null };
  let rawText = "";
  if (typeof msg.content === "string") {
    try {
      const parsed = JSON.parse(msg.content) as { text?: unknown };
      rawText = typeof parsed.text === "string" ? parsed.text : msg.content;
    } catch {
      rawText = msg.content;
    }
  }
  const text = rawText.replace(/@_user_\d+\s*/g, "").trim();
  if (!text) return { signal: null };

  const { projectSlug, cleaned } = extractProjectPrefix(text);
  const senderId =
    p.event?.sender?.sender_id?.user_id ?? p.event?.sender?.sender_id?.open_id ?? "feishu-user";
  const idemId = p.header?.event_id ?? msg.message_id ?? String(Date.now());

  const quotedMessageId = msg.parent_id ?? msg.root_id;
  return {
    signal: {
      source: "feishu",
      idempotencyKey: `feishu:${idemId}`,
      sender: senderId,
      title: `飞书来自 ${senderId}`,
      body: cleaned,
      projectSlug,
      tags: ["inbox", "feishu"],
      rawMeta: {
        chatId: msg.chat_id,
        messageId: msg.message_id,
        ...(quotedMessageId ? { quotedMessageId } : {}),
      },
      replyTarget: {
        channelKind: "feishu",
        chatId: msg.chat_id,
        replyToMessageId: msg.message_id,
        senderId,
      },
    },
  };
}

/** 解析钉钉企业机器人消息回调 */
export function normalizeDingtalkEvent(payload: unknown): ExternalSignal | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as {
    msgId?: string;
    msgtype?: string;
    conversationId?: string;
    senderNick?: string;
    senderStaffId?: string;
    senderId?: string;
    originalMsgId?: string;
    quoteMessageId?: string;
    text?: { content?: string; repliedMsgId?: string };
  };
  const text = (p.text?.content ?? "").trim();
  if (!text) return null;

  const { projectSlug, cleaned } = extractProjectPrefix(text);
  const sender = p.senderNick ?? p.senderStaffId ?? p.senderId ?? "dingtalk-user";
  const senderId = p.senderStaffId ?? p.senderId;
  const quotedMessageId = p.originalMsgId ?? p.quoteMessageId ?? p.text?.repliedMsgId;

  return {
    source: "dingtalk",
    idempotencyKey: `dingtalk:${p.msgId ?? `${p.conversationId ?? "dm"}:${cleaned.slice(0, 64)}`}`,
    sender,
    title: `钉钉来自 ${sender}`,
    body: cleaned,
    projectSlug,
    tags: ["inbox", "dingtalk"],
    rawMeta: {
      conversationId: p.conversationId,
      msgId: p.msgId,
      ...(quotedMessageId ? { quotedMessageId } : {}),
    },
    replyTarget: {
      channelKind: "dingtalk",
      chatId: p.conversationId,
      replyToMessageId: p.msgId,
      senderId,
    },
  };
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
      from?: { username?: string; first_name?: string; id?: number | string };
      reply_to_message?: { message_id?: number };
    };
  };
  const msg = u.message;
  const text = (msg?.text ?? msg?.caption ?? "").trim();
  if (!text) return null;

  // 支持前缀 "#<project-slug> 内容" 快速定向到某项目
  const { projectSlug, cleaned } = extractProjectPrefix(text);

  const sender = msg?.from?.username
    ? `@${msg.from.username}`
    : (msg?.from?.first_name ?? `chat:${String(msg?.chat?.id ?? "unknown")}`);
  const chatId = msg?.chat?.id != null ? String(msg.chat.id) : undefined;
  const quotedMessageId =
    msg?.reply_to_message?.message_id != null ? String(msg.reply_to_message.message_id) : undefined;

  return {
    source: "telegram",
    idempotencyKey: `tg:${u.update_id ?? msg?.message_id ?? Date.now()}`,
    sender,
    title: `Telegram 来自 ${sender}`,
    body: cleaned,
    projectSlug,
    tags: ["inbox", "telegram"],
    rawMeta: {
      chatId: msg?.chat?.id,
      messageId: msg?.message_id,
      ...(quotedMessageId ? { quotedMessageId } : {}),
    },
    replyTarget: {
      channelKind: "telegram",
      chatId,
      replyToMessageId: msg?.message_id != null ? String(msg.message_id) : undefined,
      senderId: msg?.from?.id != null ? String(msg.from.id) : undefined,
    },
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
