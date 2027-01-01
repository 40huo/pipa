// 轻量 JSON-RPC + 全局 SSE 客户端（自动附带 clientMutationId 幂等键 + Bearer Token Header）
import type { ChatAttachmentSummary, RpcResponse, ServerFrame, V35RpcMethods } from "@pipa/protocol";
import { consumeSseBuffer } from "./stream-reconcile.ts";

export interface RuntimeHealthItem {
  id: string;
  kind: "pi-durable" | "acp" | "remote-node";
  capabilities: {
    durablePause: boolean;
    streaming: boolean;
    supportsMcpAttach: boolean;
    supportsSteer: boolean;
    supportsCancel: boolean;
  };
  ok: boolean;
  version?: string;
  detail?: string;
}

const TOKEN_STORAGE_KEY = "pipa_v3_auth_token";

export function getStoredToken(): string {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setStoredToken(token: string): void {
  try {
    if (token.trim()) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token.trim());
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // 隐私模式忽略
  }
}

function makeMutationId(method: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `web-${method}-${Date.now()}-${rand}`;
}

export class RpcError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

interface RpcOptions {
  mutate?: boolean;
  clientMutationId?: string;
  signal?: AbortSignal;
}

// 已登记的方法由协议推导参数与返回值，尚未登记的方法保留显式结果类型。
export function rpcCall<K extends keyof V35RpcMethods>(
  method: K,
  params: V35RpcMethods[K]["params"],
  opts?: RpcOptions,
): Promise<V35RpcMethods[K]["result"]>;
export function rpcCall<T = unknown, K extends string = string>(
  method: Exclude<K, keyof V35RpcMethods>,
  params?: object,
  opts?: RpcOptions,
): Promise<T>;
export async function rpcCall(
  method: string,
  params?: object,
  opts?: RpcOptions,
): Promise<unknown> {
  const token = getStoredToken();
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers["authorization"] = `Bearer ${token}`;

  const id = `r-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const clientMutationId =
    opts?.clientMutationId ?? (opts?.mutate ? makeMutationId(method) : undefined);

  const res = await fetch("/rpc", {
    method: "POST",
    signal: opts?.signal,
    headers,
    body: JSON.stringify({ id, method, params, clientMutationId }),
  });

  const json = (await res.json()) as RpcResponse;
  if (!res.ok || !json.ok) {
    const err = !json.ok ? json.error : { code: "HTTP_ERROR", message: `HTTP ${res.status}` };
    throw new RpcError(err.code, err.message, res.status);
  }
  return json.result;
}

export function buildExportUrl(format: "tar.gz" | "json"): string {
  const token = getStoredToken();
  const qs = new URLSearchParams({ format });
  if (token) qs.set("token", token);
  return `/api/export?${qs.toString()}`;
}

export function buildAttachmentUrl(id: string, opts?: { inline?: boolean }): string {
  const qs = new URLSearchParams();
  if (opts?.inline) qs.set("inline", "1");
  const token = getStoredToken();
  if (token) qs.set("token", token);
  const query = qs.toString();
  return `/api/attachments/${encodeURIComponent(id)}${query ? `?${query}` : ""}`;
}

export async function uploadAttachment(input: {
  file: File;
  threadId: string;
  projectId?: string | null;
  modelImage?: Blob | null;
  signal?: AbortSignal;
}): Promise<ChatAttachmentSummary> {
  const form = new FormData();
  form.append("file", input.file, input.file.name);
  form.append("threadId", input.threadId);
  if (input.projectId) {
    form.append("projectId", input.projectId);
  }
  if (input.modelImage) {
    form.append("modelImage", input.modelImage, `model-${input.file.name}`);
  }

  const headers: Record<string, string> = {};
  const token = getStoredToken();
  if (token) headers["authorization"] = `Bearer ${token}`;

  const res = await fetch("/api/attachments", {
    method: "POST",
    headers,
    body: form,
    signal: input.signal,
  });

  const json = (await res.json().catch(() => null)) as
    | { ok: true; attachment: ChatAttachmentSummary }
    | { ok: false; error?: { code?: string; message?: string } }
    | null;

  if (!res.ok || !json || !json.ok) {
    const err = json && !json.ok ? json.error : undefined;
    throw new RpcError(
      err?.code ?? "UPLOAD_ERROR",
      err?.message ?? `附件上传失败（HTTP ${res.status}）`,
      res.status,
    );
  }
  return json.attachment;
}

export async function deleteAttachment(id: string): Promise<{ deleted: boolean; id: string }> {
  const headers: Record<string, string> = {};
  const token = getStoredToken();
  if (token) headers["authorization"] = `Bearer ${token}`;

  const res = await fetch(`/api/attachments/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers,
  });
  const json = (await res.json().catch(() => null)) as
    | { ok: true; deleted: boolean; id: string }
    | { ok: false; error?: { code?: string; message?: string } }
    | null;
  if (!res.ok || !json || !json.ok) {
    const err = json && !json.ok ? json.error : undefined;
    throw new RpcError(
      err?.code ?? "DELETE_ERROR",
      err?.message ?? `删除附件失败（HTTP ${res.status}）`,
      res.status,
    );
  }
  return { deleted: json.deleted, id: json.id };
}

