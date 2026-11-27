import { memo, useMemo } from "react"
import {
  BellIcon,
  BookOpenIcon,
  CircleHelpIcon,
  CircleXIcon,
  CheckCircle2Icon,
  FilePenIcon,
  FolderSearchIcon,
  GitBranchIcon,
  NotebookPenIcon,
  ReplyIcon,
  RotateCcwIcon,
  ScaleIcon,
  SearchIcon,
  ShieldCheckIcon,
  SparklesIcon,
  SquareCheckIcon,
  SunriseIcon,
  TerminalIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react"
import type { TranscriptItem } from "@server/web/contract.ts"
import { CodeBlock, CodeBlockContent } from "@/components/ui/code-block"
import { Bubble, BubbleContent } from "@/components/ui/bubble"
import { Marker, MarkerContent, MarkerIcon } from "@/components/ui/marker"
import { Message, MessageContent } from "@/components/ui/message"
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/components/ui/trace"
import { StatusIcon } from "@/components/chat/StatusIcon"
import { MessageActions } from "@/components/chat/MessageActions"
import { Markdown } from "./Markdown.tsx"

/** 工具图标按名字挑，认不出的用扳手。 */
export function toolIcon(name: string): LucideIcon {
  return (
    {
      read: BookOpenIcon,
      grep: SearchIcon,
      find: FolderSearchIcon,
      write: FilePenIcon,
      edit: FilePenIcon,
      bash: TerminalIcon,
      set_task: SquareCheckIcon,
      dispatch: GitBranchIcon,
      ask: CircleHelpIcon,
      notify: BellIcon,
      status: SquareCheckIcon,
    } as Record<string, LucideIcon>
  )[name] ?? WrenchIcon
}

/** 工具参数的一行摘要：认得出的字段（question/text/command/path…）比原始 JSON 好读。 */
export function argsSummary(args: unknown): string {
  if (!args || typeof args !== "object") return ""
  const a = args as Record<string, unknown>
  for (const key of ["question", "text", "command", "path", "id", "instructions"]) {
    const v = a[key]
    if (typeof v === "string" && v.trim()) return v.length > 60 ? `${v.slice(0, 60)}…` : v
  }
  return ""
}

/** 参数尽量排成好看的 JSON；不是合法 JSON 就原样给出。 */
export function prettyArgs(args: string): string {
  if (!args || args === "{}") return ""
  try {
    return JSON.stringify(JSON.parse(args), null, 2)
  } catch {
    return args
  }
}

/** 内核唤醒消息的时间戳头：`2026-11-25T08:45:02（Mon）`。 */
const WAKE_HEAD = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}):\d{2}（\w{3}）\s*\n+/

/** 唤醒消息：定时器与内核发的，带时间戳头的 user 行。 */
export function wakeOf(item: TranscriptItem): { tag: string; body: string; at?: string } | undefined {
  if (item.role !== "user") return undefined
  const head = item.text.match(WAKE_HEAD)
  if (!head) return undefined
  const body = item.text.slice(head[0].length)
  const tag = body.match(/^\[(.+?)\]/)?.[1] ?? "唤醒"
  return { tag, body: body.replace(/^\[(.+?)\]\s*/, ""), at: `${head[1].slice(5)} ${head[2]}` }
}

/** 唤醒标签的图标。 */
const WAKE_ICON: Record<string, LucideIcon> = {
  晨报: SunriseIcon,
  巡检: ShieldCheckIcon,
  日报: NotebookPenIcon,
  对账: ScaleIcon,
  闲时整理: SparklesIcon,
  完成: CheckCircle2Icon,
  失败: CircleXIcon,
  回答: ReplyIcon,
  恢复: RotateCcwIcon,
}

