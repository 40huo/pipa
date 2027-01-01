import type { FocusStreamChunk, TaskRunUsage } from "@pipa/protocol";
import { formatLocalWallClock } from "@pipa/core";
import { BACKGROUND_CONTEXT, type Conversation, type LiveState, type UsageState } from "../host.ts";

function extractAssistantBlocks(
  modelMessages: readonly { role: string; content?: unknown }[] | undefined,
): { text: string; thinking: string } {
  if (!modelMessages) return { text: "", thinking: "" };
  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  for (const m of modelMessages) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const c of m.content) {
      if (!c || typeof c !== "object") continue;
      const block = c as { type?: string; text?: unknown; thinking?: unknown };
      if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      } else if (block.type === "thinking" && typeof block.thinking === "string") {
        thinkingParts.push(block.thinking);
      }
    }
  }
  return { text: textParts.join("\n"), thinking: thinkingParts.join("\n") };
}

export function extractAssistantText(
  modelMessages: readonly { role: string; content?: unknown }[] | undefined,
): string {
  return extractAssistantBlocks(modelMessages).text;
}

export function usageTotals(state: UsageState): Required<TaskRunUsage> {
  const sum: Required<TaskRunUsage> = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
  };
  for (const value of [...Object.values(state.models), ...Object.values(state.tools)]) {
    sum.inputTokens += value.input ?? 0;
    sum.outputTokens += value.output ?? 0;
    sum.cacheReadTokens += value.cacheRead ?? 0;
    sum.cacheWriteTokens += value.cacheWrite ?? 0;
    sum.costUsd += value.cost?.total ?? 0;
  }
  return sum;
}

/** 兼容缺少 cache 字段的历史 usageBase 持久化快照，避免差值计算产出 NaN。 */
export function normalizeUsageBase(base: Partial<TaskRunUsage> | undefined): Required<TaskRunUsage> {
  return {
    inputTokens: base?.inputTokens ?? 0,
    outputTokens: base?.outputTokens ?? 0,
    cacheReadTokens: base?.cacheReadTokens ?? 0,
    cacheWriteTokens: base?.cacheWriteTokens ?? 0,
    costUsd: base?.costUsd ?? 0,
  };
}

export function diffUsage(
  current: Required<TaskRunUsage>,
  base: Partial<TaskRunUsage> | undefined,
): Required<TaskRunUsage> {
  const prev = normalizeUsageBase(base);
  return {
    inputTokens: Math.max(0, current.inputTokens - prev.inputTokens),
    outputTokens: Math.max(0, current.outputTokens - prev.outputTokens),
    cacheReadTokens: Math.max(0, current.cacheReadTokens - prev.cacheReadTokens),
    cacheWriteTokens: Math.max(0, current.cacheWriteTokens - prev.cacheWriteTokens),
    costUsd: Math.max(0, current.costUsd - prev.costUsd),
  };
}

