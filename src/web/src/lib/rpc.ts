// 轻量 JSON-RPC + WebSocket 客户端（自动附带 clientMutationId 幂等键 + 可选 Bearer Token）
import type { ClientFrame, RpcResponse, ServerFrame } from "@pipa/protocol";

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

export interface ConciergeMessageItem {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt?: number;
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

export async function rpcCall<T = unknown>(
  method: string,
  params?: Record<string, unknown>,
  opts?: { mutate?: boolean; clientMutationId?: string },
): Promise<T> {
  const token = getStoredToken();
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers["authorization"] = `Bearer ${token}`;

  const id = `r-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const clientMutationId =
    opts?.clientMutationId ?? (opts?.mutate ? makeMutationId(method) : undefined);

  const res = await fetch("/rpc", {
    method: "POST",
    headers,
    body: JSON.stringify({ id, method, params, clientMutationId }),
  });

  const json = (await res.json()) as RpcResponse;
  if (!res.ok || !json.ok) {
    const err = !json.ok ? json.error : { code: "HTTP_ERROR", message: `HTTP ${res.status}` };
    throw new RpcError(err.code, err.message, res.status);
  }
  return json.result as T;
}

export function buildExportUrl(format: "tar.gz" | "json"): string {
  const token = getStoredToken();
  const qs = new URLSearchParams({ format });
  if (token) qs.set("token", token);
  return `/api/export?${qs.toString()}`;
}

export function connectDaemonWs(handlers: {
  onFrame: (frame: ServerFrame) => void;
  onStatus?: (connected: boolean) => void;
}): { send: (frame: ClientFrame) => void; close: () => void } {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const token = getStoredToken();
  const url = token
    ? `${proto}//${location.host}/ws?token=${encodeURIComponent(token)}`
    : `${proto}//${location.host}/ws`;

  let ws: WebSocket | null = null;
  let closed = false;
  let reconnectTimer: number | undefined;

  const open = () => {
    if (closed) return;
    ws = new WebSocket(url);
    ws.onopen = () => {
      handlers.onStatus?.(true);
      ws?.send(
        JSON.stringify({
          type: "hello",
          lastEventSeq: 0,
          lastBbSeq: 0,
          deviceId: "pipa-web-spa",
        } satisfies ClientFrame),
      );
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      try {
        handlers.onFrame(JSON.parse(ev.data) as ServerFrame);
      } catch {
        // 忽略非法帧
      }
    };
    ws.onclose = () => {
      handlers.onStatus?.(false);
      if (!closed) {
        reconnectTimer = window.setTimeout(open, 3000);
      }
    };
    ws.onerror = () => {
      ws?.close();
    };
  };

  open();

  return {
    send(frame) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(frame));
      }
    },
    close() {
      closed = true;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      ws?.close();
    },
  };
}
