/** 转录的纯逻辑：唤醒解析、轮次与按天分组、历史窗口切片、工具摘要与用量汇总。不依赖 React 与 DOM。 */
import { STATUS_LABEL, type ScheduleInfo, type TranscriptItem } from "../../../src/web/contract.ts"
import type { LiveStep } from "./live-turn.ts"

const TOOL_LABELS: Record<string, string> = {
  read: "读取文件", grep: "搜索内容", find: "查找文件", ls: "列出目录",
  write: "写入文件", edit: "编辑文件", bash: "运行命令", status: "查看状态",
  set_task: "更新任务", dispatch: "分派任务", ask: "询问", notify: "发送通知",
}

export function toolLabel(name: string) {
  return TOOL_LABELS[name] ?? name
}

/** 工具的图标类别（给 UI 层的图标映射用，纯函数不依赖组件）。 */
export type ToolIconKey = "search" | "database" | "code" | "file"

export function toolIcon(name: string): ToolIconKey | undefined {
  if (name === "bash") return "code"
  if (["read", "grep", "find", "ls", "write", "edit"].includes(name)) return "file"
  return name === "status" ? "database" : undefined
}

/** 摘要从实际参数取值；针对 pipa 内核工具提供更高信息密度的单行摘要，展开后仍可查看完整记录。 */
export function argsSummary(args: unknown, toolName?: string): string {
  if (!args || typeof args !== "object") return ""
  const a = args as Record<string, unknown>
  if (toolName === "dispatch") {
    const id = typeof a.id === "string" ? a.id.trim() : ""
    const role = typeof a.role === "string" ? a.role.trim() : ""
    const head = id && role ? `${id} → ${role}` : id || role
    const inst = typeof a.instructions === "string" ? a.instructions.trim().replace(/\s+/g, " ") : ""
    return [head, inst].filter(Boolean).join(" · ").slice(0, 120)
  }
  if (toolName === "set_task") {
    const id = typeof a.id === "string" ? a.id.trim() : ""
    const rawStatus = typeof a.status === "string" ? a.status.trim() : ""
    const statusText = rawStatus ? (STATUS_LABEL[rawStatus] ?? rawStatus) : ""
    const role = typeof a.role === "string" ? a.role.trim() : ""
    const title = typeof a.title === "string" ? a.title.trim() : ""
    const parts = [id, statusText && `→ ${statusText}`, role && `角色 ${role}`, title].filter(Boolean)
    if (parts.length > 0) return parts.join(" · ").slice(0, 120)
  }
  if (toolName === "notify") {
    const title = typeof a.title === "string" ? a.title.trim() : ""
    const text = typeof a.text === "string" ? a.text.trim().replace(/\s+/g, " ") : ""
    return [title, text].filter(Boolean).join(" · ").slice(0, 120)
  }
  if (toolName === "status") return "全局任务与 Worker 状态"
  for (const key of ["description", "question", "text", "path", "command", "id", "instructions", "pattern"]) {
    const value = a[key]
    if (typeof value === "string" && value.trim()) return value.trim().replace(/\s+/g, " ").slice(0, 120)
  }
  return ""
}

export interface MergedCall {
  id: string
  name: string
  args: string
  /** 这条 assistant 消息的本地时间；工具结果带时间时用来算单次调用耗时。 */
  at?: string
  result?: TranscriptItem
}

export interface AssistantStep {
  index: number
  /** 实时流中稳定的步骤标识（存在时作为 React key，避免后续步骤到来时重挂载）。 */
  key?: string
  item: TranscriptItem
  calls: MergedCall[]
  /** 实时流中该步的思考是否还在进行；正式转录里缺省（均已完成）。 */
  thinkingLive?: boolean
  /** 实时流中该步思考的独立耗时（秒）；已结束思考但尚未入转录时用来定格显示。 */
  thinkingSeconds?: number
}

/** 把实时流中的结构化步骤投影为与正式转录同构的 `AssistantStep[]`，保证进行中与结束后渲染一致。 */
export function liveStepsToAssistantSteps(steps: readonly LiveStep[], busy: boolean): AssistantStep[] {
  const out: AssistantStep[] = []
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]!
    const hasThinking = Boolean(step.thinking.trim())
    const hasText = Boolean(step.text.trim())
    if (!hasThinking && !hasText && step.calls.length === 0) continue
    const isLast = i === steps.length - 1
    const thinkingActive = busy && isLast && hasThinking && !step.closed && step.thinkingEndedAt === undefined && !hasText && step.calls.length === 0
    const thinkingMs = step.thinkingStartedAt !== undefined && step.thinkingEndedAt !== undefined
      ? Math.max(0, step.thinkingEndedAt - step.thinkingStartedAt)
      : undefined
    const thinkingSeconds = thinkingActive
      ? undefined
      : thinkingMs !== undefined
        ? Math.max(1, Math.round(thinkingMs / 1000))
        : step.durationMs
          ? Math.max(1, Math.round(step.durationMs / 1000))
          : undefined
    out.push({
      index: -(i + 1),
      key: step.id,
      item: {
        role: "assistant",
        text: step.text,
        ...(hasThinking ? { thinking: step.thinking } : {}),
        ...(step.durationMs ? { durationMs: step.durationMs } : {}),
      },
      calls: step.calls.map((call) => ({
        id: call.id,
        name: call.name,
        args: JSON.stringify(call.args ?? {}),
        ...(call.end ? {
          result: {
            role: "toolResult" as const,
            toolCallId: call.id,
            toolName: call.name,
            text: call.output ?? (call.isError ? "工具执行失败" : ""),
            isError: call.isError === true,
            ...(call.durationMs !== undefined ? { durationMs: call.durationMs } : {}),
          },
        } : {}),
      })),
      ...(thinkingActive ? { thinkingLive: true } : {}),
      ...(thinkingSeconds !== undefined ? { thinkingSeconds } : {}),
    })
  }
  return out
}

