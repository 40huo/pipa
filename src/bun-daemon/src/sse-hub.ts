// 单机 Bun Daemon 的全局 SSE 实时事件中心（PiPa v3.6：取代浏览器 /ws 订阅制）
// - 单条长连接全量推送 chat.stream / task.stream 及全部业务事件，彻底消除切页退订漏帧
// - 建连首帧下发权威 sync 快照（clientId / activeChats / activeTasks / conciergeState / headSeq）
// - 支持 Last-Event-ID / afterTraceSeq 断流补帧（仅回放仍活跃的轮次与任务执行）
// - 在场感知（presence.update）绑定 SSE clientId，断开即自动清除该 Tab 在场态
import type {
  ActionGate,
  ActionGateStatus,
  ActiveChatRef,
  ActiveTaskRef,
  BbEntrySummary,
  ConciergeNextWakeHint,
  ExecutionChunk,
  FocusStreamChunk,
  PresenceState,
  PresenceUpdateInput,
  PushNotification,
  ServerFrame,
  SilentReason,
  ThreadContextUsage,
  TraceStep,
} from "@pipa/protocol";
import type { TraceTarget } from "@pipa/core";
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

interface SseClient {
  id: string;
  ready: boolean;
  pending: ServerFrame[];
  presence?: TabPresence;
  heartbeatTimer?: ReturnType<typeof setInterval>;
  sendRaw: (payload: string) => boolean;
  closeStream: () => void;
}

export interface SseHubOptions {
  /** 心跳间隔（毫秒），默认 22 秒 */
  heartbeatIntervalMs?: number;
}

const VALID_ACTIVE_VIEWS = new Set<TabPresence["activeView"]>([
  "chat",
  "projects",
  "now",
  "docs",
  "tasks",
  "studio",
]);

function isTerminalChunk(chunk: ExecutionChunk): boolean {
  return (
    chunk.kind === "finished" ||
    (chunk.kind === "state" &&
      (chunk.state === "idle" || chunk.state === "done" || chunk.state === "aborted"))
  );
}

function traceStepToChunk(step: TraceStep): ExecutionChunk {
  switch (step.kind) {
    case "thinking":
      return { kind: "thinking_delta", text: step.text };
    case "text":
      return { kind: "text_delta", text: step.text };
    case "status":
      return { kind: "state", state: step.state as Extract<FocusStreamChunk, { kind: "state" }>["state"] };
    case "tool_start":
      return {
        kind: "tool_start",
        callId: step.callId,
        tool: step.toolName,
        argsJson: step.argsJson,
        summary: step.summary,
      };
    case "tool_end":
      return {
        kind: "tool_end",
        callId: step.callId,
        tool: step.toolName,
        ok: step.ok,
        resultPreview: step.resultPreview,
        durationMs: step.durationMs,
        ...(step.spillUri ? { spillUri: step.spillUri } : {}),
        ...(step.errorText ? { errorText: step.errorText } : {}),
      };
    case "retry":
      return {
        kind: "retry",
        attempt: step.attempt,
        retryFrom: step.retryFrom,
        retryAt: step.retryAt,
        error: step.error,
      };
    case "steer":
      return {
        kind: "steer",
        text: step.text,
        ...(step.actor ? { actor: step.actor } : {}),
      };
    case "usage":
      return { kind: "usage", usage: step.usage };
    case "artifact":
      return { kind: "artifact", uri: step.uri };
    case "error":
      return { kind: "error", errorText: step.errorText };
    case "finished":
      return { kind: "finished", status: step.status, text: step.text };
  }
}

function encodeSseFrame(frame: ServerFrame): string {
  const data = JSON.stringify(frame);
  // 仅对携带 execution_traces.seq 的分片写入 SSE id，避免业务帧覆盖 Last-Event-ID 游标
  if (frame.type === "chat.stream" || frame.type === "task.stream") {
    return `id: ${frame.seq}\ndata: ${data}\n\n`;
  }
  return `data: ${data}\n\n`;
}

export class BunDaemonSseHub {
  private readonly orch: PipaLocalOrchestrator;
  private readonly heartbeatIntervalMs: number;
  private readonly clients = new Map<string, SseClient>();
  private readonly activeChats = new Map<string, ActiveChatRef>();
  private readonly activeTasks = new Map<string, ActiveTaskRef>();
  private readonly unsubscribeTrace: () => void;

  constructor(orch: PipaLocalOrchestrator, opts: SseHubOptions = {}) {
    this.orch = orch;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? 22_000;
    this.unsubscribeTrace = orch.traces.subscribe((target, chunk, seq) => {
      this.publishTrace(target, chunk, seq);
    });
  }

