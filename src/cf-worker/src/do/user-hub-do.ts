// UserHubDO：四端 Hibernating WebSocket 连接中心 + 跨项目黑板变更扇出 + pipa-edge 反向隧道路由
import type {
  ActionGate,
  ActionGateStatus,
  ClientFrame,
  CloudToEdgeRpc,
  DomainEvent,
  EdgeCapabilities,
  EdgeRegisterFrame,
  EdgeRpcMethod,
  EdgeToCloudResult,
  FocusStreamChunk,
  PushNotification,
  ServerFrame,
  Subscription,
} from "@pipa/protocol";
import type { EdgeInvokeResult } from "@pipa/platform";
import { D1UnifiedDB } from "@pipa/platform/cloudflare";
import { applyCoreMigrations, UnifiedBlackboard } from "@pipa/core";
import type { DurableObjectState, WebSocket as CfWebSocket } from "@cloudflare/workers-types";
import type { Env } from "../env.ts";

type WsAttachment =
  | {
      kind: "client";
      watchedProjects: string[];
    }
  | {
      kind: "edge";
      nodeId: string;
      os?: "macos" | "linux";
      capabilities?: EdgeCapabilities;
    };

interface PendingEdgeCall {
  resolve: (res: EdgeInvokeResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

const WAITING_EDGE_STORAGE_KEY = "_pipa_waiting_edge_projects";

export class UserHubDO {
  private readonly state: DurableObjectState;
  private readonly env: Env;
  private readonly db: D1UnifiedDB;
  private readonly bb: UnifiedBlackboard;
  private readonly pendingEdgeCalls = new Map<string, PendingEdgeCall>();
  private streamSeq = 0;
  private migrated = false;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
    this.db = new D1UnifiedDB(env.USER_D1);
    this.bb = new UnifiedBlackboard(this.db);
  }

  private async ensureMigrated(): Promise<void> {
    if (this.migrated) return;
    await applyCoreMigrations(this.db);
    this.migrated = true;
  }

  private getAttachment(ws: CfWebSocket): WsAttachment | null {
    try {
      return (ws.deserializeAttachment() as WsAttachment | null) ?? null;
    } catch {
      return null;
    }
  }

  private findEdgeSockets(nodeId?: string): Array<{ ws: CfWebSocket; nodeId: string }> {
    const out: Array<{ ws: CfWebSocket; nodeId: string }> = [];
    for (const ws of this.state.getWebSockets()) {
      const att = this.getAttachment(ws);
      if (att?.kind === "edge" && (!nodeId || att.nodeId === nodeId)) {
        out.push({ ws, nodeId: att.nodeId });
      }
    }
    return out;
  }

  async fetch(request: Request): Promise<Response> {
    await this.ensureMigrated();
    const url = new URL(request.url);

    // 1. 四端 Hibernating WebSocket 与 pipa-edge 出站反向隧道接入
    if (
      (url.pathname === "/ws" || url.pathname === "/edge/ws") &&
      request.headers.get("Upgrade") === "websocket"
    ) {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      const cfServer = server as unknown as CfWebSocket;
      if (url.pathname === "/edge/ws") {
        const nodeId = url.searchParams.get("nodeId") ?? "default";
        this.state.acceptWebSocket(cfServer, [`edge:${nodeId}`]);
        cfServer.serializeAttachment({ kind: "edge", nodeId } satisfies WsAttachment);
      } else {
        this.state.acceptWebSocket(cfServer, ["client"]);
        cfServer.serializeAttachment({ kind: "client", watchedProjects: [] } satisfies WsAttachment);
      }
      return new Response(null, { status: 101, webSocket: client } as ResponseInit);
    }

    // 2. 内部黑板提交与跨项目订阅扇出入口
    if (url.pathname === "/internal/fanout" && request.method === "POST") {
      const body = (await request.json()) as {
        event: DomainEvent;
        subscriptions: Subscription[];
      };

      // 广播黑板增量给所有在线四端客户端与 pipa-edge 节点（驱动 Obsidian 实时同步）
      if (body.event.type === "bb.written") {
        const payload = body.event.payload as {
          uri: string;
          title: string;
          rev: number;
          bbSeq: number;
          tags: string[];
          updatedBy: string;
        };
        this.broadcastAll({
          type: "delta.bb",
          headBbSeq: payload.bbSeq,
          entries: [
            {
              uri: payload.uri,
              title: payload.title,
              tags: payload.tags,
              rev: payload.rev,
              bbSeq: payload.bbSeq,
              updatedBy: payload.updatedBy,
              updatedAt: body.event.createdAt,
            },
          ],
        });
      }

      // 扇出唤醒所有匹配订阅的 ProjectDO
      await Promise.all(
        body.subscriptions
          .filter((s) => s.target.startsWith("project:"))
          .map(async (sub) => {
            const projectId = sub.target.slice("project:".length);
            const id = this.env.PROJECT_DO.idFromName(projectId);
            const stub = this.env.PROJECT_DO.get(id);
            await stub.fetch("https://project.internal/internal/event", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                projectId,
                event: body.event,
                reason: sub.reason,
              }),
            });
          }),
      );