/** 把扁平的转录项归并：toolResult 按 toolCallId 挂回它的调用行（官方范式：调用与结果同行）。 */
export function mergeTranscript(items: TranscriptItem[]): {
  rows: { item: TranscriptItem; calls: MergedCall[] }[]
  orphans: TranscriptItem[]
} {
  const results = new Map<string, { text: string; isError?: boolean }>()
  for (const item of items) {
    if (item.role === "toolResult" && item.toolCallId) results.set(item.toolCallId, { text: item.text, isError: item.isError })
  }
  const consumed = new Set<string>()
  const rows: { item: TranscriptItem; calls: MergedCall[] }[] = []
  const orphans: TranscriptItem[] = []
  for (const item of items) {
    if (item.role === "assistant") {
      const calls: MergedCall[] = (item.calls ?? []).map((c) => {
        const result = results.get(c.id)
        if (result) consumed.add(c.id)
        return { id: c.id, name: c.name, args: c.args, result }
      })
      rows.push({ item, calls })
    } else if (item.role === "toolResult") {
      if (item.toolCallId && consumed.has(item.toolCallId)) continue
      orphans.push(item)
    } else {
      rows.push({ item, calls: [] })
    }
  }
  // 没被调用行认领的结果（如历史会话里调用信息缺失）排在最后，保持不丢内容。
  return { rows, orphans }
}

/** 一段会话转录。Router 对话与 Worker 会话共用。 */
export function Transcript({ items }: { items: TranscriptItem[] }) {
  // 合并结果按 items 缓存：items 没变时每行的 item / calls 引用就不变，下面 TranscriptRow 的 memo 才拦得住重渲染。
  const { rows, orphans } = useMemo(() => mergeTranscript(items), [items])
  if (items.length === 0) return <p className="py-8 text-center text-sm text-muted-foreground">还没有对话。</p>
  return (
    <div className="flex min-w-0 flex-col gap-6">
      {rows.map(({ item, calls }, i) => (
        <TranscriptRow key={i} item={item} calls={calls} />
      ))}
      {orphans.length > 0 && <OrphanResults items={orphans} />}
    </div>
  )
}

/**
 * 转录里的一行。chat 页逐行包进 MessageScrollerItem 时直接用它；
 * 该行的工具调用结果已按 toolCallId 合并进 calls。
 * 消息结构对齐官方 chatbot 模板：没有头像，助手正文直接铺在 MessageContent 里。
 *
 * memo 是流式渲染的关键一环：对话页每来一帧增量都会重渲染，历史行不该跟着重新解析一遍 Markdown。
 */
export const TranscriptRow = memo(function TranscriptRow({ item, calls }: { item: TranscriptItem; calls: MergedCall[] }) {
  if (item.role === "user") {
    const wake = wakeOf(item)
    if (wake) return <WakeMarker wake={wake} />
    return (
      <Message align="end">
        <MessageContent>
          <Bubble variant="muted" align="end">
            <BubbleContent className="whitespace-pre-wrap">{item.text}</BubbleContent>
          </Bubble>
        </MessageContent>
      </Message>
    )
  }
  if (item.role === "assistant") {
    const hasText = !!item.text
    const hasThinking = !!item.thinking
    return (
      <Message align="start">
        <MessageContent>
          {(hasThinking || calls.length > 0) && (
            <Trace>
              {hasThinking && <ThinkingRow text={item.thinking!} />}
              {calls.map((c) => (
                <CallRow key={c.id} call={c} />
              ))}
            </Trace>
          )}
          {hasText && <Markdown text={item.text} />}
          {hasText && <MessageActions text={item.text} />}
        </MessageContent>
      </Message>
    )
  }
  // 单独到达的 toolResult（未合并）——理论上 mergeCalls 已处理，兜底不渲染。
  return null
})

/** 系统唤醒：官方 Marker 范式（系统便签，不是人说的话）。 */
function WakeMarker({ wake }: { wake: { tag: string; body: string; at?: string } }) {
  const Icon = WAKE_ICON[wake.tag] ?? SparklesIcon
  return (
    <Marker role="note" title={wake.body}>
      <MarkerIcon>
        <Icon />
      </MarkerIcon>
      <MarkerContent>
        <span className="font-medium text-foreground/80">{wake.tag}</span>
        {wake.at && <span className="mx-1.5 font-mono text-xs text-muted-foreground/70">{wake.at}</span>}
        {wake.body}
      </MarkerContent>
    </Marker>
  )
}

