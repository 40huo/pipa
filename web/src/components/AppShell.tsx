import { Outlet, Link, useRouterState } from "@tanstack/react-router"
import type { CSSProperties } from "react"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar"
import { Separator } from "@/components/ui/separator"
import { Badge } from "@/components/ui/badge"
import { Spinner } from "@/components/ui/spinner"
import { TooltipProvider } from "@/components/ui/tooltip"
import { BirdIcon, CalendarCheckIcon, Columns3Icon, MessageSquareIcon, SettingsIcon } from "lucide-react"
import { useSnapshot } from "@/lib/queries.ts"
import { NotifyBell } from "./NotifyBell.tsx"
import { ThemeToggle } from "./ThemeToggle.tsx"

// 参考 shadcn dashboard-01：宽度与 header 高度走令牌，页面里用 h-(--header-height) 引用。
const SHELL_VARS = {
  "--sidebar-width": "calc(var(--spacing) * 72)",
  "--header-height": "calc(var(--spacing) * 12)",
} as CSSProperties

const MAIN_NAV = [
  { to: "/", label: "今日", icon: CalendarCheckIcon },
  { to: "/board", label: "看板", icon: Columns3Icon },
  { to: "/chat", label: "对话", icon: MessageSquareIcon },
] as const

const SECONDARY_NAV = [{ to: "/settings", label: "设置", icon: SettingsIcon }] as const

const TITLES: Record<string, string> = {
  "/": "今日",
  "/board": "看板",
  "/chat": "对话",
  "/settings": "设置",
}

function pageTitle(pathname: string): string {
  if (TITLES[pathname]) return TITLES[pathname]
  if (pathname.startsWith("/tasks/")) return "任务"
  return "pipa"
}

function NavLink({ to, label, icon: Icon }: { to: string; label: string; icon: typeof CalendarCheckIcon }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const isActive = to === "/" ? pathname === "/" : pathname === to || pathname.startsWith(`${to}/`)
  return (
    <SidebarMenuItem>
      <SidebarMenuButton isActive={isActive} tooltip={label} render={<Link to={to} />}>
        <Icon />
        <span>{label}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  )
}

export function AppShell() {
  const { data: snap } = useSnapshot()
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const pending = snap?.decisions.filter((d) => d.status === "pending").length ?? 0
  const routerBusy = snap?.system.routerBusy ?? false

  return (
    <TooltipProvider>
      <SidebarProvider style={SHELL_VARS} className="h-svh overflow-hidden">
        <Sidebar variant="inset" collapsible="icon">
          <SidebarHeader>
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton
                  render={<Link to="/" />}
                  className="data-[slot=sidebar-menu-button]:p-1.5!"
                >
                  <BirdIcon className="size-5!" />
                  <span className="text-base font-semibold">pipa</span>
                  {routerBusy && <Spinner className="ml-auto group-data-[collapsible=icon]:hidden" />}
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarHeader>
          <SidebarContent>
            <SidebarGroup>
              <SidebarGroupContent className="flex flex-col gap-2">
                <SidebarMenu>
                  {MAIN_NAV.map((item) => (
                    <NavLink key={item.to} {...item} />
                  ))}
                </SidebarMenu>
                {pending > 0 && (
                  <SidebarMenu>
                    <SidebarMenuItem>
                      <SidebarMenuButton render={<Link to="/" />} tooltip="等你决定">
                        <CalendarCheckIcon />
                        <span>等你决定</span>
                        <SidebarMenuBadge>{pending}</SidebarMenuBadge>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  </SidebarMenu>
                )}
              </SidebarGroupContent>
            </SidebarGroup>
            <SidebarGroup className="mt-auto">
              <SidebarGroupContent>
                <SidebarMenu>
                  {SECONDARY_NAV.map((item) => (
                    <NavLink key={item.to} {...item} />
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          </SidebarContent>
          <SidebarFooter>
            {snap?.vault && (
              <p
                className="group-data-[collapsible=icon]:hidden truncate px-2 pb-1 font-mono text-[11px] text-muted-foreground"
                title={snap.vault}
              >
                {snap.vault}
              </p>
            )}
          </SidebarFooter>
        </Sidebar>
        {/* wrapper 限高，inset 由 flex 拉伸（含 md 外边距），header 常驻、内容区内滚。 */}
        <SidebarInset className="overflow-hidden">
          <header className="flex h-(--header-height) shrink-0 items-center gap-2 border-b transition-[width,height] ease-linear group-has-data-[collapsible=icon]/sidebar-wrapper:h-(--header-height)">
            <div className="flex w-full items-center gap-1 px-4 lg:gap-2 lg:px-6">
              <SidebarTrigger className="-ml-1" />
              <Separator orientation="vertical" className="mx-2 data-[orientation=vertical]:h-4" />
              <h1 className="text-base font-medium">{pageTitle(pathname)}</h1>
              {snap?.today && <span className="font-mono text-xs text-muted-foreground">{snap.today}</span>}
              <div className="ml-auto flex items-center gap-2">
                {routerBusy && (
                  <Badge variant="secondary" className="gap-1.5">
                    <Spinner className="size-3" />
                    Router 思考中
                  </Badge>
                )}
                <NotifyBell />
                <ThemeToggle />
              </div>
            </div>
          </header>
          {/* inset 限高，header 常驻；路由切换的淡入由 tw-animate-css 提供。 */}
          <main key={pathname} className="min-h-0 flex-1 animate-in fade-in overflow-y-auto duration-150">
            <Outlet />
          </main>
        </SidebarInset>
      </SidebarProvider>
    </TooltipProvider>
  )
}
