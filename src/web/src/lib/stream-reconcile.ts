// SSE 帧流式解析、断线重连权威对账与对话/任务实时块去重纯函数（无 React 依赖，便于离线单测）
import type {
  ActiveChatRef,
  ActiveTaskRef,
  ConciergeMessageItem,
  ServerFrame,
  TaskRun,
} from "@pipa/protocol";
import type { StreamTraceState } from "./trace-adapter.ts";

export interface LiveStreamRecord {
  key: string;
  turnId?: string;
  taskId?: string;
  runId?: string;
  trace: StreamTraceState;
  active: boolean;
}

interface ParsedSseEvent {
  id: number | null;
  data: string;
}

/**
 * 增量解析 SSE 字节流文本，兼容 CRLF、注释心跳行（: keepalive）、多行 data 与跨 chunk 截断
 */
export function consumeSseBuffer(
  prevBuffer: string,
  incomingText: string,
): { events: ParsedSseEvent[]; rest: string } {
  const combined = (prevBuffer + incomingText).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const events: ParsedSseEvent[] = [];
  let cursor = 0;

  while (true) {
    const boundary = combined.indexOf("\n\n", cursor);
    if (boundary === -1) break;
    const block = combined.slice(cursor, boundary);
    cursor = boundary + 2;

    if (!block.trim()) continue;
    let id: number | null = null;
    const dataLines: string[] = [];

    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);

      if (field === "id") {
        const num = Number(value.trim());
        if (value.trim() !== "" && Number.isFinite(num) && num > 0) {
          id = Math.floor(num);
        }
      } else if (field === "data") {
        dataLines.push(value);
      }
    }

    if (dataLines.length > 0) {
      events.push({ id, data: dataLines.join("\n") });
    }
  }

  return { events, rest: combined.slice(cursor) };
}

/** 收到服务端 sync 首帧后，按权威活跃列表收敛本地滞留流并列出需失效刷新的资源（任务流按 runId 独立维护） */
export function reconcileStreamsOnSync<T extends LiveStreamRecord>(
  prevChats: Record<string, T>,
  prevTasks: Record<string, T>,
  activeChats: ActiveChatRef[],
  activeTasks: ActiveTaskRef[],
): {
  nextChats: Record<string, T>;
  nextTasks: Record<string, T>;
  staleChatThreadIds: string[];
  staleTaskIds: string[];
  staleRunIds: string[];
} {
  const activeChatMap = new Map(activeChats.map((c) => [c.threadId, c.turnId]));
  const activeRunMap = new Map(activeTasks.map((t) => [t.runId, t.taskId]));

  const nextChats: Record<string, T> = {};
  const staleChatThreadIds: string[] = [];
  for (const [threadId, entry] of Object.entries(prevChats)) {
    const serverTurnId = activeChatMap.get(threadId);
    if (!serverTurnId) {
      if (entry.active) staleChatThreadIds.push(threadId);
      continue;
    }
    if (entry.turnId && entry.turnId !== serverTurnId) {
      staleChatThreadIds.push(threadId);
      continue;
    }
    nextChats[threadId] = entry;
  }

  const nextTasks: Record<string, T> = {};
  const staleTaskIdSet = new Set<string>();
  const staleRunIds: string[] = [];
  for (const [streamKey, entry] of Object.entries(prevTasks)) {
    const runId = entry.runId ?? streamKey;
    const serverTaskId = activeRunMap.get(runId);
    if (!serverTaskId) {
      if (entry.active) {
        const tid = entry.taskId ?? streamKey;
        staleTaskIdSet.add(tid);
        if (entry.runId) staleRunIds.push(entry.runId);
      }
      continue;
    }
    nextTasks[streamKey] = entry;
  }

  return {
    nextChats,
    nextTasks,
    staleChatThreadIds,
    staleTaskIds: [...staleTaskIdSet],
    staleRunIds,
  };
}

function hasFinishedTraceStep(
  steps: ReadonlyArray<{ kind: string }> | undefined,
): boolean {
  return Boolean(steps?.some((s) => s.kind === "finished"));
}

interface LiveChatInspection {
  /** 是否在消息流底部渲染实时工作块 */
  showLiveBlock: boolean;
  /** 是否按运行中展示「中止 / 追加纠偏」按钮 */
  isTurnRunning: boolean;
  /** 是否抑制实时块中的正文（避免与 post_message 提前落盘消息重复） */
  suppressLiveText: boolean;
  /** 是否应立即清理 chatStreams[threadId] */
  shouldClear: boolean;
  /** 同 turnId 的持久化消息已携带 finished 终态 */
  turnFinishedPersisted: boolean;
  /** 当 live 块仍在渲染时，需要暂时隐藏同 turnId 已落盘消息上的未完成 traceSteps 以防双份时间线 */
  dedupePersistedTraceForTurnId: string | null;
}

