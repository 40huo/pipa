import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useNavigate } from "@tanstack/react-router"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import * as Menu from "@radix-ui/react-dropdown-menu"
import {
  ArrowUpRight,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Download,
  FileText,
  PanelRight,
  Play,
  SendHorizontal,
} from "lucide-react"
import { STATUSES, STATUS_LABEL, type Assignment, type TaskView } from "@server/web/contract.ts"
import { AiSpark } from "@/components/arc/ai-spark/ai-spark"
import { Drawer, DrawerContent } from "@/components/arc/drawer/drawer"
import { KanbanStatusPicker, type KanbanColumn, type KanbanStatusKind } from "@/components/arc/blocks/kanban-board/kanban-board"
import { Markdown, plainText } from "@/components/arc/blocks/ai-chat/chat-markdown"
import { ScreenShellButton, type ScreenShellHeader } from "@/components/arc/screen-shell/screen-shell"
import { Alert } from "@/components/arc/alert/alert"
import { Badge } from "@/components/arc/badge/badge"
import { Button } from "@/components/arc/button/button"
import { Checkbox } from "@/components/arc/checkbox/checkbox"
import { ConfirmPopover } from "@/components/arc/confirm-popover/confirm-popover"
import { DayDivider, JumpToLatestButton, LiveAssistantRow, PromptBubble, StreamTurnRow, TaskRefChip, useAutoFollowScroll } from "@/components/AgentStream.tsx"
import { useSetShellHeader } from "@/components/AppShell.tsx"
import { DecisionCard } from "@/components/DecisionCard.tsx"
import { PageSkeleton } from "@/components/Page.tsx"
import { downloadArtifact, post } from "@/lib/api.ts"
import { useDisconnected, useWorkerLive } from "@/lib/live.ts"
import { qk, useSnapshot, useTaskDetail, useTranscript } from "@/lib/queries.ts"
import { toast } from "@/lib/toast.ts"
import { formatDurationMs, formatTokens, groupTurns, sumTurnsUsage } from "@/lib/transcript.ts"
import streamStyles from "./AgentStream.module.css"
import chatStyles from "./RouterChat.module.css"
import styles from "./TaskWorkbench.module.css"

const STATUS_KIND: Record<(typeof STATUSES)[number], KanbanStatusKind> = {
  candidate: "backlog",
  ready: "unstarted",
  running: "started",
  review: "review",
  waiting: "review",
  done: "done",
  blocked: "blocked",
  failed: "failed",
  dropped: "backlog",
}

const ALL_COLUMNS: KanbanColumn[] = STATUSES.map((id) => ({
  id,
  name: STATUS_LABEL[id],
  kind: STATUS_KIND[id],
}))

const PRIORITY_LABEL: Record<string, string> = {
  urgent: "紧急",
  high: "高",
  normal: "普通",
  medium: "普通",
  low: "低",
}

const RUN_STATUS_LABEL: Record<string, string> = {
  queued: "排队中",
  running: "运行中",
  done: "已完成",
  failed: "失败",
  aborted: "已中止",
}