export type ToolGlyph = "read" | "grep" | "folder" | "dispatch" | "set_task" | "ask" | "notify" | "status" | "write" | "bash" | "tool"
export type ToolViewStatus = "running" | "success" | "error"

export interface EditDiffLine {
  type: "add" | "del" | "ctx" | "hunk"
  text: string
}

export interface EditDiffView {
  path: string
  blocks: number
  additions: number
  deletions: number
  lines: EditDiffLine[]
  unifiedText: string
}

/** 工具行的纯视图模型：只按工具名与参数/结果结构格式化，不做内容语义判断。 */
export interface ToolCallView {
  id: string
  name: string
  glyph: ToolGlyph
  title: string
  titles?: Partial<Record<ToolViewStatus, string>>
  summary: string
  status: ToolViewStatus
  input?: Record<string, string | number | boolean | null>
  output?: string
  /** edit 工具的结构化 diff，供 UIArc DiffView 渲染。 */
  editDiff?: EditDiffView
  /** ask 工具的答复（已从结果 JSON 里取出）；只在 answered 时为字符串。 */
  askAnswer?: string
  /** 单次工具耗时；转录里同时有调用与结果时间时才存在。 */
  durationMs?: number
}

function parseJson(value: string | undefined): unknown {
  if (!value) return undefined
  try { return JSON.parse(value) } catch { return undefined }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function textField(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean)
  return parts.at(-1) ?? path
}

const oneLine = (text: string, max = 60) => {
  const line = text.split("\n").map((part) => part.trim()).find(Boolean) ?? ""
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

function lineCount(text: string | undefined): number {
  return text ? text.split("\n").filter((line) => line.trim()).length : 0
}

/** 参数压成 ToolCall 的键值列表：嵌套结构转成 JSON 字符串，保证展开后仍可读。 */
function inputOf(args: Record<string, unknown>): Record<string, string | number | boolean | null> | undefined {
  const entries = Object.entries(args)
  if (!entries.length) return undefined
  const input: Record<string, string | number | boolean | null> = {}
  for (const [key, value] of entries) {
    if (value === undefined) continue
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null) input[key] = value
    else input[key] = JSON.stringify(value)
  }
  return Object.keys(input).length ? input : undefined
}

function diffLinesPair(oldText: string, newText: string): EditDiffLine[] {
  const a = oldText.replace(/\r\n?/g, "\n").split("\n")
  const b = newText.replace(/\r\n?/g, "\n").split("\n")
  const m = a.length
  const n = b.length
  // 块太大时直接按删旧增新展示，保证渲染耗时 O(1ms) 不卡顿。
  if (m * n > 2500) {
    return [
      ...a.map((text): EditDiffLine => ({ type: "del", text })),
      ...b.map((text): EditDiffLine => ({ type: "add", text })),
    ]
  }
  // 标准 LCS 动态规划，让块内未改动行保留为 ctx 上下文。
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0))
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
    }
  }
  const out: EditDiffLine[] = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ type: "ctx", text: a[i]! })
      i += 1
      j += 1
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ type: "del", text: a[i]! })
      i += 1
    } else {
      out.push({ type: "add", text: b[j]! })
      j += 1
    }
  }
  while (i < m) { out.push({ type: "del", text: a[i]! }); i += 1 }
  while (j < n) { out.push({ type: "add", text: b[j]! }); j += 1 }
  return out
}

