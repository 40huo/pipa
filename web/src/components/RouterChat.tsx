import { useCallback, useMemo, useRef, useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import type { ModelsInfo } from "@server/web/contract.ts"
import { AiComposer } from "@/components/arc/blocks/ai-composer/ai-composer"
import { toast } from "@/lib/toast.ts"
import type { ChatModel, ChatRespond, ChatStreamEvent } from "@/components/arc/blocks/ai-chat/ai-chat"
import { AiChat } from "@/components/arc/blocks/ai-chat/ai-chat"
import type { AiChatMessage } from "@/components/arc/blocks/ai-chat/ai-chat"
import { ClaudeMark, GeminiColorMark, GrokMark, MistralColorMark, OpenaiMark, type MarkProps } from "@/components/arc/blocks/ai-chat/ai-chat-marks"
import { DecisionCard } from "@/components/DecisionCard.tsx"
import { TranscriptToolGroup, toolIcon, transcriptTool } from "@/components/TranscriptToolGroup.tsx"
import { post } from "@/lib/api.ts"
import { readLive, useDisconnected } from "@/lib/live.ts"
import type { LiveToolCall } from "@/lib/events.ts"
import { argsSummary, mergeTranscript, toolLabel } from "@/lib/transcript.ts"
import { qk, useModels, useRouterInfo, useSnapshot } from "@/lib/queries.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** 已有品牌标记时沿用 Arc 图标，其余提供商使用首字母。 */
function providerMark(provider: string): ChatModel["mark"] {
  switch (provider) {
    case "anthropic": return ClaudeMark
    case "google":
    case "google-vertex":
    case "google-gemini-cli": return GeminiColorMark
    case "openai":
    case "openai-codex": return OpenaiMark
    case "mistral": return MistralColorMark
    case "xai": return GrokMark
  }
  const letter = (provider[0] ?? "p").toUpperCase()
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
      reasoning: group.steps.map((step) => step.item.thinking ?? "").filter(Boolean).join("\n\n") || undefined,
      tools: group.steps.flatMap((step) => step.calls.map(transcriptTool)),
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
  const [draft, setDraft] = useState("")
  const busy = !disconnected && (snap?.system.routerBusy ?? false)
  const busyRef = useRef(busy)
  busyRef.current = busy

  const items = info?.transcript
  const transcript = useMemo(() => items ? toChatMessage(mergeTranscript(items).groups) : undefined, [items])
  const asks = (snap?.decisions ?? []).filter((d) => d.status === "pending" && !d.taskId)

  const chatModels = useMemo<ChatModel[]>(() => (modelsInfo?.models ?? []).map((model) => ({
    id: model.ref,
    name: model.label,
    note: model.provider,
    mark: providerMark(model.provider),
  })), [modelsInfo])

  const modelId = modelsInfo?.current ?? info?.model ?? snap?.system.model ?? ""
  const composerModels = useMemo(() => chatModels.map(({ mark: Mark, ...model }) => ({
    ...model, mark: <Mark aria-hidden="true" />,
  })), [chatModels])
  const currentModel = composerModels.find((model) => model.id === modelId)
    ?? (modelId ? { id: modelId, name: modelId, mark: null } : undefined)

  const { mutateAsync: postMessage, isPending: posting } = useMutation({
    mutationFn: ({ text, mode }: { text: string; mode: "auto" | "steer" }) => post("/api/router/message", { text, mode }),
    onSuccess: (_, { text }) => setDraft((current) => current.trim() === text ? "" : current),
  })

  const changeModel = useMutation({
    mutationFn: (ref: string) => post("/api/router/model", { ref }),
    onSuccess: (_, ref) => {
      qc.setQueryData<ModelsInfo>(qk.models, (current) => current && { ...current, current: ref })
      void qc.invalidateQueries({ queryKey: qk.models })
    },
    onError: (error) => toast.add({ type: "error", title: "切换模型失败", description: error.message }),
  })

  const respond = useCallback<ChatRespond>(async function* (messages, { signal }) {
    const prompt = messages.at(-1)?.content ?? ""
    const previous = readLive.router()
    const steer = busyRef.current || previous.busy
    const expectedRound = previous.round + 1
    await postMessage({ text: prompt, mode: steer ? "steer" : "auto" })
    if (steer) return

    let sentText = 0
    let sentThinking = 0
    const announcedTools = new Map<string, LiveToolCall>()
    const started = performance.now()
    while (!signal.aborted) {
      const { round, busy } = readLive.router()
      const elapsed = performance.now() - started
      if (round > expectedRound || elapsed > 5 * 60_000) break
      if (round < expectedRound) {
        // 按 SSE 的轮次找本轮首帧，避免把上一轮的缓冲带进来。
        if (elapsed > 1200) break
        await sleep(220)
        continue
      }
      const text = readLive.text()
      const thinking = readLive.thinking()
      if (thinking.length > sentThinking) {
        yield { type: "reasoning", delta: thinking.slice(sentThinking) } as ChatStreamEvent
        sentThinking = thinking.length
      }
      if (text.length > sentText) {
        yield { type: "text", delta: text.slice(sentText) } as ChatStreamEvent
        sentText = text.length
      }
      for (const call of readLive.tools()) {
        if (announcedTools.get(call.id) === call) continue
        announcedTools.set(call.id, call)
        yield {
          type: "tool",
          tool: {
            id: call.id,
            name: toolLabel(call.name),
            status: call.end ? (call.isError ? "error" : "done") : "running",
            parameters: call.args,
            summary: argsSummary(call.args) || undefined,
            icon: toolIcon(call.name),
          },
        }
      }
      const streamError = readLive.error()
      if (streamError) throw new Error(streamError)
      if (!busy) break
      await sleep(220)
    }
    void qc.invalidateQueries({ queryKey: qk.router })
  }, [postMessage, qc])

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
          models={chatModels.length ? chatModels : undefined}
          modelId={modelId}
          respond={respond}
          renderTools={TranscriptToolGroup}
          transcript={transcript}
          autoRespondToHistory={false}
          title="Router 对话"
          history={[]}
          suggestions={SUGGESTIONS}
          greeting={busy ? "Router 正在忙，可以先发补充。" : "要聊点什么？"}
          onSuggestion={setDraft}
          renderComposer={({ busy: replying, send, inputRef }) => {
            const steer = busy || replying
            const disabled = disconnected || posting || changeModel.isPending
            return <AiComposer value={draft} onChange={setDraft} inputRef={inputRef}
              busy={steer} disabled={disabled}
              placeholder={steer ? "补充给 Router 的消息…" : "发消息给 Router…"}
              models={composerModels} model={currentModel}
              onModel={(id) => { if (id !== modelId && !disabled) changeModel.mutate(id) }}
              onSend={() => {
                const text = draft.trim()
                if (!text || disabled) return
                if (steer) {
                  void postMessage({ text, mode: "steer" }).catch((error: Error) =>
                    toast.add({ type: "error", title: "发送补充失败", description: error.message }))
                } else send(text)
              }} />
          }}
          className="arc-fill"
        />
      </div>
    </div>
  )
}
