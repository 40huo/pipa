import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { Link } from "@tanstack/react-router"
import {
  Activity,
  Bell,
  Bot,
  CheckCircle2,
  ChevronDown,
  FileSearch,
  FileText,
  FolderSearch,
  LoaderCircle,
  MessageCircleQuestion,
  PenLine,
  PencilLine,
  Lightbulb,
  Terminal,
  Wrench,
} from "lucide-react"
import { STATUS_LABEL, type TaskView } from "@server/web/contract.ts"
import { HoverCard } from "@/components/arc/hover-card/hover-card"
import { ReasoningBlock } from "@/components/arc/reasoning-block/reasoning-block"
import { Collapse } from "@/components/arc/blocks/agent-run/run-motion"
import { TextShimmer } from "@/components/arc/text-shimmer/text-shimmer"
import { ToolCall, ToolCallGroup, type ToolCallData } from "@/components/arc/tool-call/tool-call"
import { Markdown, plainText } from "@/components/arc/blocks/ai-chat/chat-markdown"
import { ActionButton, CopyAction, useReduced } from "@/components/arc/blocks/ai-chat/chat-parts"
import type { LiveToolCall } from "@/lib/events.ts"
import {
  clusterRunLabel,
  extractTurnReceipts,
  formatDurationMs,
  formatTokens,
  formatToolCallData,
  splitTurnPhases,
  type AssistantStep,
  type MergedCall,
  type TimelineEntry,
  type ToolCallView,
  type ToolGlyph,
  type TranscriptTurn,
  type TurnReceipt,
} from "@/lib/transcript.ts"
import styles from "./AgentStream.module.css"

const TASK_ID_SPLIT_RE = /(\b[A-Z]-\d{8}-\d+\b)/g
const TASK_ID_EXACT_RE = /^[A-Z]-\d{8}-\d+$/
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"])

/* ---------- 任务芯片：悬停预览任务标题、角色与状态 ---------- */

export function TaskRefChip({ taskId, task }: { taskId: string; task?: TaskView }) {
  const statusLabel = task ? (STATUS_LABEL[task.status] ?? task.status) : undefined
  const trigger = (
    <Link to="/tasks/$id" params={{ id: taskId }} className={styles.taskChip} title={task ? `${task.title}${statusLabel ? `（${statusLabel}）` : ""}` : `打开任务 ${taskId}`}>
      {task && <span className={styles.taskDot} data-status={task.status} aria-hidden="true" />}
      <span>{taskId}</span>
    </Link>
  )
  return (
    <HoverCard side="top" align="start" content={
      <div className={styles.taskPreview}>
        <b>{task?.title ?? taskId}</b>
        <div className={styles.taskPreviewRow}>
          <span>{task?.role ? `角色 ${task.role}` : "未指定角色"}</span>
          <span>{statusLabel ?? "未知状态"}</span>
        </div>
        {task?.priority && <div className={styles.taskPreviewRow}><span>优先级</span><span>{task.priority}</span></div>}
      </div>
    }>
      {trigger}
    </HoverCard>
  )
}

/** 把普通文本中的 T-YYYYMMDD-NN 替换成可点击任务芯片。 */
export function renderTextWithTaskChips(text: string, taskMap: ReadonlyMap<string, TaskView>): ReactNode {
  if (!text.includes("-")) return text
  const parts = text.split(TASK_ID_SPLIT_RE)
  if (parts.length === 1) return text
  return parts.map((part, idx) =>
    TASK_ID_EXACT_RE.test(part)
      ? <TaskRefChip key={`${part}-${idx}`} taskId={part} task={taskMap.get(part)} />
      : part,
  )
}

export function DayDivider({ label }: { label: string }) {
  return <div className={styles.dayRule} role="separator" aria-label={label}>{label}</div>
}

/* ---------- 用户消息：右对齐气泡 + hover 操作 ---------- */

