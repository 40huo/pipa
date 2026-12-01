import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react"
import { Link } from "@tanstack/react-router"
import { AnimatePresence, motion } from "motion/react"
import {
  Activity,
  ArrowDown,
  Bell,
  Bot,
  CheckCircle2,
  ChevronDown,
  FileSearch,
  FileText,
  FolderSearch,
  MessageCircleQuestion,
  PenLine,
  PencilLine,
  Lightbulb,
  Terminal,
  Wrench,
} from "lucide-react"
import { STATUS_LABEL, type TaskView } from "@server/web/contract.ts"
import { AiSpark, type AiSparkStatus } from "@/components/arc/ai-spark/ai-spark"
import { HoverCard } from "@/components/arc/hover-card/hover-card"
import { ReasoningBlock } from "@/components/arc/reasoning-block/reasoning-block"
import { Collapse, Swap } from "@/components/arc/blocks/agent-run/run-motion"
import { DiffView } from "@/components/arc/blocks/agent-run/diff-card"
import { TextShimmer } from "@/components/arc/text-shimmer/text-shimmer"
import { ToolCall, ToolCallGroup, type ToolCallData, type ToolCallRenderInput } from "@/components/arc/tool-call/tool-call"
import { Markdown, plainText } from "@/components/arc/blocks/ai-chat/chat-markdown"
import { ActionButton, CopyAction, IconSwap, useReduced } from "@/components/arc/blocks/ai-chat/chat-parts"
import { motionTokens } from "@/components/arc/lib/motion-tokens"
import type { LiveStep } from "@/lib/events.ts"
import { nextCut } from "@/lib/stream.ts"
import {
  clusterRunLabel,
  extractTurnReceipts,
  formatDurationMs,
  formatTokens,
  formatToolCallData,
  liveStepsToAssistantSteps,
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

/* ---------- 流式 Markdown 揭字与平滑跟底（复用 UIArc ai-chat 机制） ---------- */

const REVEAL_TICK_MS = 34

/** 接通 UIArc Markdown 的 shown + marks + nextCut 逐块淡入，避免流式正文硬蹦。 */
function StreamingMarkdown({ source, active, renderTaskRef }: {
  source: string
  active: boolean
  renderTaskRef?: (taskId: string) => ReactNode
}) {
  const reduced = useReduced()
  const [reveal, setReveal] = useState<{ text: string; shown: number; marks: number[] | undefined }>(() => ({
    text: source,
    shown: active && !reduced ? 0 : source.length,
    marks: active && !reduced ? [] : undefined,
  }))
  const targetRef = useRef({ source, active })
  targetRef.current = { source, active }

  useEffect(() => {
    setReveal((prev) => {
      if (reduced) return { text: source, shown: source.length, marks: undefined }
      if (source.startsWith(prev.text)) return prev.text === source ? prev : { ...prev, text: source }
      return { text: source, shown: active ? 0 : source.length, marks: active ? [] : undefined }
    })
  }, [source, active, reduced])

  const needsTick = !reduced && (active || reveal.shown < source.length)
  useEffect(() => {
    if (!needsTick) return
    let frame = 0
    let last = 0
    const tick = (now: number) => {
      frame = requestAnimationFrame(tick)
      if (now - last < REVEAL_TICK_MS) return
      last = now
      const { source: full, active: live } = targetRef.current
      setReveal((prev) => {
        if (prev.shown >= full.length) return prev
        const words = full.length - prev.shown > 600 ? 6 : 3
        const cut = nextCut(full, prev.shown, words, !live)
        if (cut <= prev.shown) return prev
        return { text: full, shown: cut, marks: [...(prev.marks ?? []), prev.shown] }
      })
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [needsTick])

  useEffect(() => {
    if (reduced || active || reveal.shown < source.length || reveal.marks === undefined) return
    const timer = window.setTimeout(() => {
      setReveal((prev) => prev.marks ? { ...prev, marks: undefined } : prev)
    }, 240)
    return () => window.clearTimeout(timer)
  }, [reduced, active, reveal.shown, reveal.marks, source.length])

  const shown = reduced ? source.length : Math.min(reveal.shown, source.length)
  if (shown <= 0 && active) return null
  return <Markdown source={source} shown={shown} marks={reduced ? undefined : reveal.marks} renderTaskRef={renderTaskRef} />
}

/** 借鉴 UIArc ai-chat 的软插值跟底滚动：流式长高时平滑跟随，向上滚动即放手。 */
export function useAutoFollowScroll({
  scrollerRef,
  contentRef,
  prependAnchorRef,
}: {
  scrollerRef: RefObject<HTMLDivElement | null>
  contentRef: RefObject<HTMLDivElement | null>
  prependAnchorRef?: RefObject<{ height: number; top: number } | null>
}) {
  const reduced = useReduced()
  const reducedRef = useRef(reduced)
  reducedRef.current = reduced
  const stuckRef = useRef(true)
  const followRef = useRef<() => void>(() => {})
  const [showJump, setShowJump] = useState(false)

  useEffect(() => {
    const scroller = scrollerRef.current
    const content = contentRef.current
    if (!scroller || !content || typeof ResizeObserver === "undefined") return
    let frame = 0
    let touchY = 0
    let last = 0
    const atBottom = () => scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 16
    const step = (now: number) => {
      frame = 0
      if (!stuckRef.current || prependAnchorRef?.current) { last = 0; return }
      const gap = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop
      if (gap <= 0.5) { last = 0; return }
      const dt = last ? Math.min(64, now - last) : 1000 / 60
      last = now
      scroller.scrollTop += reducedRef.current ? gap : Math.max(1, gap * (1 - Math.pow(1 - 0.22, dt * 60 / 1000)))
      frame = requestAnimationFrame(step)
    }
    followRef.current = () => { if (!frame) frame = requestAnimationFrame(step) }
    const observer = new ResizeObserver(() => followRef.current())
    observer.observe(content)
    observer.observe(scroller)

    const release = () => { stuckRef.current = false }
    const onWheel = (event: WheelEvent) => { if (event.deltaY < 0) release() }
    const onTouchStart = (event: TouchEvent) => { touchY = event.touches[0]?.clientY ?? 0 }
    const onTouchMove = (event: TouchEvent) => { if ((event.touches[0]?.clientY ?? 0) > touchY + 4) release() }
    const onKey = (event: KeyboardEvent) => { if (["ArrowUp", "PageUp", "Home"].includes(event.key)) release() }
    const onPointer = (event: PointerEvent) => { if (event.target === scroller) release() }
    const onScroll = () => {
      const bottom = atBottom()
      if (bottom) stuckRef.current = true
      setShowJump(!bottom && !stuckRef.current)
    }
    scroller.addEventListener("wheel", onWheel, { passive: true })
    scroller.addEventListener("touchstart", onTouchStart, { passive: true })
    scroller.addEventListener("touchmove", onTouchMove, { passive: true })
    scroller.addEventListener("keydown", onKey)
    scroller.addEventListener("pointerdown", onPointer)
    scroller.addEventListener("scroll", onScroll, { passive: true })
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      scroller.removeEventListener("wheel", onWheel)
      scroller.removeEventListener("touchstart", onTouchStart)
      scroller.removeEventListener("touchmove", onTouchMove)
      scroller.removeEventListener("keydown", onKey)
      scroller.removeEventListener("pointerdown", onPointer)
      scroller.removeEventListener("scroll", onScroll)
    }
  }, [scrollerRef, contentRef, prependAnchorRef])

  const stick = useCallback(() => {
    stuckRef.current = true
    setShowJump(false)
    followRef.current()
  }, [])

  const snapToBottom = useCallback(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    stuckRef.current = true
    setShowJump(false)
    scroller.scrollTop = scroller.scrollHeight
  }, [scrollerRef])

  const scrollToLatest = useCallback(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    stuckRef.current = true
    setShowJump(false)
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: reducedRef.current ? "auto" : "smooth" })
  }, [scrollerRef])

  const release = useCallback(() => { stuckRef.current = false }, [])

  return { stuckRef, showJump, setShowJump, stick, snapToBottom, scrollToLatest, release }
}

