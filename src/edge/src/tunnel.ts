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

export interface EdgeTunnelClientOptions {
  wsUrl: string;
  nodeId: string;
  executor: LocalEdgeExecutor;
  /** 断线后是否自动指数退避重连（默认 false 以便测试可控，CLI 开启 true） */
  autoReconnect?: boolean;
  /** 收到云端黑板变更通知（delta.bb）时回调，用于触发本地 Obsidian 即时拉取 */
  onBbDelta?: () => void;
  /** 连接状态变化回调 */
  onStateChange?: (connected: boolean) => void;
}

/** 出站 WSS 隧道客户端：连入 Cloudflare UserHubDO 或 Bun Daemon `/edge/ws`（零公网端口暴露） */
export class EdgeTunnelClient {
  private readonly wsUrl: string;
  private readonly nodeId: string;
  private readonly executor: LocalEdgeExecutor;
  private readonly autoReconnect: boolean;
  private readonly onBbDelta?: () => void;
  private readonly onStateChange?: (connected: boolean) => void;
  private ws: WebSocket | null = null;
  private closed = false;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: EdgeTunnelClientOptions) {
    this.wsUrl = opts.wsUrl;
    this.nodeId = opts.nodeId;
    this.executor = opts.executor;
    this.autoReconnect = opts.autoReconnect ?? false;
    this.onBbDelta = opts.onBbDelta;
    this.onStateChange = opts.onStateChange;
  }

  connect(): void {
    this.closed = false;
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      this.attempt = 0;
      const frame: EdgeRegisterFrame = {
        type: "edge.register",
        nodeId: this.nodeId,
        os: process.platform === "darwin" ? "macos" : "linux",
        capabilities: this.executor.getCapabilities(),
      };
      ws.send(JSON.stringify(frame));
      this.onStateChange?.(true);

      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
        }
      }, 25_000);
      this.heartbeatTimer.unref?.();
    };

    ws.onmessage = async (ev) => {
      const text = typeof ev.data === "string" ? ev.data : "";
      if (!text) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type === "edge.rpc") {
        const result: EdgeToCloudResult = await this.executor.execute(
          msg as unknown as CloudToEdgeRpc,
        );
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(result));
        }
        return;
      }
      if (msg.type === "delta.bb") {
        this.onBbDelta?.();
      }
    };

    ws.onclose = () => {
      this.onStateChange?.(false);
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      if (!this.closed && this.autoReconnect) {
        const delayMs = Math.min(30_000, 1000 * 2 ** Math.min(this.attempt, 5));
        this.attempt += 1;
        this.reconnectTimer = setTimeout(() => this.connect(), delayMs);
        this.reconnectTimer.unref?.();
      }
    };

    ws.onerror = () => {
      // onclose 会随后触发并处理重连逻辑
    };
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.ws?.close();
    this.ws = null;
  }
}
