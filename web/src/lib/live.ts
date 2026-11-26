import { useSyncExternalStore } from "react"
import type { QueryClient } from "@tanstack/react-query"
import { connect } from "./api.ts"
import { qk } from "./queries.ts"
import { toast } from "@/components/ui/toast"
import type { Notification as NotifData } from "@server/web/contract.ts"

/** 模块级小状态：一个 aspect 一个 store，互不牵连着重渲染。 */
function createStore<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    get: () => value,
    set: (next: T) => {
      value = next
      for (const l of listeners) l()
    },
    subscribe: (l: () => void) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
  }
}

interface NotifState {
  list: (NotifData & { id: string; at: string })[]
  unread: number
}

/** Router 正在说的那段话，实时拼在这里；新一轮开始时清空。 */
const liveText = createStore("")
/** Router 这轮的思考文本，同样逐字拼在这里；与正文分开成行展示。 */
const liveThinking = createStore("")
const notifs = createStore<NotifState>({ list: [], unread: 0 })
/** 最近一次模型调用失败的错误；新的一轮开始时清空。 */
const routerError = createStore<string | null>(null)
/** 正在执行的工具调用（router_tool 事件）；没有在跑的为 null。 */
const liveTool = createStore<{ name: string; args?: unknown; end?: boolean } | null>(null)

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
export function markNotifsRead() {
  notifs.set({ ...notifs.get(), unread: 0 })
}

let started = false

/** SSE 事件 → 通知列表 / 流式文本 / Query 失效。在 __root 挂一次。 */
export function startEvents(queryClient: QueryClient, navigate: (to: string) => void) {
  if (started) return
  started = true

  // 任务事件失效对应查询；其余收敛成一次 state 刷新，300ms 防抖。
  const pendingTasks = new Set<string>()
  let stateTimer: ReturnType<typeof setTimeout> | undefined
  const invalidateState = () => {
    clearTimeout(stateTimer)
    stateTimer = setTimeout(() => {
      for (const id of pendingTasks) {
        void queryClient.invalidateQueries({ queryKey: qk.task(id) })
        void queryClient.invalidateQueries({ queryKey: qk.transcript(id) })
      }
      pendingTasks.clear()
      void queryClient.invalidateQueries({ queryKey: qk.state })
    }, 300)
  }

  connect(
    (event) => {
      if (event.type === "notification") {
        const n = event.data as NotifData
        const cur = notifs.get()
        notifs.set({
          list: [{ ...n, id: `${Date.now()}-${cur.list.length}`, at: new Date().toLocaleTimeString() }, ...cur.list].slice(0, 30),
          unread: cur.unread + 1,
        })
        if (n.level !== "info" && typeof Notification !== "undefined" && Notification.permission === "granted") {
          const note = new Notification(n.title, { body: n.text })
          note.onclick = () => {
            window.focus()
            navigate(n.taskId ? `/tasks/${n.taskId}` : "/")
          }
        }
        return
      }
      if (event.type === "router") {
        const data = event.data as { busy: boolean }
        if (data.busy) {
          liveText.set("")
          liveThinking.set("")
          routerError.set(null)
          liveTool.set(null)
        } else {
          liveText.set("")
          liveThinking.set("")
          liveTool.set(null)
          void queryClient.invalidateQueries({ queryKey: qk.router })
        }
        invalidateState()
        return
      }
      if (event.type === "router_tool") {
        const d = event.data as { name: string; args?: unknown; end?: boolean; isError?: boolean }
        // 结束后行就消失；历史行等结算后的转录重取。
        liveTool.set(d.end ? null : { name: d.name, args: d.args })
        return
      }
      if (event.type === "router_error") {
        const message = (event.data as { message: string }).message
        routerError.set(message)
        liveText.set("")
        liveThinking.set("")
        liveTool.set(null)
        void queryClient.invalidateQueries({ queryKey: qk.router })
        toast.add({ title: "Router 这轮失败了", description: message.slice(0, 200) })
        return
      }
      if (event.type === "router_delta") {
        liveText.set(liveText.get() + (event.data as { delta: string }).delta)
        return
      }
      if (event.type === "router_thinking") {
        liveThinking.set(liveThinking.get() + (event.data as { delta: string }).delta)
        return
      }
      // Worker 的文本与思考增量任务页不消费（转录靠轮询），别让它们触发快照刷新。
      if (event.type === "worker_delta" || event.type === "worker_tool" || event.type === "worker_thinking") return
      if (event.type === "task") {
        pendingTasks.add((event.data as { id: string }).id)
      }
      invalidateState()
    },
    // 断线由浏览器自动重连；重连后重新拉一次快照，对齐内核现状。
    () => void queryClient.invalidateQueries(),
  )
}
