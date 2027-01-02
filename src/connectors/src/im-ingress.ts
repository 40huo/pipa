// 无公网域名 IM 入站传输层：
// - Telegram Long Polling（getUpdates + 持久化 offset 断点 + 指数退避 + 优雅停机取消）
// - 飞书 / 钉钉轻量长连接客户端（协议端点协商 + 注入式 WebSocket 传输抽象 + 心跳与断线重连，零第三方重 SDK）
import type { ImIngressRuntimeStatus } from "@pipa/protocol";
import type { StoredImChannel } from "@pipa/core";
import { deriveTelegramApiBase } from "./im-cards.ts";
import {
  normalizeDingtalkCardCallback,
  normalizeDingtalkEvent,
  normalizeFeishuCardCallback,
  normalizeFeishuEvent,
  normalizeTelegramCallbackQuery,
  normalizeTelegramUpdate,
  type ExternalSignal,
  type ImCardCallbackEvent,
} from "./webhooks.ts";

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function computeBackoffMs(attempt: number, baseMs: number, maxMs: number): number {
  const safeAttempt = Math.max(1, attempt);
  return Math.min(maxMs, baseMs * 2 ** (safeAttempt - 1));
}

// ============================================================
// 1. Telegram Long Polling 客户端（getUpdates）
// ============================================================

export interface TelegramPollingClientOptions {
  channel: StoredImChannel;
  fetchImpl?: typeof fetch;
  now?: () => number;
  pollTimeoutSec?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  initialOffset?: number;
  onSaveOffset?: (offset: number) => Promise<void> | void;
  onMessage: (signal: ExternalSignal, channel: StoredImChannel) => Promise<void> | void;
  onCardCallback: (
    callback: ImCardCallbackEvent,
    channel: StoredImChannel,
  ) => Promise<unknown> | unknown;
  onStatusChange?: (status: ImIngressRuntimeStatus) => void;
}

export class TelegramPollingClient {
  private readonly opts: TelegramPollingClientOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly pollTimeoutSec: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private stopped = true;
  private offset: number | undefined;
  private status: ImIngressRuntimeStatus;

  constructor(opts: TelegramPollingClientOptions) {
    this.opts = opts;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? (() => Date.now());
    this.pollTimeoutSec = opts.pollTimeoutSec ?? 25;
    this.baseBackoffMs = opts.baseBackoffMs ?? 1_000;
    this.maxBackoffMs = opts.maxBackoffMs ?? 30_000;

    const parsedCursor =
      opts.initialOffset ??
      (opts.channel.ingressCursor && /^\d+$/.test(opts.channel.ingressCursor.trim())
        ? Number(opts.channel.ingressCursor.trim())
        : undefined);
    this.offset = parsedCursor !== undefined && Number.isFinite(parsedCursor) ? parsedCursor : undefined;

    this.status = {
      channelId: opts.channel.id,
      kind: opts.channel.kind,
      ingressMode: "polling",
      state: "idle",
      lastEventAt: null,
      lastError: null,
      reconnectAttempts: 0,
      cursor: this.offset !== undefined ? String(this.offset) : null,
    };
  }

  getStatus(): ImIngressRuntimeStatus {
    return { ...this.status };
  }

  getOffset(): number | undefined {
    return this.offset;
  }

  private setStatus(patch: Partial<ImIngressRuntimeStatus>): void {
    this.status = {
      ...this.status,
      ...patch,
      cursor: this.offset !== undefined ? String(this.offset) : null,
    };
    this.opts.onStatusChange?.(this.getStatus());
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.abortController = new AbortController();
    this.setStatus({ state: "connecting", lastError: null });
    this.loopPromise = this.runLoop(this.abortController.signal);
  }

  async stop(): Promise<void> {
    if (this.stopped && !this.loopPromise) return;
    this.stopped = true;
    this.abortController?.abort();
    const pending = this.loopPromise;
    this.loopPromise = null;
    if (pending) {
      await pending.catch(() => {});
    }
    this.abortController = null;
    this.setStatus({ state: "stopped" });
  }

