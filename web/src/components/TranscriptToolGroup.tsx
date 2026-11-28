import { useMemo } from "react"
import { Database, FileText, Globe, Search, Terminal, Wrench } from "lucide-react"
import type { ChatTool } from "@/components/arc/blocks/ai-chat/chat-data"
import { ToolCallGroup, type ToolCallData, type ToolCallInput } from "@/components/arc/tool-call/tool-call"
import { argsSummary, toolLabel, type MergedCall } from "@/lib/transcript.ts"

const icons = { search: Search, database: Database, code: Terminal, file: FileText }
const fileTools = new Set(["read", "grep", "find", "ls", "write", "edit"])

export function toolIcon(name: string): ChatTool["icon"] {
  if (name === "bash") return "code"
  if (fileTools.has(name)) return "file"
  return name === "status" ? "database" : undefined
}

export function transcriptTool(call: MergedCall): ChatTool {
  let parameters: unknown
  if (call.args) {
    try { parameters = JSON.parse(call.args) }
    catch { parameters = call.args }
  }
  return {
    id: call.id,
    name: toolLabel(call.name),
    parameters,
    summary: argsSummary(parameters) || undefined,
    status: call.result ? call.result.isError ? "error" : "done" : "unknown",
    output: call.result?.text,
    icon: toolIcon(call.name),
  }
}

function toolInput(tool: ChatTool): ToolCallInput | undefined {
  const value = tool.parameters
  // 转录和 SSE 都来自 JSON。非对象参数也保留到可展开的面板里。
  if (value && typeof value === "object" && !Array.isArray(value)) return value as ToolCallInput
  if (value !== undefined) return { 参数: JSON.stringify(value) ?? String(value) }
  if (tool.input?.length) return { 参数: tool.input }
}

const statuses: Record<ChatTool["status"], ToolCallData["status"]> = {
  running: "running", done: "success", error: "error", unknown: "unknown",
}

function toArcCall(tool: ChatTool): ToolCallData {
  const Icon = tool.mark ?? (tool.icon ? icons[tool.icon] : tool.sources?.length ? Globe : Wrench)
  return {
    id: tool.id,
    tool: { name: tool.name, mark: <Icon width={16} height={16} strokeWidth={1.75} aria-hidden="true" /> },
    title: tool.name,
    titles: tool.activeName ? { running: tool.activeName } : undefined,
    status: statuses[tool.status],
    input: toolInput(tool),
    output: tool.output ? { type: "text", text: tool.output } : undefined,
    summary: tool.summary,
    message: tool.status === "error" ? tool.output?.split("\n", 1)[0].slice(0, 160) || "工具执行失败" : undefined,
  }
}

export function TranscriptToolGroup({ tools }: { tools: ChatTool[] }) {
  const calls = useMemo(() => tools.map(toArcCall), [tools])
  return calls.length > 0 ? <ToolCallGroup calls={calls} /> : null
}