  getActiveChats(): ActiveChatRef[] {
    return [...this.activeChats.values()];
  }

  getActiveTasks(): ActiveTaskRef[] {
    return [...this.activeTasks.values()];
  }

  getClientCount(): number {
    return this.clients.size;
  }

  private publishTrace(target: TraceTarget, chunk: ExecutionChunk, seq: number): void {
    const terminal = isTerminalChunk(chunk);
    if ("threadId" in target) {
      if (terminal) {
        if (this.activeChats.get(target.threadId)?.turnId === target.turnId) {
          this.activeChats.delete(target.threadId);
        }
      } else {
        this.activeChats.set(target.threadId, {
          threadId: target.threadId,
          turnId: target.turnId,
        });
      }
      this.broadcastClient({
        type: "chat.stream",
        threadId: target.threadId,
        turnId: target.turnId,
        chunk,
        seq,
      });
      return;
    }

    if (terminal) {
      this.activeTasks.delete(target.runId);
    } else {
      this.activeTasks.set(target.runId, {
        taskId: target.taskId,
        runId: target.runId,
      });
    }
    this.broadcastClient({
      type: "task.stream",
      taskId: target.taskId,
      runId: target.runId,
      chunk,
      seq,
    });
  }

  /** 建立全局 SSE 连接，立即返回标准 text/event-stream Response */
  createResponse(opts: { signal?: AbortSignal; afterTraceSeq?: number } = {}): Response {
    const afterTraceSeq =
      typeof opts.afterTraceSeq === "number" && Number.isFinite(opts.afterTraceSeq) && opts.afterTraceSeq > 0
        ? Math.floor(opts.afterTraceSeq)
        : 0;
    const encoder = new TextEncoder();
    const clientId = crypto.randomUUID();
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let closed = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (opts.signal) opts.signal.removeEventListener("abort", cleanup);
      this.removeClient(clientId);
      try {
        streamController?.close();
      } catch {
        // 已关闭的流忽略重复 close
      }
      streamController = null;
    };

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        streamController = controller;
        const client: SseClient = {
          id: clientId,
          ready: false,
          pending: [],
          sendRaw: (payload) => {
            if (closed || !streamController) return false;
            try {
              streamController.enqueue(encoder.encode(payload));
              return true;
            } catch {
              cleanup();
              return false;
            }
          },
          closeStream: cleanup,
        };

        const timer = setInterval(() => {
          if (!client.sendRaw(": keepalive\n\n")) {
            cleanup();
          }
        }, this.heartbeatIntervalMs);
        timer.unref?.();
        client.heartbeatTimer = timer;

        this.clients.set(clientId, client);
        if (opts.signal) {
          if (opts.signal.aborted) {
            cleanup();
            return;
          }
          opts.signal.addEventListener("abort", cleanup, { once: true });
        }