function buildEditDiff(args: Record<string, unknown>, path: string): EditDiffView | undefined {
  const rawEdits = Array.isArray(args.edits)
    ? args.edits
    : (typeof args.oldText === "string" || typeof args.newText === "string")
      ? [{ oldText: args.oldText, newText: args.newText }]
      : []
  const pairs = rawEdits
    .map((item) => asRecord(item))
    .filter((item) => typeof item.oldText === "string" && typeof item.newText === "string")
    .map((item) => ({ oldText: item.oldText as string, newText: item.newText as string }))
  if (pairs.length === 0) return undefined

  const lines: EditDiffLine[] = []
  let additions = 0
  let deletions = 0
  for (let idx = 0; idx < pairs.length; idx += 1) {
    if (pairs.length > 1) {
      lines.push({ type: "hunk", text: `第 ${idx + 1} / ${pairs.length} 处修改` })
    }
    const blockLines = diffLinesPair(pairs[idx]!.oldText, pairs[idx]!.newText)
    for (const line of blockLines) {
      if (line.type === "add") additions += 1
      else if (line.type === "del") deletions += 1
      lines.push(line)
    }
  }
  const unifiedText = lines
    .map((line) => (line.type === "hunk" ? `@@ ${line.text} @@` : `${line.type === "add" ? "+" : line.type === "del" ? "-" : " "} ${line.text}`))
    .join("\n")
  return {
    path: path || "file",
    blocks: pairs.length,
    additions,
    deletions,
    lines,
    unifiedText,
  }
}

/** 把一次工具调用格式化成「动词短语 + 客观摘要」，供 Arc ToolCall 渲染；绝不把原始 JSON 首行拼进标题。 */
export function formatToolCallData(call: MergedCall): ToolCallView {
  const args = asRecord(parseJson(call.args) ?? call.args)
  const result = call.result?.text
  const status: ToolViewStatus = call.result?.isError ? "error" : call.result ? "success" : "running"
  const start = call.at ? Date.parse(call.at) : NaN
  const end = call.result?.at ? Date.parse(call.result.at) : NaN
  const durationMs = call.result?.durationMs ?? (Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : undefined)
  const path = textField(args.path)
  const name = baseName(path)
  const input = inputOf(args)
  const output = result && result.trim() ? result : undefined
  const common = { id: call.id, name: call.name, status, input, output, ...(durationMs !== undefined ? { durationMs } : {}) }

  switch (call.name) {
    case "read":
      return {
        ...common,
        glyph: "read",
        title: path ? `读取 ${path}` : "读取文件",
        titles: { running: `正在读取 ${name || "文件"}` },
        summary: output ? `${lineCount(output)} 行` : "",
      }
    case "grep": {
      const pattern = textField(args.pattern)
      return {
        ...common,
        glyph: "grep",
        title: pattern ? `检索 ${pattern}${path ? ` 于 ${path}` : ""}` : "检索内容",
        titles: { running: pattern ? `正在检索 ${pattern}` : "正在检索" },
        summary: output ? `${lineCount(output)} 处` : "",
      }
    }
    case "find":
    case "ls":
      return {
        ...common,
        glyph: "folder",
        title: path ? `列出 ${path}` : "列出目录",
        titles: { running: path ? `正在列出 ${path}` : "正在列出目录" },
        summary: output ? `${lineCount(output)} 项` : "",
      }
    case "dispatch": {
      const id = textField(args.id)
      const role = textField(args.role)
      return {
        ...common,
        glyph: "dispatch",
        title: id ? `派发 ${id}${role ? ` → ${role}` : ""}` : "派发任务",
        titles: { running: "正在派发任务" },
        summary: status === "success" ? "已派发" : "",
      }
    }
    case "set_task": {
      const id = textField(args.id)
      const fields = Object.keys(args).filter((key) => key !== "id")
      return {
        ...common,
        glyph: "set_task",
        title: id ? `更新 ${id}${fields.length ? `（${fields.join("、")}）` : ""}` : "更新任务",
        titles: { running: id ? `正在更新 ${id}` : "正在更新任务" },
        summary: status === "success" ? "已更新" : "",
      }
    }
    case "ask": {
      const question = textField(args.question)
      const parsed = asRecord(parseJson(result))
      const answered = parsed.answered === true
      const answer = answered ? parsed.answer : undefined
      const answerText = typeof answer === "string" ? answer : answer === undefined ? undefined : JSON.stringify(answer)
      return {
        ...common,
        glyph: "ask",
        title: question ? `向你提问 ${oneLine(question)}` : "向你提问",
        titles: { running: "正在等待你回答" },
        summary: answered ? "已回答" : status === "running" ? "等待中" : status === "error" ? "失败" : "未回答",
        ...(answerText ? { askAnswer: answerText } : {}),
      }
    }
    case "notify": {
      const title = textField(args.title)
      return {
        ...common,
        glyph: "notify",
        title: title ? `发送通知 ${oneLine(title, 40)}` : "发送通知",
        titles: { running: "正在发送通知" },
        summary: status === "success" ? "已送达" : "",
      }
    }
    case "status":
      return { ...common, glyph: "status", title: "检查系统状态", titles: { running: "正在检查状态" }, summary: status === "success" ? "正常" : "" }
    case "write":
      return {
        ...common,
        glyph: "write",
        title: path ? `写入 ${path}` : "写入文件",
        titles: { running: path ? `正在写入 ${name}` : "正在写入文件" },
        summary: status === "success" ? "已写入" : "",
      }
    case "edit": {
      const editDiff = buildEditDiff(args, path)
      const stat = editDiff
        ? `${editDiff.blocks > 1 ? `${editDiff.blocks} 处 · ` : ""}+${editDiff.additions} −${editDiff.deletions}`
        : "已编辑"
      return {
        ...common,
        glyph: "write",
        title: path ? `编辑 ${path}` : "编辑文件",
        titles: { running: path ? `正在编辑 ${name}` : "正在编辑文件" },
        summary: status === "success" ? stat : "",
        ...(editDiff ? { editDiff } : {}),
      }
    }
    case "bash": {
      const command = textField(args.command)
      return {
        ...common,
        glyph: "bash",
        title: command ? `运行 ${oneLine(command, 50)}` : "运行命令",
        titles: { running: "正在运行命令" },
        summary: status === "success" ? "已执行" : "",
      }
    }
    default: {
      const detail = argsSummary(args, call.name)
      return { ...common, glyph: "tool", title: detail ? `${call.name} ${detail}` : call.name, summary: status === "success" ? "已完成" : "" }
    }
  }
}