      return Response.json({ ok: true, fannedOut: body.subscriptions.length });
    }

    // 3. ProjectDO 推送的实时 Focus 流式分片
    if (url.pathname === "/internal/stream-chunk" && request.method === "POST") {
      const body = (await request.json()) as {
        projectId: string;
        focusId: string;
        chunk: FocusStreamChunk;
      };
      this.streamSeq += 1;
      const frame: ServerFrame = {
        type: "focus.stream",
        projectId: body.projectId,
        focusId: body.focusId,
        seq: this.streamSeq,
        chunk: body.chunk,
      };
      this.broadcastWatchingProject(body.projectId, frame);
      return Response.json({ ok: true });
    }

    // 4. 实时审批事件广播
    if (url.pathname === "/internal/gate-event" && request.method === "POST") {
      const body = (await request.json()) as
        | { kind: "created"; gate: ActionGate }
        | { kind: "resolved"; gateId: string; status: ActionGateStatus };
      if (body.kind === "created") {
        this.broadcastClients({ type: "gate.created", gate: body.gate });
      } else {
        this.broadcastClients({
          type: "gate.resolved",
          gateId: body.gateId,
          status: body.status,
        });
      }
      return Response.json({ ok: true });
    }

    // 4.5 实时分级通知广播与事件落盘（与 Bun 端 notify 语义对齐，确保“后台盯着、到点叫我”确有送达凭据）
    if (url.pathname === "/internal/notify" && request.method === "POST") {
      const notification = (await request.json()) as PushNotification;
      const deliveredClients = this.broadcastClients({ type: "notification", notification });
      await this.db.run(
        `INSERT INTO events (id, type, target, payload, created_at)
         VALUES (?, 'focus.done', ?, ?, ?)`,
        [
          `notify-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          notification.projectId ? `project:${notification.projectId}` : "hub",
          JSON.stringify({ kind: "notification", ...notification, deliveredClients }),
          Date.now(),
        ],
      );
      return Response.json({ ok: true, deliveredClients });
    }

    // 5. 查询当前在线的 pipa-edge 节点列表
    if (url.pathname === "/internal/edge-nodes" && request.method === "GET") {
      const nodes = [...new Set(this.findEdgeSockets().map((e) => e.nodeId))];
      return Response.json({ ok: true, nodes });
    }

    // 6. ProjectDO 通过 Hibernating WebSocket 反向隧道调用本地 pipa-edge 节点
    if (url.pathname === "/internal/edge-rpc" && request.method === "POST") {
      const body = (await request.json()) as {
        nodeId: string;
        projectId: string;
        method: EdgeRpcMethod;
        params: Record<string, unknown>;
        timeoutMs?: number;
      };
      const matches = this.findEdgeSockets(body.nodeId);
      if (matches.length === 0) {
        // 节点离线：持久化登记等待项目，待其上线后发送 edge.online
        const waitingMap =
          (await this.state.storage.get<Record<string, string[]>>(WAITING_EDGE_STORAGE_KEY)) ?? {};
        const set = new Set(waitingMap[body.nodeId] ?? []);
        set.add(body.projectId);
        waitingMap[body.nodeId] = [...set];
        await this.state.storage.put(WAITING_EDGE_STORAGE_KEY, waitingMap);

        return Response.json({
          ok: false,
          offline: true,
          error: `本地节点 "${body.nodeId}" 当前离线，已登记上线通知，设备恢复连接后将自动唤醒继续。`,
        } satisfies EdgeInvokeResult);
      }

      const target = matches[0]!;
      const callId = `cf-edge-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const timeoutMs = body.timeoutMs ?? 25_000;
      const rpc: CloudToEdgeRpc = {
        type: "edge.rpc",
        callId,
        projectId: body.projectId,
        method: body.method,
        params: body.params,
        timeoutMs,
      };

      const result = await new Promise<EdgeInvokeResult>((resolve) => {
        const timer = setTimeout(() => {
          this.pendingEdgeCalls.delete(callId);
          resolve({ ok: false, error: `调用本地节点 "${body.nodeId}" 超时（${timeoutMs}ms）` });
        }, timeoutMs);
        this.pendingEdgeCalls.set(callId, { resolve, timer });
        try {
          target.ws.send(JSON.stringify(rpc));
        } catch (err) {
          clearTimeout(timer);
          this.pendingEdgeCalls.delete(callId);
          resolve({
            ok: false,
            offline: true,
            error: `发送 Edge RPC 失败：${err instanceof Error ? err.message : String(err)}`,
          });
        }
      });

      return Response.json(result);
    }

    return new Response("Not Found", { status: 404 });
  }

  async webSocketMessage(ws: CfWebSocket, raw: string | ArrayBuffer): Promise<void> {
    await this.ensureMigrated();
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }

    const att = this.getAttachment(ws);

    // 1. Edge 节点帧处理（注册 + RPC 结果回传）
    if (att?.kind === "edge" || parsed.type === "edge.register" || parsed.type === "edge.rpc.result") {
      if (parsed.type === "edge.register") {
        const reg = parsed as unknown as EdgeRegisterFrame;
        const nodeId = reg.nodeId || (att?.kind === "edge" ? att.nodeId : "default");
        ws.serializeAttachment({
          kind: "edge",
          nodeId,
          os: reg.os,
          capabilities: reg.capabilities,
        } satisfies WsAttachment);

        // 唤醒因该节点离线而等待中的项目主管
        const waitingMap =
          (await this.state.storage.get<Record<string, string[]>>(WAITING_EDGE_STORAGE_KEY)) ?? {};
        const waitingProjects = waitingMap[nodeId] ?? [];
        if (waitingProjects.length > 0) {
          delete waitingMap[nodeId];
          await this.state.storage.put(WAITING_EDGE_STORAGE_KEY, waitingMap);
          await Promise.all(
            waitingProjects.map(async (projectId) => {
              const stub = this.env.PROJECT_DO.get(this.env.PROJECT_DO.idFromName(projectId));
              await stub.fetch("https://project.internal/internal/event", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  projectId,
                  event: {
                    id: `edge-online-${Date.now()}`,
                    type: "edge.online",
                    target: `project:${projectId}`,
                    payload: { nodeId },
                    createdAt: Date.now(),
                  } satisfies DomainEvent,
                  reason: `本地节点 ${nodeId} 已上线`,
                }),
              });
            }),
          );
        }
        return;
      }

      if (parsed.type === "edge.rpc.result") {
        const res = parsed as unknown as EdgeToCloudResult;
        const pending = this.pendingEdgeCalls.get(res.callId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingEdgeCalls.delete(res.callId);
          pending.resolve({ ok: res.ok, output: res.output, error: res.error });
        }
        return;
      }

      if (parsed.type === "ping") {
        ws.send(JSON.stringify({ type: "pong", ts: Number(parsed.ts ?? Date.now()) } satisfies ServerFrame));
        return;
      }
      return;
    }

    // 2. 四端客户端协议帧处理
    const frame = parsed as unknown as ClientFrame;

    if (frame.type === "ping") {
      ws.send(JSON.stringify({ type: "pong", ts: frame.ts } satisfies ServerFrame));
      return;
    }

    if (frame.type === "hello") {
      const delta = await this.bb.delta(frame.lastBbSeq, 200);
      const evHead = await this.db.first<{ seq: number | null }>(`SELECT MAX(seq) AS seq FROM events`);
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

    if (frame.type === "watch.focus") {
      const watched = new Set(att?.kind === "client" ? att.watchedProjects : []);
      watched.add(frame.projectId);
      ws.serializeAttachment({
        kind: "client",
        watchedProjects: [...watched],
      } satisfies WsAttachment);
      const stub = this.env.PROJECT_DO.get(this.env.PROJECT_DO.idFromName(frame.projectId));
      await stub.fetch("https://project.internal/internal/watch-start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId: frame.projectId }),
      });
      return;
    }

    if (frame.type === "unwatch.focus") {
      const watched = new Set(att?.kind === "client" ? att.watchedProjects : []);
      watched.delete(frame.projectId);
      ws.serializeAttachment({
        kind: "client",
        watchedProjects: [...watched],
      } satisfies WsAttachment);
      return;
    }

    if (frame.type === "steer") {
      const stub = this.env.PROJECT_DO.get(this.env.PROJECT_DO.idFromName(frame.projectId));
      await stub.fetch("https://project.internal/internal/message", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId: frame.projectId,
          text: frame.text,
          idempotencyKey: `steer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          mode: "steer",
        }),
      });
    }
  }

  async webSocketClose(): Promise<void> {
    // Hibernating WebSocket 自动释放
  }

  private broadcastAll(frame: ServerFrame): void {
    const encoded = JSON.stringify(frame);
    for (const ws of this.state.getWebSockets()) {
      try {
        ws.send(encoded);
      } catch {
        // 已断开的 socket 忽略
      }
    }
  }

  private broadcastClients(frame: ServerFrame): number {
    const encoded = JSON.stringify(frame);
    let delivered = 0;
    for (const ws of this.state.getWebSockets()) {
      const att = this.getAttachment(ws);
      if (att?.kind === "edge") continue;
      try {
        ws.send(encoded);
        delivered += 1;
      } catch {
        // 已断开的 socket 忽略
      }
    }
    return delivered;
  }

  private broadcastWatchingProject(projectId: string, frame: ServerFrame): void {
    const encoded = JSON.stringify(frame);
    for (const ws of this.state.getWebSockets()) {
      const att = this.getAttachment(ws);
      if (!att || att.kind !== "client") continue;
      if (!att.watchedProjects.includes(projectId)) continue;
      try {
        ws.send(encoded);
      } catch {
        // 已断开的 socket 忽略
      }
    }
  }
}
