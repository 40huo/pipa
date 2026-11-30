import { useSyncExternalStore } from "react"
import type { QueryClient } from "@tanstack/react-query"
import { connect } from "./api.ts"
import { qk } from "./queries.ts"
import { createStreamText } from "./stream.ts"
import { createLiveTurnStore, flattenLiveText, flattenLiveThinking, flattenLiveTools, type LiveStep, type LiveTurnStore } from "./live-turn.ts"
import { createEventBridge, type LiveToolCall, type NotifItem, type SetStore, type WorkerLiveSink, type WorkerLiveStream } from "./events.ts"
import { toast } from "@/lib/toast.ts"
import type { Notification as NotifData } from "@server/web/contract.ts"

/** 模块级小状态：一个 aspect 一个 store，互不牵连着重渲染。 */
function createStore<T>(initial: T): SetStore<T> & { subscribe(l: () => void): () => void } {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    get: () => value,
    set: (next: T) => {
      value = next
      for (const l of listeners) l()
    },
    subscribe(l: () => void) {
      listeners.add(l)
      return () => listeners.delete(l)
    },
  }
}

/** 按 taskId 管理的 Worker 结构化实时流缓冲：与 Router 共用同一套分步状态机。 */
function createWorkerLiveManager(): WorkerLiveSink & {
  get(taskId: string): WorkerLiveStream | undefined
  subscribe(taskId: string, listener: () => void): () => void
} {
  const entries = new Map<string, { assignmentId?: string; store: LiveTurnStore; snapshot: WorkerLiveStream; unsubscribe: () => void }>()
  const listeners = new Map<string, Set<() => void>>()

  const emit = (taskId: string) => {
    const subs = listeners.get(taskId)
    if (!subs) return
    for (const fn of subs) fn()
  }

  const project = (assignmentId: string | undefined, steps: LiveStep[]): WorkerLiveStream => ({
    assignmentId,
    steps,
    text: flattenLiveText(steps),
    thinking: flattenLiveThinking(steps),
    tools: flattenLiveTools(steps),
    updatedAt: Date.now(),
  })

  const ensure = (taskId: string, assignmentId?: string) => {
    const existing = entries.get(taskId)
    if (existing && (!assignmentId || !existing.assignmentId || existing.assignmentId === assignmentId)) {
      if (assignmentId && !existing.assignmentId) {
        existing.assignmentId = assignmentId
        existing.snapshot = { ...existing.snapshot, assignmentId }
      }
      return existing
    }
    if (existing) {
      existing.unsubscribe()
      existing.store.reset()
    }
    const store = createLiveTurnStore(60)
    const entry = {
      assignmentId,
      store,
      snapshot: project(assignmentId, []),
      unsubscribe: () => {},
    }
    entry.unsubscribe = store.subscribe(() => {
      entry.snapshot = project(entry.assignmentId, store.get())
      emit(taskId)
    })
    entries.set(taskId, entry)
    return entry
  }

  return {
    startStep(taskId, assignmentId) {
      ensure(taskId, assignmentId).store.startStep()
    },
    endStep(taskId, assignmentId, durationMs) {
      ensure(taskId, assignmentId).store.endStep(durationMs)
    },
    pushText(taskId, assignmentId, delta) {
      ensure(taskId, assignmentId).store.pushText(delta)
    },
    pushThinking(taskId, assignmentId, delta) {
      ensure(taskId, assignmentId).store.pushThinking(delta)
    },
    upsertTool(taskId, assignmentId, call) {
      ensure(taskId, assignmentId).store.upsertTool(call)
    },
    clear(taskId) {
      const existing = entries.get(taskId)
      if (!existing) return
      existing.unsubscribe()
      existing.store.reset()
      entries.delete(taskId)
      emit(taskId)
    },
    clearAll() {
      const ids = [...entries.keys()]
      for (const existing of entries.values()) {
        existing.unsubscribe()
        existing.store.reset()
      }
      entries.clear()
      for (const id of ids) emit(id)
    },
    get(taskId) {
      return entries.get(taskId)?.snapshot
    },
    subscribe(taskId, listener) {
      let subs = listeners.get(taskId)
      if (!subs) { subs = new Set(); listeners.set(taskId, subs) }
      subs.add(listener)
      return () => {
        subs?.delete(listener)
        if (subs?.size === 0) listeners.delete(taskId)
      }
    },
  }
}

