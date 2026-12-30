import {
  hashPayload,
  type ExecutionTraceService,
  type AgentConfigService,
  type ExecutionReceiptService,
  type StoredMcpServer,
  type UnifiedBlackboard,
} from "@pipa/core";
import type { BlobStore } from "@pipa/platform";
import { McpConnection } from "./mcp-transport.ts";
import { maybeSpillOutput } from "./pi-adapter/spill.ts";
import type { McpToolBinding } from "./spi.ts";

interface ManagerOptions {
  agents: AgentConfigService;
  receipts: ExecutionReceiptService;
  blobs: BlobStore;
  traces?: ExecutionTraceService;
  bb: UnifiedBlackboard;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  idleMs?: number;
}

interface PoolEntry {
  client: McpConnection;
  busy: number;
  timer?: ReturnType<typeof setTimeout>;
}

export interface McpCall {
  binding: McpToolBinding;
  args: Record<string, unknown>;
  runId: string;
  signal?: AbortSignal;
  gateId?: string;
}

export function mcpPayload({ binding, args, runId }: McpCall) {
  const { serverId, revision, tool } = binding;
  return { runId, serverId, revision, tool, args };
}

function output(result: Record<string, unknown>, server: StoredMcpServer) {
  const content = result.content;
  if (!Array.isArray(content)) throw new Error("MCP 未返回内容");
  let text = content.map((c) => (c?.type === "text" ? c.text : JSON.stringify(c))).join("\n");
  if (result.structuredContent) text += "\n" + JSON.stringify(result.structuredContent);
  // 即使服务把请求头或环境变量回显，也不能流入对话、Spill 和回执。
  const values = [...Object.values(server.env), ...Object.values(server.headers)];
  for (const value of values) {
    if (value) text = text.replaceAll(value, "[已脱敏]");
    if (/^Bearer /i.test(value) && value.length > 7) text = text.replaceAll(value.slice(7), "[已脱敏]");
  }
  return text;
}

export class McpClientManager {
  private readonly opts: ManagerOptions;
  private readonly pool = new Map<string, PoolEntry>();
  private closed = false;

  constructor(opts: ManagerOptions) {
    this.opts = opts;
  }

  get connectionCount() {
    return this.pool.size;
  }

  private release(key: string, item: PoolEntry) {
    if (this.pool.get(key) !== item) return;
    this.pool.delete(key);
    clearTimeout(item.timer);
    item.client.close();
  }

  private async invoke(call: McpCall) {
    const { binding, signal } = call;
    const server = await this.opts.agents.getStoredMcpServer(binding.serverId);
    if (this.closed || signal?.aborted) throw new Error("MCP 调用已取消");
    if (
      server.revision !== binding.revision ||
      !server.toolAllowlist.includes(binding.tool) ||
      server.requireGateTools.includes(binding.tool) !== binding.requireGate
    ) {
      throw new Error("MCP 工具未获授权或配置已变更");
    }
    const key = server.revision;
    let entry = this.pool.get(key);
    if (!entry) {
      try {
        entry = { client: new McpConnection(server, this.opts.fetchImpl ?? fetch), busy: 0 };
      } catch {
        throw new Error("MCP 连接失败，请检查服务配置");
      }
      this.pool.set(key, entry);
    }
    const item = entry;
    clearTimeout(item.timer);
    item.busy++;
    const timeout = AbortSignal.timeout(this.opts.timeoutMs ?? 30_000);
    const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const cancelled = Promise.withResolvers<never>();
    const rejectAbort = () => cancelled.reject(new Error("取消"));
    abort.addEventListener("abort", rejectAbort, { once: true });
    try {
      const result = await Promise.race([item.client.call(binding.tool, call.args), cancelled.promise]);
      const text = output(result, server);
      const spill = await maybeSpillOutput(text, {
        blobs: this.opts.blobs, traces: this.opts.traces,
        bb: this.opts.bb,
        updatedBy: `run:${call.runId}`,
      });
      return { ...spill, isError: result.isError === true };
    } catch {
      this.release(key, item);
      throw new Error(
        timeout.aborted ? "MCP 工具调用超时" : signal?.aborted ? "MCP 调用已取消" : "MCP 调用失败",
      );
    } finally {
      abort.removeEventListener("abort", rejectAbort);
      if (--item.busy === 0 && this.pool.get(key) === item) {
        item.timer = setTimeout(() => this.release(key, item), this.opts.idleMs ?? 60_000);
        item.timer.unref();
      }
    }
  }

  async callTool(call: McpCall) {
    if (!call.binding.requireGate) return this.invoke(call);
    if (!call.gateId) throw new Error("此 MCP 工具必须先经过 Action Gate 审批");
    const expectedPayloadHash = await hashPayload(mcpPayload(call));
    let output: Awaited<ReturnType<McpClientManager["invoke"]>> | undefined;
    const { receipt } = await this.opts.receipts.executeApprovedGate({
      gateId: call.gateId,
      expectedPayloadHash,
      action: call.binding.name,
      executor: async (verified) => {
        const locked = verified as ReturnType<typeof mcpPayload>;
        output = await this.invoke({ ...call, args: locked.args });
        return output.isError
          ? { kind: "failed", error: "MCP 工具返回失败" }
          : { kind: "delivered", externalRef: output.spillUri ?? call.binding.name };
      },
    });
    return (
      output ?? {
        text: `外部执行回执 ${receipt.deliveryStatus}，未重发`,
        isError: receipt.deliveryStatus !== "delivered",
        spillUri: undefined,
      }
    );
  }

  close() {
    this.closed = true;
    for (const [key, item] of this.pool) this.release(key, item);
  }
}
