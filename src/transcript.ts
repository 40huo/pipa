import type { Clock } from "./clock.ts";
import type { AgentSession } from "./host.ts";
import type { TokenUsage } from "./state.ts";

export interface TranscriptItem {
  role: "user" | "assistant" | "toolResult";
  text: string;
  /** 转录的本地墙钟时间，旧记录可能没有。 */
  at?: string;
  /** 单次模型响应的实测时间与用量，供对话页合计。 */
  durationMs?: number;
  outcome?: "stop" | "error" | "aborted";
  usage?: Omit<TokenUsage, "cost">;
  /** 模型的思考文本（被安全策略脱敏的思考不外传），仅 assistant 行有。 */
  thinking?: string;
  calls?: { id: string; name: string; args: string }[];
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
}

export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c): c is { type: "text"; text: string } => !!c && typeof c === "object" && (c as { type: unknown }).type === "text")
    .map((c) => c.text)
    .join("\n");
}

function transcriptTime(clock: Clock | undefined, timestamp: number | undefined, duration = 0): { at?: string } {
  if (!clock || typeof timestamp !== "number") return {};
  const time = new Date(timestamp + Math.max(0, duration));
  return Number.isFinite(time.getTime()) ? { at: clock.stamp(time) } : {};
}

export const zeroUsage = (): TokenUsage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
export const addUsage = (a: TokenUsage, b: TokenUsage): TokenUsage => ({
  input: a.input + b.input,
  output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  cost: a.cost + b.cost,
});
export const hasUsage = (u: TokenUsage) => u.input + u.output + u.cacheRead + u.cacheWrite > 0;
export const finite = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** 模型的一条回复上报的用量；不是带用量的 assistant 消息就返回 undefined。 */
export function usageOf(message: unknown): TokenUsage | undefined {
  const m = message as { role?: string; usage?: { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown; cost?: { total?: unknown } } } | null;
  if (!m || m.role !== "assistant" || !m.usage || typeof m.usage !== "object") return undefined;
  return { input: finite(m.usage.input), output: finite(m.usage.output), cacheRead: finite(m.usage.cacheRead), cacheWrite: finite(m.usage.cacheWrite), cost: finite(m.usage.cost?.total) };
}

/** 任务笔记 frontmatter 里的 tokens（键是 snake_case）。缺字段或被人手改坏了都当 0。 */
export function tokensFromNote(value: unknown): TokenUsage {
  const t = (value ?? {}) as Record<string, unknown>;
  return { input: finite(t.input), output: finite(t.output), cacheRead: finite(t.cache_read), cacheWrite: finite(t.cache_write), cost: finite(t.cost) };
}

export const tokensToNote = (u: TokenUsage) => ({
  input: u.input,
  output: u.output,
  cache_read: u.cacheRead,
  cache_write: u.cacheWrite,
  cost: Number(u.cost.toFixed(6)),
});

export function sessionIssue(session: AgentSession, from: number): string | undefined {
  const last = session.messages.slice(from).reverse().find((m) => m.role === "assistant");
  if (last?.role === "assistant" && last.stopReason !== "stop") return last.errorMessage ?? `模型没有正常完成：${last.stopReason}`;
  if (!last) return "模型未返回可确认的回复";
}

export function toTranscript(messages: unknown[], clock?: Clock): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  // 工具执行耗时用原始毫秒时间戳算；at 只到秒，不能拿来量 0.4s 这种小步。
  const toolStarted = new Map<string, number>();
  for (const raw of messages) {
    const m = raw as { role?: string; content?: unknown; timestamp?: number; durationMs?: number; stopReason?: string; toolCallId?: string; toolName?: string; isError?: boolean };
    if (m.role === "user") {
      items.push({ role: "user", text: textOf(m.content), ...transcriptTime(clock, m.timestamp) });
    } else if (m.role === "assistant") {
      const blocks = Array.isArray(m.content) ? (m.content as { type?: string }[]) : [];
      const calls = blocks
        .filter((c) => !!c && typeof c === "object" && (c as { type: unknown }).type === "toolCall")
        .map((c) => {
          const call = c as { id: string; name: string; arguments?: unknown };
          if (typeof m.timestamp === "number") toolStarted.set(call.id, m.timestamp + Math.max(0, Number(m.durationMs) || 0));
          return { id: call.id, name: call.name, args: JSON.stringify(call.arguments ?? {}) };
        });
      const thinking = blocks
        .filter((c) => !!c && typeof c === "object" && (c as { type: unknown }).type === "thinking" && (c as { redacted?: boolean }).redacted !== true)
        .map((c) => String((c as { thinking?: string }).thinking ?? ""))
        .join("\n")
        .trim();
      const text = textOf(m.content);
      if (text || calls.length || thinking) {
        const usage = usageOf(raw);
        const duration = finite(m.durationMs);
        const outcome = m.stopReason === "stop" || m.stopReason === "error" || m.stopReason === "aborted" ? m.stopReason : undefined;
        items.push({
          role: "assistant",
          text,
          thinking: thinking || undefined,
          calls,
          ...transcriptTime(clock, m.timestamp, duration),
          ...(duration > 0 ? { durationMs: duration } : {}),
          ...(outcome && { outcome }),
          ...(usage && { usage: { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite } }),
        });
      }
    } else if (m.role === "toolResult") {
      const started = m.toolCallId ? toolStarted.get(m.toolCallId) : undefined;
      const durationMs = started !== undefined && typeof m.timestamp === "number" && m.timestamp >= started ? m.timestamp - started : undefined;
      items.push({
        role: "toolResult",
        toolCallId: m.toolCallId,
        toolName: m.toolName,
        text: textOf(m.content).slice(0, 6000),
        isError: m.isError === true,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...transcriptTime(clock, m.timestamp),
      });
    }
  }
  return items;
}