/** 一轮的层次：过程（思考 / 工具 / 中间正文）与最后的结论正文分开。 */
export interface TurnPhases {
  work: AssistantStep[]
  finalText: string
}

/** 最后一条带正文的 assistant 步骤是结论；它之前的思考、工具与中间说明都进工作日志。 */
export function splitTurnPhases(steps: readonly AssistantStep[], opts?: { live?: boolean }): TurnPhases {
  let finalIndex = -1
  if (opts?.live) {
    // 实时流里只有「最后一步且尚未触发工具调用」的正文才放在工作日志外流式展示；
    // 已发起工具调用的步骤文字或前面步骤的说明直接留在工作日志轨内，与结束后完全同构。
    const last = steps.at(-1)
    if (last && last.calls.length === 0 && last.item.text.trim()) finalIndex = steps.length - 1
  } else {
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      if (steps[i]?.item.text.trim()) { finalIndex = i; break }
    }
  }
  if (finalIndex < 0) return { work: [...steps], finalText: "" }
  const finalText = steps[finalIndex]!.item.text
  const work = steps.slice(0, finalIndex + 1).map((step, index) =>
    index === finalIndex ? { ...step, item: { ...step.item, text: "" } } : step,
  )
  const last = work.at(-1)
  if (last && !last.item.thinking?.trim() && last.calls.length === 0) work.pop()
  return { work, finalText }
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
      return { ...call, ...(item.at ? { at: item.at } : {}), result: results.get(call.id) }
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

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ""
  const sec = ms / 1000
  if (ms < 100) return `${Math.max(1, Math.round(ms))}ms`
  if (sec < 1) return `${sec.toFixed(1)}s`
  if (sec < 10) return Number.isInteger(sec) ? `${sec}s` : `${sec.toFixed(1)}s`
  if (sec < 60) return `${Math.round(sec)}s`
  const m = Math.floor(sec / 60)
  const s = Math.round(sec % 60)
  return s > 0 ? `${m}m ${s}s` : `${m}m`
}

/* ---------- 内核唤醒解析 ---------- */

export type WakeupTone = "info" | "success" | "warning" | "danger" | "neutral"

export interface WakeupInfo {
  date: string
  time: string
  tag: string
  body: string
  summary: string
  tone: WakeupTone
}

// 内核唤醒消息由 clock.stamp() 生成：`YYYY-MM-DDTHH:mm:ss（Sun）\n\n[标签] ...`（人发的消息不带此头）。
const WAKEUP_HEADER_RE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2})?(?:（[^）]*）|\([^)]*\))?\s*\n+([\s\S]*)$/
const WAKEUP_TAG_RE = /^\[([^\]\n]{1,20})\]\s*/

function toneOfTag(tag: string): WakeupTone {
  if (/完成|通过|结束/.test(tag)) return "success"
  if (/失败|错误|异常|超时|中断/.test(tag)) return "danger"
  if (/恢复|解除|巡检|等待|提醒/.test(tag)) return "warning"
  if (/晨报|日报|回答|复盘/.test(tag)) return "info"
  return "neutral"
}

export function parseWakeup(text: string): WakeupInfo | null {
  const match = WAKEUP_HEADER_RE.exec(text.trimStart())
  if (!match) return null
  const [, date, time, rest] = match
  const trimmed = rest.trim()
  const tagMatch = WAKEUP_TAG_RE.exec(trimmed)
  const tag = tagMatch ? tagMatch[1].trim() : "系统"
  const body = (tagMatch ? trimmed.slice(tagMatch[0].length) : trimmed).trim()
  // 摘要只从正文取：正文为空就留空，绝不再把 `[标签]` 本身塞回去（否则目录会出现 `[闲时整理] [闲时整理]`）。
  const firstLine = body.split("\n").map((line) => line.trim()).find(Boolean) ?? ""
  const summary = firstLine.length > 110 ? `${firstLine.slice(0, 108)}…` : firstLine
  return { date, time, tag, body, summary, tone: toneOfTag(tag) }
}

/* ---------- 轮次归组、统计与历史窗口切片 ---------- */