/** 官方 Reasoning 范式：思考中转圈，思考完对勾收进一行，点开看原文。 */
export function ThinkingRow({ text, running = false }: { text: string; running?: boolean }) {
  return (
    <TraceCollapsible defaultOpen={false}>
      <TraceCollapsibleTrigger>
        <TraceLine status={running ? "running" : undefined}>
          <TraceIcon>
            <StatusIcon status={running ? "running" : undefined} />
          </TraceIcon>
          <TraceTitle>{running ? "思考中" : "思考"}</TraceTitle>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="whitespace-pre-wrap">{text}</TraceCollapsibleContent>
    </TraceCollapsible>
  )
}

/** 官方 Tool 范式：跑完的调用收进一行，失败自动展开；参数与结果都在里面。 */
function CallRow({ call }: { call: MergedCall }) {
  const failed = call.result?.isError === true
  const Icon = toolIcon(call.name)
  const args = prettyArgs(call.args)
  const summary = argsSummary(safeParse(call.args))
  // 结果还没到的历史行（如中断的轮次）：如实记一行，不当失败处理。
  if (!call.result) {
    return (
      <TraceLine>
        <TraceIcon>
          <Icon />
        </TraceIcon>
        <TraceTitle>调用了 {call.name}()</TraceTitle>
        <TraceDescription>没有结果</TraceDescription>
      </TraceLine>
    )
  }
  return (
    <TraceCollapsible defaultOpen={failed}>
      <TraceCollapsibleTrigger>
        <TraceLine status={failed ? "error" : undefined}>
          <TraceIcon>
            <Icon />
          </TraceIcon>
          <TraceTitle>{failed ? `调用 ${call.name}() 失败` : `调用了 ${call.name}()`}</TraceTitle>
          {summary && <TraceDescription className="max-w-56 truncate">{summary}</TraceDescription>}
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="flex flex-col gap-2">
        {args && (
          <CodeBlock size="sm" className="not-typeset">
            <CodeBlockContent wrap className="max-h-40">
              {args}
            </CodeBlockContent>
          </CodeBlock>
        )}
        <CodeBlock size="sm" variant={failed ? "destructive" : undefined} className="not-typeset">
          <CodeBlockContent wrap className="max-h-64">
            {call.result.text}
          </CodeBlockContent>
        </CodeBlock>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  )
}

/** 一次工具调用的完整记录：调用参数 + 匹配到的结果（可能还没到）。 */
interface MergedCall {
  id: string
  name: string
  args: string
  result?: { text: string; isError?: boolean }
}

/** 没被调用行认领的历史结果：如实留在流里。 */
export function OrphanResults({ items }: { items: Parameters<typeof mergeTranscript>[0] }) {
  return (
    <Message align="start">
      <MessageContent>
        <Trace>
          {items.map((o, i) => {
            const Icon = toolIcon(o.toolName ?? "")
            return (
              <TraceCollapsible key={i} defaultOpen={o.isError}>
                <TraceCollapsibleTrigger>
                  <TraceLine status={o.isError ? "error" : undefined}>
                    <TraceIcon>
                      <Icon />
                    </TraceIcon>
                    <TraceTitle>{o.isError ? `调用 ${o.toolName ?? "工具"}() 失败` : `调用了 ${o.toolName ?? "工具"}()`}</TraceTitle>
                  </TraceLine>
                </TraceCollapsibleTrigger>
                <TraceCollapsibleContent className="whitespace-pre-wrap text-xs">{o.text}</TraceCollapsibleContent>
              </TraceCollapsible>
            )
          })}
        </Trace>
      </MessageContent>
    </Message>
  )
}

function safeParse(args: string): unknown {
  try {
    return JSON.parse(args)
  } catch {
    return undefined
  }
}