        void this.sendInitialSyncAndReplay(client, afterTraceSeq).catch(() => {
          cleanup();
        });
      },
      cancel: () => {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      },
    });
  }

  private async sendInitialSyncAndReplay(client: SseClient, afterTraceSeq: number): Promise<void> {
    // 建连瞬间先锁定活跃列表快照并把实时帧暂存入 client.pending，杜绝查询窗口漏帧
    const activeChats = this.getActiveChats();
    const activeTasks = this.getActiveTasks();

    const [conciergeSnap, quietHoursActive, bbDelta, evHead, chatReplays, taskReplays] = await Promise.all([
      this.orch.conciergeState.getSnapshot(),
      this.orch.notificationPolicy.isQuietHoursActive(),
      this.orch.bb.delta(Number.MAX_SAFE_INTEGER, 0),
      this.orch.db.first<{ seq: number | null }>(`SELECT MAX(seq) AS seq FROM events`),
      Promise.all(
        activeChats.map(async (ref) => ({
          ref,
          steps: await this.orch.traces.byTurn(ref.threadId, ref.turnId),
        })),
      ),
      Promise.all(
        activeTasks.map(async (ref) => ({
          ref,
          steps: await this.orch.traces.byRun(ref.runId),
        })),
      ),
    ]);

    if (!this.clients.has(client.id)) return;

    const syncFrame: ServerFrame = {
      type: "sync",
      clientId: client.id,
      activeChats,
      activeTasks,
      conciergeState: {
        presenceState: conciergeSnap.presenceState,
        holdingUpdatesCount: conciergeSnap.holdingUpdatesCount,
        nextWakeHint: conciergeSnap.nextWakeHint,
        lastSilentReason: conciergeSnap.lastSilentReason,
        lastSilentAt: conciergeSnap.lastSilentAt,
        lastSilentUserInitiated: conciergeSnap.lastSilentUserInitiated,
        quietHoursActive,
        typingActive: this.orch.conciergeState.isTypingActive(),
      },
      headBbSeq: bbDelta.headBbSeq,
      headEventSeq: evHead?.seq ?? 0,
    };

    if (!client.sendRaw(encodeSseFrame(syncFrame))) return;

    // 汇总仍在运行的活跃轮次/任务缺失分片并按全局 seq 升序补发
    const replayFrames: Array<{ seq: number; frame: ServerFrame }> = [];
    const replayedSeqs = new Set<number>();

    for (const { ref, steps } of chatReplays) {
      for (const step of steps) {
        if (afterTraceSeq > 0 && step.seq <= afterTraceSeq) continue;
        replayedSeqs.add(step.seq);
        replayFrames.push({
          seq: step.seq,
          frame: {
            type: "chat.stream",
            threadId: ref.threadId,
            turnId: ref.turnId,
            seq: step.seq,
            chunk: traceStepToChunk(step),
          },
        });
      }
    }

    for (const { ref, steps } of taskReplays) {
      for (const step of steps) {
        if (afterTraceSeq > 0 && step.seq <= afterTraceSeq) continue;
        replayedSeqs.add(step.seq);
        replayFrames.push({
          seq: step.seq,
          frame: {
            type: "task.stream",
            taskId: ref.taskId,
            runId: ref.runId,
            seq: step.seq,
            chunk: traceStepToChunk(step),
          },
        });
      }
    }

    replayFrames.sort((a, b) => a.seq - b.seq);
    for (const item of replayFrames) {
      if (!client.sendRaw(encodeSseFrame(item.frame))) return;
    }

    // 冲刷异步查询期间到达的实时帧（按 seq 去重避免与回放重叠）
    const pending = client.pending;
    client.pending = [];
    client.ready = true;
    for (const frame of pending) {
      if (
        (frame.type === "chat.stream" || frame.type === "task.stream") &&
        replayedSeqs.has(frame.seq)
      ) {
        continue;
      }
      if (!client.sendRaw(encodeSseFrame(frame))) return;
    }
  }

  /** 更新已连接 SSE 客户端的被动在场态；绝不刷新 last_user_activity_at */
  updatePresence(input: PresenceUpdateInput): { applied: boolean } {
    if (!input || typeof input.clientId !== "string") return { applied: false };
    const client = this.clients.get(input.clientId);
    if (!client) return { applied: false };
    if (!VALID_ACTIVE_VIEWS.has(input.activeView)) {
      throw new Error(`无效的 activeView：${String(input.activeView)}`);
    }
    client.presence = {
      activeView: input.activeView,
      activeUri: input.activeUri ?? null,
      activeTaskId: input.activeTaskId ?? null,
      conciergeOpen: Boolean(input.conciergeOpen),
      visible: Boolean(input.visible),
      deviceId: input.deviceId,
      updatedAt: Date.now(),
    };
    this.recomputePresenceContext();
    return { applied: true };
  }

  removeClient(clientId: string): void {
    const client = this.clients.get(clientId);
    if (!client) return;
    this.clients.delete(clientId);
    if (client.heartbeatTimer) {
      clearInterval(client.heartbeatTimer);
      client.heartbeatTimer = undefined;
    }
    this.recomputePresenceContext();
  }

  private recomputePresenceContext(): void {
    const tabs: TabPresence[] = [];
    for (const client of this.clients.values()) {
      if (client.presence) tabs.push(client.presence);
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
    const encoded = encodeSseFrame(frame);
    for (const client of [...this.clients.values()]) {
      if (!client.ready) {
        client.pending.push(frame);
        continue;
      }
      client.sendRaw(encoded);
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
    quietHoursActive?: boolean;
    typingActive?: boolean;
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
      ...(state.quietHoursActive !== undefined ? { quietHoursActive: state.quietHoursActive } : {}),
      ...(state.typingActive !== undefined ? { typingActive: state.typingActive } : {}),
    });
  }

  broadcastContextUsage(contextUsage: ThreadContextUsage): void {
    this.broadcastClient({
      type: "chat.context",
      contextUsage,
    });
  }

  close(): void {
    this.unsubscribeTrace();
    for (const client of [...this.clients.values()]) {
      client.closeStream();
    }
    this.clients.clear();
  }
}