/** 带进出场动效的「跳到最新」浮钮（复用 UIArc ai-chat 动效令牌）。 */
export function JumpToLatestButton({ visible, label = "最新消息", onClick }: { visible: boolean; label?: string; onClick: () => void }) {
  const reduced = useReduced()
  return (
    <AnimatePresence>
      {visible && (
        <motion.button
          key="jump-latest"
          type="button"
          className={styles.jumpBtn}
          aria-label={`跳到${label}`}
          initial={{ opacity: 0, y: reduced ? 0 : 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: reduced ? 0 : 6, transition: { duration: reduced ? 0 : motionTokens.duration.instant } }}
          transition={{ duration: reduced ? 0 : motionTokens.duration.fast, ease: [...motionTokens.ease.standard] }}
          onClick={onClick}
        >
          <ArrowDown size={13} strokeWidth={1.75} aria-hidden="true" />
          {label}
        </motion.button>
      )}
    </AnimatePresence>
  )
}

/* ---------- 工作日志轨：思考、工具、中间正文全部收进来 ---------- */

function useLiveElapsed(active: boolean) {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    if (!active) { setSeconds(0); return }
    const start = Date.now()
    setSeconds(0)
    const id = window.setInterval(() => {
      const next = Math.floor((Date.now() - start) / 1000)
      setSeconds((prev) => prev === next ? prev : next)
    }, 250)
    return () => window.clearInterval(id)
  }, [active])
  return seconds * 1000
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

