import type { Bus } from "./bus.ts";
import type { Clock } from "./clock.ts";
import type { NotifyChannelConfig } from "./config.ts";

import type { NotifyChannelView } from "./contract.ts";
export type { NotifyChannelView } from "./contract.ts";

const DEFAULT_LEVELS: ("info" | "ask" | "urgent")[] = ["ask", "urgent"];

/** 校验推送 Webhook URL：仅允许 http / https，返回合法 URL 对象。 */
export function parseWebhookUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error("Webhook 地址格式不合法");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Webhook 地址仅支持 http 或 https 协议");
  }
  return url;
}

/** 面向前端的安全只读视图：只返回主机名，不把带令牌的完整路径/查询串吐回页面。 */
export function notifyChannelView(cfg?: NotifyChannelConfig): NotifyChannelView {
  let webhookHost: string | undefined;
  if (cfg?.webhookUrl) {
    try {
      webhookHost = new URL(cfg.webhookUrl).host;
    } catch {
      webhookHost = undefined;
    }
  }
  return {
    enabled: cfg?.enabled === true,
    webhookConfigured: !!cfg?.webhookUrl,
    ...(webhookHost ? { webhookHost } : {}),
    levels: cfg?.levels?.length ? [...cfg.levels] : [...DEFAULT_LEVELS],
  };
}

export interface WebhookPayload {
  title: string;
  text: string;
  level: "info" | "ask" | "urgent";
  taskId?: string;
  decisionId?: string;
  at: string;
}

async function postWebhook(url: string, payload: WebhookPayload, fetchFn: typeof fetch = fetch): Promise<void> {
  parseWebhookUrl(url);
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      redirect: "manual",
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    // 网络异常可能包含完整 URL，不传播到请求回执或日志。
    throw new Error("Webhook 连接失败或超时，请检查地址与网络");
  }
  // 只消费状态，不读取接收端正文。
  await res.body?.cancel().catch(() => {});
  if (!res.ok) throw new Error(`推送通道返回 HTTP ${res.status}`);
}

export async function sendTestNotification(cfg: NotifyChannelConfig | undefined, clock: Clock, fetchFn: typeof fetch = fetch): Promise<void> {
  if (!cfg?.webhookUrl) throw new Error("请先填写并保存 Webhook 地址");
  await postWebhook(
    cfg.webhookUrl,
    {
      title: "pipa 推送通道测试",
      text: "如果你看到了这条消息，说明推送通道已连通。",
      level: "ask",
      at: clock.stamp(),
    },
    fetchFn,
  );
}

/**
 * 订阅内核总线通知，按配置把命中级别的通知转发到用户配置的 Webhook。
 * 推送失败绝不阻塞内核，也不在日志里打印完整 URL（可能含令牌）。
 */
export function attachNotifyChannel(
  bus: Bus,
  getConfig: () => NotifyChannelConfig | undefined,
  clock: Clock,
  fetchFn: typeof fetch = fetch,
): () => void {
  return bus.on((event) => {
    if (event.type !== "notification") return;
    const cfg = getConfig();
    if (!cfg?.enabled || !cfg.webhookUrl) return;
    const data = (event.data ?? {}) as Partial<WebhookPayload>;
    const level = data.level === "urgent" || data.level === "ask" || data.level === "info" ? data.level : "info";
    const allowed = cfg.levels?.length ? cfg.levels : DEFAULT_LEVELS;
    if (!allowed.includes(level)) return;
    const payload: WebhookPayload = {
      title: String(data.title ?? "pipa 通知"),
      text: String(data.text ?? ""),
      level,
      ...(data.taskId ? { taskId: data.taskId } : {}),
      ...(data.decisionId ? { decisionId: data.decisionId } : {}),
      at: clock.stamp(),
    };
    void postWebhook(cfg.webhookUrl, payload, fetchFn).catch((error: unknown) => {
      console.error("[notify] 推送通道发送失败：", error instanceof Error ? error.message : "unknown error");
    });
  });
}