  private async runLoop(signal: AbortSignal): Promise<void> {
    const apiBase = deriveTelegramApiBase(this.opts.channel.endpointUrl);
    const getUpdatesUrl = `${apiBase}/getUpdates`;

    while (!this.stopped && !signal.aborted) {
      try {
        const body: Record<string, unknown> = {
          timeout: this.pollTimeoutSec,
          allowed_updates: ["message", "callback_query"],
        };
        if (this.offset !== undefined) {
          body.offset = this.offset;
        }
        const res = await this.fetchImpl(getUpdatesUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal,
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(`Telegram getUpdates HTTP ${res.status}: ${text.slice(0, 140)}`);
        }
        const json = (await res.json()) as {
          ok?: boolean;
          description?: string;
          result?: Array<{ update_id?: number; [k: string]: unknown }>;
        };
        if (!json || json.ok === false || !Array.isArray(json.result)) {
          throw new Error(json?.description || "Telegram getUpdates 返回非法载荷");
        }

        this.setStatus({
          state: "connected",
          reconnectAttempts: 0,
          lastError: null,
        });

        for (const update of json.result) {
          if (this.stopped || signal.aborted) break;
          const cardCb = normalizeTelegramCallbackQuery(update);
          if (cardCb) {
            await this.opts.onCardCallback(cardCb, this.opts.channel);
          } else {
            const msgSignal = normalizeTelegramUpdate(update);
            if (msgSignal) {
              await this.opts.onMessage(msgSignal, this.opts.channel);
            }
          }
          if (typeof update.update_id === "number" && Number.isFinite(update.update_id)) {
            const nextOffset = update.update_id + 1;
            if (this.offset === undefined || nextOffset > this.offset) {
              this.offset = nextOffset;
              await this.opts.onSaveOffset?.(nextOffset);
            }
          }
          this.setStatus({ lastEventAt: this.now() });
        }
      } catch (err) {
        if (this.stopped || signal.aborted) break;
        const attempts = this.status.reconnectAttempts + 1;
        const message = err instanceof Error ? err.message : String(err);
        this.setStatus({
          state: "reconnecting",
          reconnectAttempts: attempts,
          lastError: message.slice(0, 240),
        });
        const waitMs = computeBackoffMs(attempts, this.baseBackoffMs, this.maxBackoffMs);
        await abortableSleep(waitMs, signal);
      }
    }
  }
}

// ============================================================
// 2. 飞书 / 钉钉轻量长连接客户端（注入式 WebSocket 传输抽象）
// ============================================================

export interface ImStreamSocket {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  onOpen(cb: () => void): void;
  onMessage(cb: (data: string | Uint8Array) => void): void;
  onClose(cb: (ev: { code?: number; reason?: string }) => void): void;
  onError(cb: (err: unknown) => void): void;
}

export type ImStreamTransportFactory = (
  url: string,
  opts?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<ImStreamSocket> | ImStreamSocket;

/** 默认原生 WebSocket 传输实现（直接复用 Bun / Web Standard WebSocket，零额外依赖） */
export function createNativeWebSocketTransport(): ImStreamTransportFactory {
  return (url) => {
    const ws = new WebSocket(url);
    return {
      send(data) {
        ws.send(typeof data === "string" ? data : (data as BufferSource));
      },
      close(code, reason) {
        ws.close(code, reason);
      },
      onOpen(cb) {
        ws.addEventListener("open", () => cb());
      },
      onMessage(cb) {
        ws.addEventListener("message", (ev) => {
          if (typeof ev.data === "string") {
            cb(ev.data);
          } else if (ev.data instanceof ArrayBuffer) {
            cb(new Uint8Array(ev.data));
          } else if (ArrayBuffer.isView(ev.data)) {
            cb(new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength));
          }
        });
      },
      onClose(cb) {
        ws.addEventListener("close", (ev) => cb({ code: ev.code, reason: ev.reason }));
      },
      onError(cb) {
        ws.addEventListener("error", (ev) => cb(ev));
      },
    };
  };
}