function formatClockElapsed(ms: number) {
  if (!Number.isFinite(ms) || ms < 0) return ""
  const sec = Math.floor(ms / 1000)
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${m}:${String(s).padStart(2, "0")}`
}

function runDuration(run: Assignment, now: string | undefined, ageMs: number): number {
  if (!run.startedAt) return NaN
  const end = run.status === "running" ? now : run.endedAt
  if (!end) return NaN
  const delta = Date.parse(`${end}Z`) - Date.parse(`${run.startedAt}Z`) + (run.status === "running" ? ageMs : 0)
  return Number.isFinite(delta) ? Math.max(0, delta) : NaN
}

/** Multica 风格独立任务与 Worker 执行工作台：点开任务卡片直达。 */
export function TaskWorkbench({ id }: { id: string }) {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const setShellHeader = useSetShellHeader()
  const disconnected = useDisconnected()

  const { data: snap, dataUpdatedAt } = useSnapshot()
  const { data: detail, isLoading, isError, error, refetch } = useTaskDetail(id)
  const { data: transcript, isError: transcriptError, refetch: retryTranscript } = useTranscript(id, detail?.running ?? false)
  const workerLive = useWorkerLive(id)

  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [briefManual, setBriefManual] = useState<boolean | null>(null)
  const [message, setMessage] = useState("")
  const [instructions, setInstructions] = useState("")
  const [role, setRole] = useState("")
  const [fresh, setFresh] = useState(false)
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null)
  const [optimisticSteer, setOptimisticSteer] = useState<{ text: string; baseCount: number } | null>(null)
  const [tickNow, setTickNow] = useState(Date.now)

  const scrollerRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const anchoredIdRef = useRef<string | null>(null)
  const { stuckRef, showJump, setShowJump, stick, snapToBottom, scrollToLatest } = useAutoFollowScroll({
    scrollerRef,
    contentRef,
  })

  const endpoint = "/api/tasks/" + encodeURIComponent(id)
  const taskMap = useMemo(() => new Map<string, TaskView>((snap?.tasks ?? []).map((t) => [t.id, t])), [snap?.tasks])
  const taskAsks = useMemo(() => (snap?.decisions ?? []).filter((d) => d.status === "pending" && d.taskId === id), [snap?.decisions, id])
  const turns = useMemo(() => groupTurns(transcript?.items ?? [], { detectWakeup: false }), [transcript?.items])
  const sessionUsage = useMemo(() => sumTurnsUsage(turns), [turns])

  const activeRun = detail?.assignments.find((entry) => entry.status === "running")
  const latestRun = activeRun ?? detail?.assignments[0]

  // 切换任务时重置页面局部状态。
  useEffect(() => {
    setBriefManual(null)
    setMessage("")
    setInstructions("")
    setRole("")
    setFresh(false)
    setExpandedRunId(null)
    setOptimisticSteer(null)
    stuckRef.current = true
    anchoredIdRef.current = null
  }, [id])

  useEffect(() => {
    if (!detail?.running) return
    const timer = window.setInterval(() => setTickNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [detail?.running])

  useEffect(() => {
    if (!optimisticSteer) return
    if (turns.length > optimisticSteer.baseCount) setOptimisticSteer(null)
  }, [optimisticSteer, turns.length])

  // 仅当 SSE 实时步骤尚未落入正式转录末条时显示流式尾块，避免与 2.5s 轮询重叠。
  const liveTailSteps = useMemo(() => {
    const rawSteps = workerLive?.steps ?? []
    if (!rawSteps.length) return rawSteps
    const lastStepText = turns.at(-1)?.steps.at(-1)?.item.text?.trim()
    const tail = rawSteps.at(-1)
    if (lastStepText && tail?.text.trim() && lastStepText.endsWith(tail.text.trim())) {
      return rawSteps.slice(0, -1)
    }
    return rawSteps
  }, [workerLive?.steps, turns])

  const showLiveTail = useMemo(() => {
    if (!detail?.running) return false
    return liveTailSteps.length > 0 || turns.length === 0
  }, [detail?.running, liveTailSteps.length, turns.length])

  // 等详情与转录都到位后再做首次锚定：有会话则滚到最新末尾，无会话则停在顶部先看任务说明。
  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    if (anchoredIdRef.current !== id && detail && transcript !== undefined) {
      anchoredIdRef.current = id
      if (turns.length > 0 || detail.running) {
        snapToBottom()
      } else {
        scroller.scrollTop = 0
        stuckRef.current = false
        setShowJump(false)
      }
    }
  }, [id, detail, transcript, turns.length, snapToBottom, stuckRef, setShowJump])

  const act = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => Promise.all([
      qc.invalidateQueries({ queryKey: qk.task(id) }),
      qc.invalidateQueries({ queryKey: qk.transcript(id) }),
      qc.invalidateQueries({ queryKey: qk.state }),
    ]),
    onError: (err: Error) => toast.add({ type: "error", title: "操作失败", description: err.message }),
  })

  const download = useMutation({
    mutationFn: (path: string) => downloadArtifact(id, path),
    onError: (err: Error) => toast.add({ type: "error", title: "下载失败", description: err.message }),
  })

  const toggleInspector = () => setInspectorOpen((prev) => !prev)

  const status = String(detail?.meta.status ?? taskMap.get(id)?.status ?? "")
  const titleText = String(detail?.meta.title ?? taskMap.get(id)?.title ?? id)

  useLayoutEffect(() => {
    const header: ScreenShellHeader = {
      breadcrumbs: [{ id: "board", label: "任务看板", onSelect: () => void navigate({ to: "/board" }) }],
      title: id,
      meta: STATUS_LABEL[status] ?? (status || undefined),
      actions: (
        <>
          {detail && (
            <span className={styles.desktopOnly}>
              <ScreenShellButton
                variant="ghost"
                onClick={() => { window.location.href = "obsidian://open?path=" + encodeURIComponent(detail.path) }}
              >
                Obsidian
                <ArrowUpRight size={13} strokeWidth={1.75} aria-hidden="true" />
              </ScreenShellButton>
            </span>
          )}
          <ScreenShellButton
            variant={inspectorOpen ? "secondary" : "ghost"}
            onClick={toggleInspector}
            aria-pressed={inspectorOpen}
          >
            <PanelRight size={14} strokeWidth={1.75} aria-hidden="true" />
            任务详情{!inspectorOpen && taskAsks.length > 0 ? ` (${taskAsks.length})` : ""}
          </ScreenShellButton>
        </>
      ),
    }
    setShellHeader(header)
  }, [setShellHeader, navigate, id, status, detail, inspectorOpen, taskAsks.length])

  useLayoutEffect(() => () => setShellHeader(null), [setShellHeader])

  // 自动调整底部输入框高度。
  const draftValue = detail?.running ? message : instructions
  useLayoutEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = "auto"
    el.style.height = `${Math.min(180, Math.max(44, el.scrollHeight))}px`
  }, [draftValue])

  const renderTaskRef = useMemo(
    () => (refId: string) => <TaskRefChip taskId={refId} task={taskMap.get(refId)} />,
    [taskMap],
  )

  if (isLoading && !detail) {
    return (
      <div className={styles.loadingWrap}>
        <PageSkeleton label="正在加载任务…" panels={2} />
      </div>
    )
  }

  if (!detail && isError) {
    return (
      <div className={styles.loadingWrap}>
        <Alert tone="danger" title="无法打开任务">
          <p>{error.message}</p>
          <Button size="sm" variant="ghost" onClick={() => void refetch()}>重试</Button>
        </Alert>
      </div>
    )
  }

  if (!detail) return null

  const roles = snap?.system.roles ?? []
  const defaultRole = String(detail.meta.role ?? "")
    || roles.find((o) => o.name === "generalist")?.name
    || roles[0]?.name
    || "generalist"
  const canDispatch = ["ready", "failed", "blocked", "review"].includes(status)
  const dependencies = Array.isArray(detail.meta.blocked_by)
    ? detail.meta.blocked_by.filter((item): item is string => typeof item === "string")
    : []
  const priorityRaw = detail.meta.priority != null ? String(detail.meta.priority) : ""
  const planned = detail.meta.planned != null ? String(detail.meta.planned) : ""
  const url = detail.meta.url != null ? String(detail.meta.url) : ""
  const hasConversation = turns.length > 0 || detail.running
  const briefOpen = briefManual ?? !hasConversation
  const briefPlain = plainText(detail.body).replace(/^#{1,6}\s+/gm, "").replace(/\n+/g, " · ").trim()

  const age = Math.max(0, tickNow - dataUpdatedAt)
  const activeElapsed = activeRun ? runDuration(activeRun, snap?.now, age) : NaN
  const busy = act.isPending || disconnected

  const statusTone = status === "running"
    ? "info"
    : status === "done"
      ? "success"
      : status === "failed" || status === "blocked"
        ? "danger"
        : status === "review" || status === "waiting"
          ? "warning"
          : "neutral"

  function handleStatusChange(next: string) {
    if (!next || next === status || detail?.running || busy) return
    act.mutate(() => post(endpoint + "/status", { status: next }))
  }

  function handleSteer() {
    const text = message.trim()
    if (!text || busy) return
    act.mutate(async () => {
      await post(endpoint + "/message", { text })
      setMessage("")
      setOptimisticSteer({ text, baseCount: turns.length })
      stick()
    })
  }

  function handleDispatch() {
    if (busy) return
    act.mutate(async () => {
      await post(endpoint + "/dispatch", {
        instructions: instructions.trim() || undefined,
        role: role || defaultRole,
        fresh,
      })
      setInstructions("")
      stick()
    })
  }

  const runBannerLabel = activeRun
    ? `当前派工 · #${detail.assignments.length} · ${activeRun.role}${activeRun.startedAt ? ` · 始于 ${activeRun.startedAt.slice(11, 16)}` : ""}`
    : latestRun
      ? `最近派工 · #${detail.assignments.length} · ${latestRun.role} · ${RUN_STATUS_LABEL[latestRun.status] ?? latestRun.status}`
      : "Worker 执行会话"

  return (
    <div className={streamStyles.shell}>
      {/* 左栏：任务说明 + Worker 执行对话流 + 智能底栏 */}
      <div className={streamStyles.mainCol}>
        <div className={streamStyles.streamBody}>
          <div ref={scrollerRef} className={streamStyles.scroller}>
            <div ref={contentRef} className={streamStyles.streamInner}>
              {/* 顶部任务标题与核心徽标 */}
              <header className={styles.hero}>
                <div className={styles.heroMeta}>
                  <span className={styles.taskIdTag}>{id}</span>
                  <Badge size="sm" tone={statusTone} dot>{STATUS_LABEL[status] ?? status}</Badge>
                  {detail.meta.role != null && (
                    <Badge size="sm" tone="neutral">{String(detail.meta.role)}</Badge>
                  )}
                  {priorityRaw && (
                    <Badge size="sm" tone={priorityRaw === "urgent" ? "danger" : priorityRaw === "high" ? "warning" : "neutral"}>
                      {PRIORITY_LABEL[priorityRaw] ?? priorityRaw}优先级
                    </Badge>
                  )}
                </div>
                <h1 className={styles.heroTitle}>{titleText}</h1>
              </header>

              {/* 可折叠任务说明（笔记正文） */}
              <section className={styles.brief} aria-label="任务说明">
                <button
                  type="button"
                  className={styles.briefHead}
                  aria-expanded={briefOpen}
                  onClick={() => setBriefManual((cur) => !(cur ?? !hasConversation))}
                >
                  <span className={styles.briefTitle}>
                    <FileText size={13} strokeWidth={1.75} aria-hidden="true" />
                    任务说明（笔记正文）
                  </span>
                  <span className={styles.briefToggle}>
                    {briefOpen ? "收起" : "展开全文"}
                    {briefOpen ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
                  </span>
                </button>
                {!briefOpen && briefPlain && (
                  <p className={styles.briefPreview}>{briefPlain}</p>
                )}
                {briefOpen && (
                  <div className={styles.briefBody}>
                    {detail.body.trim()
                      ? <Markdown source={detail.body} renderTaskRef={renderTaskRef} />
                      : <p className={styles.quietNote}>正文暂无内容，可在 Obsidian 中补充任务要求。</p>}
                  </div>
                )}
              </section>

              {act.isError && <Alert tone="danger" title="任务操作失败">{act.error.message}</Alert>}

              {/* Worker 执行记录分隔线 */}
              <DayDivider label={runBannerLabel} />

              {transcriptError && (
                <Alert tone="warning" title="无法读取 Worker 会话记录">
                  <Button size="sm" variant="ghost" onClick={() => void retryTranscript()}>重新加载</Button>
                </Alert>
              )}

              {turns.length === 0 && !showLiveTail && !optimisticSteer ? (
                <div className={styles.emptyStream}>
                  <p className={styles.emptyStreamTitle}>
                    {detail.running ? "Worker 正在启动会话…" : "还没有 Worker 执行记录"}
                  </p>
                  <p className={styles.emptyStreamDesc}>
                    {canDispatch
                      ? "在下方选择角色并填写指令，即可立即派给 Worker 开始执行，全过程日志与工具调用将实时呈现在这里。"
                      : "当任务派给 Worker 后，完整的思考、命令/文件工具调用与汇报会实时展示在这里。"}
                  </p>
                </div>
              ) : (
                <>
                  {turns.map((turn, index) => (
                    <StreamTurnRow
                      key={turn.id}
                      turn={turn}
                      taskMap={taskMap}
                      userLabel={index === 0 ? `派工指令${latestRun ? ` · ${latestRun.role}` : ""}` : "你的插话"}
                      promptTone={index === 0 ? "dispatch" : "human"}
                    />
                  ))}

                  {optimisticSteer && (
                    <PromptBubble text={optimisticSteer.text} label="你的插话" taskMap={taskMap} pending />
                  )}

                  {showLiveTail && (
                    <LiveAssistantRow
                      steps={liveTailSteps}
                      busy={detail.running}
                      waitingLabel={`${activeRun?.role ?? "Worker"} 正在执行任务…`}
                      taskMap={taskMap}
                    />
                  )}
                </>
              )}

              {/* 如果最新派工失败或被中止，展示明确原因；如果无转录但有 lastText，补充展示汇报。 */}
              {!detail.running && latestRun && (latestRun.status === "failed" || latestRun.status === "aborted") && latestRun.reason && (
                <Alert tone="danger" title={`上次派工${RUN_STATUS_LABEL[latestRun.status] ?? latestRun.status}`}>
                  {latestRun.reason}
                </Alert>
              )}
              {!detail.running && turns.length === 0 && latestRun?.lastText && (
                <div className={styles.brief}>
                  <div className={styles.briefBody}>
                    <Markdown source={latestRun.lastText} renderTaskRef={renderTaskRef} />
                  </div>
                </div>
              )}
            </div>
          </div>

          <JumpToLatestButton visible={showJump && hasConversation} label="最新日志" onClick={scrollToLatest} />
        </div>

        {/* 底部状态感知 Dock */}
        <div className={streamStyles.dock}>
          {detail.running ? (
            <form
              className={streamStyles.dockInner}
              onSubmit={(event) => {
                event.preventDefault()
                handleSteer()
              }}
            >
              <div className={streamStyles.dockTop}>
                <span className={streamStyles.liveHint}>
                  <AiSpark size={14} status="thinking" tone="foreground" announce={false} />
                  <strong>{activeRun?.role ?? "Worker"} 运行中</strong>
                  {Number.isFinite(activeElapsed) && (
                    <span className={styles.monoValue}>{formatClockElapsed(activeElapsed)}</span>
                  )}
                </span>
                <ConfirmPopover
                  size="sm"
                  tone="danger"
                  side="top"
                  align="end"
                  width={264}
                  disabled={busy}
                  title="停止这个 Worker？"
                  description="任务会标记为失败，并通知 Router。"
                  confirmLabel="确认停止"
                  cancelLabel="取消"
                  onConfirm={() => act.mutateAsync(() => post(endpoint + "/abort"))}
                >
                  停止 Worker
                </ConfirmPopover>
              </div>

              <textarea
                ref={inputRef}
                className={streamStyles.dockTextarea}
                value={message}
                rows={1}
                disabled={busy}
                placeholder="给正在运行的 Worker 插句话…（Enter 立即送达，Shift+Enter 换行）"
                aria-label="给 Worker 插句话"
                onChange={(event) => setMessage(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return
                  event.preventDefault()
                  handleSteer()
                }}
              />

              <div className={streamStyles.dockFoot}>
                <span className={streamStyles.dockMeta}>插话将直接送入当前 Worker 会话</span>
                <Button type="submit" size="sm" variant="primary" loading={act.isPending} disabled={!message.trim() || busy}>
                  <SendHorizontal size={13} strokeWidth={1.75} aria-hidden="true" />
                  发送补充
                </Button>
              </div>
            </form>
          ) : canDispatch ? (
            <form
              className={streamStyles.dockInner}
              onSubmit={(event) => {
                event.preventDefault()
                handleDispatch()
              }}
            >
              <div className={streamStyles.dockTop}>
                <div className={styles.dispatchBarLeft}>
                  <Menu.Root modal={false}>
                    <Menu.Trigger asChild disabled={busy}>
                      <button type="button" className={chatStyles.modelTrigger} aria-label={`派工角色：${role || defaultRole}`}>
                        <Bot size={13} strokeWidth={1.75} aria-hidden="true" />
                        <span className={chatStyles.modelTriggerName}>{role || defaultRole}</span>
                        <ChevronDown size={13} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    </Menu.Trigger>
                    <Menu.Portal>
                      <Menu.Content className={chatStyles.modelMenu} side="top" align="start" sideOffset={6} collisionPadding={12}>
                        <Menu.RadioGroup value={role || defaultRole} onValueChange={setRole}>
                          {(roles.length ? roles : [{ name: defaultRole }]).map((option) => (
                            <Menu.RadioItem key={option.name} value={option.name} className={chatStyles.modelItem}>
                              <span className={chatStyles.modelItemBody}>
                                <span className={chatStyles.modelItemLabel}>{option.name}</span>
                                {"description" in option && option.description && (
                                  <span className={chatStyles.modelItemNote}>{option.description}</span>
                                )}
                              </span>
                              <span className={chatStyles.modelCheck}>
                                <Menu.ItemIndicator><Check size={14} strokeWidth={2} aria-hidden="true" /></Menu.ItemIndicator>
                              </span>
                            </Menu.RadioItem>
                          ))}
                        </Menu.RadioGroup>
                      </Menu.Content>
                    </Menu.Portal>
                  </Menu.Root>
                  <Checkbox
                    label="新开会话"
                    checked={fresh}
                    onCheckedChange={(value) => setFresh(value === true)}
                  />
                </div>
                {status === "review" && (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    onClick={() => handleStatusChange("done")}
                  >
                    <Check size={13} strokeWidth={1.75} aria-hidden="true" />
                    标为已完成
                  </Button>
                )}
              </div>

              <textarea
                ref={inputRef}
                className={streamStyles.dockTextarea}
                value={instructions}
                rows={1}
                disabled={busy}
                placeholder="输入派工指令（留空按任务笔记继续完成）…（Enter 派工，Shift+Enter 换行）"
                aria-label="派工指令"
                onChange={(event) => setInstructions(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return
                  event.preventDefault()
                  handleDispatch()
                }}
              />

              <div className={streamStyles.dockFoot}>
                <span className={streamStyles.dockMeta}>
                  {fresh ? "将创建全新 Worker 会话" : detail.assignments.length > 0 ? "默认续用上次 Worker 会话上下文" : "将按所选角色启动 Worker"}
                </span>
                <Button type="submit" size="sm" variant="primary" loading={act.isPending} disabled={busy}>
                  <Play size={13} strokeWidth={1.75} aria-hidden="true" />
                  {detail.assignments.length > 0 ? "再派一次" : "派给 Worker"}
                </Button>
              </div>
            </form>
          ) : (
            <div className={streamStyles.dockInner}>
              <div className={styles.dockStatusRow}>
                <span>
                  {status === "waiting"
                    ? "任务正在等待你的回答，可在右侧「待决提问」直接处理。"
                    : status === "candidate"
                      ? "任务还在候选池中，移入待做后即可派给 Worker 执行。"
                      : `当前任务状态为「${STATUS_LABEL[status] ?? status}」。`}
                </span>
                <div className={streamStyles.dockActions}>
                  {(status === "candidate" || status === "done" || status === "dropped") && (
                    <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => handleStatusChange("ready")}>
                      {status === "candidate" ? "移入待做" : "重新打开为待做"}
                    </Button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 右侧抽屉：任务上下文（待决 / 属性 / 产物 / 历次派工 / 用量） */}
      <Drawer open={inspectorOpen} onOpenChange={setInspectorOpen}>
        <DrawerContent
          side="right"
          title="任务详情"
          description={`${id} · ${titleText}`}
          className={streamStyles.drawer}
        >
          <div className={streamStyles.drawerBody}>
            {taskAsks.length > 0 && snap && (
              <section className={streamStyles.inspectorSection}>
                <div className={streamStyles.inspectorHead}>
                  <span>待决提问</span>
                  <Badge size="sm" tone="warning" dot>{taskAsks.length} 项</Badge>
                </div>
                <div className={styles.askStack}>
                  {taskAsks.map((d) => <DecisionCard key={d.id} d={d} snap={snap} />)}
                </div>
              </section>
            )}

            <section className={streamStyles.inspectorSection}>
              <div className={streamStyles.inspectorHead}>
                <span>任务属性</span>
              </div>
              <dl className={styles.propList}>
                <dt>状态</dt>
                <dd>
                  {detail.running ? (
                    <Badge size="sm" tone="info" dot>{STATUS_LABEL[status] ?? status}</Badge>
                  ) : (
                    <KanbanStatusPicker
                      columns={ALL_COLUMNS}
                      value={status}
                      disabled={busy}
                      onChange={handleStatusChange}
                    />
                  )}
                </dd>

                {detail.meta.role != null && (
                  <>
                    <dt>角色</dt>
                    <dd className={styles.monoValue}>{String(detail.meta.role)}</dd>
                  </>
                )}

                {priorityRaw && (
                  <>
                    <dt>优先级</dt>
                    <dd>{PRIORITY_LABEL[priorityRaw] ?? priorityRaw}</dd>
                  </>
                )}

                {detail.meta.source != null && (
                  <>
                    <dt>来源</dt>
                    <dd>
                      {String(detail.meta.source)}
                      {detail.meta.source_id != null && (
                        <span className={styles.monoValue}> · {String(detail.meta.source_id)}</span>
                      )}
                    </dd>
                  </>
                )}

                {planned && (
                  <>
                    <dt>计划日</dt>
                    <dd className={styles.monoValue}>{planned}</dd>
                  </>
                )}

                {dependencies.length > 0 && (
                  <>
                    <dt>前置依赖</dt>
                    <dd className={styles.depsRow}>
                      {dependencies.map((depId) => (
                        <TaskRefChip key={depId} taskId={depId} task={taskMap.get(depId)} />
                      ))}
                    </dd>
                  </>
                )}

                {url && (
                  <>
                    <dt>来源链接</dt>
                    <dd>
                      <a href={url} target="_blank" rel="noreferrer" className={styles.extLink}>
                        打开原始链接 <ArrowUpRight size={12} aria-hidden="true" />
                      </a>
                    </dd>
                  </>
                )}

                <dt>自动完结</dt>
                <dd>
                  <Checkbox
                    label="允许 Worker 直接标为已完成"
                    checked={detail.meta.allow_worker_done === true}
                    disabled={busy}
                    onCheckedChange={(checked) => {
                      const allow = checked === true
                      act.mutate(async () => {
                        await post(endpoint + "/options", { allowWorkerDone: allow })
                        toast.add({ title: allow ? "已授权 Worker 直接完成" : "已恢复默认验收" })
                      })
                    }}
                  />
                </dd>

                <dt>笔记</dt>
                <dd>
                  <a href={"obsidian://open?path=" + encodeURIComponent(detail.path)} className={styles.extLink}>
                    在 Obsidian 中打开 <ArrowUpRight size={12} aria-hidden="true" />
                  </a>
                </dd>
              </dl>
            </section>

            <section className={streamStyles.inspectorSection}>
              <div className={streamStyles.inspectorHead}>
                <span>交付产物</span>
                <span className={streamStyles.inspectorMono}>{detail.artifacts.length} 个文件</span>
              </div>
              {detail.artifacts.length > 0 ? (
                <div className={styles.artifactList}>
                  {detail.artifacts.map((file) => (
                    <button
                      key={file}
                      type="button"
                      className={styles.artifactBtn}
                      disabled={download.isPending}
                      onClick={() => download.mutate(file)}
                      title={file}
                    >
                      <span className={styles.artifactPath}>{file}</span>
                      <span className={styles.artifactAction}>
                        <Download size={12} strokeWidth={1.75} aria-hidden="true" />
                        下载
                      </span>
                    </button>
                  ))}
                </div>
              ) : (
                <p className={styles.quietNote}>还没有生成可下载产物。</p>
              )}
            </section>

            <section className={streamStyles.inspectorSection}>
              <div className={streamStyles.inspectorHead}>
                <span>派工记录</span>
                <span className={streamStyles.inspectorMono}>共 {detail.assignments.length} 次</span>
              </div>
              {detail.assignments.length > 0 ? (
                <div className={styles.runList}>
                  {detail.assignments.map((run, idx) => {
                    const num = detail.assignments.length - idx
                    const dur = runDuration(run, snap?.now, age)
                    const hasMore = Boolean(run.reason || run.lastText)
                    const open = expandedRunId === run.id
                    return (
                      <div key={run.id} className={styles.runCard}>
                        <button
                          type="button"
                          className={styles.runCardHead}
                          aria-expanded={hasMore ? open : undefined}
                          onClick={() => { if (hasMore) setExpandedRunId(open ? null : run.id) }}
                        >
                          <div className={styles.runCardTop}>
                            <span>#{num} · {run.role}</span>
                            <span className={styles.runStatus} data-status={run.status}>
                              {RUN_STATUS_LABEL[run.status] ?? run.status}
                              {Number.isFinite(dur) ? ` ${run.status === "running" ? formatClockElapsed(dur) : formatDurationMs(dur)}` : ""}
                            </span>
                          </div>
                          <div className={styles.runCardSub}>
                            <span>{(run.startedAt ?? run.createdAt).slice(5, 16).replace("T", " ")}</span>
                            <span>
                              {run.usage && (run.usage.input > 0 || run.usage.output > 0)
                                ? `${formatTokens(run.usage.input)} / ${formatTokens(run.usage.output)} tok`
                                : ""}
                            </span>
                          </div>
                        </button>
                        {open && hasMore && (
                          <div className={styles.runDetail}>
                            {run.reason && <div>{run.reason}</div>}
                            {run.lastText && <div>{run.lastText}</div>}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              ) : (
                <p className={styles.quietNote}>还没有派工记录。</p>
              )}
            </section>

            {/* 用量只显示非零值，绝不渲染 0 tok。 */}
            <div className={streamStyles.telemetryGrid} aria-label="会话用量统计">
              {(sessionUsage.input > 0 || (latestRun?.usage?.input ?? 0) > 0) && (
                <>
                  <span>当前会话输入</span>
                  <span className={streamStyles.telemetryVal}>{formatTokens(sessionUsage.input || latestRun?.usage?.input || 0)} tok</span>
                </>
              )}
              {(sessionUsage.output > 0 || (latestRun?.usage?.output ?? 0) > 0) && (
                <>
                  <span>当前会话输出</span>
                  <span className={streamStyles.telemetryVal}>{formatTokens(sessionUsage.output || latestRun?.usage?.output || 0)} tok</span>
                </>
              )}
              <span>派工次数</span>
              <span className={streamStyles.telemetryVal}>{detail.assignments.length}</span>
            </div>
          </div>
        </DrawerContent>
      </Drawer>
    </div>
  )
}
