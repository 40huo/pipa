/**
 * SSE 事件 → 各个 store 的编排，全注入、不依赖 React 与 DOM。
 * live.ts 接真实的 store 与 React Query；测试接假实现（重连语义、防抖、通知折叠都在这里钉住）。
 */
import type { LiveStep, LiveToolCall, LiveToolUpdate, LiveTurnSink } from "./live-turn.ts"

export type { LiveStep, LiveToolCall, LiveToolUpdate, LiveTurnSink }

/** 流式文本 store 的最小面（stream.ts 的 createStreamText 就是它）。 */
export interface PushReset {
  push(delta: string): void
  reset(): void
}

/** 可读写的小 store 的最小面。 */
export interface SetStore<T> {
  get(): T
  set(next: T): void
}

export interface WorkerLiveStream {
  assignmentId?: string
  steps: LiveStep[]
  text: string
  thinking: string
  tools: LiveToolCall[]
  updatedAt: number
}

/** 按 taskId 记录运行中 Worker 的实时流缓冲；只写内存、不触发查询失效。 */
export interface WorkerLiveSink {
  startStep?(taskId: string, assignmentId: string | undefined): void
  endStep?(taskId: string, assignmentId: string | undefined, durationMs?: number): void
  pushText(taskId: string, assignmentId: string | undefined, delta: string): void
  pushThinking(taskId: string, assignmentId: string | undefined, delta: string): void
  upsertTool(taskId: string, assignmentId: string | undefined, call: LiveToolUpdate): void
  clear(taskId: string): void
  clearAll(): void
}

/** 通知栏里的一条。 */
export interface NotifItem {
  level: "info" | "ask" | "urgent"
  title: string
  text: string
  taskId?: string
  decisionId?: string
}

interface NotifState {
  list: (NotifItem & { id: string; at: string })[]
  unread: number
}

export interface BridgeDeps {
  liveText: PushReset
  liveThinking: PushReset
  liveTools: SetStore<LiveToolCall[]>
  /** 结构化分步实时流：按真实 assistant 步骤拆分思考、工具与正文。 */
  liveSteps?: LiveTurnSink
  routerStream: SetStore<{ round: number; busy: boolean }>
  routerError: SetStore<string | null>
  disconnected: SetStore<boolean>
  notifs: SetStore<NotifState>
  /** 可选：接收 Worker 实时流增量，供任务执行页 60fps 渲染。 */
  workerLive?: WorkerLiveSink
  /** 弹浏览器通知（含点击跳转）。 */
  browserNotify(n: NotifItem): void
  toastError(message: string): void
  /** 失效查询。 */
  invalidate(target: "state" | "router" | "all"): void | Promise<unknown>
  invalidateTask(id: string): void
  invalidateRoles?(): void
  /** 防抖定时器，注入以便测试。 */
  later(fn: () => void, ms: number): unknown
  cancel(handle: unknown): void
}

/** SSE 事件的最小形状（服务端是 BusEvent）。 */
export interface WireEvent {
  type: string
  data?: unknown
  t?: string
}

const asData = <T>(event: WireEvent): T => event.data as T

/**
 * 事件桥。onEvent 喂 SSE 事件，onOpen / onDisconnect 接 EventSource 的 open / error：
 * 正常首连不清缓存；断线时立即撤掉冻结的半截文本，连上后重新拉取快照和转录。
 * 即使是首连，只要此前失败过，也需要补拉（页面初始查询可能也失败了）。
 */
