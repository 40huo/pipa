// 出站 IM Webhook 推送通道（飞书 / 钉钉 / Telegram / Generic Signed Webhook）
import type { PushNotification } from "@pipa/protocol";
import type { StoredImChannel } from "@pipa/core";
import { signHmacSha256 } from "./webhooks.ts";

export interface ImPushSendOptions {
  /** 可选原生线程回复关联原消息 ID（飞书 / 钉钉 / Telegram / Webhook） */
  replyToMessageId?: string;
}

export interface ImPushDeliveryResult {
  channelId: string;
  kind: StoredImChannel["kind"];
  ok: boolean;
  status?: number;
  externalRef?: string;
  error?: string;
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

/** 按目标 IM 协议格式向单一通道投递推送通知（支持注入 fetchImpl 离线测试与线程回复关联） */
export async function sendImPush(
  channel: StoredImChannel,
  msg: PushNotification,
  fetchImpl: typeof fetch = fetch,
  nowMs = Date.now(),
  opts?: ImPushSendOptions,
): Promise<ImPushDeliveryResult> {
  const urgencyLabel =
    msg.urgency === "critical" ? "🚨 [紧急]" : msg.urgency === "silent" ? "📝" : "🔔";
  const textLine = `${urgencyLabel} ${msg.title}\n\n${msg.body}`;
  const replyToMessageId = opts?.replyToMessageId?.trim() || undefined;

  try {
    if (channel.kind === "feishu") {
      const isOpenApiMessages =
        /\/open-apis\/im\/v1\/messages\/?(\?.*)?$/.test(channel.endpointUrl);
      if (isOpenApiMessages && replyToMessageId) {
        const [base, query] = channel.endpointUrl.split("?");
        const replyUrl = `${base!.replace(/\/+$/, "")}/${encodeURIComponent(replyToMessageId)}/reply${query ? `?${query}` : ""}`;
        const res = await fetchImpl(replyUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            msg_type: "text",
            content: JSON.stringify({ text: textLine }),
          }),
        });
        const text = await res.text();
        return {
          channelId: channel.id,
          kind: channel.kind,
          ok: res.ok,
          status: res.status,
          externalRef: res.ok ? `feishu:${nowMs}` : undefined,
          error: res.ok ? undefined : `HTTP ${res.status}: ${text.slice(0, 160)}`,
        };
      }
      const payload: Record<string, unknown> = {
        msg_type: "text",
        content: { text: textLine },
      };
      if (replyToMessageId) {
        payload.reply_to_message_id = replyToMessageId;
      }
      if (channel.secret) {
        const timestamp = String(Math.floor(nowMs / 1000));
        // 飞书自定义机器人签名规范：以 `${timestamp}\n${secret}` 为 key，空消息 HMAC-SHA256 Base64
        payload.timestamp = timestamp;
        payload.sign = await hmacBase64(`${timestamp}\n${channel.secret}`, "");
      }
      const res = await fetchImpl(channel.endpointUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const text = await res.text();
      return {
        channelId: channel.id,
        kind: channel.kind,
        ok: res.ok,
        status: res.status,
        externalRef: res.ok ? `feishu:${nowMs}` : undefined,
        error: res.ok ? undefined : `HTTP ${res.status}: ${text.slice(0, 160)}`,
      };
    }

    if (channel.kind === "dingtalk") {
      let url = channel.endpointUrl;
      if (channel.secret) {
        const timestamp = String(nowMs);
        const sign = encodeURIComponent(
          await hmacBase64(channel.secret, `${timestamp}\n${channel.secret}`),
        );
        const sep = url.includes("?") ? "&" : "?";
        url = `${url}${sep}timestamp=${timestamp}&sign=${sign}`;
      }
      const payload: Record<string, unknown> = {
        msgtype: "markdown",
        markdown: { title: msg.title, text: `### ${urgencyLabel} ${msg.title}\n\n${msg.body}` },
      };
      if (replyToMessageId) {
        payload.reply_to_message_id = replyToMessageId;
      }
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const text = await res.text();
      return {
        channelId: channel.id,
        kind: channel.kind,
        ok: res.ok,
        status: res.status,
        externalRef: res.ok ? `dingtalk:${nowMs}` : undefined,
        error: res.ok ? undefined : `HTTP ${res.status}: ${text.slice(0, 160)}`,
      };
    }

    if (channel.kind === "telegram") {
      const payload: Record<string, unknown> = {
        chat_id: channel.chatId,
        text: textLine,
      };
      if (replyToMessageId) {
        payload.reply_to_message_id = /^\d+$/.test(replyToMessageId)
          ? Number(replyToMessageId)
          : replyToMessageId;
      }
      const res = await fetchImpl(channel.endpointUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const text = await res.text();
      return {
        channelId: channel.id,
        kind: channel.kind,
        ok: res.ok,
        status: res.status,
        externalRef: res.ok ? `telegram:${nowMs}` : undefined,
        error: res.ok ? undefined : `HTTP ${res.status}: ${text.slice(0, 160)}`,
      };
    }

    // generic signed webhook
    const rawBody = JSON.stringify({
      event: "pipa.notification",
      sentAt: nowMs,
      notification: msg,
      ...(replyToMessageId ? { replyToMessageId } : {}),
    });
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (channel.secret) {
      headers["x-pipa-signature"] = await signHmacSha256(rawBody, channel.secret);
    }
    const res = await fetchImpl(channel.endpointUrl, {
      method: "POST",
      headers,
      body: rawBody,
    });
    const text = await res.text();
    return {
      channelId: channel.id,
      kind: channel.kind,
      ok: res.ok,
      status: res.status,
      externalRef: res.ok ? `webhook:${nowMs}` : undefined,
      error: res.ok ? undefined : `HTTP ${res.status}: ${text.slice(0, 160)}`,
    };
  } catch (err) {
    return {
      channelId: channel.id,
      kind: channel.kind,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function broadcastImPush(
  channels: readonly StoredImChannel[],
  msg: PushNotification,
  opts: { channelIds?: readonly string[]; fetchImpl?: typeof fetch; nowMs?: number } = {},
): Promise<ImPushDeliveryResult[]> {
  const wanted =
    opts.channelIds && opts.channelIds.length > 0 ? new Set(opts.channelIds) : null;
  const targets = channels.filter(
    (c) => c.enabled && (!wanted || wanted.has(c.id)),
  );
  const results: ImPushDeliveryResult[] = [];
  for (const ch of targets) {
    results.push(await sendImPush(ch, msg, opts.fetchImpl ?? fetch, opts.nowMs ?? Date.now()));
  }
  return results;
}