export function PromptBubble({ text, time, label, tone = "human", taskMap, onEdit, pending }: {
  text: string
  time?: string
  label?: string
  tone?: "human" | "dispatch"
  taskMap: ReadonlyMap<string, TaskView>
  onEdit?: (text: string) => void
  pending?: boolean
}) {
  const reduced = useReduced()
  const [copied, setCopied] = useState("")
  return (
    <div className={styles.userRow}>
      <div className={styles.userCol}>
        {label && <span className={styles.userLabel}>{label}</span>}
        <div className={styles.userBubble} data-tone={tone}>{renderTextWithTaskChips(text, taskMap)}</div>
        <div className={styles.userMeta}>
          <span className={styles.userTime}>{pending ? "刚刚" : time ?? ""}</span>
          <CopyAction text={text} label="复制消息" reduced={reduced} onCopied={(ok) => setCopied(ok ? "已复制" : "复制失败")} />
          {onEdit && <ActionButton label="编辑重发" onClick={() => onEdit(text)}><PencilLine size={14} strokeWidth={1.75} /></ActionButton>}
        </div>
        <span className={styles.srOnly} role="status" aria-live="polite">{copied}</span>
      </div>
    </div>
  )
}

/* ---------- 工具行的 Arc 适配 ---------- */

function glyphIcon(glyph: ToolGlyph) {
  switch (glyph) {
    case "read": return FileText
    case "grep": return FileSearch
    case "folder": return FolderSearch
    case "dispatch": return Bot
    case "set_task": return PenLine
    case "ask": return MessageCircleQuestion
    case "notify": return Bell
    case "status": return Activity
    case "write": return PenLine
    case "bash": return Terminal
    default: return Wrench
  }
}

function toToolCallData(view: ToolCallView): ToolCallData {
  const Icon = glyphIcon(view.glyph)
  return {
    id: view.id,
    tool: { name: view.name, mark: <Icon size={14} strokeWidth={1.75} aria-hidden="true" /> },
    title: view.title,
    ...(view.titles ? { titles: view.titles } : {}),
    status: view.status,
    ...(view.input ? { input: view.input } : {}),
    ...(view.output ? { output: { type: "text" as const, text: view.output } } : {}),
    ...(view.summary ? { summary: view.summary } : {}),
    ...(view.durationMs !== undefined ? { durationMs: view.durationMs } : {}),
  }
}

function AskAnswer({ answer }: { answer: string }) {
  return <span className={styles.answerCapsule}><span className={styles.answerWho}>你：</span>{answer}</span>
}

/* ---------- 工作日志轨：思考、工具、中间正文全部收进来 ---------- */

function useLiveElapsed(active: boolean) {
  const start = useRef<number | null>(null)
  const [, force] = useState(0)
  useEffect(() => {
    if (!active) { start.current = null; return }
    start.current ??= Date.now()
    const id = window.setInterval(() => force((n) => n + 1), 1000)
    return () => window.clearInterval(id)
  }, [active])
  return active && start.current ? Date.now() - start.current : 0
}

function useAutoFold(busy: boolean) {
  const [open, setOpen] = useState(busy)
  const touched = useRef(false)
  const wasBusy = useRef(false)
  useEffect(() => {
    if (busy) {
      wasBusy.current = true
      if (!touched.current) setOpen(true)
      return
    }
    if (!wasBusy.current || touched.current) return
    wasBusy.current = false
    const id = window.setTimeout(() => setOpen(false), 450)
    return () => window.clearTimeout(id)
  }, [busy])
  const toggle = () => { touched.current = true; setOpen((value) => !value) }
  return { open, toggle }
}

function workCounts(steps: readonly AssistantStep[]) {
  let thinking = 0
  let tools = 0
  for (const step of steps) {
    if (step.item.thinking?.trim()) thinking += 1
    tools += step.calls.length
  }
  return { thinking, tools }
}

