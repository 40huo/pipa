import { createContext, memo, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { Outlet, useNavigate, useRouterState } from "@tanstack/react-router"
import { useQueryClient } from "@tanstack/react-query"
import { Activity, Bot, CalendarCheck, Columns3, Inbox, ListChecks, MessageSquare, RotateCw, Settings } from "lucide-react"
import { ScreenShell, ScreenShellMark } from "@/components/arc/screen-shell/screen-shell"
import type { ScreenShellHeader, ScreenShellSection } from "@/components/arc/screen-shell/screen-shell"
import { Alert } from "@/components/arc/alert/alert"
import { Button } from "@/components/arc/button/button"
import { Dialog, DialogContent } from "@/components/arc/dialog/dialog"
import { AgentStatusPill } from "@/components/AgentStatusPill.tsx"
import { CommandLauncher } from "@/components/CommandLauncher.tsx"
import { NewTaskForm } from "@/components/NewTaskForm.tsx"
import { ThemeToggle } from "@/components/ThemeToggle.tsx"
import { useDisconnected, useInboxUpdates } from "@/lib/live.ts"
import { qk, useSnapshot } from "@/lib/queries.ts"
import styles from "./AppShell.module.css"

const COLLAPSED_KEY = "pipa-sidebar-collapsed"
const collapseListeners = new Set<() => void>()

function subscribeCollapse(fn: () => void) {
  collapseListeners.add(fn)
  return () => { collapseListeners.delete(fn) }
}

function readCollapsed() {
  if (typeof window === "undefined") return false
  return localStorage.getItem(COLLAPSED_KEY) === "1"
}

function writeCollapsed(next: boolean) {
  if (typeof window === "undefined") return
  localStorage.setItem(COLLAPSED_KEY, next ? "1" : "0")
  collapseListeners.forEach((fn) => fn())
}

function vaultName(path?: string) {
  if (!path) return "未配置"
  const parts = path.split(/[\\/]+/).filter(Boolean)
  return parts.at(-1) ?? path
}

function isEditable(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT"
}

const ShellContext = createContext<{
  setHeader: (header: ScreenShellHeader | null) => void
  openNewTask: () => void
}>({
  setHeader: () => {},
  openNewTask: () => {},
})

export function useSetShellHeader() {
  return useContext(ShellContext).setHeader
}

export function useOpenNewTask() {
  return useContext(ShellContext).openNewTask
}

/** 保持 <Outlet /> 与外壳解耦：TaskBoard 更新看板顶栏时不会反过来递归触发自己重渲染。 */
const MemoOutlet = memo(function MemoOutlet() {
  return <Outlet />
})

const ROUTE_TITLES: Record<string, string> = {
  "/board": "任务看板",
  "/chat": "Router 对话",
  "/roles": "角色定制",
}

/** 整个应用的唯一持久化壳：跨路由维持左侧栏滚动与折叠态、SSE 断线告警、⌘K 与顶栏状态胶囊。 */
export function AppShell() {
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { data: snap, isError, isFetching } = useSnapshot()
  const disconnected = useDisconnected()
  const inbox = useInboxUpdates()

  const collapsed = useSyncExternalStore(subscribeCollapse, readCollapsed, () => false)
  const [customHeader, setCustomHeader] = useState<ScreenShellHeader | null>(null)
  const [commandOpen, setCommandOpen] = useState(false)
  const [newTaskOpen, setNewTaskOpen] = useState(false)

  const pending = snap?.decisions.filter((d) => d.status === "pending").length ?? 0
  const runningAssignments = snap?.assignments.filter((a) => a.status === "running") ?? []
  const unreadInbox = inbox.notifications.filter((n) => !inbox.read.has(n.id)).length

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault()
        setCommandOpen((open) => !open)
        return
      }
      if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key === "[") {
        if (isEditable(event.target) || (event.target instanceof HTMLElement && event.target.closest("[role=dialog], [role=menu]"))) return
        event.preventDefault()
        writeCollapsed(!readCollapsed())
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [])

  const openNewTask = useCallback(() => setNewTaskOpen(true), [])
  const shellContextValue = useMemo(() => ({ setHeader: setCustomHeader, openNewTask }), [openNewTask])

  const nav = useMemo(() => [
    { id: "/", label: "今日", icon: CalendarCheck, count: pending || undefined },
    { id: "/board", label: "任务", icon: Columns3, count: snap?.tasks.length || undefined },
    { id: "/chat", label: "Router 对话", icon: MessageSquare, dot: snap?.system.routerBusy || undefined },
    { id: "/inbox", label: "收件箱", icon: Inbox, count: unreadInbox || undefined },
  ], [pending, snap?.tasks.length, snap?.system.routerBusy, unreadInbox])

  const sections = useMemo<ScreenShellSection[]>(() => {
    const taskTitle = new Map((snap?.tasks ?? []).map((t) => [t.id, t.title]))
    const list: ScreenShellSection[] = []
    if (runningAssignments.length > 0) {
      list.push({
        id: "running",
        label: "正在执行",
        icon: Activity,
        defaultOpen: true,
        items: runningAssignments.map((run) => ({
          id: `/tasks/${encodeURIComponent(run.taskId)}`,
          label: taskTitle.get(run.taskId) ?? run.taskId,
          icon: Activity,
          tone: "sky" as const,
        })),
      })
    }
    list.push({
      id: "manage",
      label: "管理",
      collapsible: false,
      items: [
        { id: "/roles", label: "角色", icon: Bot },
        { id: "/audit", label: "审计", icon: ListChecks },
        { id: "/settings", label: "设置", icon: Settings },
      ],
    })
    return list
  }, [snap?.tasks, runningAssignments])

  const active = pathname.startsWith("/tasks/")
    ? (sections[0]?.items.some((item) => item.id === pathname) ? pathname : "/board")
    : pathname
  const isBoardRoute = pathname === "/board"
  const isTaskRoute = pathname.startsWith("/tasks/")
  const fallbackTitle = isBoardRoute ? "任务看板" : (ROUTE_TITLES[pathname] ?? null)
  const baseHeader: ScreenShellHeader = customHeader ?? { title: fallbackTitle }
  const mergedHeader: ScreenShellHeader = {
    ...baseHeader,
    actions: (
      <>
        {baseHeader.actions}
        <AgentStatusPill />
        <ThemeToggle />
      </>
    ),
  }

  const sidebarFooter = snap ? (
    <div className={styles.footerMeta}>
      <div className={styles.footerRow}>
        <span className={styles.footerPath} title={snap.vault}>{vaultName(snap.vault)}</span>
        <span className={styles.footerSlots}>{runningAssignments.length}/{snap.system.maxWorkers} Worker</span>
      </div>
    </div>
  ) : undefined

  const fullBleedScroll = pathname === "/chat" || isBoardRoute || isTaskRoute

  return (
    <ShellContext.Provider value={shellContextValue}>
      <div className="h-svh">
        <ScreenShell
          workspace={{
            name: "pipa",
            mark: <ScreenShellMark name="pipa" variant="seed" size={22} />,
          }}
          className={styles.shell}
          variant="inset"
          aria-label="pipa 工作区"
          nav={nav}
          sections={sections}
          activeId={active}
          onNavigate={(id) => void navigate({ to: id })}
          collapsed={collapsed}
          onCollapsedChange={writeCollapsed}
          search={{
            placeholder: "搜索或命令…",
            shortcut: "⌘K",
            hotkey: false,
            onOpen: () => setCommandOpen(true),
          }}
          sidebarFooter={sidebarFooter}
          scroll={false}
          padding="none"
          header={mergedHeader}
        >
          {(disconnected || isError) && (
            <div className={styles.alertWrap}>
              <Alert tone="warning" title={disconnected ? "与内核的连接已断开" : "暂时无法刷新内核状态"}>
                <Button size="sm" variant="ghost" disabled={isFetching} onClick={() => void qc.invalidateQueries({ queryKey: qk.state })}>
                  <RotateCw size={14} aria-hidden="true" />重试
                </Button>
              </Alert>
            </div>
          )}
          <div className={fullBleedScroll ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "min-h-0 flex-1 overflow-y-auto"}>
            <MemoOutlet />
          </div>
        </ScreenShell>

        <CommandLauncher open={commandOpen} onOpenChange={setCommandOpen} onNewTask={openNewTask} />

        <Dialog open={newTaskOpen} onOpenChange={setNewTaskOpen}>
          <DialogContent title="新建任务" description="先记到 vault，再决定要不要立刻派给 Worker。">
            <NewTaskForm onSuccess={() => setNewTaskOpen(false)} />
          </DialogContent>
        </Dialog>
      </div>
    </ShellContext.Provider>
  )
}