function toToolCallInputRenderer(view: ToolCallView): ToolCallRenderInput | undefined {
  const diff = view.editDiff
  if (!diff) return undefined
  return () => ({
    label: "变更",
    copy: diff.unifiedText,
    bare: true,
    body: (
      <DiffView
        showLineNumbers={false}
        change={{
          id: view.id,
          files: [{ path: diff.path, status: "modified", lines: diff.lines }],
        }}
      />
    ),
  })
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
      for (const view of buffer) nodes.push(<ToolCall key={view.id} variant="flush" {...toToolCallData(view)} renderInput={toToolCallInputRenderer(view)} />)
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
        <ToolCall variant="flush" {...toToolCallData(view)} renderInput={toToolCallInputRenderer(view)} />
        {view.askAnswer && <AskAnswer answer={view.askAnswer} />}
      </div>,
    )
  }
  flush()
  return <>{nodes}</>
}

function WorkSteps({ steps, taskMap, running }: { steps: readonly AssistantStep[]; taskMap: ReadonlyMap<string, TaskView>; running?: boolean }) {
  const reduced = useReduced()
  const renderTaskRef = useMemo(
    () => (id: string) => <TaskRefChip taskId={id} task={taskMap.get(id)} />,
    [taskMap],
  )
  return (
    <div className={styles.workRail}>
      {steps.map((step, idx) => {
        const thinking = step.item.thinking?.trim()
        const isLast = idx === steps.length - 1
        const thinkingActive = Boolean(step.thinkingLive)
        const thinkingSeconds = thinkingActive
          ? undefined
          : step.thinkingSeconds ?? (step.item.durationMs ? Math.max(1, Math.round(step.item.durationMs / 1000)) : undefined)
        const middleText = step.item.text.trim()
        const stepKey = step.key ?? `step-${step.index}-${idx}`
        const content = (
          <>
            {thinking && (
              <ReasoningBlock
                variant="plain"
                reasoning={thinking}
                status={thinkingActive ? "thinking" : "done"}
                seconds={thinkingSeconds}
                model={{ name: "Router", mark: <Lightbulb size={14} strokeWidth={1.75} aria-hidden="true" /> }}
              />
            )}
            {step.calls.length > 0 && <ToolRun calls={step.calls} />}
            {middleText && (
              <div className={styles.middleProse}>
                {running && isLast
                  ? <StreamingMarkdown source={step.item.text} active={step.calls.length === 0} renderTaskRef={renderTaskRef} />
                  : <Markdown source={step.item.text} renderTaskRef={renderTaskRef} />}
              </div>
            )}
          </>
        )
        return running ? (
          <motion.div
            key={stepKey}
            className={styles.workStep}
            initial={{ opacity: 0, y: reduced ? 0 : 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: reduced ? 0 : motionTokens.duration.fast, ease: [...motionTokens.ease.enter] }}
          >
            {content}
          </motion.div>
        ) : (
          <div key={stepKey} className={styles.workStep}>
            {content}
          </div>
        )
      })}
    </div>
  )
}

