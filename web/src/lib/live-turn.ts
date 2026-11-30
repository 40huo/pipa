/**
 * 单轮实时输出的结构化状态机（纯逻辑，不依赖 React 与 DOM）。
 *
 * 把后端按时间到达的步骤起止、思考增量、正文增量、工具起止事件归入有序的 `LiveStep[]`，
 * 结构与正式转录的 `AssistantStep[]` 1:1 对应，避免进行中把多段思考/正文/工具混在一块、
 * 回合结束后又整体重排。
 */
import type { Scheduler } from "./stream.ts"

export interface LiveToolCall {
  id: string
  name: string
  args?: unknown
  end?: boolean
  isError?: boolean
  durationMs?: number
  output?: string
}

export interface LiveToolUpdate {
  id?: string
  name: string
  args?: unknown
  end?: boolean
  isError?: boolean
  durationMs?: number
  output?: string
}

export interface LiveStep {
  id: string
  thinking: string
  /** 本步思考开始/结束的本地毫秒时间戳，用于定格每一段思考的真实耗时。 */
  thinkingStartedAt?: number
  thinkingEndedAt?: number
  text: string
  calls: LiveToolCall[]
  startedAt: number
  /** `message_end` 到达后的单步耗时（毫秒）。 */
  durationMs?: number
  /** 对应的 assistant 消息是否已结束（后续 `tool_execution_*` 仍归属本步）。 */
  closed?: boolean
}

export interface LiveTurnSink {
  startStep(): void
  endStep(durationMs?: number): void
  pushThinking(delta: string): void
  pushText(delta: string): void
  upsertTool(call: LiveToolUpdate): void
  reset(): void
}

export interface LiveTurnStore extends LiveTurnSink {
  get(): LiveStep[]
  subscribe(listener: () => void): () => void
}

const domScheduler: Scheduler = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/** 从结构化步骤派生扁平工具列表（供顶栏状态胶囊、命令面板等只读摘要复用）。 */
export function flattenLiveTools(steps: readonly LiveStep[]): LiveToolCall[] {
  const out: LiveToolCall[] = []
  for (const step of steps) {
    for (const call of step.calls) out.push(call)
  }
  return out
}

/** 从结构化步骤派生拼接正文（供 Cmd+K 兼容桥或空态判断使用）。 */
export function flattenLiveText(steps: readonly LiveStep[]): string {
  return steps.map((step) => step.text).filter(Boolean).join("\n\n")
}

/** 从结构化步骤派生拼接思考（供 Cmd+K 兼容桥使用）。 */
export function flattenLiveThinking(steps: readonly LiveStep[]): string {
  return steps.map((step) => step.thinking).filter(Boolean).join("\n\n")
}

/**
 * 创建单轮结构化步骤 store（给 `useSyncExternalStore` 用）。
 *
 * 文本/思考增量采用领先沿 + `windowMs` 合并刷出，结构变更（新步骤、步骤结束、工具起止、重置）立即通知。
 */