/**
 * Router 正在说的那段话，实时拼在这里；新一轮开始时清空。
 * 增量按 100ms 合并、首帧立即：SSE 一个 token 一次事件，来一个重渲染一次太贵。
 */
const liveText = createStreamText()
/** Router 这轮的思考文本；与正文分开成行展示。 */
const liveThinking = createStreamText()
/** Router 这轮的结构化步骤流，直接对齐正式转录的 AssistantStep[]。 */
const liveSteps = createLiveTurnStore(60)
const notifs = createStore<{ list: (NotifData & { id: string; at: string })[]; unread: number }>({ list: [], unread: 0 })
const inboxRead = createStore<ReadonlySet<string>>(new Set())
/** 最近一次模型调用失败的错误；新的一轮开始时清空。 */
const routerError = createStore<string | null>(null)
/** 当前 Router 回复的工具调用，包括本轮已结束的调用。 */
const liveTools = createStore<LiveToolCall[]>([])
const routerStream = createStore({ round: 0, busy: false })
const disconnected = createStore(false)
const workerLive = createWorkerLiveManager()

export function useInboxUpdates() {
  const notifications = useSyncExternalStore(notifs.subscribe, notifs.get)
  const read = useSyncExternalStore(inboxRead.subscribe, inboxRead.get)
  return { notifications: notifications.list, read }
}

export function markInboxRead(ids: string[]) {
  // 只记当前浏览器会话里的展示偏好，避免反复切页恢复已读项。
  inboxRead.set(new Set([...inboxRead.get(), ...ids].slice(-200)))
}

export function useDisconnected() {
  return useSyncExternalStore(disconnected.subscribe, disconnected.get)
}

export function useLiveText() {
  return useSyncExternalStore(liveText.subscribe, liveText.get)
}
export function useLiveThinking() {
  return useSyncExternalStore(liveThinking.subscribe, liveThinking.get)
}
export function useRouterError() {
  return useSyncExternalStore(routerError.subscribe, routerError.get)
}
export function useLiveTools() {
  return useSyncExternalStore(liveTools.subscribe, liveTools.get)
}
export function useLiveSteps() {
  return useSyncExternalStore(liveSteps.subscribe, liveSteps.get)
}
export function useRouterStream() {
  return useSyncExternalStore(routerStream.subscribe, routerStream.get)
}
export function useWorkerLive(taskId: string) {
  return useSyncExternalStore(
    (listener) => workerLive.subscribe(taskId, listener),
    () => workerLive.get(taskId),
    () => undefined,
  )
}
/** 非组件代码（对话的 respond 桥）读当前流的入口；订阅请用上面的 hooks。 */
export const readLive = {
  router: routerStream.get,
  text: () => liveText.get(),
  thinking: () => liveThinking.get(),
  tools: () => liveTools.get(),
  error: () => routerError.get(),
}

let started = false

/** SSE 事件 → 通知列表 / 流式文本 / Query 失效。在 __root 挂一次；编排逻辑在 events.ts，可单测。 */
export function startEvents(queryClient: QueryClient, navigate: (to: string) => void) {
  if (started) return
  started = true

  const bridge = createEventBridge({
    liveText,
    liveThinking,
    liveTools,
    liveSteps,
    routerStream,
    routerError,
    disconnected,
    notifs,
    workerLive,
    browserNotify(n: NotifItem) {
      if (n.level !== "info" && typeof Notification !== "undefined" && Notification.permission === "granted") {
        const note = new Notification(n.title, { body: n.text })
        note.onclick = () => {
          window.focus()
          navigate(n.taskId ? `/tasks/${n.taskId}` : "/")
        }
      }
    },
    toastError(message: string) {
      toast.add({ title: "Router 这轮失败了", description: message.slice(0, 200) })
    },
    invalidate(target) {
      if (target === "all") return queryClient.invalidateQueries()
      if (target === "router") return queryClient.invalidateQueries({ queryKey: qk.router })
      return queryClient.invalidateQueries({ queryKey: qk.state })
    },
    invalidateTask(id: string) {
      void queryClient.invalidateQueries({ queryKey: qk.task(id) })
      void queryClient.invalidateQueries({ queryKey: qk.transcript(id) })
    },
    invalidateRoles() {
      void queryClient.invalidateQueries({ queryKey: qk.roles })
    },
    later: (fn, ms) => setTimeout(fn, ms),
    cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  })

  connect(bridge.onEvent, bridge.onOpen, bridge.onDisconnect)
}