export interface TurnUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** 触发源四象限：人、定时日程、闲时日程、其余内核回调（[完成]/[回答]/[解除]…）。 */
export type TurnCategory = "human" | "scheduled" | "idle" | "event"

/** 紧凑动作徽标：按工具名计数，纯客观、零语义猜测。 */
export interface TurnAction {
  tool: string
  count: number
}

/** 有写动作的自定义与文件工具：调了就算实质动作，没调就是静默空跑。 */
const ACTION_TOOLS = new Set(["dispatch", "set_task", "ask", "notify", "write", "edit"])

export interface TranscriptTurn {
  id: string
  index: number
  kind: "wakeup" | "human" | "system"
  /** 触发源分类：后台轮次折叠成单行，human 完整展开。 */
  category: TurnCategory
  /** 后台轮次的触发标签（`[晨报]` 里的 "晨报"）；human 轮没有。 */
  tag?: string
  /** 纯读取巡检 / 空跑：本轮没有调用任何有写动作的工具。 */
  quiet: boolean
  /** 实质动作徽标（quiet 为 false 时非空）。 */
  actions: TurnAction[]
  wakeup?: WakeupInfo
  user?: TranscriptItem
  steps: AssistantStep[]
  date?: string
  time?: string
  durationMs: number
  usage?: TurnUsage
  outcome?: "stop" | "error" | "aborted"
  /** 目录与搜索用的简短标题。 */
  outline: string
  /** 单行摘要（去标签去重后的正文；后台折叠行的主文案）。 */
  summary: string
  searchText: string
}

export type ReceiptKind = "dispatch" | "set_task" | "ask" | "notify" | "write" | "edit" | "none"

export interface TurnReceipt {
  kind: ReceiptKind
  label: string
  count: number
  /** 客观的对象摘要（任务 ID、通知标题等）；没有就省略。 */
  detail?: string
}

const RECEIPT_LABEL: Record<Exclude<ReceiptKind, "none">, string> = {
  dispatch: "已派发",
  set_task: "已更新",
  ask: "已提问",
  notify: "已通知",
  write: "已写入",
  edit: "已编辑",
}

function receiptDetail(tool: string, call: MergedCall): string | undefined {
  const args = asRecord(parseJson(call.args) ?? call.args)
  if (tool === "dispatch") {
    const id = textField(args.id)
    const role = textField(args.role)
    return id ? `${id}${role ? ` → ${role}` : ""}` : undefined
  }
  if (tool === "set_task") return textField(args.id) || undefined
  if (tool === "notify") return oneLine(textField(args.title) || textField(args.text), 32) || undefined
  if (tool === "ask") return oneLine(textField(args.question), 32) || undefined
  if (tool === "write" || tool === "edit") return textField(args.path) || undefined
  return undefined
}

/** 结果回执：只按工具名计数，加上参数里的客观对象；没有写动作时说「无写入」。 */
export function extractTurnReceipts(turn: Pick<TranscriptTurn, "actions" | "steps" | "quiet">): TurnReceipt[] {
  const receipts: TurnReceipt[] = []
  for (const action of turn.actions) {
    const tool = action.tool as Exclude<ReceiptKind, "none">
    const label = RECEIPT_LABEL[tool]
    if (!label) continue
    let detail: string | undefined
    for (const step of turn.steps) {
      const call = step.calls.find((item) => item.name === action.tool)
      if (call) { detail = receiptDetail(action.tool, call); break }
    }
    receipts.push({ kind: tool, label, count: action.count, ...(detail ? { detail } : {}) })
  }
  if (!receipts.length && turn.steps.length > 0) receipts.push({ kind: "none", label: "无写入", count: 1 })
  return receipts
}

/**
 * 触发源分类：确定性匹配，零业务硬编码。
 * 带时间戳头的唤醒，其 `[tag]` 对上 schedules 里有 cron/every 的项 → 定时；
 * 对上含 idle 的项（或标签本身是闲时语义）→ 闲时；其余时间戳回调 → 事件。
 */
export function classifyTurn(wakeup: WakeupInfo | undefined, schedules: readonly ScheduleInfo[] | undefined): TurnCategory {
  if (!wakeup) return "human"
  const wakeRef = `[${wakeup.tag}]`
  const def = schedules?.find((s) => s.def.wake === wakeRef)?.def
  if (def) {
    if (def.idle) return "idle"
    if (def.cron || def.every) return "scheduled"
    return "event"
  }
  // schedules 还没加载或没配 wake 字段：只做标签语义兜底，其余时间戳头一律当内核回调。
  return wakeup.tag.includes("闲时") ? "idle" : "event"
}

/** 本轮实质动作的紧凑计数（只数有写动作的工具，纯读取不算）。 */
function actionsOf(steps: AssistantStep[]): TurnAction[] {
  const counts = new Map<string, number>()
  for (const step of steps) {
    for (const call of step.calls) {
      if (ACTION_TOOLS.has(call.name)) counts.set(call.name, (counts.get(call.name) ?? 0) + 1)
    }
  }
  return [...counts].map(([tool, count]) => ({ tool, count })).sort((a, b) => (a.tool < b.tool ? -1 : 1))
}