export async function watchConversation(
  conv: Conversation,
  now: () => number,
  timezone: string,
  onChunk: (chunk: FocusStreamChunk) => void,
  onUsage?: (usage: Required<TaskRunUsage>) => void,
): Promise<() => Promise<void>> {
  let initialized = false;
  let activeRunTaskId: string | null = null;
  const seenRetries = new Set<string>();
  let emittedText = "";
  let emittedThinking = "";
  let lastState: "running" | "waiting_gate" | "idle" | "done" | "aborted" | null = null;
  const seenEntries = new Set<string>();
  const startedTools = new Map<string, number>();

  const emitState = (next: "running" | "waiting_gate" | "idle" | "done" | "aborted") => {
    if (lastState === next) return;
    lastState = next;
    onChunk({ kind: "state", state: next });
  };

  // 实时快照和最终条目都可能带有前缀相同的全文。只有提交后才清空对应分段的游标。
  function emitBlocks(blocks: { text: string; thinking: string }, committed: boolean) {
    if (blocks.thinking) {
      const delta = blocks.thinking.startsWith(emittedThinking)
        ? blocks.thinking.slice(emittedThinking.length)
        : blocks.thinking;
      if (delta) onChunk({ kind: "thinking_delta", text: delta });
      emittedThinking = committed ? "" : blocks.thinking;
    }
    if (blocks.text) {
      const delta = blocks.text.startsWith(emittedText) ? blocks.text.slice(emittedText.length) : blocks.text;
      if (delta) onChunk({ kind: "text_delta", text: delta });
      emittedText = committed ? "" : blocks.text;
    }
  }

  const handle = await conv.watch(BACKGROUND_CONTEXT);
  handle.start(async (call) => {
    if (call.kind !== "value") return;
    const view = call.value;
    const live = view.docs["pi.live"] as LiveState | undefined;
    const usage = view.docs["pi.usage"] as UsageState | undefined;
    if (usage && onUsage) onUsage(usageTotals(usage));

    if (!initialized) {
      initialized = true;
      for (const e of view.entries) {
        seenEntries.add(String(e.id));
      }
    } else {
      for (const e of view.entries) {
        const eid = String(e.id);
        if (seenEntries.has(eid)) continue;
        seenEntries.add(eid);
        emitBlocks(extractAssistantBlocks(e.model), true);
        // 工具槽可能在相邻两次实时快照间直接消失。以提交的调用与结果条目为准。
        for (const message of e.model ?? []) {
          if (message.role === "assistant") {
            for (const block of message.content) {
              if (block.type !== "toolCall") continue;
              startedTools.set(block.id, now());
              onChunk({ kind: "tool_start", callId: block.id, tool: block.name,
                summary: block.name, argsJson: JSON.stringify(block.arguments) });
            }
          } else if (message.role === "toolResult") {
            const callId = message.toolCallId;
            const start = startedTools.get(callId);
            startedTools.delete(callId);
            const resultPreview = message.content.map(c => c.type === "text" ? c.text : "[图片]").join("\n");
            const spillUri = resultPreview.match(/bb:\/\/scratch\/spill-[a-f0-9]+\.txt/)?.[0];
            onChunk({
              kind: "tool_end", callId, tool: message.toolName, ok: !message.isError, resultPreview, spillUri,
              errorText: message.isError ? resultPreview : undefined,
              durationMs: message.durationMs ?? Math.max(0, now() - (start ?? now())),
            });
          }
        }
      }
    }

    const runTaskId = live?.run ? String(live.run.taskId) : null;
    if (runTaskId !== activeRunTaskId) {
      activeRunTaskId = runTaskId;
      seenRetries.clear();
      emittedText = "";
      emittedThinking = "";
    }

    const generation = live?.generation;
    if (generation?.retry) {
      const { attempt, retry } = generation;
      const key = `${attempt}/${retry.at}`;
      if (!seenRetries.has(key)) {
        seenRetries.add(key);
        // 错误原文仅进授权轨迹。上游可能回显请求头，日志只记录重试元数据。
        console.warn(`[pi-durable] 上游模型请求失败，第 ${attempt} 次重试时间 ${formatLocalWallClock(retry.at, timezone)}`);
        onChunk({ kind: "retry", attempt, retryFrom: retry.from, retryAt: retry.at, error: retry.error });
      }
    }

    const partialMsg = generation?.message;
    if (partialMsg) emitBlocks(extractAssistantBlocks([partialMsg]), false);

    const tools = live?.tools ?? [];
    const isWaitingGate = tools.some((t) => t.status === "waiting" || t.status === "sleeping");
    if (isWaitingGate) {
      emitState("waiting_gate");
    } else if (live?.run) {
      emitState("running");
    } else if (live?.runFailure?.reason === "aborted") {
      emitState("aborted");
    } else if (lastState === "running" || lastState === "waiting_gate") {
      emitState("done");
      emitState("idle");
    } else {
      emitState("idle");
    }
  });

  return async () => {
    await handle.stop();
  };
}
