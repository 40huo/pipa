import { join } from "node:path";
import { tmpdir } from "node:os";
import type { AgentRuntimeAdapter, AgentRunHandle, CompiledRunSpec, RunContext } from "../../spi.ts";
import { RunStream, acpCapabilities } from "../stream.ts";
import { buildJob, resolveJob, record, type AcpConfig, type AcpJob } from "./config.ts";
import { connect, type Transport } from "./transport.ts";

export interface AcpRuntimeAdapter extends AgentRuntimeAdapter {
  readonly kind: "acp";
  readonly id: `acp:${string}`;
}

function proxy({ bridge, signal }: RunContext) {
  const socket = join(tmpdir(), `pipa-${crypto.randomUUID().slice(0, 16)}.sock`);
  const server = Bun.serve({
    unix: socket,
    maxRequestBodySize: 1_048_576,
    async fetch(req, server) {
      server.timeout(req, 0);
      try {
        if (signal.aborted || req.method !== "POST") return new Response(null, { status: 403 });
        const token = req.headers.get("authorization")?.match(/^Bearer (\S+)$/)?.[1];
        if (!token) return new Response(null, { status: 401 });
        const reply = await bridge.request(token, await req.json());
        return reply === null ? new Response(null, { status: 204 }) : Response.json(reply);
      } catch {
        return new Response(null, { status: 403 });
      }
    },
  });
  return {
    stop: () => server.stop(true),
    server: {
      name: "pipa",
      command: process.execPath,
      args: [join(import.meta.dir, "mcp-stdio.ts")],
      env: [
        { name: "PIPA_MCP_SOCKET", value: socket },
        { name: "PIPA_RUN_TOKEN", value: bridge.token },
      ],
    },
  };
}

type Packet = Record<string, unknown>;
function usage(data: Packet, stream: RunStream) {
  const inputTokens = data.inputTokens,
    outputTokens = data.outputTokens,
    cacheReadTokens = data.cacheReadTokens,
    cacheWriteTokens = data.cacheWriteTokens;
  const cost = data.cost ? record(data.cost) : undefined;
  const costUsd = cost && (cost.currency === "USD" || cost.currency === "usd") ? cost.amount : data.costUsd;
  if ([inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd].some((v) => typeof v === "number"))
    stream.emit({
      kind: "usage",
      usage: {
        inputTokens: typeof inputTokens === "number" ? inputTokens : undefined,
        outputTokens: typeof outputTokens === "number" ? outputTokens : undefined,
        cacheReadTokens: typeof cacheReadTokens === "number" ? cacheReadTokens : undefined,
        cacheWriteTokens: typeof cacheWriteTokens === "number" ? cacheWriteTokens : undefined,
        costUsd: typeof costUsd === "number" ? costUsd : undefined,
      },
    });
}

function update(message: Packet, stream: RunStream, outputs: Map<string, string>) {
  const { sessionUpdate, toolCallId, status } = message;
  if (sessionUpdate === "agent_message_chunk" || sessionUpdate === "agent_thought_chunk") {
    const content = record(message.content);
    if (content.type === "text" && typeof content.text === "string")
      stream.emit({
        kind: sessionUpdate === "agent_message_chunk" ? "text_delta" : "thinking_delta",
        text: content.text,
      });
  } else if (sessionUpdate === "usage_update") usage(message, stream);
  else if (
    typeof toolCallId === "string" &&
    (sessionUpdate === "tool_call" || sessionUpdate === "tool_call_update")
  ) {
    if (sessionUpdate === "tool_call")
      stream.emit({
        kind: "tool_start",
        callId: toolCallId,
        tool: String(message.title ?? "ACP"),
        summary: String(message.kind ?? ""),
        argsJson: JSON.stringify(message.rawInput ?? message.input ?? {}),
      });
    // 部分引擎先发结果快照，再单独发终态。每个工具仅保留最新一份。
    const output = message.rawOutput ?? message.content ?? message.error;
    if (output !== undefined) outputs.set(toolCallId, typeof output === "string" ? output : JSON.stringify(output));
    if (status === "completed" || status === "failed") {
      const resultPreview = outputs.get(toolCallId) ?? "";
      outputs.delete(toolCallId);
      stream.emit({
        kind: "tool_end", callId: toolCallId, ok: status === "completed", resultPreview,
        errorText: status === "failed" ? resultPreview || "ACP 工具调用失败" : undefined,
        durationMs: typeof message.durationMs === "number" ? message.durationMs : undefined,
      });
    }
  }
}

