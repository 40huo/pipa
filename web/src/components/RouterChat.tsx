import { useEffect, useLayoutEffect, useMemo, useRef, useState, type SVGProps } from "react"
import { Link } from "@tanstack/react-router"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { ArrowDown, Bot, CalendarClock, CheckCircle2, MessageSquare, Moon, PanelRight, Search, X } from "lucide-react"
import type { ModelsInfo, SlashCommandView, TaskView } from "@server/web/contract.ts"
import { ScreenShellButton, type ScreenShellHeader } from "@/components/arc/screen-shell/screen-shell"
import { Alert } from "@/components/arc/alert/alert"
import { ContextWindow, type ContextModel } from "@/components/arc/context-window/context-window"
import { SearchField } from "@/components/arc/search-field/search-field"
import SegmentedControl from "@/components/arc/segmented-control/segmented-control"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/arc/tabs/tabs"
import { Timeline, type TimelineEvent } from "@/components/arc/timeline/timeline"
import { AiComposer, type ComposerCommand, type ComposerModel } from "@/components/arc/blocks/ai-composer/ai-composer"
import { CoalescedIdleRow, DayDivider, LiveAssistantRow, PromptBubble, StreamTurnRow } from "@/components/AgentStream.tsx"
import { useSetShellHeader } from "@/components/AppShell.tsx"
import { InlineAskCard } from "@/components/InlineAskCard.tsx"
import { providerMark } from "@/components/provider-mark.tsx"
import { post } from "@/lib/api.ts"
import { useDisconnected, useLiveText, useLiveThinking, useLiveTools, useRouterError, useRouterStream } from "@/lib/live.ts"
import { qk, useModels, useRouterInfo, useSnapshot } from "@/lib/queries.ts"
import { toast } from "@/lib/toast.ts"
import {
  argsSummary,
  coalesceTurns,
  formatDayLabel,
  formatDurationMs,
  formatTokens,
  groupTurns,
  isCluster,
  sliceTurnsWindow,
  sumTurnsUsage,
  toolLabel,
  type TurnFilter,
} from "@/lib/transcript.ts"
import streamStyles from "./AgentStream.module.css"
import styles from "./RouterChat.module.css"

const INSPECTOR_KEY = "pipa-router-inspector"
const INSPECTOR_TAB_KEY = "pipa-router-inspector-tab"
const LOAD_BATCH = 15

function readInspectorPref() {
  if (typeof window === "undefined") return true
  const saved = localStorage.getItem(INSPECTOR_KEY)
  if (saved === "0") return false
  if (saved === "1") return true
  return window.innerWidth >= 1024
}

function readInspectorTab() {
  if (typeof window === "undefined") return "toc"
  const saved = localStorage.getItem(INSPECTOR_TAB_KEY)
  return saved === "schedules" || saved === "workers" ? saved : "toc"
}

