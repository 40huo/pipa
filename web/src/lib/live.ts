import { useSyncExternalStore } from "react"
import type { QueryClient } from "@tanstack/react-query"
import { connect } from "./api.ts"
import { qk } from "./queries.ts"
import { createStreamText } from "./stream.ts"
import { createEventBridge, type NotifItem, type SetStore } from "./events.ts"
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

/**
 * Router 正在说的那段话，实时拼在这里；新一轮开始时清空。
 * 增量按 100ms 合并、首帧立即：SSE 一个 token 一次事件，来一个重渲染一次太贵。
 */
const liveText = createStreamText()
/** Router 这轮的思考文本；与正文分开成行展示。 */
const liveThinking = createStreamText()
const notifs = createStore<{ list: (NotifData & { id: string; at: string })[]; unread: number }>({ list: [], unread: 0 })
/** 最近一次模型调用失败的错误；新的一轮开始时清空。 */
const routerError = createStore<string | null>(null)
/** 正在执行的工具调用（router_tool 事件）；没有在跑的为 null。 */
const liveTool = createStore<{ name: string; args?: unknown; end?: boolean; isError?: boolean } | null>(null)
const disconnected = createStore(false)

export function useDisconnected() {
  return useSyncExternalStore(disconnected.subscribe, disconnected.get)
}

export function useLiveText() {
  return useSyncExternalStore(liveText.subscribe, liveText.get)
}
export function useLiveThinking() {
  return useSyncExternalStore(liveThinking.subscribe, liveThinking.get)
}
export function useNotifications() {
  return useSyncExternalStore(notifs.subscribe, notifs.get)
}
export function useRouterError() {
  return useSyncExternalStore(routerError.subscribe, routerError.get)
}
export function useLiveTool() {
  return useSyncExternalStore(liveTool.subscribe, liveTool.get)
}
/** 非组件代码（对话的 respond 桥）读当前流的入口；订阅请用上面的 hooks。 */
export const readLive = {
  text: () => liveText.get(),
  thinking: () => liveThinking.get(),
  tool: () => liveTool.get(),
  error: () => routerError.get(),
}
export function markNotifsRead() {
  notifs.set({ ...notifs.get(), unread: 0 })
}

let started = false

/** SSE 事件 → 通知列表 / 流式文本 / Query 失效。在 __root 挂一次；编排逻辑在 events.ts，可单测。 */
export function startEvents(queryClient: QueryClient, navigate: (to: string) => void) {
  if (started) return
  started = true

  const bridge = createEventBridge({
    liveText,
    liveThinking,
    liveTool,
    routerError,
    disconnected,
    notifs,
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
    later: (fn, ms) => setTimeout(fn, ms),
    cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  })

  connect(bridge.onEvent, bridge.onOpen, bridge.onDisconnect)
}