export function createLiveTurnStore(
  windowMs = 60,
  scheduler: Scheduler = domScheduler,
  now: () => number = () => Date.now(),
): LiveTurnStore {
  let steps: LiveStep[] = []
  let snapshot: LiveStep[] = steps
  let stepSeq = 0
  let toolSeq = 0
  let timer: unknown
  let dirty = false
  const listeners = new Set<() => void>()

  const emitNow = () => {
    dirty = false
    snapshot = steps.map((step) => ({ ...step, calls: step.calls.slice() }))
    for (const listener of listeners) listener()
  }

  const flushImmediate = () => {
    if (timer !== undefined) {
      scheduler.clear(timer)
      timer = undefined
    }
    emitNow()
  }

  const closeWindow = () => {
    timer = undefined
    if (!dirty) return
    emitNow()
    timer = scheduler.set(closeWindow, windowMs)
  }

  const scheduleEmit = () => {
    if (!listeners.size) {
      dirty = false
      snapshot = steps.map((step) => ({ ...step, calls: step.calls.slice() }))
      return
    }
    dirty = true
    if (timer === undefined) {
      emitNow()
      timer = scheduler.set(closeWindow, windowMs)
    }
  }

  const openFreshStep = (): LiveStep => {
    const prev = steps.at(-1)
    if (prev) {
      prev.closed = true
      if (prev.thinkingStartedAt !== undefined && prev.thinkingEndedAt === undefined) {
        prev.thinkingEndedAt = now()
      }
    }
    const created: LiveStep = {
      id: `live-step-${++stepSeq}`,
      thinking: "",
      text: "",
      calls: [],
      startedAt: now(),
      closed: false,
    }
    steps.push(created)
    return created
  }

  const ensureOpenStep = (forKind: "thinking" | "text" | "tool"): LiveStep => {
    const last = steps.at(-1)
    if (!last) return openFreshStep()
    if (forKind === "tool") {
      // pi-agent-core 先发 assistant 的 message_end，随后立刻发这一步请求的工具执行事件；
      // 因此 tool_execution_start 恒归属当前最后一步，不另起空步。
      return last
    }
    if (last.closed) return openFreshStep()
    // 兜底：即使上游未发 message_start，如果已有工具结束或本步已有正文/工具后再来思考，也拆成新一步。
    if (forKind === "thinking" && (last.text.length > 0 || last.calls.length > 0)) return openFreshStep()
    if (forKind === "text" && last.calls.some((call) => call.end)) return openFreshStep()
    return last
  }

  const freezeThinking = (step: LiveStep) => {
    if (step.thinkingStartedAt !== undefined && step.thinkingEndedAt === undefined) {
      step.thinkingEndedAt = now()
    }
  }

  return {
    get: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    startStep() {
      const last = steps.at(-1)
      if (last && !last.closed && !last.thinking && !last.text && last.calls.length === 0) return
      openFreshStep()
      flushImmediate()
    },
    endStep(durationMs?: number) {
      const last = steps.at(-1)
      if (!last) return
      last.closed = true
      freezeThinking(last)
      if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0) {
        last.durationMs = durationMs
      }
      flushImmediate()
    },
    pushThinking(delta: string) {
      if (!delta) return
      const step = ensureOpenStep("thinking")
      if (step.thinkingStartedAt === undefined) step.thinkingStartedAt = now()
      step.thinking += delta
      scheduleEmit()
    },
    pushText(delta: string) {
      if (!delta) return
      const step = ensureOpenStep("text")
      freezeThinking(step)
      step.text += delta
      scheduleEmit()
    },
    upsertTool(call: LiveToolUpdate) {
      if (call.end) {
        for (let si = steps.length - 1; si >= 0; si -= 1) {
          const step = steps[si]!
          const idx = call.id
            ? step.calls.findIndex((entry) => entry.id === call.id)
            : (() => {
              for (let ci = step.calls.length - 1; ci >= 0; ci -= 1) {
                if (step.calls[ci]!.name === call.name && !step.calls[ci]!.end) return ci
              }
              return -1
            })()
          if (idx >= 0) {
            const existing = step.calls[idx]!
            step.calls[idx] = {
              ...existing,
              ...call,
              id: existing.id,
              args: call.args !== undefined ? call.args : existing.args,
            }
            flushImmediate()
            return
          }
        }
      }
      const step = ensureOpenStep("tool")
      freezeThinking(step)
      const id = call.id ?? `live-tool-${++toolSeq}`
      const existingIndex = step.calls.findIndex((entry) => entry.id === id)
      if (existingIndex >= 0) {
        const existing = step.calls[existingIndex]!
        step.calls[existingIndex] = {
          ...existing,
          ...call,
          id,
          args: call.args !== undefined ? call.args : existing.args,
        }
      } else {
        step.calls.push({ ...call, id })
      }
      flushImmediate()
    },
    reset() {
      if (timer !== undefined) {
        scheduler.clear(timer)
        timer = undefined
      }
      const had = steps.length > 0 || snapshot.length > 0
      steps = []
      snapshot = []
      dirty = false
      if (had) {
        for (const listener of listeners) listener()
      }
    },
  }
}