export function createEventBridge(deps: BridgeDeps) {
  const DEBOUNCE_MS = 300
  const NOTIF_KEEP = 30

  // 任务事件失效对应查询；其余收敛成一次 state 刷新。
  const pendingTasks = new Set<string>()
  let stateTimer: unknown
  const invalidateState = () => {
    deps.cancel(stateTimer)
    stateTimer = deps.later(() => {
      for (const id of pendingTasks) deps.invalidateTask(id)
      pendingTasks.clear()
      deps.invalidate("state")
    }, DEBOUNCE_MS)
  }

  let opened = false
  let generation = 0
  let notificationSequence = 0
  const setRouterIdle = () => deps.routerStream.set({ ...deps.routerStream.get(), busy: false })
  const resetLive = () => {
    deps.liveText.reset()
    deps.liveThinking.reset()
    deps.liveTools.set([])
    deps.liveSteps?.reset()
  }

  const onDisconnect = () => {
    if (deps.disconnected.get()) return
    generation++
    setRouterIdle()
    deps.cancel(stateTimer)
    pendingTasks.clear()
    resetLive()
    deps.workerLive?.clearAll()
    deps.disconnected.set(true)
  }

  const onOpen = () => {
    const refresh = opened || deps.disconnected.get()
    opened = true
    if (deps.disconnected.get()) deps.disconnected.set(false)
    if (!refresh) return
    generation++
    setRouterIdle()
    resetLive()
    deps.workerLive?.clearAll()
    deps.invalidate("all")
  }

  const onEvent = (event: WireEvent) => {
    if (event.type === "notification") {
      const n = asData<NotifItem>(event)
      const cur = deps.notifs.get()
      deps.notifs.set({
        list: [{ ...n, id: String(++notificationSequence), at: event.t?.slice(11, 16) ?? new Date().toLocaleTimeString() }, ...cur.list].slice(0, NOTIF_KEEP),
        unread: cur.unread + 1,
      })
      // info 只进列表不弹窗：要不要弹是事件策略，浏览器权限与窗口是 DOM 细节（留在 live.ts）。
      if (n.level !== "info") deps.browserNotify(n)
      return
    }
    if (event.type === "router") {
      const data = asData<{ busy: boolean; queued?: boolean }>(event)
      const router = deps.routerStream.get()
      if (!data.busy) {
        setRouterIdle()
        const ended = ++generation
        // 先拿到正式转录再撤掉流式行，避免回复消失后又出现。
        void Promise.resolve(deps.invalidate("router")).finally(() => {
          if (generation === ended) resetLive()
        })
      } else if (!router.busy && !data.queued) {
        generation++
        resetLive()
        deps.routerError.set(null)
        deps.routerStream.set({ round: router.round + 1, busy: true })
      }
      invalidateState()
      return
    }
    if (event.type === "router_step") {
      const data = asData<{ phase?: string; durationMs?: number }>(event)
      if (data?.phase === "start") deps.liveSteps?.startStep()
      else if (data?.phase === "end") deps.liveSteps?.endStep(data.durationMs)
      return
    }
    if (event.type === "router_tool") {
      const call = asData<LiveToolCall>(event)
      const calls = deps.liveTools.get()
      const index = calls.findIndex((entry) => entry.id === call.id)
      // 保留本轮已结束的记录。同名调用以 ID 配对，结束事件也保留启动时的参数。
      deps.liveTools.set(index < 0 ? [...calls, call]
        : calls.map((entry, i) => i === index ? { ...entry, ...call, args: call.args !== undefined ? call.args : entry.args } : entry))
      deps.liveSteps?.upsertTool(call)
      return
    }
    if (event.type === "router_error") {
      const message = asData<{ message: string }>(event).message
      deps.routerError.set(message)
      resetLive()
      deps.invalidate("router")
      deps.toastError(message)
      return
    }
    if (event.type === "router_delta") {
      const delta = asData<{ delta: string }>(event).delta
      deps.liveText.push(delta)
      deps.liveSteps?.pushText(delta)
      return
    }
    if (event.type === "router_thinking") {
      const delta = asData<{ delta: string }>(event).delta
      deps.liveThinking.push(delta)
      deps.liveSteps?.pushThinking(delta)
      return
    }
    // Worker 增量只更新内存实时缓冲，绝不触发快照或转录查询失效。
    if (event.type === "worker_step") {
      const data = asData<{ taskId?: string; assignmentId?: string; phase?: string; durationMs?: number }>(event)
      if (data?.taskId) {
        if (data.phase === "start") deps.workerLive?.startStep?.(data.taskId, data.assignmentId)
        else if (data.phase === "end") deps.workerLive?.endStep?.(data.taskId, data.assignmentId, data.durationMs)
      }
      return
    }
    if (event.type === "worker_delta") {
      const data = asData<{ taskId?: string; assignmentId?: string; delta?: string }>(event)
      if (data?.taskId && data.delta) deps.workerLive?.pushText(data.taskId, data.assignmentId, data.delta)
      return
    }
    if (event.type === "worker_thinking") {
      const data = asData<{ taskId?: string; assignmentId?: string; delta?: string }>(event)
      if (data?.taskId && data.delta) deps.workerLive?.pushThinking(data.taskId, data.assignmentId, data.delta)
      return
    }
    if (event.type === "worker_tool") {
      const data = asData<{ taskId?: string; assignmentId?: string; id?: string; name?: string; args?: unknown; end?: boolean; isError?: boolean; durationMs?: number; output?: string }>(event)
      if (data?.taskId && data.name) deps.workerLive?.upsertTool(data.taskId, data.assignmentId, {
        id: data.id, name: data.name, args: data.args, end: data.end, isError: data.isError, durationMs: data.durationMs, output: data.output,
      })
      return
    }
    if (event.type === "task") {
      pendingTasks.add(asData<{ id: string }>(event).id)
    } else if (event.type === "assignment") {
      const data = asData<{ taskId: string; status?: string }>(event)
      pendingTasks.add(data.taskId)
      if (data.status && data.status !== "running") deps.workerLive?.clear(data.taskId)
    } else if (event.type === "roles") {
      deps.invalidateRoles?.()
    }
    invalidateState()
  }

  return { onEvent, onOpen, onDisconnect }
}
