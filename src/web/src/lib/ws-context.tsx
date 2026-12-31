// 全局单一 SSE 实时上下文（PiPa v3.6）：
// - 消费 GET /api/events（全量推送，彻底移除 subscribe/unsubscribe 退订漏洞）
// - 收到 sync 首帧按服务端权威 activeChats / activeTasks 对账并立即收敛僵尸流
// - 被动在场感知通过 POST /rpc presence.update 上报（绑定 SSE clientId，断连自动清离）
import type { PresenceState, ServerFrame } from "@pipa/protocol";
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
import { toastManager } from "@/components/ui/toast";
import { invalidateQueriesForFrame, qk } from "./query.ts";
import { connectDaemonEvents, rpcCall } from "./rpc.ts";
import {
  isTerminalServerChunk,
  type LiveStreamRecord,
  reconcileStreamsOnSync,
} from "./stream-reconcile.ts";
import { appendStreamChunk, createEmptyStreamTrace } from "./trace-adapter.ts";

export type LiveStreamEntry = LiveStreamRecord;

interface PresencePayload {
  activeView: "chat" | "projects" | "now" | "docs" | "tasks" | "studio";
  activeUri?: string | null;
  activeTaskId?: string | null;
  conciergeOpen: boolean;
}

interface WsContextValue {
  connected: boolean;
  presenceState: PresenceState;
  holdingUpdatesCount: number;
  chatStreams: Record<string, LiveStreamEntry>;
  taskStreams: Record<string, LiveStreamEntry>;
  clearChatStream: (threadId: string) => void;
  clearTaskStream: (taskId: string) => void;
  updatePresenceContext: (ctx: PresencePayload) => void;
}

const WsContext = createContext<WsContextValue | null>(null);