export function WorkLogSection({ steps, taskMap, busy = false, durationMs = 0, elapsedMs, sparkStatus = "thinking" }: {
  steps: readonly AssistantStep[]
  taskMap: ReadonlyMap<string, TaskView>
  busy?: boolean
  durationMs?: number
  /** 实时轮的已工作时长；不传则用 durationMs。 */
  elapsedMs?: number
  /** 工作中 AiSpark 的状态（思考/生成）。 */
  sparkStatus?: AiSparkStatus
}) {
  const reduced = useReduced()
  const { open, toggle } = useAutoFold(busy)
  const counts = workCounts(steps)
  const elapsed = busy ? elapsedMs ?? 0 : durationMs
  const duration = formatDurationMs(elapsed)
  // 计时跳动留在 TextShimmer 外，避免 children 频繁变化反复触发进出场模糊动画。
  const title = busy ? "正在工作" : duration ? `已工作 ${duration}` : "已工作"
  if (!steps.length) return null
  return (
    <section className={styles.work} aria-label="工作日志" data-busy={busy || undefined}>
      <button type="button" className={styles.workHead} aria-expanded={open} onClick={toggle}>
        <IconSwap swapKey={busy ? "busy" : "done"} reduced={reduced} className={styles.workIcon}>
          {busy
            ? <AiSpark size={14} status={sparkStatus} tone="foreground" announce={false} />
            : <Terminal size={14} strokeWidth={1.75} aria-hidden="true" />}
        </IconSwap>
        <TextShimmer active={busy} className={styles.workTitle}>{title}</TextShimmer>
        <span className={styles.workDot} aria-hidden="true">·</span>
        <Swap swapKey={busy ? "busy" : "done"} className={styles.workAccessory}>
          {busy
            ? <span className={styles.workElapsed}>{duration || "0s"}</span>
            : <span className={styles.workSub}>思考 {counts.thinking} 次 · 工具 {counts.tools} 个</span>}
        </Swap>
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
  steps: readonly LiveStep[]
  busy: boolean
  waitingLabel?: string
  taskMap: ReadonlyMap<string, TaskView>
}

/** 实时回复：与正式转录共用同一套分步结构与 splitTurnPhases，工作中展开，结束后无感衔接不重排。 */
export function LiveAssistantRow({
  steps,
  busy,
  waitingLabel = "正在思考并整理回复…",
  taskMap,
}: LiveAssistantRowProps) {
  const elapsed = useLiveElapsed(busy)
  const renderTaskRef = useMemo(
    () => (id: string) => <TaskRefChip taskId={id} task={taskMap.get(id)} />,
    [taskMap],
  )
  const assistantSteps = useMemo(() => liveStepsToAssistantSteps(steps, busy), [steps, busy])
  const phases = useMemo(() => splitTurnPhases(assistantSteps, { live: busy }), [assistantSteps, busy])
  const hasFinalText = Boolean(phases.finalText.trim())
  const sparkStatus: AiSparkStatus = hasFinalText ? "generating" : "thinking"
  if (!busy && phases.work.length === 0 && !hasFinalText) return null

  return (
    <article className={styles.turn} aria-busy={busy || undefined} aria-label="实时回复">
      <div className={styles.assistantCol}>
        {phases.work.length > 0 && (
          <WorkLogSection
            steps={phases.work}
            taskMap={taskMap}
            busy={busy}
            elapsedMs={elapsed}
            sparkStatus={sparkStatus}
          />
        )}
        {hasFinalText && (
          <div className={styles.proseWrap}>
            <StreamingMarkdown source={phases.finalText} active={busy} renderTaskRef={renderTaskRef} />
          </div>
        )}
        {busy && !hasFinalText && phases.work.length === 0 && (
          <div className={styles.liveHint}>
            <AiSpark size={15} status="thinking" tone="foreground" announce={false} />
            <TextShimmer active>{waitingLabel}</TextShimmer>
          </div>
        )}
      </div>
    </article>
  )
}