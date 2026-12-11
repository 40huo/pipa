// Edge 反向隧道客户端 + 服务端内存 EdgeBridge（支持断线优雅降级 edge_offline 与上线唤醒 edge.online）
import type {
  CloudToEdgeRpc,
  EdgeRegisterFrame,
  EdgeRpcMethod,
  EdgeToCloudResult,
} from "@pipa/protocol";
import type { EdgeHost, EdgeInvokeResult } from "@pipa/platform";
import type { LocalEdgeExecutor } from "./executor.ts";

/** 服务端 Edge 注册与反向 RPC 路由表（供单机 Bun Daemon 与测试使用） */
export class EdgeRegistryHost implements EdgeHost {
  private readonly nodes = new Map<
    string,
    {
      executor: LocalEdgeExecutor;
      waitingProjects: Set<string>;
    }
  >();
  private readonly waitingByNode = new Map<string, Set<string>>();
  private readonly onNodeOnline?: (nodeId: string, waitingProjects: string[]) => Promise<void> | void;

  constructor(opts: {
    onNodeOnline?: (nodeId: string, waitingProjects: string[]) => Promise<void> | void;
  } = {}) {
    this.onNodeOnline = opts.onNodeOnline;
  }

  async connect(nodeId: string, executor: LocalEdgeExecutor): Promise<void> {
    const waiting = this.waitingByNode.get(nodeId) ?? new Set<string>();
    this.nodes.set(nodeId, { executor, waitingProjects: waiting });
    if (waiting.size > 0) {
      const list = [...waiting];
      waiting.clear();
      this.waitingByNode.delete(nodeId);
      await this.onNodeOnline?.(nodeId, list);
    }
  }

  disconnect(nodeId: string): void {
    this.nodes.delete(nodeId);
  }

  async listOnlineNodes(): Promise<string[]> {
    return [...this.nodes.keys()];
  }

  async invoke(
    nodeId: string,
    projectId: string,
    method: EdgeRpcMethod,
    params: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<EdgeInvokeResult> {
    const entry = this.nodes.get(nodeId);
    if (!entry) {
      let set = this.waitingByNode.get(nodeId);
      if (!set) {
        set = new Set<string>();
        this.waitingByNode.set(nodeId, set);
      }
      set.add(projectId);
      return {
        ok: false,
        offline: true,
        error: `本地节点 "${nodeId}" 当前离线，已登记上线通知，设备唤醒连接后将自动通知继续。`,
      };
    }

    const res = await entry.executor.execute({
      type: "edge.rpc",
      callId: `edge-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      projectId,
      method,
      params,
      timeoutMs,
    });
    return {
      ok: res.ok,
      output: res.output,
      error: res.error,
    };
  }
}

/** 出站 WSS 隧道客户端：连入 Cloudflare UserHubDO `/edge/ws`（零公网端口暴露） */
export class EdgeTunnelClient {
  private readonly wsUrl: string;
  private readonly nodeId: string;
  private readonly executor: LocalEdgeExecutor;
  private ws: WebSocket | null = null;

  constructor(opts: { wsUrl: string; nodeId: string; executor: LocalEdgeExecutor }) {
    this.wsUrl = opts.wsUrl;
    this.nodeId = opts.nodeId;
    this.executor = opts.executor;
  }

  connect(): void {
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      const frame: EdgeRegisterFrame = {
        type: "edge.register",
        nodeId: this.nodeId,
        os: process.platform === "darwin" ? "macos" : "linux",
        capabilities: this.executor.getCapabilities(),
      };
      ws.send(JSON.stringify(frame));
    };

    ws.onmessage = async (ev) => {
      const text = typeof ev.data === "string" ? ev.data : "";
      if (!text) return;
      let msg: CloudToEdgeRpc;
      try {
        msg = JSON.parse(text) as CloudToEdgeRpc;
      } catch {
        return;
      }
      if (msg.type === "edge.rpc") {
        const result: EdgeToCloudResult = await this.executor.execute(msg);
        ws.send(JSON.stringify(result));
      }
    };
  }

  close(): void {
    this.ws?.close();
    this.ws = null;
  }
}
