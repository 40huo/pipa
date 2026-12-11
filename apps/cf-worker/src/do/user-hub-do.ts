// UserHubDO：四端 Hibernating WebSocket 连接中心 + 跨项目黑板变更扇出路由器
import type { ClientFrame, DomainEvent, ServerFrame, Subscription } from "@pipa/protocol";
import { D1UnifiedDB } from "@pipa/platform/cloudflare";
import { applyCoreMigrations, UnifiedBlackboard } from "@pipa/core";
import type { DurableObjectState } from "@cloudflare/workers-types";
import type { Env } from "../env.ts";

export class UserHubDO {
  private readonly state: DurableObjectState;
  private readonly env: Env;
  private readonly db: D1UnifiedDB;
  private readonly bb: UnifiedBlackboard;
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
      const tag = url.pathname === "/edge/ws" ? [`edge:${url.searchParams.get("nodeId") ?? "default"}`] : ["client"];
      this.state.acceptWebSocket(server as unknown as import("@cloudflare/workers-types").WebSocket, tag);
      return new Response(null, { status: 101, webSocket: client } as ResponseInit);
    }

    // 2. 内部黑板提交与跨项目订阅扇出入口
    if (url.pathname === "/internal/fanout" && request.method === "POST") {
      const body = (await request.json()) as {
        event: DomainEvent;
        subscriptions: Subscription[];
      };

      // 广播黑板增量给所有在线四端客户端
      if (body.event.type === "bb.written") {
        const payload = body.event.payload as {
          uri: string;
          title: string;
          rev: number;
          bbSeq: number;
          tags: string[];
          updatedBy: string;
        };
        this.broadcast({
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

    return new Response("Not Found", { status: 404 });
  }

  async webSocketMessage(
    ws: import("@cloudflare/workers-types").WebSocket,
    raw: string | ArrayBuffer,
  ): Promise<void> {
    await this.ensureMigrated();
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    let frame: ClientFrame;
    try {
      frame = JSON.parse(text) as ClientFrame;
    } catch {
      return;
    }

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
    }
  }

  async webSocketClose(): Promise<void> {
    // Hibernating WebSocket 自动释放
  }

  private broadcast(frame: ServerFrame): void {
    const encoded = JSON.stringify(frame);
    for (const ws of this.state.getWebSockets()) {
      try {
        ws.send(encoded);
      } catch {
        // 已断开的 socket 忽略
      }
    }
  }
}
