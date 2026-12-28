// 单机 Bun Daemon 的 WebSocket 通信中心：承载四端实时流 (/ws) 与 pipa-edge 出站反向隧道 (/edge/ws)
import type {
  ActionGate,
  ActionGateStatus,
  BbEntrySummary,
  ClientFrame,
  CloudToEdgeRpc,
  EdgeCapabilities,
  EdgeRegisterFrame,
  EdgeRpcMethod,
  EdgeToCloudResult,
  PushNotification,
  ServerFrame,
} from "@pipa/protocol";
import type { EdgeHost, EdgeInvokeResult } from "@pipa/platform";
import type { ServerWebSocket } from "bun";
import type { PipaLocalOrchestrator } from "./orchestrator.ts";

export type DaemonWsData =
  | {
      kind: "client";
      watches: Map<string, () => Promise<void>>;
      seq: number;
    }
  | {
      kind: "edge";
      nodeId: string;
    };

interface ConnectedEdgeSocket {
  ws: ServerWebSocket<DaemonWsData>;
  capabilities?: EdgeCapabilities;
}

interface PendingEdgeCall {
  resolve: (res: EdgeInvokeResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** 基于真实 WebSocket 反向隧道的 EdgeHost：支持断线优雅登记 edge_offline 并在上线时自动触发 edge.online */
export class WsEdgeHost implements EdgeHost {
  private readonly nodes = new Map<string, ConnectedEdgeSocket>();
  private readonly pendingCalls = new Map<string, PendingEdgeCall>();
  private readonly waitingByNode = new Map<string, Set<string>>();
  private onNodeOnline?: (nodeId: string, waitingProjects: string[]) => Promise<void> | void;

  setOnNodeOnline(
    handler: (nodeId: string, waitingProjects: string[]) => Promise<void> | void,
  ): void {
    this.onNodeOnline = handler;
  }

  async registerSocket(
    nodeId: string,
    ws: ServerWebSocket<DaemonWsData>,
    capabilities?: EdgeCapabilities,
  ): Promise<void> {
    this.nodes.set(nodeId, { ws, capabilities });
    const waiting = this.waitingByNode.get(nodeId);
    if (waiting && waiting.size > 0) {
      const list = [...waiting];
      waiting.clear();
      this.waitingByNode.delete(nodeId);
      await this.onNodeOnline?.(nodeId, list);
    }
  }

  unregisterSocket(nodeId: string, ws: ServerWebSocket<DaemonWsData>): void {
    const existing = this.nodes.get(nodeId);
    if (existing && existing.ws === ws) {
      this.nodes.delete(nodeId);
    }
  }

  handleResult(frame: EdgeToCloudResult): void {
    const pending = this.pendingCalls.get(frame.callId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingCalls.delete(frame.callId);
    pending.resolve({
      ok: frame.ok,
      output: frame.output,
      error: frame.error,
    });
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
    const target = this.nodes.get(nodeId);
    if (!target) {
      let set = this.waitingByNode.get(nodeId);
      if (!set) {
        set = new Set<string>();
        this.waitingByNode.set(nodeId, set);
      }
      set.add(projectId);
      return {
        ok: false,
        offline: true,
        error: `本地节点 "${nodeId}" 当前离线，已登记上线通知，设备恢复连接后将自动唤醒继续。`,
      };
    }

    const callId = `edge-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const payload: CloudToEdgeRpc = {
      type: "edge.rpc",
      callId,
      projectId,
      method,
      params,
      timeoutMs,
    };

    return new Promise<EdgeInvokeResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingCalls.delete(callId);
        resolve({
          ok: false,
          error: `调用本地节点 "${nodeId}" 超时（${timeoutMs}ms）`,
        });
      }, timeoutMs);
      timer.unref?.();

      this.pendingCalls.set(callId, { resolve, timer });
      try {
        target.ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pendingCalls.delete(callId);
        resolve({
          ok: false,
          offline: true,
          error: `发送 Edge RPC 失败：${err instanceof Error ? err.message : String(err)}`,
        });
      }
    });
  }

  broadcastToEdges(frame: ServerFrame): void {
    const raw = JSON.stringify(frame);
    for (const { ws } of this.nodes.values()) {
      try {
        ws.send(raw);
      } catch {
        // 忽略已断开的 Edge 连接，由 close 回调清理
      }
    }
  }
}

export class BunDaemonWsHub {
  private readonly orch: PipaLocalOrchestrator;
  private readonly clients = new Set<ServerWebSocket<DaemonWsData>>();
  readonly edgeHost: WsEdgeHost;

  constructor(orch: PipaLocalOrchestrator, edgeHost?: WsEdgeHost) {
    this.orch = orch;
    this.edgeHost = edgeHost ?? new WsEdgeHost();
    this.edgeHost.setOnNodeOnline(async (nodeId, waitingProjects) => {
      await this.orch.notifyEdgeOnline(nodeId, waitingProjects);
    });
  }

  onOpen(ws: ServerWebSocket<DaemonWsData>): void {
    if (ws.data.kind === "client") {
      this.clients.add(ws);
    } else if (ws.data.kind === "edge" && ws.data.nodeId) {
      void this.edgeHost.registerSocket(ws.data.nodeId, ws);
    }
  }

  async onMessage(ws: ServerWebSocket<DaemonWsData>, raw: string | Buffer): Promise<void> {
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }

    if (ws.data.kind === "edge") {
      if (parsed.type === "edge.register") {
        const reg = parsed as unknown as EdgeRegisterFrame;
        ws.data.nodeId = reg.nodeId || ws.data.nodeId || "default";
        await this.edgeHost.registerSocket(ws.data.nodeId, ws, reg.capabilities);
        return;
      }
      if (parsed.type === "edge.rpc.result") {
        this.edgeHost.handleResult(parsed as unknown as EdgeToCloudResult);
        return;
      }
      if (parsed.type === "ping") {
        ws.send(JSON.stringify({ type: "pong", ts: Number(parsed.ts ?? Date.now()) } satisfies ServerFrame));
        return;
      }
      return;
    }

    const clientData = ws.data;
    const frame = parsed as unknown as ClientFrame;
    switch (frame.type) {
      case "ping": {
        ws.send(JSON.stringify({ type: "pong", ts: frame.ts } satisfies ServerFrame));
        return;
      }
      case "hello": {
        const delta = await this.orch.bb.delta(frame.lastBbSeq, 200);
        const evHead = await this.orch.db.first<{ seq: number | null }>(
          `SELECT MAX(seq) AS seq FROM events`,
        );
        ws.send(
          JSON.stringify({
            type: "welcome",
            headEventSeq: evHead?.seq ?? 0,
            headBbSeq: delta.headBbSeq,
          } satisfies ServerFrame),
        );
        if (delta.entries.length > 0) {
          ws.send(
            JSON.stringify({
              type: "delta.bb",
              entries: delta.entries,
              headBbSeq: delta.headBbSeq,
            } satisfies ServerFrame),
          );
        }
        return;
      }
      case "watch.focus": {
        const key = `${frame.projectId}:${frame.focusId ?? "root"}`;
        const prev = clientData.watches.get(key);
        if (prev) {
          clientData.watches.delete(key);
          await prev();
        }
        const unit = await this.orch.getOrOpenProject(frame.projectId);
        const stop = await unit.runtime.watchFocus(frame.focusId, (chunk) => {
          if (!this.clients.has(ws)) return;
          clientData.seq += 1;
          try {
            ws.send(
              JSON.stringify({
                type: "focus.stream",
                projectId: frame.projectId,
                focusId: frame.focusId ?? "root",
                seq: clientData.seq,
                chunk,
              } satisfies ServerFrame),
            );
          } catch {
            // 连接已关闭时忽略发送错误，由 close 回调统一释放 watch
          }
        });
        clientData.watches.set(key, stop);
        return;
      }
      case "unwatch.focus": {
        const key = `${frame.projectId}:${frame.focusId ?? "root"}`;
        const stop = clientData.watches.get(key);
        if (stop) {
          clientData.watches.delete(key);
          await stop();
        }
        return;
      }
      case "steer": {
        const unit = await this.orch.getOrOpenProject(frame.projectId);
        await unit.runtime.enqueue({
          focusId: frame.focusId && frame.focusId !== "root" ? frame.focusId : undefined,
          idempotencyKey: `steer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          text: frame.text,
          triggerHeader: "human.steer",
          mode: "steer",
          wait: false,
        });
        return;
      }
    }
  }

  onClose(ws: ServerWebSocket<DaemonWsData>): void {
    if (ws.data.kind === "edge") {
      this.edgeHost.unregisterSocket(ws.data.nodeId, ws);
      return;
    }
    this.clients.delete(ws);
    for (const stop of ws.data.watches.values()) {
      void stop();
    }
    ws.data.watches.clear();
  }

  broadcastClient(frame: ServerFrame): void {
    const raw = JSON.stringify(frame);
    for (const ws of this.clients) {
      try {
        ws.send(raw);
      } catch {
        // 断开的连接由 close 回调清理
      }
    }
  }

  broadcastBbDelta(entry: BbEntrySummary): void {
    const frame: ServerFrame = {
      type: "delta.bb",
      entries: [entry],
      headBbSeq: entry.bbSeq,
    };
    this.broadcastClient(frame);
    // 同时推送给已连接的 pipa-edge 节点，驱动 Obsidian Vault 实时双向拉取
    this.edgeHost.broadcastToEdges(frame);
  }

  broadcastGateCreated(gate: ActionGate): void {
    this.broadcastClient({ type: "gate.created", gate });
  }

  broadcastGateResolved(gateId: string, status: ActionGateStatus): void {
    this.broadcastClient({ type: "gate.resolved", gateId, status });
  }

  broadcastNotification(notification: PushNotification): void {
    this.broadcastClient({ type: "notification", notification });
  }
}
