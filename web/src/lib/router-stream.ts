import type { ChatStreamEvent } from "@/components/arc/blocks/ai-chat/ai-chat"
import { post } from "@/lib/api.ts"
import type { LiveToolCall } from "@/lib/events.ts"
import { readLive } from "@/lib/live.ts"
import { argsSummary, toolIcon, toolLabel } from "@/lib/transcript.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** 把 Router SSE 实时缓冲转成 Arc Chat 流事件，供对话页与 ⌘K 快速问答共用。 */
export async function* streamRouterReply(
  text: string,
  options: { signal: AbortSignal; busy?: boolean; onSent?: () => void },
): AsyncIterable<ChatStreamEvent> {
  const previous = readLive.router()
  const steer = Boolean(options.busy || previous.busy)
  const expectedRound = previous.round + 1
  await post("/api/router/message", { text, mode: steer ? "steer" : "auto" })
  options.onSent?.()
  if (steer) return

  let sentText = 0
  let sentThinking = 0
  const announcedTools = new Map<string, LiveToolCall>()
  const started = performance.now()
  while (!options.signal.aborted) {
    const { round, busy } = readLive.router()
    const elapsed = performance.now() - started
    if (round > expectedRound || elapsed > 5 * 60_000) break
    if (round < expectedRound) {
      // 按 SSE 的轮次找本轮首帧，避免把上一轮的缓冲带进来。
      if (elapsed > 1200) break
      await sleep(220)
      continue
    }
    const thinking = readLive.thinking()
    const live = readLive.text()
    if (thinking.length > sentThinking) {
      yield { type: "reasoning", delta: thinking.slice(sentThinking) }
      sentThinking = thinking.length
    }
    if (live.length > sentText) {
      yield { type: "text", delta: live.slice(sentText) }
      sentText = live.length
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
}