export function WsProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [connected, setConnected] = useState(false);
  const [presenceState, setPresenceState] = useState<PresenceState>("active");
  const [holdingUpdatesCount, setHoldingUpdatesCount] = useState(0);
  const [chatStreams, setChatStreams] = useState<Record<string, LiveStreamEntry>>({});
  const [taskStreams, setTaskStreams] = useState<Record<string, LiveStreamEntry>>({});

  const clientIdRef = useRef<string | null>(null);
  const lastPresenceKeyRef = useRef<string>("");
  const lastPresenceRef = useRef<PresencePayload>({
    activeView: "chat",
    conciergeOpen: true,
  });

  const chatStreamsRef = useRef<Record<string, LiveStreamEntry>>({});
  const taskStreamsRef = useRef<Record<string, LiveStreamEntry>>({});
  chatStreamsRef.current = chatStreams;
  taskStreamsRef.current = taskStreams;

  const postPresence = useCallback((clientIdOverride?: string, force = false) => {
    const clientId = clientIdOverride ?? clientIdRef.current;
    if (!clientId) return;
    const ctx = lastPresenceRef.current;
    const visible = typeof document === "undefined" || document.visibilityState === "visible";
    const key = JSON.stringify([
      clientId,
      ctx.activeView,
      ctx.activeUri ?? null,
      ctx.activeTaskId ?? null,
      ctx.conciergeOpen,
      visible,
    ]);
    if (!force && lastPresenceKeyRef.current === key) return;
    lastPresenceKeyRef.current = key;
    void rpcCall("presence.update", {
      clientId,
      activeView: ctx.activeView,
      activeUri: ctx.activeUri ?? null,
      activeTaskId: ctx.activeTaskId ?? null,
      conciergeOpen: ctx.conciergeOpen,
      visible,
      deviceId: "pipa-web-spa",
    }).catch(() => {
      // SSE 断连或服务重启瞬间的被动上报失败无需打断用户
    });
  }, []);

  const handleFrame = useCallback(
    (frame: ServerFrame) => {
      if (frame.type === "sync") {
        clientIdRef.current = frame.clientId;
        setPresenceState(frame.conciergeState.presenceState);
        setHoldingUpdatesCount(frame.conciergeState.holdingUpdatesCount);

        const reconciled = reconcileStreamsOnSync(
          chatStreamsRef.current,
          taskStreamsRef.current,
          frame.activeChats,
          frame.activeTasks,
        );
        setChatStreams(reconciled.nextChats);
        setTaskStreams(reconciled.nextTasks);

        if (reconciled.staleChatThreadIds.length > 0) {
          for (const threadId of reconciled.staleChatThreadIds) {
            void qc.invalidateQueries({ queryKey: qk.chatMessages(threadId) });
            if (threadId.startsWith("project:")) {
              void qc.invalidateQueries({
                queryKey: qk.projectDetail(threadId.slice("project:".length)),
              });
            }
          }
          void qc.invalidateQueries({ queryKey: ["chat", "threads"] });
          void qc.invalidateQueries({ queryKey: qk.tasksAll() });
          void qc.invalidateQueries({ queryKey: qk.now() });
        }

        if (reconciled.staleTaskIds.length > 0) {
          for (const taskId of reconciled.staleTaskIds) {
            void qc.invalidateQueries({ queryKey: qk.taskDetail(taskId) });
          }
          for (const runId of reconciled.staleRunIds) {
            void qc.invalidateQueries({ queryKey: qk.traceByRun(runId) });
          }
          void qc.invalidateQueries({ queryKey: qk.tasksAll() });
          void qc.invalidateQueries({ queryKey: qk.now() });
        }

        void qc.invalidateQueries({ queryKey: qk.conciergeStatus() });
        postPresence(frame.clientId, true);
        return;
      }

      if (frame.type === "concierge.state") {
        setPresenceState(frame.presenceState);
        setHoldingUpdatesCount(frame.holdingUpdatesCount);
      }

      if (frame.type === "chat.stream") {
        const terminal = isTerminalServerChunk(frame);
        setChatStreams((prev) => {
          const cur = prev[frame.threadId];
          const isNewTurn = cur && cur.turnId !== frame.turnId && !cur.active;
          const baseTrace =
            !cur ||
            isNewTurn ||
            (cur.turnId !== frame.turnId &&
              frame.chunk.kind === "state" &&
              frame.chunk.state === "running")
              ? createEmptyStreamTrace()
              : cur.trace;
          const nextTrace = appendStreamChunk(baseTrace, frame.seq, frame.chunk, {
            threadId: frame.threadId,
            turnId: frame.turnId,
          });
          return {
            ...prev,
            [frame.threadId]: {
              key: frame.threadId,
              turnId: frame.turnId,
              trace: nextTrace,
              active: !terminal,
            },
          };
        });
      }

      if (frame.type === "task.stream") {
        const terminal = isTerminalServerChunk(frame);
        setTaskStreams((prev) => {
          const streamKey = frame.taskId;
          const cur = prev[streamKey];
          const isNewRun = cur && cur.runId !== frame.runId;
          const baseTrace = !cur || isNewRun ? createEmptyStreamTrace() : cur.trace;
          const nextTrace = appendStreamChunk(baseTrace, frame.seq, frame.chunk, {
            taskId: frame.taskId,
            runId: frame.runId,
          });
          return {
            ...prev,
            [streamKey]: {
              key: streamKey,
              taskId: frame.taskId,
              runId: frame.runId,
              trace: nextTrace,
              active: !terminal,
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
    [qc, postPresence],
  );

  useEffect(() => {
    const conn = connectDaemonEvents({
      onFrame: handleFrame,
      onStatus: (isUp) => {
        setConnected(isUp);
        if (!isUp) {
          clientIdRef.current = null;
          lastPresenceKeyRef.current = "";
        }
      },
    });

    const onVis = () => postPresence();
    document.addEventListener("visibilitychange", onVis);

    return () => {
      document.removeEventListener("visibilitychange", onVis);
      clientIdRef.current = null;
      conn.close();
    };
  }, [handleFrame, postPresence]);

  const clearChatStream = useCallback((threadId: string) => {
    setChatStreams((prev) => {
      if (!(threadId in prev)) return prev;
      const copy = { ...prev };
      delete copy[threadId];
      return copy;
    });
  }, []);

  const clearTaskStream = useCallback((taskId: string) => {
    setTaskStreams((prev) => {
      if (!(taskId in prev)) return prev;
      const copy = { ...prev };
      delete copy[taskId];
      return copy;
    });
  }, []);

  const updatePresenceContext = useCallback(
    (ctx: PresencePayload) => {
      lastPresenceRef.current = ctx;
      postPresence();
    },
    [postPresence],
  );

  const value = useMemo<WsContextValue>(
    () => ({
      connected,
      presenceState,
      holdingUpdatesCount,
      chatStreams,
      taskStreams,
      clearChatStream,
      clearTaskStream,
      updatePresenceContext,
    }),
    [
      connected,
      presenceState,
      holdingUpdatesCount,
      chatStreams,
      taskStreams,
      clearChatStream,
      clearTaskStream,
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