export async function startAcp(config: AcpConfig, job: AcpJob, context: RunContext): Promise<AgentRunHandle> {
  const { signal } = context;
  const { cwd, endpoint } = await resolveJob(config, job);
  signal.throwIfAborted();
  const mcp = proxy(context);
  const stream = new RunStream();
  const outputs = new Map<string, string>();
  const pending = new Map<number, PromiseWithResolvers<Packet>>();
  let transport: Transport | undefined;
  let sequence = 0,
    sessionId = "",
    closed = false;
  const close = (error?: Error) => {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", abort);
    for (const item of pending.values()) item.reject(error ?? new Error("ACP 会话关闭"));
    pending.clear();
    if (error) stream.emit(error);
    void mcp.stop();
    transport?.close();
  };
  const fail = () => close(new Error("ACP 连接意外中断"));
  let cancelling: Promise<void> | undefined;
  const cancel = () =>
    (cancelling ??= (async () => {
      if (closed) return;
      try {
        if (sessionId) {
          transport?.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
          // 给 stdio 对端一个读到取消通知并自行退出的机会。
          await Bun.sleep(100);
        }
      } finally {
        close(new Error("执行已取消"));
      }
    })());
  const abort = () => {
    void cancel().catch(fail);
  };
  const request = (method: string, params: Packet) => {
    signal.throwIfAborted();
    if (closed || !transport) throw new Error("ACP 连接已关闭");
    const id = ++sequence;
    const item = Promise.withResolvers<Packet>();
    transport.send({ jsonrpc: "2.0", id, method, params });
    pending.set(id, item);
    return item.promise;
  };
  const receive = (value: unknown) => {
    if (closed) return;
    const frame = record(value);
    if (frame.jsonrpc !== "2.0") throw new Error("无效 ACP 帧");
    if (frame.method !== undefined) {
      if (frame.id !== undefined) {
        // 不代理文件、终端和宿主权限请求。唯一工具回调入口是受控 MCP。
        const reply =
          frame.method === "session/request_permission"
            ? { result: { outcome: { outcome: "cancelled" } } }
            : { error: { code: -32601, message: "未开放此能力" } };
        transport?.send({ jsonrpc: "2.0", id: frame.id, ...reply });
      } else if (frame.method === "session/update" && sessionId) {
        const params = record(frame.params);
        if (params.sessionId === sessionId && !signal.aborted) update(record(params.update), stream, outputs);
      }
      return;
    }
    if (typeof frame.id !== "number") return;
    const waiter = pending.get(frame.id);
    if (!waiter) return;
    if (frame.error) waiter.reject(new Error("ACP 请求失败"));
    else waiter.resolve(record(frame.result));
    pending.delete(frame.id);
  };
  try {
    transport = await connect(endpoint, cwd, signal, receive, fail);
    if (closed) {
      transport.close();
      throw new Error("ACP 已断开");
    }
    signal.addEventListener("abort", abort, { once: true });
    const init = await request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "pipa", version: "3.2" },
    });
    if (init.protocolVersion !== 1) throw new Error("ACP 协议版本不兼容");
    const options = { cwd, mcpServers: [mcp.server] };
    if (job.resumeSessionId) {
      if (record(init.agentCapabilities).loadSession !== true) throw new Error("ACP 引擎不支持恢复会话");
      await request("session/load", { sessionId: job.resumeSessionId, ...options });
      sessionId = job.resumeSessionId;
    } else {
      const created = await request("session/new", options);
      if (
        typeof created.sessionId !== "string" ||
        !created.sessionId.trim() ||
        created.sessionId.includes(context.bridge.token)
      )
        throw new Error("ACP 缺少会话编号");
      sessionId = created.sessionId;
    }
    stream.emit({ kind: "state", state: "running" });
    void request("session/prompt", { sessionId, prompt: [{ type: "text", text: job.prompt }] })
      .then((result) => {
        if (result.usage) usage(record(result.usage), stream);
        const status =
          result.stopReason === "end_turn"
            ? "done"
            : result.stopReason === "cancelled"
              ? "cancelled"
              : "failed";
        stream.emit({ kind: "finished", status, text: "" });
        close();
      })
      .catch(fail);
    return { runId: job.runId, sessionId, events: () => stream.events(), cancel };
  } catch {
    close();
    throw new Error("ACP 初始化失败，请检查本机引擎、目录和协议版本");
  }
}

// 保留结构类型，测试适配器无需继承或启动外部进程。
export const AcpRuntimeAdapter = class implements AcpRuntimeAdapter {
  readonly kind = "acp";
  readonly id: `acp:${string}`;
  readonly capabilities = acpCapabilities;
  private readonly config: AcpConfig;
  private readonly shutdown = new AbortController();
  constructor(id: `acp:${string}`, config: AcpConfig) {
    this.id = id;
    this.config = config;
  }
  async healthCheck() {
    const endpoint = this.config.runtimes[this.id];
    return {
      ok: !!endpoint && !this.shutdown.signal.aborted && ("url" in endpoint || !!Bun.which(endpoint.command)),
    };
  }
  async startRun(spec: CompiledRunSpec, context?: RunContext) {
    if (!context || spec.role.runtimeId !== this.id) throw new Error("缺少 ACP 执行授权");
    return startAcp(this.config, buildJob(spec), {
      ...context,
      signal: AbortSignal.any([context.signal, this.shutdown.signal]),
    });
  }
  async close() {
    this.shutdown.abort();
  }
};
