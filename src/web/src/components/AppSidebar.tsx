import { Link } from "@tanstack/react-router";
import {
  FolderKanban,
  KeyRound,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
} from "lucide-react";
import { cn } from "@/lib/utils.ts";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Kbd, KbdGroup } from "@/components/ui/kbd.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip.tsx";
import { StatusDot } from "./StatusDot.tsx";
import { ThemeToggle } from "./ThemeToggle.tsx";
import type { useAppShell } from "./useAppShell.tsx";

export function AppSidebar({
  connected, chatStreams, pathname, toggleSidebar, setMobileMenuOpen, setCommandOpen,
  setNewProjectOpen, setAuthOpen, theme, handleThemeChange, authNeeded, activeProjects, inboxBadge,
  anyChatRunning, navItems, studioNavItems, activeStudioTab, isRail, inMobileDrawer = false,
}: ReturnType<typeof useAppShell>["sidebar"] & { isRail: boolean; inMobileDrawer?: boolean }) {
  return (
    <div className="flex h-full flex-col bg-sidebar text-sidebar-foreground">
      {/* 顶栏 Brand：全站统一 h-11 (44px) 齐平底线 */}
      <div
        className={cn(
          "flex h-11 shrink-0 items-center border-b border-sidebar-border",
          isRail ? "justify-center px-1.5" : "justify-between px-2.5",
        )}
      >
        <Link
          to="/chat"
          onClick={() => inMobileDrawer && setMobileMenuOpen(false)}
          className="flex min-w-0 items-center gap-2 text-foreground no-underline"
        >
          <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-primary text-xs font-semibold text-primary-foreground">
            P
          </span>
          {!isRail ? (
            <span className="truncate text-[13.5px] font-semibold tracking-tight">PiPa</span>
          ) : null}
        </Link>

        {!isRail && !inMobileDrawer ? (
          <div className="flex items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="打开命令面板"
                    onClick={() => setCommandOpen(true)}
                  />
                }
              >
                <Search />
              </TooltipTrigger>
              <TooltipPopup side="bottom">命令面板 (⌘K)</TooltipPopup>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="折叠侧栏"
                    onClick={toggleSidebar}
                  />
                }
              >
                <PanelLeftClose />
              </TooltipTrigger>
              <TooltipPopup side="bottom">折叠侧栏 ([)</TooltipPopup>
            </Tooltip>
          </div>
        ) : null}
      </div>

      {/* Rail 态展开按钮 */}
      {isRail ? (
        <div className="flex justify-center border-b border-sidebar-border py-1.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label="展开侧栏"
                  onClick={toggleSidebar}
                />
              }
            >
              <PanelLeftOpen />
            </TooltipTrigger>
            <TooltipPopup side="right">展开侧栏 ([)</TooltipPopup>
          </Tooltip>
        </div>
      ) : null}

      {/* 紧凑主导航区 */}
      <ScrollArea className="min-h-0 flex-1">
        <nav aria-label="主导航" className="flex flex-col px-2 py-1.5">
          <div className="flex flex-col gap-0.5">
            {navItems.map((item) => {
              const IconComp = item.icon;
              const linkEl = (
                <Link
                  key={item.key}
                  to={item.to}
                  onClick={() => inMobileDrawer && setMobileMenuOpen(false)}
                  aria-current={item.active ? "page" : undefined}
                  className={cn(
                    "relative flex items-center rounded-md text-[13px] no-underline transition-colors",
                    isRail ? "mx-auto size-8 justify-center" : "h-7 gap-2 px-2",
                    item.active
                      ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
                      : "text-sidebar-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground",
                  )}
                >
                  <IconComp className="size-3.5 shrink-0" strokeWidth={1.75} />
                  {!isRail ? <span className="min-w-0 flex-1 truncate">{item.label}</span> : null}
                  {item.key === "chat" && anyChatRunning ? (
                    <span
                      className={cn(
                        "size-1.5 rounded-full bg-info",
                        isRail && "absolute top-1.5 right-1.5",
                      )}
                      aria-label="运行中"
                    />
                  ) : null}
                  {item.key === "inbox" && inboxBadge.kind !== "none" ? (
                    isRail ? (
                      <span
                        className={cn(
                          "absolute top-1.5 right-1.5 size-1.5 rounded-full",
                          inboxBadge.kind === "decision" ? "bg-destructive" : "bg-muted-foreground",
                        )}
                        aria-label={inboxBadge.tooltip}
                      />
                    ) : (
                      <Badge
                        variant={inboxBadge.kind === "decision" ? "destructive" : "secondary"}
                        size="sm"
                        className="ms-auto font-mono tabular-nums"
                      >
                        {inboxBadge.count}
                      </Badge>
                    )
                  ) : null}
                </Link>
              );

              if (isRail) {
                return (
                  <Tooltip key={item.key}>
                    <TooltipTrigger render={linkEl} />
                    <TooltipPopup side="right">
                      {item.key === "inbox" ? inboxBadge.tooltip : item.label}
                    </TooltipPopup>
                  </Tooltip>
                );
              }
              return linkEl;
            })}
          </div>

          {/* 项目分区 */}
          <div className="mt-3 flex flex-col gap-0.5">
            {isRail ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Link
                      to="/projects"
                      aria-current={pathname.startsWith("/projects") ? "page" : undefined}
                      className={cn(
                        "mx-auto flex size-8 items-center justify-center rounded-md no-underline transition-colors",
                        pathname.startsWith("/projects")
                          ? "bg-sidebar-accent text-sidebar-accent-foreground"
                          : "text-sidebar-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground",
                      )}
                    />
                  }
                >
                  <FolderKanban className="size-3.5" strokeWidth={1.75} />
                </TooltipTrigger>
                <TooltipPopup side="right">项目</TooltipPopup>
              </Tooltip>
            ) : (
              <>
                <div className="mb-1 flex items-center justify-between px-2">
                  <Link
                    to="/projects"
                    onClick={() => inMobileDrawer && setMobileMenuOpen(false)}
                    className="text-[11px] font-medium text-muted-foreground no-underline hover:text-foreground"
                  >
                    项目
                  </Link>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="size-5"
                    aria-label="新建项目"
                    onClick={() => {
                      if (inMobileDrawer) setMobileMenuOpen(false);
                      setNewProjectOpen(true);
                    }}
                  >
                    <Plus />
                  </Button>
                </div>
                {activeProjects.slice(0, 8).map((proj) => {
                  const isActive = pathname.startsWith(`/projects/${proj.id}`);
                  const threadRunning = Boolean(chatStreams[`project:${proj.id}`]?.active);
                  return (
                    <div
                      key={proj.id}
                      className={cn(
                        "group flex h-7 items-center justify-between rounded-md px-2 text-[13px] transition-colors",
                        isActive
                          ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
                          : "text-sidebar-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground",
                      )}
                    >
                      <Link
                        to="/projects/$projectId/overview"
                        params={{ projectId: proj.id }}
                        onClick={() => inMobileDrawer && setMobileMenuOpen(false)}
                        className="flex min-w-0 flex-1 items-center gap-2 text-inherit no-underline"
                      >
                        <FolderKanban className="size-3.5 shrink-0 opacity-75" strokeWidth={1.75} />
                        <span className="truncate">{proj.title}</span>
                        {threadRunning ? (
                          <span className="size-1.5 shrink-0 rounded-full bg-info" />
                        ) : null}
                      </Link>
                      <Link
                        to="/projects/$projectId/chat"
                        params={{ projectId: proj.id }}
                        onClick={() => inMobileDrawer && setMobileMenuOpen(false)}
                        className="hidden size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground group-hover:inline-flex"
                        aria-label={`进入 ${proj.title} 对话`}
                        title="打开项目对话"
                      >
                        <MessageSquare className="size-3" />
                      </Link>
                    </div>
                  );
                })}
                {activeProjects.length > 8 ? (
                  <Link
                    to="/projects"
                    onClick={() => inMobileDrawer && setMobileMenuOpen(false)}
                    className="flex h-7 items-center px-2 text-xs text-muted-foreground no-underline hover:text-foreground"
                  >
                    全部项目（<span className="font-mono tabular-nums">{activeProjects.length}</span>）
                  </Link>
                ) : activeProjects.length === 0 ? (
                  <button
                    type="button"
                    onClick={() => setNewProjectOpen(true)}
                    className="flex h-7 w-full cursor-pointer items-center rounded-md px-2 text-left text-xs text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
                  >
                    新建第一个项目…
                  </button>
                ) : null}
              </>
            )}
          </div>

          {/* 配置分区：直接平铺 5 个一级入口 */}
          <div className="mt-3 flex flex-col gap-0.5">
            {!isRail ? (
              <div className="mb-1 px-2 text-[11px] font-medium text-muted-foreground">配置</div>
            ) : null}
            {studioNavItems.map((item) => {
              const IconComp = item.icon;
              const isActive = activeStudioTab === item.tab;
              const studioLink = (
                <Link
                  key={item.tab}
                  to="/studio/$tab"
                  params={{ tab: item.tab }}
                  onClick={() => inMobileDrawer && setMobileMenuOpen(false)}
                  aria-label={isRail ? item.label : undefined}
                  aria-current={isActive ? "page" : undefined}
                  className={cn(
                    "flex items-center rounded-md text-[13px] no-underline transition-colors",
                    isRail ? "mx-auto size-8 justify-center" : "h-7 gap-2 px-2",
                    isActive
                      ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
                      : "text-sidebar-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground",
                  )}
                >
                  <IconComp className="size-3.5 shrink-0" strokeWidth={1.75} />
                  {!isRail ? <span className="truncate">{item.label}</span> : null}
                </Link>
              );
              return isRail ? (
                <Tooltip key={item.tab}>
                  <TooltipTrigger render={studioLink} />
                  <TooltipPopup side="right">{item.label}</TooltipPopup>
                </Tooltip>
              ) : (
                studioLink
              );
            })}
          </div>
        </nav>
      </ScrollArea>

      {/* 底部精简状态条 */}
      <div className="shrink-0 border-t border-sidebar-border px-2.5 py-2">
        {isRail ? (
          <div className="flex flex-col items-center gap-1.5">
            <Tooltip>
              <TooltipTrigger
                render={
                  <span className="flex size-6 items-center justify-center">
                    <StatusDot
                      status={connected ? "online" : "degraded"}
                      showLabel={false}
                      pulse={!connected}
                    />
                  </span>
                }
              />
              <TooltipPopup side="right">
                {connected ? "实时连接正常" : "正在重连"}
              </TooltipPopup>
            </Tooltip>
            <ThemeToggle theme={theme} onChange={handleThemeChange} size="icon-xs" side="right" />
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="配置访问令牌"
                    onClick={() => setAuthOpen(true)}
                  />
                }
              >
                <KeyRound className={authNeeded ? "text-warning-foreground" : undefined} />
              </TooltipTrigger>
              <TooltipPopup side="right">
                {authNeeded ? "需要访问令牌" : "访问令牌"}
              </TooltipPopup>
            </Tooltip>
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <StatusDot
                status={connected ? "online" : "degraded"}
                label={connected ? "已连接" : "重连中"}
                pulse={!connected}
              />
              <div className="flex items-center gap-0.5">
                <ThemeToggle theme={theme} onChange={handleThemeChange} size="icon-xs" side="top" />
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label="配置访问令牌"
                        onClick={() => setAuthOpen(true)}
                      />
                    }
                  >
                    <KeyRound className={authNeeded ? "text-warning-foreground" : undefined} />
                  </TooltipTrigger>
                  <TooltipPopup side="top">
                    {authNeeded ? "需要配置访问令牌" : "访问令牌"}
                  </TooltipPopup>
                </Tooltip>
              </div>
            </div>
            {!inMobileDrawer ? (
              <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <span className="inline-flex items-center gap-1">
                  <Kbd>[</Kbd>
                  <span>折叠</span>
                </span>
                <span>·</span>
                <button
                  type="button"
                  onClick={() => setCommandOpen(true)}
                  className="inline-flex cursor-pointer items-center gap-1 hover:text-foreground"
                >
                  <KbdGroup>
                    <Kbd>⌘</Kbd>
                    <Kbd>K</Kbd>
                  </KbdGroup>
                  <span>命令</span>
                </button>
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