export function connectDaemonEvents(handlers: {
  onFrame: (frame: ServerFrame) => void;
  onStatus?: (connected: boolean) => void;
}): { close: () => void } {
  let closed = false;
  let lastTraceSeq = 0;
  let backoffMs = 1000;
  let reconnectTimer: number | undefined;
  let activeController: AbortController | null = null;

  const scheduleReconnect = (delayMs: number) => {
    if (closed) return;
    reconnectTimer = window.setTimeout(() => {
      void open();
    }, delayMs);
  };

  const open = async () => {
    if (closed) return;
    const controller = new AbortController();
    activeController = controller;
    const headers: Record<string, string> = {
      accept: "text/event-stream",
      "cache-control": "no-cache",
    };
    const token = getStoredToken();
    if (token) headers["authorization"] = `Bearer ${token}`;
    if (lastTraceSeq > 0) headers["last-event-id"] = String(lastTraceSeq);

    try {
      const res = await fetch("/api/events", {
        method: "GET",
        headers,
        signal: controller.signal,
      });

      if (!res.ok || !res.body) {
        handlers.onStatus?.(false);
        const delay = res.status === 401 ? 10_000 : backoffMs;
        backoffMs = Math.min(10_000, backoffMs * 2);
        scheduleReconnect(delay);
        return;
      }

      backoffMs = 1000;
      handlers.onStatus?.(true);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        const parsed = consumeSseBuffer(buffer, decoder.decode(value, { stream: true }));
        buffer = parsed.rest;
        for (const ev of parsed.events) {
          if (ev.id !== null && ev.id > lastTraceSeq) {
            lastTraceSeq = ev.id;
          }
          try {
            const frame = JSON.parse(ev.data) as ServerFrame;
            if ((frame.type === "chat.stream" || frame.type === "task.stream") && frame.seq > lastTraceSeq) {
              lastTraceSeq = frame.seq;
            }
            handlers.onFrame(frame);
          } catch {
            // 忽略非法帧，避免单条脏数据中断全局事件流
          }
        }
      }
    } catch {
      // 主动 abort 或网络断连统一走下方重连清理
    } finally {
      if (activeController === controller) {
        activeController = null;
      }
      if (!closed) {
        handlers.onStatus?.(false);
        const delay = backoffMs;
        backoffMs = Math.min(10_000, backoffMs * 2);
        scheduleReconnect(delay);
      }
    }
  };

  void open();

  return {
    close() {
      closed = true;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      activeController?.abort();
      activeController = null;
    },
  };
}