/** 首行文本：剥离 Markdown 标记，供单行摘要。 */
function flatLine(text: string | undefined): string {
  const line = (text ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? ""
  return line
    .replace(/^#{1,6}\s+/, "")
    .replace(/[*`_]+/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .trim()
}

const cut = (line: string, max: number) => (line.length > max ? `${line.slice(0, max - 1)}…` : line)

/**
 * 单行摘要的去重优先级（根治 `[闲时整理] [闲时整理]`）：
 * 1) 唤醒正文（已剥标签）非空 → 取首行；2) 助手最后的非空回复首行；3) 纯客观的工具计数文案。
 */
export function turnSummary(turn: Pick<TranscriptTurn, "wakeup" | "steps" | "actions" | "category">): string {
  const fromBody = flatLine(turn.wakeup?.body)
  if (fromBody) return cut(fromBody, 72)
  const fromReply = flatLine([...turn.steps].reverse().map((s) => s.item.text).find((t) => t?.trim()))
  if (fromReply) return cut(fromReply, 72)
  const readonlyCalls = turn.steps.reduce((n, s) => n + s.calls.length, 0) - turn.actions.reduce((n, a) => n + a.count, 0)
  if (readonlyCalls > 0) return `调 ${readonlyCalls} 次只读工具 · 无写入变更`
  return turn.actions.length ? "有实质动作" : "静默运行，无写入变更"
}

function dateFromAt(at?: string): string | undefined {
  if (!at) return undefined
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(at)
  return m?.[1]
}

function timeFromAt(at?: string): string | undefined {
  if (!at) return undefined
  const m = /^\d{4}-\d{2}-\d{2}[T ](\d{2}:\d{2})/.exec(at)
  return m?.[1]
}

function summarizeSteps(steps: AssistantStep[]) {
  let durationMs = 0
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  let hasUsage = false
  for (const step of steps) {
    if (step.item.durationMs && step.item.durationMs > 0) durationMs += step.item.durationMs
    if (step.item.usage) {
      hasUsage = true
      input += step.item.usage.input
      output += step.item.usage.output
      cacheRead += step.item.usage.cacheRead
      cacheWrite += step.item.usage.cacheWrite
    }
  }
  const outcome = steps.at(-1)?.item.outcome
  return {
    durationMs,
    usage: hasUsage ? { input, output, cacheRead, cacheWrite } : undefined,
    outcome,
  }
}

function makeSearchText(user: TranscriptItem | undefined, steps: AssistantStep[]): string {
  const parts: string[] = []
  if (user?.text) parts.push(user.text)
  for (const step of steps) {
    if (step.item.text) parts.push(step.item.text)
    for (const call of step.calls) {
      parts.push(call.name, toolLabel(call.name))
      if (call.args) parts.push(call.args)
    }
  }
  return parts.join(" ").toLowerCase()
}

function outlineOf(kind: TranscriptTurn["kind"], tag: string | undefined, user: TranscriptItem | undefined, summary: string): string {
  if (kind === "wakeup" && tag) return `[${tag}] ${summary}`
  if (kind === "system") return summary
  const raw = user?.text ?? ""
  const line = raw.split("\n").map((l) => l.trim()).find(Boolean) ?? ""
  const short = line.length > 42 ? `${line.slice(0, 40)}…` : line
  return `你：${short}`
}

/** 把平铺转录归成按轮次组织的序列；保留每一步的思考、工具和正文真实先后顺序。 */
export function groupTurns(items: TranscriptItem[], opts?: { detectWakeup?: boolean; schedules?: readonly ScheduleInfo[] }): TranscriptTurn[] {
  const detectWakeup = opts?.detectWakeup ?? true
  const schedules = opts?.schedules
  const { groups } = mergeTranscript(items)
  const turns: TranscriptTurn[] = []

  let i = 0
  while (i < groups.length) {
    const current = groups[i]
    if (current.kind === "user") {
      const next = groups[i + 1]
      const steps = next?.kind === "assistant" ? next.steps : []
      i += next?.kind === "assistant" ? 2 : 1
      const wakeup = detectWakeup ? parseWakeup(current.item.text) ?? undefined : undefined
      const kind: TranscriptTurn["kind"] = wakeup ? "wakeup" : "human"
      const tag = wakeup?.tag
      const category = classifyTurn(wakeup, schedules)
      const actions = actionsOf(steps)
      const summary = turnSummary({ wakeup, steps, actions, category })
      const date = wakeup?.date ?? dateFromAt(current.item.at) ?? dateFromAt(steps[0]?.item.at)
      const time = wakeup?.time ?? timeFromAt(current.item.at) ?? timeFromAt(steps.at(-1)?.item.at)
      const stats = summarizeSteps(steps)
      turns.push({
        id: `turn-${current.index}`,
        index: current.index,
        kind,
        category,
        ...(tag ? { tag } : {}),
        quiet: actions.length === 0,
        actions,
        wakeup,
        user: current.item,
        steps,
        date,
        time,
        ...stats,
        outline: outlineOf(kind, tag, current.item, summary),
        summary,
        searchText: makeSearchText(current.item, steps),
      })
    } else {
      const steps = current.steps
      i += 1
      const actions = actionsOf(steps)
      const summary = turnSummary({ wakeup: undefined, steps, actions, category: "human" })
      const date = dateFromAt(steps[0]?.item.at)
      const time = timeFromAt(steps.at(-1)?.item.at)
      const stats = summarizeSteps(steps)
      turns.push({
        id: `turn-${current.index}`,
        index: current.index,
        kind: "system",
        category: "human",
        quiet: actions.length === 0,
        actions,
        steps,
        date,
        time,
        ...stats,
        outline: outlineOf("system", undefined, undefined, summary),
        summary,
        searchText: makeSearchText(undefined, steps),
      })
    }
  }
  return turns
}

export function sumTurnsUsage(turns: readonly TranscriptTurn[]): TurnUsage {
  const total: TurnUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  for (const turn of turns) {
    if (!turn.usage) continue
    total.input += turn.usage.input
    total.output += turn.usage.output
    total.cacheRead += turn.usage.cacheRead
    total.cacheWrite += turn.usage.cacheWrite
  }
  return total
}

/* ---------- 连续后台静默聚合 ---------- */

/** 静默空跑的连续同类合并成一条；有实质动作的后台轮次绝不并入。 */
export interface TurnCluster {
  kind: "cluster"
  id: string
  category: "idle" | "scheduled"
  tag: string
  turns: TranscriptTurn[]
  date?: string
  /** 末次运行时间（列表展示用）。 */
  time?: string
  /** 首次运行时间（时间范围用）。 */
  startTime?: string
  durationMs: number
  outline: string
  summary: string
  searchText: string
}

export type TimelineEntry = TranscriptTurn | TurnCluster

export function isCluster(entry: TimelineEntry | undefined): entry is TurnCluster {
  return entry?.kind === "cluster"
}

/**
 * 相邻、同标签、同类别且都是静默空跑（quiet）的后台轮次合并为一条 cluster；
 * 任何一次带了实质动作（quiet === false）都保持独立。
 */
export function coalesceTurns(turns: readonly TranscriptTurn[]): TimelineEntry[] {
  const entries: TimelineEntry[] = []
  for (const turn of turns) {
    const last = entries.at(-1)
    const mergeable = turn.quiet && (turn.category === "idle" || turn.category === "scheduled") && turn.tag !== undefined
    if (mergeable && isCluster(last) && last.category === turn.category && last.tag === turn.tag) {
      last.turns.push(turn)
      last.time = turn.time ?? last.time
      last.durationMs += turn.durationMs
      last.searchText = `${last.searchText} ${turn.searchText}`
      continue
    }
    if (mergeable) {
      entries.push({
        kind: "cluster",
        id: `${turn.id}-cluster`,
        category: turn.category === "idle" ? "idle" : "scheduled",
        tag: turn.tag ?? "",
        turns: [turn],
        date: turn.date,
        time: turn.time,
        startTime: turn.time,
        durationMs: turn.durationMs,
        outline: `[${turn.tag}] ${turn.summary}`,
        summary: turn.summary,
        searchText: turn.searchText,
      })
      continue
    }
    entries.push(turn)
  }
  // 合并完成后补上跨轮的范围文案。
  for (const entry of entries) {
    if (!isCluster(entry) || entry.turns.length < 2) continue
    const range = entry.startTime && entry.time && entry.startTime !== entry.time ? `${entry.startTime}–${entry.time}` : entry.time ?? ""
    const notes = entry.turns.map((t) => (t.time ? `${t.time}${t.durationMs > 0 ? `（${formatDurationMs(t.durationMs)}）` : ""} ${t.summary}`.trim() : t.summary))
    entry.summary = `${range ? `${range} ` : ""}共 ${entry.turns.length} 次静默运行，无写入变更`
    entry.outline = `[${entry.tag}] ${entry.summary}`
    entry.searchText = `${entry.searchText} ${notes.join(" ")}`
  }
  return entries
}

/** cluster 子运行的摘要行（展开后按时间列出每次子运行）。 */
export function clusterRunLabel(turn: TranscriptTurn): string {
  const time = turn.time ?? ""
  const duration = turn.durationMs > 0 ? formatDurationMs(turn.durationMs) : ""
  return [time, duration].filter(Boolean).join(" · ")
}

function dayText(date: string): string {
  const parts = date.split("-").map(Number)
  const day = new Date(`${date}T00:00:00`)
  const week = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][day.getDay()] ?? ""
  if (parts.length === 3 && parts.every(Number.isFinite)) return `${parts[1]}月${parts[2]}日 ${week}`.trim()
  return date
}

export function formatDayLabel(date: string | undefined, today?: string): string {
  if (!date) return "更早"
  if (today && date === today) return `今天 · ${dayText(date)}`
  if (today) {
    const tMs = Date.parse(`${today}T00:00:00Z`)
    const dMs = Date.parse(`${date}T00:00:00Z`)
    if (Number.isFinite(tMs) && Number.isFinite(dMs)) {
      const diff = Math.round((tMs - dMs) / 86_400_000)
      if (diff === 1) return `昨天 · ${dayText(date)}`
      if (diff === 2) return `前天 · ${dayText(date)}`
    }
  }
  return dayText(date)
}

export function formatShortDayLabel(date: string, today?: string): string {
  if (today && date === today) return "今天"
  if (today) {
    const tMs = Date.parse(`${today}T00:00:00Z`)
    const dMs = Date.parse(`${date}T00:00:00Z`)
    if (Number.isFinite(tMs) && Number.isFinite(dMs)) {
      const diff = Math.round((tMs - dMs) / 86_400_000)
      if (diff === 1) return "昨天"
      if (diff === 2) return "前天"
    }
  }
  return date.slice(5)
}

export interface DayBucket {
  date: string
  label: string
  shortLabel: string
  count: number
  firstTurnId: string
  turns: TranscriptTurn[]
}

export type TurnFilter = "focus" | "all" | "scheduled" | "idle"

export interface WindowSliceOptions {
  today?: string
  /** 聚焦对话（默认）：全部轮次都进窗口，折叠形态由渲染层决定；定时 / 闲时只显对应分类。 */
  filter: TurnFilter
  query: string
  extraLoaded: number
  /** 当用户在目录选了某一天时，窗口至少展开到该日首条。 */
  selectedDay?: string | null
  /** 今日满多少轮就只看今日；不足时自动补齐到 fallbackCount 轮。 */
  minTodayTurns?: number
  fallbackCount?: number
}

export interface WindowSliceResult {
  visibleTurns: TranscriptTurn[]
  hiddenCount: number
  hiddenDaysCount: number
  totalFiltered: number
  /** 按日期从新到旧排列的目录桶（基于当前 filter 后的全部轮次）。 */
  dayBuckets: DayBucket[]
  searching: boolean
}

/**
 * 长会话默认只渲染“今日（不足则补近 8 轮）”，向上增量展开或按日期目录跳转，
 * 输入关键词时直接跨全量历史检索，避免首屏挂载过多 DOM。
 */
export function sliceTurnsWindow(turns: readonly TranscriptTurn[], opts: WindowSliceOptions): WindowSliceResult {
  const minToday = opts.minTodayTurns ?? 6
  const fallback = opts.fallbackCount ?? 8
  const q = opts.query.trim().toLowerCase()
  const searching = q.length > 0

  const byKind = opts.filter === "all" || opts.filter === "focus" ? [...turns] : turns.filter((t) => t.category === opts.filter)

  // 目录桶按 filter 后的全部轮次生成，方便在右侧随时跳到任何一天。
  const bucketMap = new Map<string, TranscriptTurn[]>()
  for (const turn of byKind) {
    const key = turn.date ?? "更早"
    const list = bucketMap.get(key)
    if (list) list.push(turn)
    else bucketMap.set(key, [turn])
  }
  // 严格日期降序；没有时间的旧记录（"更早"）恒置末位，不按插入顺序混进具体日期中间。
  const dayBuckets: DayBucket[] = [...bucketMap.entries()]
    .sort(([a], [b]) => {
      if (a === b) return 0
      if (a === "更早") return 1
      if (b === "更早") return -1
      return a < b ? 1 : -1
    })
    .map(([date, list]) => ({
      date,
      label: formatDayLabel(date === "更早" ? undefined : date, opts.today),
      shortLabel: date === "更早" ? "更早" : formatShortDayLabel(date, opts.today),
      count: list.length,
      firstTurnId: list[0].id,
      turns: list,
    }))

  if (searching) {
    const matched = byKind.filter((t) => t.searchText.includes(q))
    return {
      visibleTurns: matched,
      hiddenCount: 0,
      hiddenDaysCount: 0,
      totalFiltered: matched.length,
      dayBuckets,
      searching: true,
    }
  }

  let defaultStart = Math.max(0, byKind.length - fallback)
  if (opts.today) {
    const todayIndex = byKind.findIndex((t) => t.date === opts.today)
    if (todayIndex >= 0 && byKind.length - todayIndex >= minToday) {
      defaultStart = todayIndex
    }
  }

  let start = Math.max(0, defaultStart - Math.max(0, opts.extraLoaded))
  if (opts.selectedDay) {
    const dayIdx = byKind.findIndex((t) => (t.date ?? "更早") === opts.selectedDay)
    if (dayIdx >= 0 && dayIdx < start) start = dayIdx
  }

  const hidden = byKind.slice(0, start)
  const hiddenDays = new Set(hidden.map((t) => t.date ?? "更早"))
  return {
    visibleTurns: byKind.slice(start),
    hiddenCount: hidden.length,
    hiddenDaysCount: hiddenDays.size,
    totalFiltered: byKind.length,
    dayBuckets,
    searching: false,
  }
}
