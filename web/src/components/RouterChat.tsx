import { useCallback, useMemo, useRef } from "react"
import { useQueryClient } from "@tanstack/react-query"
import type { ChatModel, ChatRespond, ChatStreamEvent, ChatTool } from "@/components/arc/blocks/ai-chat/ai-chat"
import { AiChat } from "@/components/arc/blocks/ai-chat/ai-chat"
import type { AiChatMessage } from "@/components/arc/blocks/ai-chat/ai-chat"
import type { MarkProps } from "@/components/arc/blocks/ai-chat/ai-chat-marks"
import { DecisionCard } from "@/components/DecisionCard.tsx"
import { post } from "@/lib/api.ts"
import { readLive, useDisconnected } from "@/lib/live.ts"
import { argsSummary, mergeTranscript, toolLabel } from "@/lib/transcript.ts"
import { qk, useModels, useRouterInfo, useSnapshot } from "@/lib/queries.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function iconFor(name: string): ChatTool["icon"] {
  if (name === "bash") return "code"
  if (["read", "grep", "find", "ls", "write", "edit"].includes(name)) return "file"
  return "database"
}

/** 提供商标记：取提供商首字母，配一枚 Arc 语义色。 */
function providerMark(ref: string): ChatModel["mark"] {
  const letter = (ref.split("/")[0]?.[0] ?? "p").toUpperCase()
  return function Mark({ title, ...rest }: MarkProps) {
    return (
      <svg viewBox="0 0 24 24" role="img" aria-label={title} {...rest}>
        <rect x="1" y="1" width="22" height="22" rx="7" fill="var(--accent)" />
        <text x="12" y="16.5" textAnchor="middle" fontSize="12" fontWeight="600" fill="var(--accent-foreground)">{letter}</text>
      </svg>
    )
  }
}

function toChatMessage(groups: ReturnType<typeof mergeTranscript>["groups"]): AiChatMessage[] {
  const messages: AiChatMessage[] = []
  for (const group of groups) {
    if (group.kind === "user") {
      messages.push({ role: "user", content: group.item.text })
      continue
    }
    // 转录里连续的助手步骤合并成一条回复；工具结果按调用 ID 已经归位。
    const last = group.steps.at(-1)
    messages.push({
      role: "assistant",
      content: group.steps.map((step) => step.item.text).filter(Boolean).join("\n\n"),
      reasoning: group.steps.map((step) => step.item.thinking ?? "").filter(Boolean).join("\n") || undefined,
      tools: group.steps.flatMap((step) => (step.calls ?? []).map((call) => ({
        id: call.id,
        name: toolLabel(call.name),
        status: (call.result?.isError ? "error" : "done") as ChatTool["status"],
        summary: argsSummary(call.args) || undefined,
        input: call.args ? [call.args.slice(0, 400)] : undefined,
        output: call.result?.text.slice(0, 2000),
        icon: iconFor(call.name),
      }))),
      status: last?.item.outcome === "error" ? "error" : "done",
      error: last?.item.outcome === "error" ? "这一轮没有完成。" : undefined,
    })
  }
  return messages
}

const SUGGESTIONS = [
  { label: "现在状态怎么样？", prompt: "现在整体状态怎么样？有没有需要我处理的事？" },
  { label: "今天做什么", prompt: "看看今天的任务，建议我先做哪一件？" },
  { label: "回顾昨天", prompt: "读昨天的日记，跟我讲讲昨天发生了什么。" },
  { label: "建个任务", prompt: "我想建一个新任务，先问我标题和要做的事。" },
]

