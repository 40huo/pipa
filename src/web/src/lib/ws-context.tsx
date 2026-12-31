// 全局单一 WebSocket 上下文：
// - 管理连接状态与自动重连
// - 维护 chat.stream / task.stream 的实时 TraceState（按 seq 去重）
// - 重连后自动重发活跃订阅，并通过 invalidateQueriesForFrame 精确失效 TanStack Query
// - 向后端同步 presence.context（activeView 包含 "chat" | "projects"）
import type { ClientFrame, PresenceState, ServerFrame } from "@pipa/protocol";
import { useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { invalidateQueriesForFrame } from "./query.ts";
import { connectDaemonWs } from "./rpc.ts";
import { toastManager } from "@/components/ui/toast";
import {
  appendStreamChunk,
  createEmptyStreamTrace,
  type StreamTraceState,
} from "./trace-adapter.ts";

export interface LiveStreamEntry {
  key: string;
  turnId?: string;
  taskId?: string;
  runId?: string;
  trace: StreamTraceState;
  active: boolean;
}

interface WsContextValue {
  connected: boolean;
  presenceState: PresenceState;
  holdingUpdatesCount: number;
  chatStreams: Record<string, LiveStreamEntry>;
  taskStreams: Record<string, LiveStreamEntry>;
  subscribeChatThread: (threadId: string) => () => void;
  subscribeTask: (filter: { taskId?: string; runId?: string }) => () => void;
  clearChatStream: (threadId: string) => void;
  sendFrame: (frame: ClientFrame) => void;
  updatePresenceContext: (ctx: {
    activeView: "chat" | "projects" | "now" | "docs" | "tasks" | "studio";
    activeUri?: string | null;
    activeTaskId?: string | null;
    conciergeOpen: boolean;
  }) => void;
}

const WsContext = createContext<WsContextValue | null>(null);

export function WsProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [connected, setConnected] = useState(false);
  const [presenceState, setPresenceState] = useState<PresenceState>("active");
  const [holdingUpdatesCount, setHoldingUpdatesCount] = useState(0);
  const [chatStreams, setChatStreams] = useState<Record<string, LiveStreamEntry>>({});
  const [taskStreams, setTaskStreams] = useState<Record<string, LiveStreamEntry>>({});

  const wsRef = useRef<{ send: (frame: ClientFrame) => void; close: () => void } | null>(null);
  const chatSubCountsRef = useRef<Map<string, number>>(new Map());
  const taskSubCountsRef = useRef<Map<string, { count: number; filter: { taskId?: string; runId?: string } }>>(new Map());
  const lastPresenceRef = useRef<{
    activeView: "chat" | "projects" | "now" | "docs" | "tasks" | "studio";
    activeUri?: string | null;
    activeTaskId?: string | null;
    conciergeOpen: boolean;
  }>({ activeView: "chat", conciergeOpen: true });

  const sendPresence = useCallback(() => {
    const ctx = lastPresenceRef.current;
    wsRef.current?.send({
      type: "presence.context",
      activeView: ctx.activeView,
      activeUri: ctx.activeUri ?? null,
      activeTaskId: ctx.activeTaskId ?? null,
      conciergeOpen: ctx.conciergeOpen,
      visible: typeof document === "undefined" || document.visibilityState === "visible",
      deviceId: "pipa-web-spa",
    });
  }, []);

  const handleFrame = useCallback(
    (frame: ServerFrame) => {
      if (frame.type === "concierge.state") {
        setPresenceState(frame.presenceState);
        setHoldingUpdatesCount(frame.holdingUpdatesCount);
      }

      if (frame.type === "chat.stream") {
        setChatStreams((prev) => {
          const cur = prev[frame.threadId];
          const isNewTurn = cur && cur.turnId !== frame.turnId && !cur.active;
          const baseTrace =
            !cur || isNewTurn || (cur.turnId !== frame.turnId && frame.chunk.kind === "state" && frame.chunk.state === "running")
              ? createEmptyStreamTrace()
              : cur.trace;
          const nextTrace = appendStreamChunk(baseTrace, frame.seq, frame.chunk, {
            threadId: frame.threadId,
            turnId: frame.turnId,
          });
          const active =
            frame.chunk.kind !== "finished" &&
            !(frame.chunk.kind === "state" && (frame.chunk.state === "idle" || frame.chunk.state === "done" || frame.chunk.state === "aborted"));
          return {
            ...prev,
            [frame.threadId]: {
              key: frame.threadId,
              turnId: frame.turnId,
              trace: nextTrace,
              active,
            },
          };
        });
      }

      if (frame.type === "task.stream") {
        setTaskStreams((prev) => {
          const streamKey = frame.taskId;
          const cur = prev[streamKey];
          const isNewRun = cur && cur.runId !== frame.runId;
          const baseTrace = !cur || isNewRun ? createEmptyStreamTrace() : cur.trace;
          const nextTrace = appendStreamChunk(baseTrace, frame.seq, frame.chunk, {
            taskId: frame.taskId,
            runId: frame.runId,
          });
          const active =
            frame.chunk.kind !== "finished" &&
            !(frame.chunk.kind === "state" && (frame.chunk.state === "idle" || frame.chunk.state === "done" || frame.chunk.state === "aborted"));
          return {
            ...prev,
            [streamKey]: {
              key: streamKey,
              taskId: frame.taskId,
              runId: frame.runId,
              trace: nextTrace,
              active,
            },
          };
        });
      }

      if (frame.type === "wakeup.fired") {
        toastManager.add({
          title: "唤醒规则已触发",
          description: `已提交第 ${frame.firedCount} 次唤醒通知`,
          type: "info",
        });
      }

      invalidateQueriesForFrame(qc, frame);
    },
    [qc],
  );

  useEffect(() => {
    const conn = connectDaemonWs({
      onFrame: handleFrame,
      onStatus: (isUp) => {
        setConnected(isUp);
        if (isUp) {
          // 重连后自动重新订阅所有活跃线程与任务流
          for (const [threadId, count] of chatSubCountsRef.current.entries()) {
            if (count > 0) {
              conn.send({ type: "chat.stream.subscribe", threadId });
            }
          }
          for (const entry of taskSubCountsRef.current.values()) {
            if (entry.count > 0) {
              const f = entry.filter;
              if (f.taskId) {
                conn.send({ type: "task.stream.subscribe", taskId: f.taskId, ...(f.runId ? { runId: f.runId } : {}) });
              } else if (f.runId) {
                conn.send({ type: "task.stream.subscribe", runId: f.runId });
              }
            }
          }
          sendPresence();
        }
      },
    });
    wsRef.current = conn;

    const onVis = () => sendPresence();
    document.addEventListener("visibilitychange", onVis);

    return () => {
      document.removeEventListener("visibilitychange", onVis);
      conn.close();
      wsRef.current = null;
    };
  }, [handleFrame, sendPresence]);

  const subscribeChatThread = useCallback((threadId: string) => {
    if (!threadId) return () => {};
    const prev = chatSubCountsRef.current.get(threadId) ?? 0;
    chatSubCountsRef.current.set(threadId, prev + 1);
    if (prev === 0) {
      wsRef.current?.send({ type: "chat.stream.subscribe", threadId });
    }
    return () => {
      const cur = (chatSubCountsRef.current.get(threadId) ?? 1) - 1;
      if (cur <= 0) {
        chatSubCountsRef.current.delete(threadId);
        wsRef.current?.send({ type: "chat.stream.unsubscribe", threadId });
      } else {
        chatSubCountsRef.current.set(threadId, cur);
      }
    };
  }, []);

  const subscribeTask = useCallback((filter: { taskId?: string; runId?: string }) => {
    if (!filter.taskId && !filter.runId) return () => {};
    const key = `${filter.taskId ?? ""}:${filter.runId ?? ""}`;
    const existing = taskSubCountsRef.current.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      taskSubCountsRef.current.set(key, { count: 1, filter });
      if (filter.taskId) {
        wsRef.current?.send({
          type: "task.stream.subscribe",
          taskId: filter.taskId,
          ...(filter.runId ? { runId: filter.runId } : {}),
        });
      } else if (filter.runId) {
        wsRef.current?.send({ type: "task.stream.subscribe", runId: filter.runId });
      }
    }
    return () => {
      const entry = taskSubCountsRef.current.get(key);
      if (!entry) return;
      entry.count -= 1;
      if (entry.count <= 0) {
        taskSubCountsRef.current.delete(key);
        if (filter.taskId) {
          wsRef.current?.send({
            type: "task.stream.unsubscribe",
            taskId: filter.taskId,
            ...(filter.runId ? { runId: filter.runId } : {}),
          });
        } else if (filter.runId) {
          wsRef.current?.send({ type: "task.stream.unsubscribe", runId: filter.runId });
        }
      }
    };
  }, []);

  const clearChatStream = useCallback((threadId: string) => {
    setChatStreams((prev) => {
      if (!(threadId in prev)) return prev;
      const copy = { ...prev };
      delete copy[threadId];
      return copy;
    });
  }, []);

  const sendFrame = useCallback((frame: ClientFrame) => {
    wsRef.current?.send(frame);
  }, []);

  const updatePresenceContext = useCallback(
    (ctx: {
      activeView: "chat" | "projects" | "now" | "docs" | "tasks" | "studio";
      activeUri?: string | null;
      activeTaskId?: string | null;
      conciergeOpen: boolean;
    }) => {
      lastPresenceRef.current = ctx;
      sendPresence();
    },
    [sendPresence],
  );

  const value = useMemo<WsContextValue>(
    () => ({
      connected,
      presenceState,
      holdingUpdatesCount,
      chatStreams,
      taskStreams,
      subscribeChatThread,
      subscribeTask,
      clearChatStream,
      sendFrame,
      updatePresenceContext,
    }),
    [
      connected,
      presenceState,
      holdingUpdatesCount,
      chatStreams,
      taskStreams,
      subscribeChatThread,
      subscribeTask,
      clearChatStream,
      sendFrame,
      updatePresenceContext,
    ],
  );

  return <WsContext.Provider value={value}>{children}</WsContext.Provider>;
}

export function useWs(): WsContextValue {
  const ctx = useContext(WsContext);
  if (!ctx) throw new Error("useWs 必须在 WsProvider 内使用");
  return ctx;
}