/** 对话页按 turnId 与已持久化消息对账，彻底根治僵尸块与 post_message 窗口期正文重复 */
export function inspectLiveChatStream(
  liveStream: LiveStreamRecord | undefined,
  visibleMessages: ConciergeMessageItem[],
  liveText: string,
): LiveChatInspection {
  if (!liveStream) {
    return {
      showLiveBlock: false,
      isTurnRunning: false,
      suppressLiveText: false,
      shouldClear: false,
      turnFinishedPersisted: false,
      dedupePersistedTraceForTurnId: null,
    };
  }

  if (!liveStream.turnId) {
    return {
      showLiveBlock: liveStream.active,
      isTurnRunning: liveStream.active,
      suppressLiveText: false,
      shouldClear: false,
      turnFinishedPersisted: false,
      dedupePersistedTraceForTurnId: null,
    };
  }

  const sameTurnMessages = visibleMessages.filter((m) => m.turnId === liveStream.turnId);
  const turnFinishedPersisted = sameTurnMessages.some((m) => hasFinishedTraceStep(m.traceSteps));

  if (turnFinishedPersisted) {
    return {
      showLiveBlock: false,
      isTurnRunning: false,
      suppressLiveText: true,
      shouldClear: true,
      turnFinishedPersisted: true,
      dedupePersistedTraceForTurnId: null,
    };
  }

  const sameTurnAssistantMsgs = sameTurnMessages.filter(
    (m) => m.role === "assistant" && m.kind !== "silent_ack",
  );

  if (!liveStream.active) {
    return {
      showLiveBlock: false,
      isTurnRunning: false,
      suppressLiveText: sameTurnAssistantMsgs.length > 0,
      shouldClear: sameTurnAssistantMsgs.length > 0,
      turnFinishedPersisted: false,
      dedupePersistedTraceForTurnId: null,
    };
  }

  const trimmedLive = liveText.trim();
  const suppressLiveText =
    trimmedLive.length > 0 &&
    sameTurnAssistantMsgs.some((m) => {
      const persisted = (m.text ?? "").trim();
      return persisted.length > 0 && (persisted === trimmedLive || persisted.includes(trimmedLive));
    });

  return {
    showLiveBlock: true,
    isTurnRunning: true,
    suppressLiveText,
    shouldClear: false,
    turnFinishedPersisted: false,
    dedupePersistedTraceForTurnId: sameTurnAssistantMsgs.length > 0 ? liveStream.turnId : null,
  };
}

/** 任务详情页按 runId 独立对账同任务全部活跃执行流 */
export function inspectLiveTaskRuns(
  taskStreams: Record<string, LiveStreamRecord>,
  taskId: string,
  runs: TaskRun[],
): {
  liveEntries: LiveStreamRecord[];
  staleRunIds: string[];
  activeRunIds: string[];
} {
  const liveEntries: LiveStreamRecord[] = [];
  const staleRunIds: string[] = [];
  const activeRunIds: string[] = [];
  const runMap = new Map(runs.map((r) => [r.id, r]));

  for (const [streamKey, entry] of Object.entries(taskStreams)) {
    if (entry.taskId !== taskId && streamKey !== taskId) continue;
    if (!entry.active) continue;
    const runId = entry.runId ?? streamKey;
    const matched = runMap.get(runId);
    if (
      matched &&
      ((matched.status !== "running" && matched.status !== "queued") ||
        hasFinishedTraceStep(matched.traceSteps))
    ) {
      staleRunIds.push(streamKey);
      continue;
    }
    if (entry.trace.steps.length > 0) {
      liveEntries.push(entry);
    }
    activeRunIds.push(runId);
  }

  return { liveEntries, staleRunIds, activeRunIds };
}

/** 任务详情页按 runId 与持久化运行记录对账，避免已完成运行滞留「实时执行中」 */
export function inspectLiveTaskStream(
  liveEntry: LiveStreamRecord | undefined,
  runs: TaskRun[],
): {
  showLiveBlock: boolean;
  shouldClear: boolean;
  activeRunId: string | null;
} {
  if (!liveEntry || !liveEntry.active) {
    return { showLiveBlock: false, shouldClear: false, activeRunId: null };
  }
  if (liveEntry.runId) {
    const matched = runs.find((r) => r.id === liveEntry.runId);
    if (
      matched &&
      ((matched.status !== "running" && matched.status !== "queued") ||
        hasFinishedTraceStep(matched.traceSteps))
    ) {
      return { showLiveBlock: false, shouldClear: true, activeRunId: null };
    }
  }
  return {
    showLiveBlock: liveEntry.trace.steps.length > 0,
    shouldClear: false,
    activeRunId: liveEntry.runId ?? null,
  };
}

export function isTerminalServerChunk(frame: Extract<ServerFrame, { type: "chat.stream" | "task.stream" }>): boolean {
  const { chunk } = frame;
  return (
    chunk.kind === "finished" ||
    (chunk.kind === "state" &&
      (chunk.state === "idle" || chunk.state === "done" || chunk.state === "aborted"))
  );
}