function ToolRun({ calls }: { calls: MergedCall[] }) {
  const nodes: ReactNode[] = []
  let buffer: ToolCallView[] = []
  const flush = () => {
    if (buffer.length >= 2) {
      nodes.push(
        <ToolCallGroup
          key={`group-${buffer[0]!.id}`}
          variant="flush"
          label={`已查阅 ${buffer.length} 项`}
          calls={buffer.map(toToolCallData)}
        />,
      )
    } else {
      for (const view of buffer) nodes.push(<ToolCall key={view.id} variant="flush" {...toToolCallData(view)} />)
    }
    buffer = []
  }
  for (const call of calls) {
    const view = formatToolCallData(call)
    if (READ_ONLY_TOOLS.has(call.name) && view.status === "success") {
      buffer.push(view)
      continue
    }
    flush()
    nodes.push(
      <div key={view.id} className={styles.toolBlock}>
        <ToolCall variant="flush" {...toToolCallData(view)} />
        {view.askAnswer && <AskAnswer answer={view.askAnswer} />}
      </div>,
    )
  }
  flush()
  return <>{nodes}</>
}

function WorkSteps({ steps, taskMap, running }: { steps: readonly AssistantStep[]; taskMap: ReadonlyMap<string, TaskView>; running?: boolean }) {
  const renderTaskRef = useMemo(
    () => (id: string) => <TaskRefChip taskId={id} task={taskMap.get(id)} />,
    [taskMap],
  )
  return (
    <div className={styles.workRail}>
      {steps.map((step, idx) => {
        const thinking = step.item.thinking?.trim()
        const isLast = idx === steps.length - 1
        return (
          <div key={`step-${step.index}-${idx}`} className={styles.workStep}>
            {thinking && (
              <ReasoningBlock
                variant="plain"
                reasoning={thinking}
                status={running && isLast && !step.item.text.trim() ? "thinking" : "done"}
                seconds={step.item.durationMs ? Math.max(1, Math.round(step.item.durationMs / 1000)) : undefined}
                model={{ name: "Router", mark: <Lightbulb size={14} strokeWidth={1.75} aria-hidden="true" /> }}
              />
            )}
            {step.calls.length > 0 && <ToolRun calls={step.calls} />}
            {step.item.text.trim() && (
              <div className={styles.middleProse}>
                <Markdown source={step.item.text} renderTaskRef={renderTaskRef} />
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

export function WorkLogSection({ steps, taskMap, busy = false, durationMs = 0, elapsedMs }: {
  steps: readonly AssistantStep[]
  taskMap: ReadonlyMap<string, TaskView>
  busy?: boolean
  durationMs?: number
  /** 实时轮的已工作时长；不传则用 durationMs。 */
  elapsedMs?: number
}) {
  const { open, toggle } = useAutoFold(busy)
  const counts = workCounts(steps)
  const elapsed = busy ? elapsedMs ?? 0 : durationMs
  const duration = formatDurationMs(elapsed)
  const label = busy ? `正在工作 · ${duration || "0s"}` : duration ? `已工作 ${duration}` : "已工作"
  if (!steps.length) return null
  return (
    <section className={styles.work} aria-label="工作日志" data-busy={busy || undefined}>
      <button type="button" className={styles.workHead} aria-expanded={open} onClick={toggle}>
        {busy ? <LoaderCircle className={styles.spin} size={14} strokeWidth={1.75} aria-hidden="true" /> : <Terminal size={14} strokeWidth={1.75} aria-hidden="true" />}
        <TextShimmer active={busy} className={styles.workTitle}>{label}</TextShimmer>
        {!busy && <><span className={styles.workDot} aria-hidden="true">·</span><span className={styles.workSub}>思考 {counts.thinking} 次 · 工具 {counts.tools} 个</span></>}
        <ChevronDown className={styles.chevron} size={14} strokeWidth={1.75} aria-hidden="true" />
      </button>
      <Collapse open={open}>
        <WorkSteps steps={steps} taskMap={taskMap} running={busy} />
      </Collapse>
    </section>
  )
}

/* ---------- 结果回执：客观副作用胶囊 ---------- */

const RECEIPT_ICON: Record<TurnReceipt["kind"], typeof Bell> = {
  dispatch: Bot,
  set_task: PenLine,
  ask: MessageCircleQuestion,
  notify: Bell,
  write: FileText,
  edit: PencilLine,
  none: CheckCircle2,
}

function Receipts({ turn }: { turn: TranscriptTurn }) {
  const receipts = extractTurnReceipts(turn)
  if (!receipts.length) return null
  return (
    <div className={styles.receipts} aria-label="本轮结果">
      {receipts.map((receipt) => {
        const Icon = RECEIPT_ICON[receipt.kind]
        return (
          <span key={receipt.kind} className={styles.receipt} title={receipt.detail}>
            <Icon size={14} strokeWidth={1.75} aria-hidden="true" />
            {receipt.label}{receipt.count > 1 ? ` ×${receipt.count}` : ""}
            {receipt.detail && <span className={styles.receiptDetail}>{receipt.detail}</span>}
          </span>
        )
      })}
    </div>
  )
}

/* ---------- 轮次尾注 ---------- */

function TurnMeta({ turn, copyBody, copyLabel = "复制回复" }: { turn: TranscriptTurn; copyBody?: string; copyLabel?: string }) {
  const usage = turn.usage && (turn.usage.input > 0 || turn.usage.output > 0)
    ? `${formatTokens(turn.usage.input)} / ${formatTokens(turn.usage.output)} tok`
    : ""
  const duration = turn.durationMs > 0 ? formatDurationMs(turn.durationMs) : ""
  const parts = [turn.time, duration, usage].filter(Boolean)
  if (parts.length === 0 && !copyBody) return null
  return (
    <div className={styles.turnMeta}>
      {parts.map((part, idx) => (
        <span key={idx} className={styles.turnMetaPart}>
          {idx > 0 && <span aria-hidden="true">· </span>}
          {part}
        </span>
      ))}
      {copyBody && <CopyButtonFallback value={copyBody} label={copyLabel} />}
    </div>
  )
}

function CopyButtonFallback({ value, label }: { value: string; label: string }) {
  const reduced = useReduced()
  const [message, setMessage] = useState("")
  return (
    <>
      <span className={styles.turnMetaCopy}>
        <CopyAction text={value} label={label} reduced={reduced} onCopied={(ok) => setMessage(ok ? "已复制" : "复制失败")} />
      </span>
      <span className={styles.srOnly} role="status" aria-live="polite">{message}</span>
    </>
  )
}

/* ---------- 单轮渲染 ---------- */

function TurnBody({ turn, taskMap }: { turn: TranscriptTurn; taskMap: ReadonlyMap<string, TaskView> }) {
  const phases = splitTurnPhases(turn.steps)
  const renderTaskRef = useMemo(
    () => (id: string) => <TaskRefChip taskId={id} task={taskMap.get(id)} />,
    [taskMap],
  )
  const copyBody = useMemo(() => plainText(turn.steps.map((s) => s.item.text).filter(Boolean).join("\n\n")), [turn.steps])
  return (
    <>
      {phases.work.length > 0 && <WorkLogSection steps={phases.work} taskMap={taskMap} durationMs={turn.durationMs} />}
      {phases.finalText.trim() && (
        <div className={styles.proseWrap}>
          <Markdown source={phases.finalText} renderTaskRef={renderTaskRef} />
        </div>
      )}
      {turn.outcome === "error" && <div className={styles.outcomeError} role="alert">这一轮执行未能正常完成。</div>}
      <Receipts turn={turn} />
      <TurnMeta turn={turn} copyBody={copyBody || undefined} />
    </>
  )
}

/** 后台轮次（定时/闲时/事件）单行折叠：展开后在左细线下内联完整轨迹。 */
export function BackgroundRunRow({ turn, taskMap, highlighted }: { turn: TranscriptTurn; taskMap: ReadonlyMap<string, TaskView>; highlighted?: boolean }) {
  const [open, setOpen] = useState(false)
  const tone = turn.wakeup?.tone
  const glyph = tone === "success" ? "✓" : tone === "danger" ? "!" : turn.category === "idle" ? "◌" : "⏱"
  const kindLabel = turn.category === "idle" ? "闲时" : turn.category === "scheduled" ? "定时" : "事件"
  const hasBody = turn.steps.length > 0
  return (
    <article id={turn.id} className={styles.turn} data-highlighted={highlighted || undefined} aria-label={turn.outline}>
      <div className={styles.bgGroup} data-open={open || undefined}>
        <button type="button" className={styles.bgLine} aria-expanded={hasBody ? open : undefined} onClick={() => { if (hasBody) setOpen((value) => !value) }}>
          <span className={styles.bgIcon} data-tone={tone} aria-hidden="true">{glyph}</span>
          <span className={styles.bgKind} data-kind={turn.category}>{kindLabel}</span>
          <span className={styles.bgTitle}>{turn.tag}</span>
          <span className={styles.bgSummary}>{turn.summary}</span>
          {turn.actions.map((action) => <span key={action.tool} className={styles.bgActionBadge}>{action.tool} · {action.count}</span>)}
          <span className={styles.bgMeta}>{turn.time ?? ""}{hasBody ? " ▸" : ""}</span>
        </button>
        <Collapse open={open && hasBody}>
          <div className={styles.bgChildren}>
            <TurnBody turn={turn} taskMap={taskMap} />
          </div>
        </Collapse>
      </div>
    </article>
  )
}

/** 连续静默闲时/定时的聚合并：`◌ 闲时 · 闲时整理 × 3 · 时间范围 共 N 次静默运行 ▸`。 */
export function CoalescedIdleRow({ cluster, taskMap, highlighted }: { cluster: Extract<TimelineEntry, { kind: "cluster" }>; taskMap: ReadonlyMap<string, TaskView>; highlighted?: boolean }) {
  const [open, setOpen] = useState(false)
  const [runId, setRunId] = useState<string | null>(null)
  const kindLabel = cluster.category === "idle" ? "闲时" : "定时"
  const glyph = cluster.category === "idle" ? "◌" : "⏱"
  return (
    <article id={cluster.id} className={styles.turn} data-highlighted={highlighted || undefined} aria-label={cluster.outline}>
      <div className={styles.bgGroup} data-open={open || undefined}>
        <button type="button" className={styles.bgLine} aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          <span className={styles.bgIcon} aria-hidden="true">{glyph}</span>
          <span className={styles.bgKind} data-kind={cluster.category}>{kindLabel}</span>
          <span className={styles.bgTitle}>{cluster.tag} × {cluster.turns.length}</span>
          <span className={styles.bgSummary}>{cluster.summary}</span>
          <span className={styles.bgMeta}>{cluster.time ?? ""} ▸</span>
        </button>
        <Collapse open={open}>
          <div className={styles.bgChildren}>
            {cluster.turns.map((run) => {
              const runOpen = runId === run.id
              return (
                <div key={run.id} className={styles.clusterRun} data-open={runOpen || undefined}>
                  <button type="button" className={styles.clusterRunRow} aria-expanded={runOpen} onClick={() => setRunId(runOpen ? null : run.id)}>
                    <span className={styles.clusterRunTime}>{clusterRunLabel(run) || "—"}</span>
                    <span className={styles.bgSummary}>{run.summary}</span>
                    <ChevronDown className={styles.chevron} size={14} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                  <Collapse open={runOpen}>
                    <div className={styles.bgChildren}>
                      <TurnBody turn={run} taskMap={taskMap} />
                    </div>
                  </Collapse>
                </div>
              )
            })}
          </div>
        </Collapse>
      </div>
    </article>
  )
}

interface StreamTurnRowProps {
  turn: TranscriptTurn
  taskMap: ReadonlyMap<string, TaskView>
  highlighted?: boolean
  /** Worker 执行页给首轮加的说明前缀；Router 对话页不需要。 */
  userLabel?: string
  promptTone?: "human" | "dispatch"
  /** Router 对话页的「编辑重发」；不传就只显示复制。 */
  onEditUser?: (text: string) => void
}

/** 一轮的完整展开形态：用户气泡 + 工作日志轨 + 结论正文 + 回执。后台轮次请用 BackgroundRunRow。 */
export const StreamTurnRow = memo(function StreamTurnRow({
  turn,
  taskMap,
  highlighted,
  userLabel,
  promptTone = "human",
  onEditUser,
}: StreamTurnRowProps) {
  const background = turn.kind === "wakeup" && turn.wakeup && (turn.category === "scheduled" || turn.category === "idle" || turn.category === "event")
  if (background) return <BackgroundRunRow turn={turn} taskMap={taskMap} highlighted={highlighted} />

  return (
    <article id={turn.id} className={styles.turn} data-highlighted={highlighted || undefined} aria-label={turn.outline}>
      {turn.kind === "human" && turn.user && (
        <PromptBubble
          text={turn.user.text}
          time={turn.time}
          label={userLabel}
          tone={promptTone}
          taskMap={taskMap}
          onEdit={onEditUser}
        />
      )}
      <div className={styles.assistantCol}>
        <TurnBody turn={turn} taskMap={taskMap} />
      </div>
    </article>
  )
})

interface LiveAssistantRowProps {
  thinking: string
  text: string
  tools: LiveToolCall[]
  busy: boolean
  waitingLabel?: string
  taskMap: ReadonlyMap<string, TaskView>
}

function liveStep(thinking: string, tools: LiveToolCall[]): AssistantStep[] {
  if (!thinking.trim() && tools.length === 0) return []
  return [{
    index: -1,
    item: { role: "assistant", text: "", thinking: thinking || undefined },
    calls: tools.map((call) => ({
      id: call.id,
      name: call.name,
      args: JSON.stringify(call.args ?? {}),
      ...(call.end ? { result: { role: "toolResult" as const, text: call.isError ? "工具执行失败" : "", isError: call.isError === true } } : {}),
    })),
  }]
}

/** 实时回复：同一套工作日志轨 + 结论正文，工作中展开，结束后由历史轮次接管。 */
export function LiveAssistantRow({
  thinking,
  text,
  tools,
  busy,
  waitingLabel = "正在思考并整理回复…",
  taskMap,
}: LiveAssistantRowProps) {
  const elapsed = useLiveElapsed(busy)
  const renderTaskRef = useMemo(
    () => (id: string) => <TaskRefChip taskId={id} task={taskMap.get(id)} />,
    [taskMap],
  )
  const steps = useMemo(() => liveStep(thinking, tools), [thinking, tools])
  const hasText = Boolean(text.trim())
  if (!busy && !steps.length && !hasText) return null

  return (
    <article className={styles.turn} aria-busy={busy || undefined} aria-label="实时回复">
      <div className={styles.assistantCol}>
        {steps.length > 0 && <WorkLogSection steps={steps} taskMap={taskMap} busy={busy} elapsedMs={elapsed} />}
        {hasText && (
          <div className={styles.proseWrap}>
            <Markdown source={text} renderTaskRef={renderTaskRef} />
          </div>
        )}
        {busy && !hasText && !steps.length && (
          <div className={styles.liveHint}>
            <span className={styles.livePulse} aria-hidden="true" />
            <TextShimmer active>{waitingLabel}</TextShimmer>
          </div>
        )}
      </div>
    </article>
  )
}