export interface ImStreamEndpointInfo {
  wsUrl: string;
  pingIntervalMs?: number;
}

/** 按飞书 / 钉钉官方长连接协议规范获取 WebSocket 接入点（支持 ws(s):// 直连或 HTTP 票据协商） */
export async function resolveImStreamEndpoint(
  channel: StoredImChannel,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<ImStreamEndpointInfo> {
  const configured = channel.endpointUrl.trim();
  if (/^wss?:\/\//i.test(configured)) {
    return { wsUrl: configured };
  }

  if (channel.kind === "dingtalk") {
    const clientId = channel.appId?.trim();
    const clientSecret = channel.secret.trim();
    if (!clientId || !clientSecret) {
      throw new Error("钉钉 Stream 长连接需要配置 App ID（Client ID）与签名密钥（Client Secret）");
    }
    const res = await fetchImpl("https://api.dingtalk.com/v1.0/gateway/connections/open", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        clientId,
        clientSecret,
        subscriptions: [
          { type: "EVENT", topic: "*" },
          { type: "CALLBACK", topic: "/v1.0/im/bot/messages/get" },
          { type: "CALLBACK", topic: "/v1.0/card/instances/callback" },
        ],
        ua: "pipa-stream/1.0",
      }),
      signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`钉钉 Stream 握手失败 HTTP ${res.status}: ${text.slice(0, 140)}`);
    }
    const data = (await res.json()) as { endpoint?: string; ticket?: string };
    if (!data?.endpoint || !data?.ticket) {
      throw new Error("钉钉 Stream 握手返回缺少 endpoint 或 ticket");
    }
    const sep = data.endpoint.includes("?") ? "&" : "?";
    return { wsUrl: `${data.endpoint}${sep}ticket=${encodeURIComponent(data.ticket)}` };
  }

  if (channel.kind === "feishu") {
    const appId = channel.appId?.trim();
    const appSecret = channel.secret.trim();
    if (!appId || !appSecret) {
      throw new Error("飞书长连接需要配置 App ID 与 App Secret");
    }
    const res = await fetchImpl("https://open.feishu.cn/callback/ws/endpoint", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ AppID: appId, AppSecret: appSecret }),
      signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`飞书长连接握手失败 HTTP ${res.status}: ${text.slice(0, 140)}`);
    }
    const body = (await res.json()) as {
      code?: number;
      msg?: string;
      data?: { URL?: string; ClientConfig?: { PingInterval?: number } };
    };
    if (body?.code !== 0 || !body?.data?.URL) {
      throw new Error(body?.msg || "飞书长连接握手未返回有效 WebSocket URL");
    }
    const pingSec = body.data.ClientConfig?.PingInterval;
    return {
      wsUrl: body.data.URL,
      pingIntervalMs:
        typeof pingSec === "number" && Number.isFinite(pingSec) && pingSec > 0
          ? pingSec * 1000
          : undefined,
    };
  }

  throw new Error(`通道类型 ${channel.kind} 不支持 Stream 长连接模式`);
}

export interface ImStreamClientOptions {
  channel: StoredImChannel;
  fetchImpl?: typeof fetch;
  transport?: ImStreamTransportFactory;
  now?: () => number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  pingIntervalMs?: number;
  onMessage: (signal: ExternalSignal, channel: StoredImChannel) => Promise<void> | void;
  onCardCallback: (
    callback: ImCardCallbackEvent,
    channel: StoredImChannel,
  ) => Promise<unknown> | unknown;
  onStatusChange?: (status: ImIngressRuntimeStatus) => void;
}

export class ImStreamClient {
  private readonly opts: ImStreamClientOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly transport: ImStreamTransportFactory;
  private readonly now: () => number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private abortController: AbortController | null = null;
  private activeSocket: ImStreamSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private loopPromise: Promise<void> | null = null;
  private stopped = true;
  private status: ImIngressRuntimeStatus;

