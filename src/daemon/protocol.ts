import type { DaemonStatusInfo, StateSnapshot } from "../contract.ts";

export const PROTOCOL_VERSION = 2 as const;

export const PROTOCOL_METHODS = [
  "system.status",
  "vault.select",
  "daemon.shutdown",
  "state.snapshot",
  "router.info",
  "router.message",
  "router.abort",
  "router.rotate",
  "router.models",
  "router.setModel",
  "decisions.list",
  "decisions.get",
  "decisions.answer",
  "tasks.get",
  "tasks.transcript",
  "tasks.artifactPreview",
  "tasks.artifactExport",
  "tasks.create",
  "tasks.setStatus",
  "tasks.setOptions",
  "tasks.dispatch",
  "tasks.abort",
  "tasks.message",
  "schedules.list",
  "schedules.preview",
  "schedules.upsert",
  "schedules.remove",
  "schedules.toggle",
  "schedules.runNow",
  "requests.get",
  "review.get",
  "review.save",
  "review.resolve",
  "audit.tail",
  "management.get",
  "management.change",
  "tasks.archivePreview",
  "tasks.archive",
  "notify.get",
  "notify.save",
  "notify.test",
] as const;

export type ProtocolMethod = (typeof PROTOCOL_METHODS)[number];

export const WRITE_METHODS = new Set<ProtocolMethod>([
  "vault.select",
  "daemon.shutdown",
  "router.message",
  "router.abort",
  "router.rotate",
  "router.setModel",
  "decisions.answer",
  "tasks.create",
  "tasks.setStatus",
  "tasks.setOptions",
  "tasks.dispatch",
  "tasks.abort",
  "tasks.message",
  "schedules.upsert",
  "schedules.remove",
  "schedules.toggle",
  "schedules.runNow",
  "review.save",
  "review.resolve",
  "management.change",
  "tasks.archive",
  "notify.save",
  "notify.test",
]);

export type ProtocolErrorCode =
  | "BAD_FRAME"
  | "UNSUPPORTED_VERSION"
  | "NOT_HELLO"
  | "UNKNOWN_METHOD"
  | "INVALID_PARAMS"
  | "VAULT_LOCKED"
  | "SETUP_REQUIRED"
  | "DECISION_ALREADY_RESOLVED"
  | "NOT_FOUND"
  | "FORBIDDEN"
  | "INTERNAL_ERROR";

export interface ProtocolError {
  code: ProtocolErrorCode | string;
  message: string;
  details?: unknown;
}

export class FrameParseError extends Error {
  readonly code: ProtocolErrorCode;
  readonly frameId?: string;

  constructor(code: ProtocolErrorCode, message: string, frameId?: string) {
    super(message);
    this.name = "FrameParseError";
    this.code = code;
    this.frameId = frameId;
  }
}

export interface ProtocolMismatchInfo {
  serverProtocolVersion?: number;
  clientProtocolVersion: number;
  serverVersion?: string;
  daemonPid?: number;
  rawMessage?: string;
}

/** 从服务端 UNSUPPORTED_VERSION 错误中提取服务端协议版本（兼容未携带 details 的旧版 v1 daemon）。 */
export function parseServerProtocolVersion(error: Pick<ProtocolError, "message" | "details">): number | undefined {
  const details = error.details && typeof error.details === "object" ? (error.details as Record<string, unknown>) : undefined;
  if (typeof details?.serverProtocolVersion === "number") return details.serverProtocolVersion;
  const match = /期望\s*v(\d+)/.exec(error.message);
  return match ? Number(match[1]) : undefined;
}

/**
 * 生成面向人的协议版本不兼容提示：绝不自动强杀正在工作的后台，由人确认空闲后决定何时升级或重启。
 */
export function formatProtocolMismatchMessage(info: ProtocolMismatchInfo): string {
  const { serverProtocolVersion, clientProtocolVersion, daemonPid } = info;
  const pidLabel = typeof daemonPid === "number" ? `（PID ${daemonPid}）` : "";
  if (typeof serverProtocolVersion === "number") {
    if (serverProtocolVersion < clientProtocolVersion) {
      const stopHint = typeof daemonPid === "number"
        ? `使用旧版客户端停止后台（或手动结束进程 PID ${daemonPid}）`
        : "使用旧版客户端停止后台或手动结束旧后台进程";
      return `运行中的后台服务${pidLabel}协议版本较旧（v${serverProtocolVersion}），当前客户端需要 v${clientProtocolVersion}。为避免中断正在执行的任务，未自动停止后台；请在确认任务空闲后${stopHint}，再重新启动。`;
    }
    if (serverProtocolVersion > clientProtocolVersion) {
      return `运行中的后台服务${pidLabel}协议版本较新（v${serverProtocolVersion}），当前客户端为 v${clientProtocolVersion}。请升级客户端后再连接；如确需回退旧版，请在确认任务空闲后停止当前后台并重启。`;
    }
  }
  return info.rawMessage
    ? `${info.rawMessage}。请升级客户端，或在确认当前任务空闲后停止后台服务并重新启动。`
    : `客户端（v${clientProtocolVersion}）与运行中的后台服务${pidLabel}协议版本不兼容。请升级客户端，或在确认当前任务空闲后停止后台服务并重新启动。`;
}

