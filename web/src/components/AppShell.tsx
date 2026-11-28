import type { ReactNode } from "react"
import { Outlet, useMatch, useNavigate, useRouterState } from "@tanstack/react-router"
import { useQueryClient } from "@tanstack/react-query"
import { CalendarCheck, Columns3, Inbox, MessageSquare, Settings, ListChecks, RotateCw } from "lucide-react"
import { ScreenShell } from "@/components/arc/screen-shell/screen-shell"
import type { ScreenShellHeader } from "@/components/arc/screen-shell/screen-shell"
import { Alert } from "@/components/arc/alert/alert"
import { Button } from "@/components/arc/button/button"
import { Badge } from "@/components/arc/badge/badge"
import { useDisconnected } from "@/lib/live.ts"
import { useSnapshot } from "@/lib/queries.ts"
import { ThemeToggle } from "./ThemeToggle.tsx"
import styles from "./AppShell.module.css"

const pages = [
  { id: "/", label: "今日", icon: CalendarCheck },
  { id: "/board", label: "任务", icon: Columns3 },
  { id: "/chat", label: "Router 对话", icon: MessageSquare },
  { id: "/inbox", label: "收件箱", icon: Inbox },
  { id: "/audit", label: "审计", icon: ListChecks },
  { id: "/settings", label: "设置", icon: Settings },
] as const

export function WorkspaceShell({ header, children }: { header: ScreenShellHeader; children: ReactNode }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { data: snap, isError, isFetching } = useSnapshot()
  const disconnected = useDisconnected()
  const pending = snap?.decisions.filter((d) => d.status === "pending").length
  const active = pathname.startsWith("/tasks/") ? "/board" : pathname

  return (
    <ScreenShell workspace={{ name: "pipa", mark: <span className={styles.mark} aria-hidden="true">p</span> }}
      className={styles.shell} variant="flat" aria-label="pipa 工作区"
      nav={pages.map((page) => ({ ...page, count: page.id === "/" ? pending || undefined : undefined }))}
      activeId={active} onNavigate={(id) => void navigate({ to: id })} search={false}
      scroll={false} padding="none"
      header={{ ...header, actions: <>
        {header.actions}
        {!disconnected && !isError && snap && (
          <Badge size="sm" dot tone={snap.system.routerBusy ? "info" : "success"}>
            {snap.system.routerBusy ? "Router 运行中" : "Router 就绪"}
          </Badge>
        )}
        <ThemeToggle />
      </> }}>
      {(disconnected || isError) && (
        <Alert tone="warning" title={disconnected ? "与内核的连接已断开" : "暂时无法刷新内核状态"}>
          <Button size="sm" variant="ghost" disabled={isFetching}
            onClick={() => void qc.invalidateQueries()}><RotateCw size={14} />重试</Button>
        </Alert>
      )}
      {children}
    </ScreenShell>
  )
}

export function AppShell() {
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const taskWorkspace = useMatch({ from: "/_task-workspace", shouldThrow: false })
  if (taskWorkspace) return <div className="h-svh"><Outlet /></div>

  const title = pathname === "/" ? null : pages.find((page) => page.id === pathname)?.label ?? "pipa"
  return (
    <div className="h-svh">
      <WorkspaceShell header={{ title }}>
        <div className={pathname === "/chat" ? "min-h-0 flex-1 overflow-hidden" : "min-h-0 flex-1 overflow-y-auto"}>
          <Outlet />
        </div>
      </WorkspaceShell>
    </div>
  )
}