  constructor(opts: ImStreamClientOptions) {
    this.opts = opts;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.transport = opts.transport ?? createNativeWebSocketTransport();
    this.now = opts.now ?? (() => Date.now());
    this.baseBackoffMs = opts.baseBackoffMs ?? 1_000;
    this.maxBackoffMs = opts.maxBackoffMs ?? 30_000;
    this.status = {
      channelId: opts.channel.id,
      kind: opts.channel.kind,
      ingressMode: "stream",
      state: "idle",
      lastEventAt: null,
      lastError: null,
      reconnectAttempts: 0,
    };
  }

  getStatus(): ImIngressRuntimeStatus {
    return { ...this.status };
  }

  private setStatus(patch: Partial<ImIngressRuntimeStatus>): void {
    this.status = { ...this.status, ...patch };
    this.opts.onStatusChange?.(this.getStatus());
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.abortController = new AbortController();
    this.setStatus({ state: "connecting", lastError: null });
    this.loopPromise = this.runLoop(this.abortController.signal);
  }

  async stop(): Promise<void> {
    if (this.stopped && !this.loopPromise) return;
    this.stopped = true;
    this.clearHeartbeat();
    this.abortController?.abort();
    try {
      this.activeSocket?.close(1000, "shutdown");
    } catch {
      // 关闭已断开连接时的异常忽略
    }
    this.activeSocket = null;
    const pending = this.loopPromise;
    this.loopPromise = null;
    if (pending) {
      await pending.catch(() => {});
    }
    this.abortController = null;
    this.setStatus({ state: "stopped" });
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private async runLoop(signal: AbortSignal): Promise<void> {
    while (!this.stopped && !signal.aborted) {
      try {
        const endpoint = await resolveImStreamEndpoint(this.opts.channel, this.fetchImpl, signal);
        if (this.stopped || signal.aborted) break;

        const socket = await this.transport(endpoint.wsUrl, { signal });
        this.activeSocket = socket;

        const pingMs = this.opts.pingIntervalMs ?? endpoint.pingIntervalMs ?? 0;

        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const finish = (err?: unknown) => {
            if (settled) return;
            settled = true;
            this.clearHeartbeat();
            if (this.activeSocket === socket) {
              this.activeSocket = null;
            }
            if (err) reject(err);
            else resolve();
          };

          const onAbort = () => {
            try {
              socket.close(1000, "aborted");
            } catch {
              // ignore
            }
            finish();
          };
          signal.addEventListener("abort", onAbort, { once: true });

          socket.onOpen(() => {
            this.setStatus({
              state: "connected",
              reconnectAttempts: 0,
              lastError: null,
            });
            if (pingMs > 0) {
              this.clearHeartbeat();
              this.heartbeatTimer = setInterval(() => {
                if (this.stopped || signal.aborted) return;
                try {
                  socket.send(JSON.stringify({ type: "ping", ts: this.now() }));
                } catch {
                  // 心跳发送失败交由 onClose / onError 触发重连
                }
              }, pingMs);
              this.heartbeatTimer.unref?.();
            }
          });

          socket.onMessage((raw) => {
            void this.handleFrame(socket, raw);
          });

          socket.onError((err) => {
            signal.removeEventListener("abort", onAbort);
            const message =
              err instanceof Error
                ? err.message
                : typeof err === "string"
                  ? err
                  : "Stream 传输连接异常";
            finish(new Error(message));
          });

          socket.onClose((ev) => {
            signal.removeEventListener("abort", onAbort);
            if (this.stopped || signal.aborted) {
              finish();
              return;
            }
            finish(new Error(`连接已关闭（code=${ev.code ?? 0}${ev.reason ? `: ${ev.reason}` : ""}）`));
          });
        });
      } catch (err) {
        if (this.stopped || signal.aborted) break;
        const attempts = this.status.reconnectAttempts + 1;
        const message = err instanceof Error ? err.message : String(err);
        this.setStatus({
          state: "reconnecting",
          reconnectAttempts: attempts,
          lastError: message.slice(0, 240),
        });
        const waitMs = computeBackoffMs(attempts, this.baseBackoffMs, this.maxBackoffMs);
        await abortableSleep(waitMs, signal);
      }
    }
  }

  private async handleFrame(socket: ImStreamSocket, raw: string | Uint8Array): Promise<void> {
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }

    this.setStatus({ lastEventAt: this.now() });

    if (this.opts.channel.kind === "dingtalk") {
      await this.handleDingtalkFrame(socket, frame);
      return;
    }

    if (this.opts.channel.kind === "feishu") {
      await this.handleFeishuFrame(socket, frame);
    }
  }

  private async handleDingtalkFrame(
    socket: ImStreamSocket,
    frame: Record<string, unknown>,
  ): Promise<void> {
    const type = typeof frame.type === "string" ? frame.type : "";
    const headers =
      frame.headers && typeof frame.headers === "object"
        ? (frame.headers as Record<string, unknown>)
        : {};
    const topic = typeof headers.topic === "string" ? headers.topic : "";
    const messageId = typeof headers.messageId === "string" ? headers.messageId : "";

    const sendAck = (dataObj: unknown) => {
      socket.send(
        JSON.stringify({
          code: 200,
          headers: {
            contentType: "application/json",
            ...(messageId ? { messageId } : {}),
          },
          message: "OK",
          data: typeof dataObj === "string" ? dataObj : JSON.stringify(dataObj ?? {}),
        }),
      );
    };

    if (type === "SYSTEM" && topic === "ping") {
      sendAck(frame.data ?? "{}");
      return;
    }
    if (type === "SYSTEM" && topic === "disconnect") {
      socket.close(1012, "server_disconnect");
      return;
    }

    let payload: unknown = frame.data ?? frame;
    if (typeof payload === "string") {
      try {
        payload = JSON.parse(payload);
      } catch {
        // 保持原始字符串
      }
    }

    const cardCb = normalizeDingtalkCardCallback(payload);
    if (cardCb) {
      const resp = await this.opts.onCardCallback(cardCb, this.opts.channel);
      sendAck(resp ?? { ok: true });
      return;
    }

    const msgSignal = normalizeDingtalkEvent(payload);
    if (msgSignal) {
      await this.opts.onMessage(msgSignal, this.opts.channel);
      sendAck({});
      return;
    }

    if (messageId) {
      sendAck({});
    }
  }

  private async handleFeishuFrame(
    socket: ImStreamSocket,
    frame: Record<string, unknown>,
  ): Promise<void> {
    const type = typeof frame.type === "string" ? frame.type : "";
    const messageId =
      typeof frame.messageId === "string"
        ? frame.messageId
        : typeof (frame.header as { event_id?: unknown } | undefined)?.event_id === "string"
          ? String((frame.header as { event_id?: unknown }).event_id)
          : "";

    if (type === "ping") {
      socket.send(JSON.stringify({ type: "pong", ts: this.now() }));
      return;
    }
    if (type === "pong") {
      return;
    }

    let payload: unknown = frame.payload ?? frame.data ?? frame;
    if (typeof payload === "string") {
      try {
        payload = JSON.parse(payload);
      } catch {
        // ignore
      }
    }

    const cardCb = normalizeFeishuCardCallback(payload);
    if (cardCb) {
      const resp = await this.opts.onCardCallback(cardCb, this.opts.channel);
      socket.send(
        JSON.stringify({
          code: 200,
          ...(messageId ? { messageId } : {}),
          data: resp ?? { ok: true },
        }),
      );
      return;
    }

    const parsed = normalizeFeishuEvent(payload);
    if (parsed.signal) {
      await this.opts.onMessage(parsed.signal, this.opts.channel);
      socket.send(JSON.stringify({ code: 200, ...(messageId ? { messageId } : {}) }));
    }
  }
}