/** Router 对话：官方 AI Chat Block 承载排版与流式，pipa 只接数据。 */
export function RouterChat() {
  const qc = useQueryClient()
  const { data: info } = useRouterInfo()
  const { data: snap } = useSnapshot()
  const { data: modelsInfo } = useModels()
  const disconnected = useDisconnected()
  const busy = !disconnected && (snap?.system.routerBusy ?? false)
  const busyRef = useRef(busy)
  busyRef.current = busy

  const items = info?.transcript ?? []
  const { groups } = useMemo(() => mergeTranscript(items), [items])
  const initial = useMemo(() => toChatMessage(groups), [groups])
  const asks = (snap?.decisions ?? []).filter((d) => d.status === "pending" && !d.taskId)

  // 服务端转录是事实。空闲时转录有变化就整屏重建；流式中的本地线程保持不动。
  const signature = info ? `${items.length}:${info.busy ? "busy" : "idle"}:${items.at(-1)?.at ?? ""}` : "loading"

  const chatModels = useMemo<ChatModel[]>(() => (modelsInfo?.models ?? []).map((model) => ({
    id: model.ref,
    name: model.label,
    note: model.provider,
    mark: providerMark(model.ref),
  })), [modelsInfo])

  const respond = useCallback<ChatRespond>(async function* (messages, { signal }) {
    const prompt = messages.at(-1)?.content ?? ""
    const steer = busyRef.current
    await post("/api/router/message", { text: prompt, mode: steer ? "steer" : "auto" })
    // 忙时插话不另起一轮；其余等待 SSE 的增量，Router 转闲后收尾。
    if (steer) return
    let sentText = readLive.text().length
    let sentThinking = readLive.thinking().length
    let announced = ""
    let prevTool: { name: string; end?: boolean; isError?: boolean } | null = null
    let seconds = 0
    const started = Date.now()
    await sleep(500)
    while (!signal.aborted) {
      const text = readLive.text()
      const thinking = readLive.thinking()
      const tool = readLive.tool()
      // bridge 在工具结束时立即清空 store；这里自持上一状态，把结束事件补给流。
      if (text.length < sentText) sentText = 0
      if (thinking.length < sentThinking) sentThinking = 0
      if (thinking.length > sentThinking) {
        yield { type: "reasoning", delta: thinking.slice(sentThinking) } as ChatStreamEvent
        sentThinking = thinking.length
        seconds = Math.max(1, Math.round((Date.now() - started) / 1000))
      }
      if (text.length > sentText) {
        yield { type: "text", delta: text.slice(sentText) } as ChatStreamEvent
        sentText = text.length
      }
      const ended: { name: string; end: true; isError?: boolean } | null = prevTool && !tool ? { name: prevTool.name, end: true, isError: prevTool.isError } : null
      const shown: { name: string; end?: boolean; isError?: boolean } | null = tool ?? ended
      const toolKey = shown ? `${shown.name}:${!!shown.end}` : ""
      if (shown && toolKey !== announced) {
        yield {
          type: "tool",
          tool: {
            id: `live-${shown.name}`,
            name: toolLabel(shown.name),
            activeName: toolLabel(shown.name),
            status: shown.end ? (shown.isError ? "error" : "done") : "running",
            icon: iconFor(shown.name),
          },
        } as ChatStreamEvent
        announced = toolKey
      }
      prevTool = shown
      const streamError = readLive.error()
      if (streamError) throw new Error(streamError)
      const routerBusy = (qc.getQueryData(qk.router) as { busy?: boolean } | undefined)?.busy ?? true
      if (!routerBusy && Date.now() - started > 1200) break
      if (Date.now() - started > 5 * 60_000) break
      await sleep(220)
    }
    if (sentThinking > 0) yield { type: "reasoning-end", seconds } as ChatStreamEvent
    void qc.invalidateQueries({ queryKey: qk.router })
  }, [qc])

  const onModelChange = useCallback((model: ChatModel) => {
    void post("/api/router/model", { ref: model.id }).then(() => {
      void qc.invalidateQueries({ queryKey: qk.models })
      void qc.invalidateQueries({ queryKey: qk.router })
    })
  }, [qc])

  return (
    <div className="flex h-full min-h-0 flex-col">
      {asks.length > 0 && (
        <div className="grid gap-3 overflow-y-auto border-b border-[color:var(--border)] px-4 py-3 sm:px-6">
          {asks.map((d) => (
            <DecisionCard key={d.id} d={d} snap={snap!} />
          ))}
        </div>
      )}
      <div className="min-h-0 flex-1">
        <AiChat
          key={signature}
          models={chatModels.length ? chatModels : undefined}
          defaultModel={modelsInfo?.current}
          respond={respond}
          initialMessages={initial}
          title="Router 对话"
          history={[]}
          suggestions={SUGGESTIONS}
          greeting={busy ? "Router 正在忙，可以先发补充。" : "要聊点什么？"}
          placeholder={busy ? "发送补充给 Router…" : "发消息或创建任务"}
          onModelChange={onModelChange}
          className="arc-fill"
        />
      </div>
    </div>
  )
}
