import type {
  AgentRunHandle,
  AgentRuntimeAdapter,
  CompiledRunSpec,
  RunContext,
  RuntimeEvent,
} from "../../spi.ts";
import { buildJob, record } from "../acp/config.ts";
import { RunStream, acpCapabilities } from "../stream.ts";

export interface RemoteNodeAdapter extends AgentRuntimeAdapter {
  readonly kind: "remote-node";
  readonly id: `remote:${string}`;
  supports(runtimeId: string, workdir?: string): boolean;
}

export class NodeOffline extends Error {
  constructor() {
    super("等待目标节点上线");
  }
}

// 只接受 ACP 事件白名单。产物仅由主服务的 Bridge 记录。
function eventFrom(value: unknown): RuntimeEvent {
  const { kind, text, callId, status, tool, ok, summary, usage, state,
    argsJson, resultPreview, durationMs, errorText, spillUri } = record(value);
  if ((kind === "text_delta" || kind === "thinking_delta") && typeof text === "string") return { kind, text };
  if (kind === "state" && state === "running") return { kind, state };
  if (
    kind === "tool_start" &&
    typeof callId === "string" &&
    typeof tool === "string" &&
    typeof summary === "string"
  )
    return { kind, callId, tool, summary, argsJson: typeof argsJson === "string" ? argsJson : undefined };
  if (kind === "tool_end" && typeof callId === "string" && typeof ok === "boolean")
    return {
      kind, callId, ok,
      tool: typeof tool === "string" ? tool : undefined,
      resultPreview: typeof resultPreview === "string" ? resultPreview : undefined,
      errorText: typeof errorText === "string" ? errorText : undefined,
      durationMs: typeof durationMs === "number" && Number.isFinite(durationMs) ? durationMs : undefined,
      spillUri: typeof spillUri === "string" ? spillUri : undefined,
    };
  if (kind === "usage") {
    const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd } = record(usage);
    const number = (v: unknown) => (v === undefined ? undefined : typeof v === "number" ? v : NaN);
    return {
      kind,
      usage: {
        inputTokens: number(inputTokens),
        outputTokens: number(outputTokens),
        cacheReadTokens: number(cacheReadTokens),
        cacheWriteTokens: number(cacheWriteTokens),
        costUsd: number(costUsd),
      },
    };
  }
  if (
    kind === "finished" &&
    (status === "done" || status === "failed" || status === "cancelled") &&
    typeof text === "string"
  )
    return { kind, status, text };
  throw new Error("节点事件格式错误");
}

interface Slot {
  bridge: RunContext["bridge"];
  started: PromiseWithResolvers<string>;
  stream: RunStream;
  ready: boolean;
  dispose: () => void;
}

export const RemoteNodeAdapter = class implements RemoteNodeAdapter {
  readonly id: `remote:${string}`;
  readonly kind = "remote-node";
  readonly capabilities = acpCapabilities;
  private readonly slots = new Map<string, Slot>();
  private readonly send?: (frame: unknown) => void;
  private online: boolean;
  private readonly runtimes: string[];
  private readonly workdirs: string[];

  constructor(
    nodeId: string,
    runtimes: string[] = [],
    send?: (frame: unknown) => void,
    workdirs: string[] = [],
  ) {
    this.id = `remote:${nodeId}`;
    this.runtimes = runtimes;
    this.workdirs = workdirs;
    this.send = send;
    this.online = !!send;
  }
  supports(id: string, workdir?: string) {
    return this.online && this.runtimes.includes(id) && (!workdir || this.workdirs.includes(workdir));
  }
  async healthCheck() {
    return { ok: this.online };
  }

  async startRun(spec: CompiledRunSpec, context?: RunContext): Promise<AgentRunHandle> {
    if (!context) throw new Error("节点缺少执行授权");
    const { signal, bridge } = context;
    const job = buildJob(spec);
    if (!this.online || !this.send) throw new NodeOffline();
    if (!this.supports(job.runtimeId)) throw new Error("节点未授权该 CLI");
    signal.throwIfAborted();
    const { runId } = job;
    const started = Promise.withResolvers<string>();
    const stream = new RunStream();
    const dispose = () => {
      signal.removeEventListener("abort", abort);
      this.slots.delete(runId);
    };
    const abort = () => {
      if (!this.slots.has(runId)) return;
      dispose();
      const error = new Error("节点执行已取消");
      started.reject(error);
      stream.emit(error);
      if (this.online) this.send?.({ type: "cancel", runId });
    };
    this.slots.set(runId, { bridge, started, stream, dispose, ready: false });
    signal.addEventListener("abort", abort, { once: true });
    try {
      this.send({ type: "start", job, token: bridge.token });
      return {
        runId,
        sessionId: await started.promise,
        events: () => stream.events(),
        cancel: async () => abort(),
      };
    } catch (error) {
      dispose();
      throw error;
    }
  }

  async receive(frame: Record<string, unknown>) {
    const { type, runId, sessionId, requestId, token } = frame;
    if (typeof runId !== "string") return;
    const slot = this.slots.get(runId);
    if (!slot) return;
    if (type === "mcp" && typeof requestId === "string" && typeof token === "string") {
      let result: unknown;
      try {
        result = await slot.bridge.request(token, frame.rpc);
      } catch {
        result = { jsonrpc: "2.0", id: null, error: { code: -32600, message: "MCP 授权或请求无效" } };
      }
      if (this.slots.get(runId) === slot) this.send?.({ type: "mcp.result", runId, requestId, result });
      return;
    }
    if (
      type === "started" &&
      !slot.ready &&
      typeof sessionId === "string" &&
      sessionId.trim() &&
      !sessionId.includes(slot.bridge.token)
    ) {
      slot.ready = true;
      slot.started.resolve(sessionId);
      return;
    }
    if (type === "event" && slot.ready) {
      const event = eventFrom(frame.event);
      slot.stream.emit(event);
      if (event.kind === "finished") slot.dispose();
      return;
    }
    const err = new Error(type === "denied" ? "节点本机拒绝了目录或 CLI" : "节点执行失败");
    slot.started.reject(err);
    slot.stream.emit(err);
    slot.dispose();
  }

  async close() {
    this.online = false;
    for (const slot of this.slots.values()) {
      const err = new NodeOffline();
      slot.started.reject(err);
      slot.stream.emit(err);
      slot.dispose();
    }
  }
};