export interface ClientHelloFrame {
  type: "hello";
  id: string;
  protocolVersion: number;
  client: { name: string; version: string };
}

export interface ClientSubscribeFrame {
  type: "subscribe";
  id: string;
  includeSnapshot?: boolean;
}

export interface ClientReqFrame {
  type: "req";
  id: string;
  method: ProtocolMethod;
  params?: unknown;
  requestId?: string;
  /** 写入与回执查询所属的 Vault。旧客户端可省略。 */
  vaultId?: string;
}

export interface ClientPingFrame {
  type: "ping";
  id: string;
}

export type ClientFrame = ClientHelloFrame | ClientSubscribeFrame | ClientReqFrame | ClientPingFrame;

export interface ServerHelloOkFrame {
  type: "hello_ok";
  id: string;
  protocolVersion: typeof PROTOCOL_VERSION;
  instanceId: string;
  vault?: string;
  vaultId?: string;
  setup: boolean;
  serverVersion: string;
  watermark: number;
}

export interface ServerSubscribedFrame {
  type: "subscribed";
  id: string;
  instanceId: string;
  watermark: number;
  snapshot?: StateSnapshot;
  /** 与快照同一 Vault 的状态；兼容不返回此字段的旧 daemon。 */
  status?: DaemonStatusInfo;
}

export type ServerResFrame =
  | {
      type: "res";
      id: string;
      ok: true;
      result: unknown;
      watermark: number;
    }
  | {
      type: "res";
      id: string;
      ok: false;
      error: ProtocolError;
      watermark: number;
    };

export interface ServerEventFrame {
  type: "event";
  instanceId: string;
  seq: number;
  event: string;
  data: unknown;
  t: string;
}

export interface ServerPongFrame {
  type: "pong";
  id: string;
  now: string;
}

export type ServerFrame =
  | ServerHelloOkFrame
  | ServerSubscribedFrame
  | ServerResFrame
  | ServerEventFrame
  | ServerPongFrame;

const METHOD_SET = new Set<string>(PROTOCOL_METHODS);

export function encodeFrame(frame: ClientFrame | ServerFrame): string {
  return `${JSON.stringify(frame)}\n`;
}

export function parseFrame(line: string): Record<string, unknown> {
  const trimmed = line.trim();
  if (!trimmed) throw new Error("空协议帧");
  const parsed = JSON.parse(trimmed) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("协议帧必须是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

export function parseClientFrame(line: string): ClientFrame {
  const obj = parseFrame(line);
  const type = obj.type;
  if (type === "hello") {
    if (typeof obj.id !== "string" || !obj.id) throw new Error("hello 缺少 id");
    if (typeof obj.protocolVersion !== "number") throw new Error("hello 缺少 protocolVersion");
    const c = obj.client as Record<string, unknown> | undefined;
    if (!c || typeof c.name !== "string" || typeof c.version !== "string") {
      throw new Error("hello 缺少 client 信息");
    }
    return {
      type: "hello",
      id: obj.id,
      protocolVersion: obj.protocolVersion,
      client: { name: c.name, version: c.version },
    };
  }
  if (type === "subscribe") {
    if (typeof obj.id !== "string" || !obj.id) throw new Error("subscribe 缺少 id");
    return {
      type: "subscribe",
      id: obj.id,
      ...(typeof obj.includeSnapshot === "boolean" ? { includeSnapshot: obj.includeSnapshot } : {}),
    };
  }
  if (type === "req") {
    if (typeof obj.id !== "string" || !obj.id) throw new FrameParseError("BAD_FRAME", "req 缺少 id");
    if (typeof obj.method !== "string" || !METHOD_SET.has(obj.method)) {
      throw new FrameParseError("UNKNOWN_METHOD", `未知协议方法：${String(obj.method ?? "")}`, obj.id);
    }
    return {
      type: "req",
      id: obj.id,
      method: obj.method as ProtocolMethod,
      ...(obj.params !== undefined ? { params: obj.params } : {}),
      ...(typeof obj.requestId === "string" && obj.requestId.trim() ? { requestId: obj.requestId.trim() } : {}),
      ...(typeof obj.vaultId === "string" && obj.vaultId ? { vaultId: obj.vaultId } : {}),
    };
  }
  if (type === "ping") {
    if (typeof obj.id !== "string" || !obj.id) throw new Error("ping 缺少 id");
    return { type: "ping", id: obj.id };
  }
  throw new Error(`未知客户端帧类型：${String(type ?? "")}`);
}

export function parseServerFrame(line: string): ServerFrame {
  const obj = parseFrame(line);
  const type = obj.type;
  if (type === "hello_ok" || type === "subscribed" || type === "res" || type === "event" || type === "pong") {
    return obj as unknown as ServerFrame;
  }
  throw new Error(`未知服务端帧类型：${String(type ?? "")}`);
}