function formatClockElapsed(ms: number) {
  if (!Number.isFinite(ms) || ms < 0) return ""
  const sec = Math.floor(ms / 1000)
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${m}:${String(s).padStart(2, "0")}`
}

/** 日程脉冲的显示名：优先取唤醒标签（人在 vault 里写的中文），没有就用 id。 */
function scheduleName(wake: string | undefined, id: string): string {
  const tag = wake?.replace(/^\[|\]$/g, "").trim()
  return tag || id
}

function categoryLabel(category: string) {
  if (category === "scheduled") return "定时"
  if (category === "idle") return "闲时"
  if (category === "event") return "事件"
  return "对话"
}

function CurrentContextMark(props: SVGProps<SVGSVGElement> & { title?: string }) {
  return <Bot {...props} aria-hidden="true" />
}

/** Router 对话：单行顶栏过滤、内联提问、工作日志轨与三页检查器。命令与模型全部来自 pi SDK。 */
export function RouterChat() {
  const qc = useQueryClient()
  const setShellHeader = useSetShellHeader()
  const { data: info, isLoading: routerLoading } = useRouterInfo()
  const { data: snap, dataUpdatedAt } = useSnapshot()
  const { data: modelsInfo } = useModels()
  const disconnected = useDisconnected()

  const liveText = useLiveText()
  const liveThinking = useLiveThinking()
  const liveTools = useLiveTools()
  const liveStream = useRouterStream()
  const routerError = useRouterError()

  const [draft, setDraft] = useState("")
  const [filter, setFilter] = useState<TurnFilter>("focus")
  const [query, setQuery] = useState("")
  const [searchOpen, setSearchOpen] = useState(false)
  const [extraLoaded, setExtraLoaded] = useState(0)
  const [selectedDay, setSelectedDay] = useState<string | null>(null)
  const [inspectorOpen, setInspectorOpen] = useState(readInspectorPref)
  const [inspectorTab, setInspectorTab] = useState(readInspectorTab)
  const [highlightedId, setHighlightedId] = useState<string | null>(null)
  const [optimisticPrompt, setOptimisticPrompt] = useState<{ text: string; baseCount: number } | null>(null)
  const [showJump, setShowJump] = useState(false)
  const [tickNow, setTickNow] = useState(Date.now)
  const [liveSince, setLiveSince] = useState<number | undefined>(undefined)

  const scrollerRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const stuckRef = useRef(true)
  const initialAnchoredRef = useRef(false)
  const prependAnchorRef = useRef<{ height: number; top: number } | null>(null)
  const highlightTimerRef = useRef<number>(0)

  const busy = !disconnected && Boolean(snap?.system.routerBusy || liveStream.busy)
  const commands = useMemo(() => info?.commands ?? [], [info?.commands])
  const rawItems = info?.transcript ?? []
  const schedules = snap?.schedules ?? []
  const turns = useMemo(() => groupTurns(rawItems, { detectWakeup: true, schedules }), [rawItems, schedules])
  const taskMap = useMemo(() => new Map<string, TaskView>((snap?.tasks ?? []).map((task) => [task.id, task])), [snap?.tasks])
  const globalAsks = useMemo(() => (snap?.decisions ?? []).filter((decision) => decision.status === "pending" && !decision.taskId), [snap?.decisions])
  const runningWorkers = useMemo(() => (snap?.assignments ?? []).filter((assignment) => assignment.status === "running"), [snap?.assignments])
  const counts = useMemo(() => ({
    all: turns.length,
    scheduled: turns.filter((turn) => turn.category === "scheduled").length,
    idle: turns.filter((turn) => turn.category === "idle").length,
  }), [turns])

  useEffect(() => {
    if (runningWorkers.length === 0 && !busy) return
    setTickNow(Date.now())
    const id = window.setInterval(() => setTickNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [runningWorkers.length, busy])

  useEffect(() => {
    if (busy) setLiveSince((current) => current ?? Date.now())
    else setLiveSince(undefined)
  }, [busy])

  useEffect(() => {
    if (searchOpen) window.requestAnimationFrame(() => searchRef.current?.focus())
    else setQuery("")
  }, [searchOpen])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        event.preventDefault()
        setSearchOpen(true)
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [])

  useEffect(() => () => window.clearTimeout(highlightTimerRef.current), [])

  // 粘底期间内容高度变化（字体加载、表格排版、实时输出）自动维持在最底。
  useEffect(() => {
    const scroller = scrollerRef.current
    const content = contentRef.current
    if (!scroller || !content || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => {
      if (stuckRef.current && !prependAnchorRef.current) scroller.scrollTop = scroller.scrollHeight
    })
    observer.observe(content)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!optimisticPrompt) return
    if (turns.length > optimisticPrompt.baseCount) setOptimisticPrompt(null)
  }, [optimisticPrompt, turns.length])

  const windowSlice = useMemo(() => sliceTurnsWindow(turns, {
    today: snap?.today,
    filter,
    query,
    extraLoaded,
    selectedDay,
    minTodayTurns: 6,
    fallbackCount: 8,
  }), [turns, snap?.today, filter, query, extraLoaded, selectedDay])

  const timeline = useMemo(
    () => filter === "focus" && !windowSlice.searching ? coalesceTurns(windowSlice.visibleTurns) : windowSlice.visibleTurns,
    [filter, windowSlice.searching, windowSlice.visibleTurns],
  )

  const totalUsage = useMemo(() => sumTurnsUsage(turns), [turns])
  const cacheBase = totalUsage.input + totalUsage.cacheRead
  const cacheRate = cacheBase > 0 ? Math.round((totalUsage.cacheRead / cacheBase) * 100) : 0
  const lastDuration = turns.at(-1)?.durationMs ?? 0

  const modelId = modelsInfo?.current ?? info?.model ?? snap?.system.model ?? ""
  const currentModel = useMemo(() => {
    const found = modelsInfo?.models.find((model) => model.ref === modelId)
    if (found) return found
    return modelId ? { ref: modelId, label: modelId, provider: "", reasoning: false } : undefined
  }, [modelsInfo, modelId])

  const composerModels = useMemo<ComposerModel[]>(() => (modelsInfo?.models ?? []).map((model) => {
    const Mark = providerMark(model.provider)
    return { id: model.ref, name: model.label, note: model.provider, mark: <Mark aria-hidden="true" /> }
  }), [modelsInfo?.models])
  const composerModel = composerModels.find((model) => model.id === modelId) ?? composerModels[0]
  const composerCommands = useMemo<ComposerCommand[]>(
    () => commands.map((command: SlashCommandView) => ({ name: command.name, description: command.description, argumentHint: command.argumentHint, source: command.source })),
    [commands],
  )

  const contextUsage = info?.contextUsage
  const contextModels = useMemo<ContextModel[]>(() => {
    if (!contextUsage?.contextWindow) return []
    return [{
      id: "current",
      name: currentModel?.label ?? "当前模型",
      window: contextUsage.contextWindow,
      reserve: 0,
      mark: CurrentContextMark,
    }]
  }, [contextUsage?.contextWindow, currentModel?.label])
  const contextItems = useMemo(() => contextUsage && contextUsage.tokens !== null && contextUsage.tokens > 0
    ? [{ id: "session", category: "messages" as const, label: "会话上下文", tokens: contextUsage.tokens }]
    : [], [contextUsage])

  const toggleInspector = () => {
    setInspectorOpen((prev) => {
      const next = !prev
      if (typeof window !== "undefined") localStorage.setItem(INSPECTOR_KEY, next ? "1" : "0")
      return next
    })
  }

  const changeInspectorTab = (value: string) => {
    setInspectorTab(value)
    if (typeof window !== "undefined") localStorage.setItem(INSPECTOR_TAB_KEY, value)
  }

  const headerMeta = useMemo(() => {
    if (routerLoading && turns.length === 0) return "加载中"
    if (windowSlice.searching) return `匹配 ${windowSlice.visibleTurns.length} 轮`
    if (windowSlice.hiddenCount > 0) return `已显 ${windowSlice.visibleTurns.length} 轮 · 更早 ${windowSlice.hiddenCount} 轮`
    return turns.length > 0 ? `共 ${turns.length} 轮` : "就绪"
  }, [routerLoading, turns.length, windowSlice.searching, windowSlice.visibleTurns.length, windowSlice.hiddenCount])

  useLayoutEffect(() => {
    const header: ScreenShellHeader = {
      title: "Router",
      meta: headerMeta,
      actions: (
        <>
          <SegmentedControl
            className={styles.headerFilters}
            label="记录筛选"
            value={filter}
            onValueChange={(value) => setFilter(value as TurnFilter)}
            options={[
              { value: "focus", label: "聚焦" },
              { value: "all", label: "全部", accessory: <span className={styles.headerCount}>{counts.all}</span> },
              { value: "scheduled", label: "定时", accessory: <span className={styles.headerCount}>{counts.scheduled}</span> },
              { value: "idle", label: "闲时", accessory: <span className={styles.headerCount}>{counts.idle}</span> },
            ]}
          />
          <ScreenShellButton variant={searchOpen ? "secondary" : "ghost"} onClick={() => setSearchOpen((open) => !open)} aria-pressed={searchOpen} aria-label="搜索历史（⌘F）">
            <Search size={14} strokeWidth={1.75} aria-hidden="true" />
          </ScreenShellButton>
          <ScreenShellButton variant={inspectorOpen ? "secondary" : "ghost"} onClick={toggleInspector} aria-pressed={inspectorOpen}>
            <PanelRight size={14} strokeWidth={1.75} aria-hidden="true" />
            台账{!inspectorOpen && globalAsks.length > 0 ? ` (${globalAsks.length})` : ""}
          </ScreenShellButton>
        </>
      ),
      below: searchOpen ? (
        <div className={styles.searchRow}>
          <div className={styles.searchFieldWrap}>
            <SearchField ref={searchRef} label="搜索历史" value={query} onValueChange={setQuery}
              placeholder="过滤历史 / T-编号 / 标签…" />
          </div>
          <button type="button" className={styles.searchClose} aria-label="关闭搜索" onClick={() => setSearchOpen(false)}>
            <X size={14} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
      ) : undefined,
    }
    setShellHeader(header)
  }, [setShellHeader, headerMeta, filter, counts, searchOpen, inspectorOpen, globalAsks.length, query])

  useLayoutEffect(() => () => setShellHeader(null), [setShellHeader])

  // 向上加载更早历史时锚定当前阅读位置；首次载入与流式更新时粘底。
  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    if (prependAnchorRef.current) {
      const { height, top } = prependAnchorRef.current
      prependAnchorRef.current = null
      scroller.scrollTop = top + (scroller.scrollHeight - height)
      return
    }
    if (!initialAnchoredRef.current && turns.length > 0) {
      initialAnchoredRef.current = true
      scroller.scrollTop = scroller.scrollHeight
      stuckRef.current = true
      setShowJump(false)
      return
    }
    if (stuckRef.current) scroller.scrollTop = scroller.scrollHeight
  }, [timeline.length, liveText, liveThinking, liveTools.length, optimisticPrompt, turns.length, globalAsks.length])

  const sendMessage = useMutation({
    mutationFn: ({ text, mode }: { text: string; mode: "auto" | "steer" }) => post("/api/router/message", { text, mode }),
    onSuccess: (_, { text, mode }) => {
      setDraft((current) => current.trim() === text ? "" : current)
      if (mode === "auto") setOptimisticPrompt({ text, baseCount: turns.length })
      else toast.add({ type: "info", title: "已作为插话送达 Router" })
      stuckRef.current = true
      setShowJump(false)
      void qc.invalidateQueries({ queryKey: qk.router })
    },
    onError: (error: Error) => toast.add({ type: "error", title: "发送失败", description: error.message }),
  })

  const abortRouter = useMutation({
    mutationFn: () => post("/api/router/abort"),
    onSuccess: () => toast.add({ type: "info", title: "已请求停止 Router" }),
    onError: (error: Error) => toast.add({ type: "error", title: "停止失败", description: error.message }),
  })

  const changeModel = useMutation({
    mutationFn: (ref: string) => post("/api/router/model", { ref }),
    onSuccess: (_, ref) => {
      qc.setQueryData<ModelsInfo>(qk.models, (current) => current && { ...current, current: ref })
      void qc.invalidateQueries({ queryKey: qk.models })
    },
    onError: (error: Error) => toast.add({ type: "error", title: "切换模型失败", description: error.message }),
  })

  const submitDisabled = disconnected || sendMessage.isPending || changeModel.isPending

  function handleSend() {
    const text = draft.trim()
    if (!text || submitDisabled) return
    sendMessage.mutate({ text, mode: busy ? "steer" : "auto" })
  }

  function handleLoadOlder(count: number) {
    const scroller = scrollerRef.current
    if (scroller) prependAnchorRef.current = { height: scroller.scrollHeight, top: scroller.scrollTop }
    stuckRef.current = false
    setExtraLoaded((value) => value + count)
  }

  function jumpToTurn(turnId: string, dayKey?: string) {
    if (dayKey) setSelectedDay(dayKey)
    stuckRef.current = false
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const element = document.getElementById(turnId)
        if (!element) return
        element.scrollIntoView({ behavior: "smooth", block: "center" })
        setHighlightedId(turnId)
        window.clearTimeout(highlightTimerRef.current)
        highlightTimerRef.current = window.setTimeout(() => setHighlightedId(null), 1300)
      })
    })
  }

  function beginEdit(text: string) {
    setDraft(text)
    inputRef.current?.focus()
    setShowJump(false)
    stuckRef.current = false
    window.requestAnimationFrame(() => scrollerRef.current?.scrollTo({ top: scrollerRef.current.scrollHeight, behavior: "smooth" }))
  }

  function handleScroll() {
    const scroller = scrollerRef.current
    if (!scroller) return
    const atBottom = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 24
    stuckRef.current = atBottom
    setShowJump(!atBottom)
  }

  function scrollToLatest() {
    const scroller = scrollerRef.current
    if (!scroller) return
    stuckRef.current = true
    setShowJump(false)
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" })
  }

  // 忙碌时 Esc 停止当前轮；输入框自己先处理命令浮层与 Esc，不会重复触发。
  useEffect(() => {
    if (!busy) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return
      const target = event.target
      if (target instanceof HTMLElement && target.closest('[role="menu"], [role="dialog"], [role="listbox"]')) return
      event.preventDefault()
      abortRouter.mutate()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [busy, abortRouter.mutate])

  const hasLiveTail = busy || Boolean(liveText.trim()) || Boolean(liveThinking.trim()) || liveTools.length > 0
  const elapsed = liveSince ? Math.max(0, tickNow - liveSince) : 0
  const activeTool = [...liveTools].reverse().find((call) => !call.end)
  const activeDetail = activeTool ? argsSummary(activeTool.args, activeTool.name) : ""
  const liveActivity = activeTool ? `${toolLabel(activeTool.name)}${activeDetail ? ` · ${activeDetail}` : ""}` : "思考中"
  const waitingQuestion = globalAsks[0]?.question.split("\n")[0]?.trim().slice(0, 38) ?? ""

  /* ---------- 目录时间线：与对话流同一套聚合，聚簇的 id 才能被跳转到 ---------- */
  const directoryEntries = useMemo(() => {
    const filtered = filter === "focus" || filter === "all" ? turns : turns.filter((turn) => turn.category === filter)
    return coalesceTurns(filtered)
  }, [turns, filter])
  const timelineEvents = useMemo<TimelineEvent[]>(() => {
    const events: TimelineEvent[] = []
    for (const entry of directoryEntries) {
      if (!entry.date || entry.date === "更早") continue
      const category = entry.category
      const Icon = category === "idle" ? Moon : category === "scheduled" ? CalendarClock : category === "event" ? CheckCircle2 : MessageSquare
      const at = entry.time ? `${entry.date}T${entry.time}:00` : `${entry.date}T00:00:00`
      const title = isCluster(entry) ? `${entry.tag} × ${entry.turns.length} · ${entry.summary}` : entry.summary || entry.outline
      events.push({
        id: entry.id,
        at,
        title,
        meta: categoryLabel(category),
        icon: <Icon size={12} strokeWidth={1.75} aria-hidden="true" />,
        tone: !isCluster(entry) && entry.outcome === "error" ? "danger" : category === "event" ? "success" : "neutral",
        detail: (
          <button type="button" className={styles.timelineJump} onClick={() => jumpToTurn(entry.id, entry.date)}>
            跳到这一轮
          </button>
        ),
      })
    }
    return events
  }, [directoryEntries])
  const olderEntries = useMemo(() => directoryEntries.filter((entry) => !entry.date || entry.date === "更早"), [directoryEntries])
  const timeZone = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone, [])

  const renderEntry = (entry: (typeof timeline)[number]) =>
    isCluster(entry)
      ? <CoalescedIdleRow key={entry.id} cluster={entry} taskMap={taskMap} highlighted={highlightedId === entry.id} />
      : <StreamTurnRow key={entry.id} turn={entry} taskMap={taskMap} highlighted={highlightedId === entry.id} onEditUser={beginEdit} />

  return (
    <div className={streamStyles.shell}>
      <div className={streamStyles.mainCol}>
        <div className={streamStyles.streamBody}>
          <div ref={scrollerRef} className={streamStyles.scroller} onScroll={handleScroll}>
            <div ref={contentRef} className={streamStyles.streamInner}>
              {windowSlice.hiddenCount > 0 && !windowSlice.searching && (
                <div className={streamStyles.olderBar}>
                  <span>更早 {windowSlice.hiddenDaysCount} 天（{windowSlice.hiddenCount} 轮）</span>
                  <button type="button" className={streamStyles.olderLink} onClick={() => handleLoadOlder(Math.min(LOAD_BATCH, windowSlice.hiddenCount))}>
                    加载前 {Math.min(LOAD_BATCH, windowSlice.hiddenCount)} 轮
                  </button>
                  {windowSlice.hiddenCount <= 60 && (
                    <button type="button" className={streamStyles.olderLink} onClick={() => handleLoadOlder(windowSlice.hiddenCount)}>全部展开</button>
                  )}
                </div>
              )}

              {windowSlice.searching && (
                <div className={streamStyles.olderBar}>
                  <span>跨全量历史检索 “{query.trim()}”，共命中 {windowSlice.visibleTurns.length} 轮</span>
                  <button type="button" className={streamStyles.olderLink} onClick={() => setQuery("")}>退出搜索</button>
                </div>
              )}

              {routerError && <Alert tone="danger" title="Router 最近一轮执行出错">{routerError}</Alert>}

              {timeline.length === 0 && !hasLiveTail && !optimisticPrompt && globalAsks.length === 0 ? (
                <div className={styles.emptyPane}>
                  <h2 className={styles.emptyTitle}>
                    {windowSlice.searching ? "没有匹配的历史记录" : filter === "scheduled" || filter === "idle" ? "这一类还没有运行记录" : "Router 已就绪"}
                  </h2>
                  <p className={styles.emptyDesc}>
                    {windowSlice.searching
                      ? "试试换个关键词，或直接输入任务编号（如 T-20261129-05）。"
                      : commands.length > 0
                        ? "直接描述要做的事，或输入 / 调用 vault 中配置的命令。"
                        : "直接描述要做的事；也可以在 Obsidian 的 90-Meta/prompts 里添加命令模板。"}
                  </p>
                </div>
              ) : (
                <>
                  {timeline.map((entry, index) => {
                    const date = entry.date
                    const previous = index > 0 ? timeline[index - 1].date : undefined
                    const showDay = index === 0 || date !== previous
                    return (
                      <div key={entry.id} className={styles.entry}>
                        {showDay && date !== undefined && <DayDivider label={formatDayLabel(date, snap?.today)} />}
                        {renderEntry(entry)}
                      </div>
                    )
                  })}

                  {optimisticPrompt && <PromptBubble text={optimisticPrompt.text} taskMap={taskMap} pending />}

                  {hasLiveTail && (
                    <LiveAssistantRow
                      thinking={liveThinking}
                      text={liveText}
                      tools={liveTools}
                      busy={busy}
                      waitingLabel="Router 正在思考并调取状态…"
                      taskMap={taskMap}
                    />
                  )}
                </>
              )}

              {globalAsks.length > 0 && (
                <InlineAskCard decisions={globalAsks} taskMap={taskMap} busy={disconnected}
                  onAnswer={(payload, decisionId) => {
                    void post(`/api/decisions/${decisionId}/answer`, { answer: payload }).then(() => {
                      toast.add({ title: "已提交回答" })
                      void qc.invalidateQueries({ queryKey: qk.state })
                    }).catch((error: Error) => toast.add({ title: "提交失败", description: error.message, type: "error" }))
                  }} />
              )}
            </div>
          </div>

          {showJump && (
            <button type="button" className={streamStyles.jumpBtn} onClick={scrollToLatest}>
              <ArrowDown size={13} strokeWidth={1.75} aria-hidden="true" />最新消息
            </button>
          )}
        </div>

        <div className={styles.dock}>
          <div className={styles.dockInner}>
            {busy && (
              <div className={styles.liveBar} role="status" aria-live="polite">
                <span className={styles.liveOrb} aria-hidden="true" />
                <span className={styles.liveText}><b>Router</b> 正在{liveActivity} · {formatDurationMs(Math.max(1000, elapsed))} · 发送即插话</span>
                <button type="button" className={styles.stopButton} onClick={() => abortRouter.mutate()} disabled={abortRouter.isPending}>
                  停止 <kbd>Esc</kbd>
                </button>
              </div>
            )}
            {!busy && globalAsks.length > 0 && (
              <div className={styles.waitingBar}>
                <span className={styles.waitingDot} aria-hidden="true" />
                <span className={styles.liveText}><b>Router</b> 在等你回答{waitingQuestion ? `：${waitingQuestion}${globalAsks[0]!.question.length > 38 ? "…" : ""}` : ""}</span>
                <button type="button" className={styles.stopButton} onClick={() => document.getElementById("inline-ask")?.scrollIntoView({ behavior: "smooth", block: "center" })}>去回答</button>
              </div>
            )}
            <AiComposer
              value={draft}
              onChange={setDraft}
              onSend={handleSend}
              onStop={() => abortRouter.mutate()}
              commands={composerCommands}
              models={composerModels}
              model={composerModel}
              onModel={(ref) => { if (ref !== modelId && !submitDisabled) changeModel.mutate(ref) }}
              inputRef={inputRef}
              disabled={disconnected}
              busy={busy}
              run={liveStream.round}
              contextUsage={contextUsage}
              placeholder={commands.length > 0 ? "给 Router 发消息，/ 调用命令" : "给 Router 发消息"}
            />
          </div>
        </div>
      </div>

      {inspectorOpen && (
        <>
          <button type="button" className={streamStyles.inspectorScrim} aria-label="收起检查器" onClick={toggleInspector} />
          <aside className={styles.inspector} aria-label="Router 检查器">
            <Tabs value={inspectorTab} onValueChange={changeInspectorTab} className={styles.inspectorTabs}>
              <TabsList className={styles.tabList} aria-label="检查器视图">
                <TabsTrigger value="toc">目录</TabsTrigger>
                <TabsTrigger value="schedules">日程</TabsTrigger>
                <TabsTrigger value="workers">Worker</TabsTrigger>
              </TabsList>

              <TabsContent value="toc" className={styles.tabPanel}>
                <div className={styles.tabScroll}>
                  {timelineEvents.length > 0 ? (
                    <Timeline
                      events={timelineEvents}
                      now={tickNow}
                      label="活动目录"
                      timeZone={timeZone}
                      locale="zh-CN"
                      headingLevel={4}
                      className={styles.timeline}
                      onSelect={(id) => {
                        const entry = directoryEntries.find((item) => item.id === id)
                        jumpToTurn(id, entry?.date)
                      }}
                    />
                  ) : <p className={styles.quietNote}>还没有可定位的对话节点。</p>}
                  {olderEntries.length > 0 && (
                    <div className={styles.olderGroup}>
                      <div className={styles.olderHead}><span>更早</span><span>{olderEntries.length} 条</span></div>
                      {olderEntries.map((entry) => (
                        <button key={entry.id} type="button" className={styles.olderTurn} onClick={() => jumpToTurn(entry.id, "更早")}>
                          <span>{entry.time || "···"}</span>
                          <span>{isCluster(entry) ? `${entry.tag} × ${entry.turns.length}` : entry.summary || entry.outline}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </TabsContent>

              <TabsContent value="schedules" className={styles.tabPanel}>
                <div className={styles.tabScroll}>
                  {schedules.length > 0 ? schedules.map(({ def, nextRun, disabled }) => (
                    <div key={def.id} className={styles.schedRow} data-disabled={disabled || undefined}>
                      <span className={styles.schedName}>
                        <span className={styles.schedDot} data-kind={def.idle ? "idle" : def.wake ? "scheduled" : "event"} aria-hidden="true" />
                        {scheduleName(def.wake, def.id)}
                      </span>
                      <span className={styles.schedNext}>{def.idle?.windows?.join(" / ") ?? nextRun ?? (def.window ? `窗口 ${def.window}` : "—")}</span>
                    </div>
                  )) : <p className={styles.quietNote}>还没有配置日程。</p>}
                  <p className={styles.readonlyNote}>只读。手动运行与修改在「设置 · 日程」。</p>
                  <Link to="/settings" className={styles.settingsLink}><CalendarClock size={13} strokeWidth={1.75} aria-hidden="true" />去设置管理</Link>
                </div>
              </TabsContent>

              <TabsContent value="workers" className={styles.tabPanel}>
                <div className={styles.tabScroll}>
                  <div className={styles.workerHead}>
                    <span>运行中</span>
                    <span className={styles.mono}>{runningWorkers.length} / {snap?.system.maxWorkers ?? 0}</span>
                  </div>
                  {runningWorkers.length > 0 ? runningWorkers.map((run) => {
                    const task = taskMap.get(run.taskId)
                    const age = Math.max(0, tickNow - dataUpdatedAt)
                    const elapsedMs = snap?.now && run.startedAt ? Date.parse(`${snap.now}Z`) - Date.parse(`${run.startedAt}Z`) + age : NaN
                    return (
                      <Link key={run.id} to="/tasks/$id" params={{ id: run.taskId }} className={styles.workerLink}>
                        <div className={styles.workerTop}><span>{run.taskId} · {run.role}</span><span className={styles.mono}>{Number.isFinite(elapsedMs) ? formatClockElapsed(elapsedMs) : "运行中"}</span></div>
                        <span className={styles.workerTitle}>{task?.title ?? run.taskId}</span>
                      </Link>
                    )
                  }) : (
                    <div className={styles.emptyWorkers}>
                      <Bot size={18} strokeWidth={1.75} aria-hidden="true" />
                      <span>当前没有运行中的 Worker</span>
                    </div>
                  )}
                </div>
              </TabsContent>
            </Tabs>

            {contextUsage && contextItems.length > 0 && contextModels.length > 0 && (
              <div className={styles.contextSection}>
                <ContextWindow
                  key={`${contextUsage.tokens ?? "unknown"}-${contextUsage.contextWindow}`}
                  readOnly
                  models={contextModels}
                  defaultModelId="current"
                  items={contextItems}
                  turns={[]}
                  files={[]}
                  className={styles.contextWindow}
                />
              </div>
            )}

            {(totalUsage.input > 0 || totalUsage.output > 0 || cacheBase > 0 || lastDuration > 0) && (
              <div className={streamStyles.telemetryGrid} aria-label="会话用量统计">
                {totalUsage.input > 0 && <><span>累计输入</span><span className={streamStyles.telemetryVal}>{formatTokens(totalUsage.input)} tok</span></>}
                {totalUsage.output > 0 && <><span>累计输出</span><span className={streamStyles.telemetryVal}>{formatTokens(totalUsage.output)} tok</span></>}
                {cacheBase > 0 && <><span>缓存命中</span><span className={streamStyles.telemetryVal}>{cacheRate}%</span></>}
                {lastDuration > 0 && <><span>末轮耗时</span><span className={streamStyles.telemetryVal}>{formatDurationMs(lastDuration)}</span></>}
              </div>
            )}
          </aside>
        </>
      )}
    </div>
  )
}