// 单机 Bun Daemon 的 WebSocket 实时通信中心（PiPa v3：收敛为单用途 /ws 客户端实时流）
import type {
  ActionGate,
  ActionGateStatus,
  BbEntrySummary,
  ClientFrame,
  ConciergeNextWakeHint,
  ExecutionChunk,
  PresenceState,
  PushNotification,
  ServerFrame,
  SilentReason,
} from "@pipa/protocol";
import type { TraceTarget } from "@pipa/core";
import type { ServerWebSocket } from "bun";
import type { PipaLocalOrchestrator } from "./orchestrator.ts";

interface TabPresence {
  activeView: "chat" | "projects" | "now" | "docs" | "tasks" | "studio";
  activeUri: string | null;
  activeTaskId: string | null;
  conciergeOpen: boolean;
  visible: boolean;
  deviceId?: string;
  updatedAt: number;
}

export interface DaemonWsData {
  kind: "client" | "runner";
  nodeId?: string;
  watches: Map<string, () => Promise<void>>;
  seq: number;
  presence?: TabPresence;
  streams?: Map<string, { threadId?: string; taskId?: string; runId?: string }>;
}

export class BunDaemonWsHub {
  private readonly orch: PipaLocalOrchestrator;
  private readonly clients = new Set<ServerWebSocket<DaemonWsData>>();

  constructor(orch: PipaLocalOrchestrator) {
    this.orch = orch;
    orch.traces.subscribe((target, chunk, seq) => this.publish(target, chunk, seq));
  }

  private publish(target: TraceTarget, chunk: ExecutionChunk, seq: number) {
    for (const ws of this.clients) {
      if (!ws.data.streams?.size) continue;
      for (const filter of ws.data.streams.values()) {
        if ("threadId" in target ? filter.threadId !== target.threadId :
            filter.threadId || (filter.taskId && filter.taskId !== target.taskId) ||
            (filter.runId && filter.runId !== target.runId)) continue;
        const frame: ServerFrame = "threadId" in target
          ? { type: "chat.stream", ...target, chunk, seq }
          : { type: "task.stream", ...target, chunk, seq };
        try {
          ws.send(JSON.stringify(frame));
        } catch {
          // 关闭中的连接由 onClose 释放。断线重连可按 seq 去重回放。
        }
        break;
      }
    }
  }

  onOpen(ws: ServerWebSocket<DaemonWsData>): void {
    this.clients.add(ws);
  }

  async onMessage(ws: ServerWebSocket<DaemonWsData>, raw: string | Buffer): Promise<void> {
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }

    if (!parsed || typeof parsed !== "object") return;
    const clientData = ws.data;
    const frame = parsed as unknown as ClientFrame;
    switch (frame.type) {
      case "chat.stream.subscribe":
      case "chat.stream.unsubscribe":
      case "task.stream.subscribe":
      case "task.stream.unsubscribe": {
        const chat = frame.type.startsWith("chat.");
        const { threadId, taskId, runId } = parsed;
        const valid = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= 256;
        if (chat ? !valid(threadId) : (!valid(taskId) && !valid(runId)) ||
          (taskId !== undefined && !valid(taskId)) || (runId !== undefined && !valid(runId))) return;
        const filter = chat ? { threadId: String(threadId) }
          : { taskId: taskId as string | undefined, runId: runId as string | undefined };
        const key = JSON.stringify(filter);
        const streams = clientData.streams ??= new Map();
        if (frame.type.endsWith(".unsubscribe")) streams.delete(key);
        else if (streams.size < 256) streams.set(key, filter);
        return;
      }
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
        // 旧 watch.focus 只映射全局默认会话，避免从原始 pi 观察者旁路脱敏。
        const unsubscribe = this.orch.traces.subscribe((target, chunk) => {
          if (!("threadId" in target) || target.threadId !== "concierge" || !this.clients.has(ws)) return;
          if (chunk.kind === "usage" || chunk.kind === "artifact" || chunk.kind === "error") return;
          // 旧抽屉在 done/idle 时立即刷新历史，等归档成功后再通知它。
          if (chunk.kind === "state" && chunk.state === "done") return;
          if (chunk.kind === "finished") chunk = { kind: "state", state: "idle" };
          try {
            ws.send(JSON.stringify({
              type: "focus.stream", projectId: frame.projectId, focusId: frame.focusId ?? "concierge",
              seq: ++clientData.seq, chunk,
            } satisfies ServerFrame));
          } catch {
            // 连接关闭时由 onClose 注销订阅。
          }
        });
        const stop = async () => unsubscribe();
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
      case "presence.context": {
        clientData.presence = {
          activeView: frame.activeView,
          activeUri: frame.activeUri ?? null,
          activeTaskId: frame.activeTaskId ?? null,
          conciergeOpen: Boolean(frame.conciergeOpen),
          visible: Boolean(frame.visible),
          deviceId: frame.deviceId,
          updatedAt: Date.now(),
        };
        // 绝不因被动 presence.context 刷新 last_user_activity_at，防止标签页挂着永不进入 Away
        this.recomputePresenceContext();
        return;
      }
      case "steer": {
        await this.orch.recordUserActivity();
        const concierge = await this.orch.getConcierge();
        const idempotencyKey = `steer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const origin = await this.orch.originMessages.record({
          channel: "web",
          actorKind: "human",
          senderRef: "human:web",
          projectId:
            frame.projectId && frame.projectId !== "concierge" ? frame.projectId : null,
          body: frame.text,
          idempotencyKey: `origin:${idempotencyKey}`,
        });
        await concierge.runtime.enqueue({
          focusId:
            frame.focusId && frame.focusId !== "root" && frame.focusId !== "concierge"
              ? frame.focusId
              : undefined,
          idempotencyKey,
          text: frame.text,
          triggerHeader: "human.steer",
          originMessageId: origin.id,
          userInitiated: true,
          mode: "steer",
          wait: false,
        });
        return;
      }
    }
  }

  onClose(ws: ServerWebSocket<DaemonWsData>): void {
    this.clients.delete(ws);
    for (const stop of ws.data.watches.values()) {
      void stop();
    }
    ws.data.watches.clear();
    ws.data.streams?.clear();
    this.recomputePresenceContext();
  }

  private recomputePresenceContext(): void {
    const tabs: TabPresence[] = [];
    for (const ws of this.clients) {
      if (ws.data.kind === "client" && ws.data.presence) {
        tabs.push(ws.data.presence);
      }
    }
    if (tabs.length === 0) {
      this.orch.setPresenceContext({
        anyVisible: false,
        conciergeOpen: false,
        activeView: null,
        activeUri: null,
        activeTaskId: null,
      });
      return;
    }
    const visibleTabs = tabs.filter((t) => t.visible);
    const preferred = (visibleTabs.length > 0 ? visibleTabs : tabs).sort(
      (a, b) => b.updatedAt - a.updatedAt,
    )[0]!;
    this.orch.setPresenceContext({
      anyVisible: visibleTabs.length > 0,
      conciergeOpen: visibleTabs.some((t) => t.conciergeOpen),
      activeView: preferred.activeView,
      activeUri: preferred.activeUri,
      activeTaskId: preferred.activeTaskId,
    });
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
    this.broadcastClient({
      type: "delta.bb",
      entries: [entry],
      headBbSeq: entry.bbSeq,
    });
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

  broadcastConciergeState(state: {
    presenceState: PresenceState;
    holdingUpdatesCount: number;
    nextWakeHint?: ConciergeNextWakeHint | null;
    lastSilentReason?: SilentReason | null;
    lastSilentAt?: number | null;
    lastSilentUserInitiated?: boolean;
  }): void {
    this.broadcastClient({
      type: "concierge.state",
      presenceState: state.presenceState,
      holdingUpdatesCount: state.holdingUpdatesCount,
      ...(state.nextWakeHint !== undefined ? { nextWakeHint: state.nextWakeHint } : {}),
      ...(state.lastSilentReason !== undefined ? { lastSilentReason: state.lastSilentReason } : {}),
      ...(state.lastSilentAt !== undefined ? { lastSilentAt: state.lastSilentAt } : {}),
      ...(state.lastSilentUserInitiated !== undefined
        ? { lastSilentUserInitiated: state.lastSilentUserInitiated }
        : {}),
    });
  }
}
