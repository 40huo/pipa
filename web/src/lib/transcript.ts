/** 转录的纯逻辑：分组、摘要与统计。UI 由 Arc 组件层负责。 */
import type { TranscriptItem } from "@server/web/contract.ts"

const TOOL_LABELS: Record<string, string> = {
  read: "读取文件", grep: "搜索内容", find: "查找文件", ls: "列出目录",
  write: "写入文件", edit: "编辑文件", bash: "运行命令", status: "查看状态",
  set_task: "更新任务", dispatch: "分派任务", ask: "询问", notify: "发送通知",
}

export function toolLabel(name: string) {
  return TOOL_LABELS[name] ?? name
}

/** 摘要从实际参数取值；展开后仍可查看完整记录。 */
export function argsSummary(args: unknown): string {
  if (!args || typeof args !== "object") return ""
  const a = args as Record<string, unknown>
  for (const key of ["description", "question", "text", "path", "command", "id", "instructions"]) {
    const value = a[key]
    if (typeof value === "string" && value.trim()) return value.trim().replace(/\s+/g, " ").slice(0, 120)
  }
  return ""
}

export interface MergedCall {
  id: string
  name: string
  args: string
  result?: TranscriptItem
}

interface AssistantStep {
  index: number
  item: TranscriptItem
  calls: MergedCall[]
}

export type TranscriptGroup =
  | { kind: "user"; index: number; item: TranscriptItem }
  | { kind: "assistant"; index: number; steps: AssistantStep[] }

/** 结果按调用 ID 归属。连续的助手步骤共用一个折叠入口，人的发言与唤醒保留原位。 */
export function mergeTranscript(items: TranscriptItem[]) {
  const results = new Map<string, TranscriptItem>()
  for (const item of items) {
    if (item.role === "toolResult" && item.toolCallId) results.set(item.toolCallId, item)
  }

  const groups: TranscriptGroup[] = []
  const called = new Set<string>()
  for (const [index, item] of items.entries()) {
    if (item.role === "user") groups.push({ kind: "user", index, item })
    if (item.role !== "assistant") continue
    const calls = (item.calls ?? []).map((call) => {
      called.add(call.id)
      return { ...call, result: results.get(call.id) }
    })
    const step = { index, item, calls }
    const previous = groups.at(-1)
    if (previous?.kind === "assistant") previous.steps.push(step)
    else groups.push({ kind: "assistant", index, steps: [step] })
  }
  const orphans = items.filter((item) => item.role === "toolResult" && (!item.toolCallId || !called.has(item.toolCallId)))
  return { groups, orphans }
}

export function formatTokens(tokens: number) {
  return Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(tokens)
}
