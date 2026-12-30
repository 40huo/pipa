// 全站单壳层 App Shell（左侧可折叠 Sidebar Rail + 移动端抽屉/底栏 + ⌘K 命令面板）
// 严格遵循 v3.4 规范：
// - 全站仅「待决 (Now)」保留唯一强提醒数字徽标
// - 展开 248px / 折叠 Rail 64px（快捷键 [ 切换，持久化至 localStorage）
// - < 768px 隐藏侧栏，转为精简顶栏 + 滑出 Drawer + 底部 5 项 Tab 栏
import type { AgentRole, Project } from "@pipa/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  BellDot,
  BookOpen,
  CheckSquare,
  FolderKanban,
  KeyRound,
  Menu,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  SlidersHorizontal,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { api, qk } from "../lib/query.ts";
import { getStoredToken, RpcError, setStoredToken } from "../lib/rpc.ts";
import { useWs } from "../lib/ws-context.tsx";
import { Badge } from "./arc/badge/badge.tsx";
import { Button } from "./arc/button/button.tsx";
import { CommandPalette, type CommandItem } from "./arc/command-palette/command-palette.tsx";
import { Dialog, DialogContent } from "./arc/dialog/dialog.tsx";
import { Drawer, DrawerContent } from "./arc/drawer/drawer.tsx";
import { FormField } from "./arc/form-field/form-field.tsx";
import { Kbd } from "./arc/kbd/kbd.tsx";
import { PasswordField } from "./arc/password-field/password-field.tsx";
import { StatusDot } from "./arc/status-dot/status-dot.tsx";
import { ThemeSwitch, type Theme } from "./arc/theme-switch/theme-switch.tsx";
import { Tooltip } from "./arc/tooltip/tooltip.tsx";
import { CreateProjectDialog } from "./CreateProjectDialog.tsx";
import { CreateTaskDialog } from "./CreateTaskDialog.tsx";
import { ONBOARDING_STORAGE_KEY, OnboardingDialog } from "./OnboardingDialog.tsx";

const SIDEBAR_KEY = "pipa_v34_sidebar_collapsed";
const THEME_KEY = "pipa_v3_theme";

function readSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_KEY) === "1";
  } catch {
    return false;
  }
}

function subscribeSidebar(listener: () => void): () => void {
  window.addEventListener("storage", listener);
  window.addEventListener("pipa:sidebar", listener);
  return () => {
    window.removeEventListener("storage", listener);
    window.removeEventListener("pipa:sidebar", listener);
  };
}

function setSidebarCollapsed(next: boolean): void {
  try {
    localStorage.setItem(SIDEBAR_KEY, next ? "1" : "0");
    window.dispatchEvent(new Event("pipa:sidebar"));
  } catch {
    // 隐私模式忽略
  }
}

export interface AppShellProps {
  children: ReactNode;
}

export function AppShell({ children }: AppShellProps) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { connected, chatStreams, updatePresenceContext } = useWs();
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  const collapsed = useSyncExternalStore(
    subscribeSidebar,
    readSidebarCollapsed,
    () => false,
  );

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [tokenInput, setTokenInput] = useState(() => getStoredToken());
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [theme, setTheme] = useState<Theme>("light");

  // 初始化主题
  useEffect(() => {
    try {
      const saved = localStorage.getItem(THEME_KEY);
      const next: Theme =
        saved === "dark" || saved === "light"
          ? saved
          : window.matchMedia("(prefers-color-scheme: dark)").matches
            ? "dark"
            : "light";
      setTheme(next);
      document.documentElement.dataset.theme = next;
    } catch {
      // 忽略存储限制
    }
  }, []);

  const handleThemeChange = (next: Theme) => {
    setTheme(next);
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      // 忽略存储限制
    }
  };

  // 全局核心快照查询
  const nowQuery = useQuery({
    queryKey: qk.now(),
    queryFn: api.now,
    retry: (count, err) => {
      if (err instanceof RpcError && err.status === 401) return false;
      return count < 1;
    },
  });
  const rolesQuery = useQuery({
    queryKey: qk.roles(),
    queryFn: api.roles,
    retry: false,
  });
  const projectsQuery = useQuery({
    queryKey: qk.projects(),
    queryFn: api.projects,
    retry: false,
  });
  const docsQuery = useQuery({
    queryKey: qk.docsList(),
    queryFn: api.docsList,
    retry: false,
  });
  const llmQuery = useQuery({
    queryKey: qk.llm(),
    queryFn: api.llm,
    retry: false,
  });

  const authNeeded =
    nowQuery.error instanceof RpcError && nowQuery.error.status === 401;

  // 首次启动且无模型时弹出轻量引导
  useEffect(() => {
    if (!llmQuery.data || !rolesQuery.data) return;
    try {
      if (localStorage.getItem(ONBOARDING_STORAGE_KEY) === "1") return;
    } catch {
      return;
    }
    if (!llmQuery.data.activeProviderId && llmQuery.data.providers.length === 0) {
      setOnboardingOpen(true);
    }
  }, [llmQuery.data, rolesQuery.data]);

  // 同步当前所在视图给后端在场感知（含 v3.4 新增 chat / projects）
  useEffect(() => {
    const view: "chat" | "projects" | "now" | "docs" | "tasks" | "studio" = pathname.startsWith("/projects")
      ? "projects"
      : pathname.startsWith("/now")
        ? "now"
        : pathname.startsWith("/docs")
          ? "docs"
          : pathname.startsWith("/tasks")
            ? "tasks"
            : pathname.startsWith("/studio")
              ? "studio"
              : "chat";
    updatePresenceContext({
      activeView: view,
      conciergeOpen: view === "chat",
    });
  }, [pathname, updatePresenceContext]);

  // 全局快捷键：⌘K / Ctrl+K 打开命令面板；[ 折叠侧栏
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCommandOpen((v) => !v);
        return;
      }
      if (e.key === "[" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const target = e.target as HTMLElement | null;
        const tag = target?.tagName?.toLowerCase();
        if (
          tag === "input" ||
          tag === "textarea" ||
          tag === "select" ||
          target?.isContentEditable
        ) {
          return;
        }
        e.preventDefault();
        setSidebarCollapsed(!readSidebarCollapsed());
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const projects: Project[] = projectsQuery.data ?? nowQuery.data?.projects ?? [];
  const roles: AgentRole[] = rolesQuery.data ?? [];
  const activeProjects = useMemo(
    () =>
      [...projects]
        .filter((p) => p.status === "active")
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [projects],
  );

  // 全站唯一强提醒数字徽标：仅限 Now 待决事项
  const nowBadgeCount = useMemo(() => {
    const snap = nowQuery.data;
    if (!snap) return 0;
    const needsHumanTasks = snap.pendingTasks.filter(
      (t) =>
        t.status === "in_review" ||
        (t.status === "waiting" &&
          (t.waitReason === "needs_human" || t.waitReason === "failed")),
    ).length;
    return (
      snap.gates.length +
      needsHumanTasks +
      snap.pendingReports.length +
      snap.proposedRules.length +
      snap.unknownReceipts.length +
      snap.auditAlerts.length
    );
  }, [nowQuery.data]);

  const anyChatRunning = useMemo(
    () => Object.values(chatStreams).some((s) => s.active),
    [chatStreams],
  );

  const navItems = [
    { key: "chat", label: "对话", to: "/chat" as const, icon: MessageSquare, active: pathname === "/" || pathname.startsWith("/chat") },
    { key: "now", label: "待决", to: "/now" as const, icon: BellDot, active: pathname.startsWith("/now") },
    { key: "tasks", label: "任务", to: "/tasks" as const, icon: CheckSquare, active: pathname.startsWith("/tasks") },
    { key: "docs", label: "文档", to: "/docs" as const, icon: BookOpen, active: pathname.startsWith("/docs") },
  ];

  const commandItems = useMemo<CommandItem[]>(() => {
    const items: CommandItem[] = [
      { id: "nav-chat", label: "对话（总管家）", group: "导航", keywords: ["chat", "concierge"], icon: <MessageSquare className="h-4 w-4" /> },
      { id: "nav-now", label: "今日待决", group: "导航", keywords: ["now", "gates", "approve"], icon: <BellDot className="h-4 w-4" /> },
      { id: "nav-projects", label: "全部项目空间", group: "导航", keywords: ["projects"], icon: <FolderKanban className="h-4 w-4" /> },
      { id: "nav-tasks", label: "全部任务台账", group: "导航", keywords: ["tasks", "board"], icon: <CheckSquare className="h-4 w-4" /> },
      { id: "nav-docs", label: "通用知识库", group: "导航", keywords: ["docs", "markdown"], icon: <BookOpen className="h-4 w-4" /> },
      { id: "nav-studio", label: "工作台配置", group: "导航", keywords: ["studio", "roles", "models"], icon: <SlidersHorizontal className="h-4 w-4" /> },
      { id: "act-new-task", label: "新建任务", group: "快捷操作", keywords: ["create", "task"], icon: <Plus className="h-4 w-4" /> },
      { id: "act-new-project", label: "新建项目空间", group: "快捷操作", keywords: ["create", "project"], icon: <Plus className="h-4 w-4" /> },
      { id: "act-theme", label: theme === "dark" ? "切换为亮色主题" : "切换为暗色主题", group: "快捷操作", keywords: ["theme", "dark", "light"] },
      { id: "act-token", label: "配置访问令牌", group: "快捷操作", keywords: ["token", "auth"], icon: <KeyRound className="h-4 w-4" /> },
    ];
    for (const p of activeProjects.slice(0, 12)) {
      items.push({
        id: `proj:${p.id}`,
        label: p.title,
        group: "项目",
        keywords: [p.slug, p.description],
        icon: <FolderKanban className="h-4 w-4" />,
      });
    }
    for (const d of (docsQuery.data ?? []).slice(0, 20)) {
      items.push({
        id: `doc:${d.uri}`,
        label: d.title || d.uri,
        group: "文档",
        keywords: [d.uri, ...d.tags],
        icon: <BookOpen className="h-4 w-4" />,
      });
    }
    return items;
  }, [activeProjects, docsQuery.data, theme]);

  const handleCommandSelect = (item: CommandItem) => {
    setCommandOpen(false);
    if (item.id === "nav-chat") void navigate({ to: "/chat" });
    else if (item.id === "nav-now") void navigate({ to: "/now" });
    else if (item.id === "nav-projects") void navigate({ to: "/projects" });
    else if (item.id === "nav-tasks") void navigate({ to: "/tasks" });
    else if (item.id === "nav-docs") void navigate({ to: "/docs" });
    else if (item.id === "nav-studio") void navigate({ to: "/studio/$tab", params: { tab: "agents" } });
    else if (item.id === "act-new-task") setNewTaskOpen(true);
    else if (item.id === "act-new-project") setNewProjectOpen(true);
    else if (item.id === "act-theme") handleThemeChange(theme === "dark" ? "light" : "dark");
    else if (item.id === "act-token") setAuthOpen(true);
    else if (item.id.startsWith("proj:")) {
      void navigate({ to: "/projects/$projectId/overview", params: { projectId: item.id.slice(5) } });
    } else if (item.id.startsWith("doc:")) {
      void navigate({ to: "/docs", search: { uri: item.id.slice(4) } });
    }
  };

  const renderSidebarBody = (isRail: boolean, inMobileDrawer = false) => (
    <div className="flex h-full flex-col bg-[var(--surface)]">
      {/* 顶栏 Brand */}
      <div
        className={`flex h-[52px] shrink-0 items-center border-b border-[var(--border-subtle)] ${
          isRail ? "justify-center px-2" : "justify-between px-3.5"
        }`}
      >
        <Link
          to="/chat"
          onClick={() => inMobileDrawer && setMobileMenuOpen(false)}
          className="flex min-w-0 items-center gap-2.5 text-[var(--foreground)] no-underline"
        >
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--accent)] text-sm font-medium text-[var(--accent-foreground)]">
            P
          </span>
          {!isRail ? (
            <span className="truncate font-[var(--font-display)] text-[15px] font-medium">
              PiPa
            </span>
          ) : null}
        </Link>

        {!isRail ? (
          <div className="flex items-center gap-1">
            {!inMobileDrawer ? (
              <Tooltip content="命令面板 (⌘K)">
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  onClick={() => setCommandOpen(true)}
                  aria-label="打开命令面板"
                >
                  <Search className="h-4 w-4" />
                </Button>
              </Tooltip>
            ) : null}
            {!inMobileDrawer ? (
              <Tooltip content="折叠侧栏 ([)">
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  onClick={() => setSidebarCollapsed(true)}
                  aria-label="折叠侧栏"
                >
                  <PanelLeftClose className="h-4 w-4" />
                </Button>
              </Tooltip>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* 展开按钮（Rail 态） */}
      {isRail ? (
        <div className="flex justify-center py-2">
          <Tooltip content="展开侧栏 ([)" side="right">
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              onClick={() => setSidebarCollapsed(false)}
              aria-label="展开侧栏"
            >
              <PanelLeftOpen className="h-4 w-4" />
            </Button>
          </Tooltip>
        </div>
      ) : null}

      {/* 主导航区 */}
      <nav aria-label="主导航" className="flex-1 overflow-y-auto px-2 py-2 pipa-scroll-thin space-y-5">
        <div className="space-y-0.5">
          {navItems.map((item) => {
            const IconComp = item.icon;
            const linkEl = (
              <Link
                key={item.key}
                to={item.to}
                onClick={() => inMobileDrawer && setMobileMenuOpen(false)}
                aria-current={item.active ? "page" : undefined}
                className={`relative flex items-center rounded-lg text-sm transition-colors no-underline ${
                  isRail ? "mx-auto h-10 w-10 justify-center" : "h-9 gap-2.5 px-2.5"
                } ${
                  item.active
                    ? "bg-[var(--surface-muted)] font-medium text-[var(--foreground)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--surface-muted)]/60 hover:text-[var(--foreground)]"
                }`}
              >
                <IconComp className="h-4 w-4 shrink-0" strokeWidth={1.75} />
                {!isRail ? <span className="min-w-0 flex-1 truncate">{item.label}</span> : null}
                {item.key === "chat" && anyChatRunning ? (
                  <span
                    className={`h-1.5 w-1.5 rounded-full bg-[var(--info)] ${isRail ? "absolute top-2 right-2" : ""}`}
                    aria-label="运行中"
                  />
                ) : null}
                {item.key === "now" && nowBadgeCount > 0 ? (
                  isRail ? (
                    <span
                      className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-[var(--danger)]"
                      aria-label={`${nowBadgeCount} 项待决`}
                    />
                  ) : (
                    <Badge size="sm" tone="danger">
                      <span className="pipa-num">{nowBadgeCount}</span>
                    </Badge>
                  )
                ) : null}
              </Link>
            );
            return isRail ? (
              <Tooltip key={item.key} content={item.label} side="right">
                {linkEl}
              </Tooltip>
            ) : (
              linkEl
            );
          })}
        </div>

        {/* 项目快速区 */}
        <div className="space-y-1">
          {isRail ? (
            <Tooltip content="项目" side="right">
              <Link
                to="/projects"
                aria-current={pathname.startsWith("/projects") ? "page" : undefined}
                className={`mx-auto flex h-10 w-10 items-center justify-center rounded-lg no-underline transition-colors ${
                  pathname.startsWith("/projects")
                    ? "bg-[var(--surface-muted)] text-[var(--foreground)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--surface-muted)]/60 hover:text-[var(--foreground)]"
                }`}
              >
                <FolderKanban className="h-4 w-4" strokeWidth={1.75} />
              </Link>
            </Tooltip>
          ) : (
            <>
              <div className="flex items-center justify-between px-2.5 py-1">
                <Link
                  to="/projects"
                  onClick={() => inMobileDrawer && setMobileMenuOpen(false)}
                  className="text-xs font-medium text-[var(--text-muted)] hover:text-[var(--foreground)] no-underline"
                >
                  项目
                </Link>
                <button
                  type="button"
                  onClick={() => {
                    if (inMobileDrawer) setMobileMenuOpen(false);
                    setNewProjectOpen(true);
                  }}
                  aria-label="新建项目"
                  className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--surface-muted)] hover:text-[var(--foreground)]"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="space-y-0.5">
                {activeProjects.slice(0, 6).map((proj) => {
                  const isActive = pathname.startsWith(`/projects/${proj.id}`);
                  const threadRunning = Boolean(chatStreams[`project:${proj.id}`]?.active);
                  return (
                    <div
                      key={proj.id}
                      className={`group flex h-8 items-center justify-between rounded-lg px-2.5 text-sm transition-colors ${
                        isActive
                          ? "bg-[var(--surface-muted)] font-medium text-[var(--foreground)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--surface-muted)]/60 hover:text-[var(--foreground)]"
                      }`}
                    >
                      <Link
                        to="/projects/$projectId/overview"
                        params={{ projectId: proj.id }}
                        onClick={() => inMobileDrawer && setMobileMenuOpen(false)}
                        className="flex min-w-0 flex-1 items-center gap-2 no-underline text-inherit"
                      >
                        <FolderKanban className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                        <span className="truncate">{proj.title}</span>
                        {threadRunning ? (
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--info)]" />
                        ) : null}
                      </Link>
                      <Link
                        to="/projects/$projectId/chat"
                        params={{ projectId: proj.id }}
                        onClick={() => inMobileDrawer && setMobileMenuOpen(false)}
                        className="hidden h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--surface-raised)] hover:text-[var(--foreground)] group-hover:inline-flex"
                        aria-label={`进入 ${proj.title} 对话`}
                        title="打开项目对话"
                      >
                        <MessageSquare className="h-3 w-3" />
                      </Link>
                    </div>
                  );
                })}
                {activeProjects.length > 6 ? (
                  <Link
                    to="/projects"
                    onClick={() => inMobileDrawer && setMobileMenuOpen(false)}
                    className="block px-2.5 py-1 text-xs text-[var(--text-muted)] hover:text-[var(--foreground)] no-underline"
                  >
                    全部项目（<span className="pipa-num">{activeProjects.length}</span>）
                  </Link>
                ) : activeProjects.length === 0 ? (
                  <button
                    type="button"
                    onClick={() => setNewProjectOpen(true)}
                    className="w-full cursor-pointer rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--text-muted)] hover:bg-[var(--surface-muted)]/60 hover:text-[var(--foreground)]"
                  >
                    新建第一个项目…
                  </button>
                ) : null}
              </div>
            </>
          )}
        </div>

        {/* 配置区 */}
        <div className="space-y-0.5">
          {!isRail ? (
            <div className="px-2.5 py-1 text-xs font-medium text-[var(--text-muted)]">配置</div>
          ) : null}
          {(() => {
            const studioEl = (
              <Link
                to="/studio/$tab"
                params={{ tab: "agents" }}
                onClick={() => inMobileDrawer && setMobileMenuOpen(false)}
                aria-current={pathname.startsWith("/studio") ? "page" : undefined}
                className={`flex items-center rounded-lg text-sm transition-colors no-underline ${
                  isRail ? "mx-auto h-10 w-10 justify-center" : "h-9 gap-2.5 px-2.5"
                } ${
                  pathname.startsWith("/studio")
                    ? "bg-[var(--surface-muted)] font-medium text-[var(--foreground)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--surface-muted)]/60 hover:text-[var(--foreground)]"
                }`}
              >
                <SlidersHorizontal className="h-4 w-4 shrink-0" strokeWidth={1.75} />
                {!isRail ? <span className="truncate">工作台</span> : null}
              </Link>
            );
            return isRail ? (
              <Tooltip content="工作台" side="right">
                {studioEl}
              </Tooltip>
            ) : (
              studioEl
            );
          })()}
        </div>
      </nav>

      {/* 底部状态与工具栏 */}
      <div className="shrink-0 border-t border-[var(--border-subtle)] px-2.5 py-2.5">
        {isRail ? (
          <div className="flex flex-col items-center gap-2">
            <Tooltip content={connected ? "实时连接正常" : "正在重连"} side="right">
              <div>
                <StatusDot
                  status={connected ? "online" : "degraded"}
                  label={connected ? "已连接" : "重连中"}
                  showLabel={false}
                  size="sm"
                  pulse={!connected}
                />
              </div>
            </Tooltip>
            <ThemeSwitch theme={theme} onThemeChange={(next) => handleThemeChange(next)} iconOnly />
            <Tooltip content={authNeeded ? "需要访问令牌" : "访问令牌"} side="right">
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                onClick={() => setAuthOpen(true)}
                aria-label="访问令牌"
              >
                <KeyRound className={`h-4 w-4 ${authNeeded ? "text-[var(--warning)]" : ""}`} />
              </Button>
            </Tooltip>
          </div>
        ) : (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <StatusDot
                status={connected ? "online" : "degraded"}
                label={connected ? "已连接" : "重连中"}
                size="sm"
                pulse={!connected}
              />
              <div className="flex items-center gap-0.5">
                <ThemeSwitch theme={theme} onThemeChange={(next) => handleThemeChange(next)} iconOnly />
                <Tooltip content={authNeeded ? "需要配置访问令牌" : "访问令牌"}>
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    onClick={() => setAuthOpen(true)}
                    aria-label="配置访问令牌"
                  >
                    <KeyRound className={`h-4 w-4 ${authNeeded ? "text-[var(--warning)]" : ""}`} />
                  </Button>
                </Tooltip>
              </div>
            </div>
            {!inMobileDrawer ? (
              <div className="flex items-center gap-2 px-0.5 text-xs text-[var(--text-muted)]">
                <span className="inline-flex items-center gap-1">
                  <Kbd keys="[" />
                  <span>折叠</span>
                </span>
                <span>·</span>
                <button
                  type="button"
                  onClick={() => setCommandOpen(true)}
                  className="inline-flex cursor-pointer items-center gap-1 hover:text-[var(--foreground)]"
                >
                  <Kbd keys="mod+k" />
                  <span>命令</span>
                </button>
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div className="flex h-[100dvh] w-full overflow-hidden bg-[var(--background)] text-[var(--foreground)]">
      {/* 桌面可折叠 Sidebar */}
      <aside
        className={`hidden shrink-0 border-r border-[var(--border)] md:block transition-[width] duration-200 ${
          collapsed ? "w-16" : "w-[248px]"
        }`}
      >
        {renderSidebarBody(collapsed)}
      </aside>

      {/* 主内容区域 */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* 移动端精简顶栏 */}
        <header className="flex h-12 shrink-0 items-center justify-between border-b border-[var(--border)] bg-[var(--surface)] px-3 md:hidden">
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              onClick={() => setMobileMenuOpen(true)}
              aria-label="打开菜单"
            >
              <Menu className="h-4 w-4" />
            </Button>
            <span className="font-[var(--font-display)] text-sm font-medium">PiPa</span>
          </div>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              onClick={() => setCommandOpen(true)}
              aria-label="搜索命令"
            >
              <Search className="h-4 w-4" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              onClick={() => setNewTaskOpen(true)}
              aria-label="新建任务"
            >
              <Plus className="h-4 w-4" />
            </Button>
          </div>
        </header>

        {/* 路由出口 */}
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {authNeeded ? (
            <div className="flex h-full items-center justify-center p-6">
              <div className="max-w-sm space-y-3 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-6 text-center">
                <KeyRound className="mx-auto h-6 w-6 text-[var(--warning)]" />
                <h2 className="text-base font-medium">需要访问令牌</h2>
                <p className="text-sm text-[var(--text-secondary)]">
                  当前服务端已启用主密钥鉴权，请输入令牌以继续访问 PiPa 工作台。
                </p>
                <Button variant="primary" onClick={() => setAuthOpen(true)}>
                  输入访问令牌
                </Button>
              </div>
            </div>
          ) : (
            children
          )}
        </main>

        {/* 移动端底部 5 项 Tab 栏 */}
        <nav
          aria-label="移动端主导航"
          className="grid h-14 shrink-0 grid-cols-5 border-t border-[var(--border)] bg-[var(--surface)] md:hidden"
        >
          {[
            { label: "对话", to: "/chat" as const, icon: MessageSquare, active: pathname === "/" || pathname.startsWith("/chat") },
            { label: "待决", to: "/now" as const, icon: BellDot, active: pathname.startsWith("/now"), badge: nowBadgeCount },
            { label: "项目", to: "/projects" as const, icon: FolderKanban, active: pathname.startsWith("/projects") },
            { label: "任务", to: "/tasks" as const, icon: CheckSquare, active: pathname.startsWith("/tasks") },
            { label: "文档", to: "/docs" as const, icon: BookOpen, active: pathname.startsWith("/docs") },
          ].map((tab) => {
            const IconComp = tab.icon;
            return (
              <Link
                key={tab.to}
                to={tab.to}
                className={`relative flex flex-col items-center justify-center gap-0.5 text-[12px] no-underline ${
                  tab.active ? "font-medium text-[var(--foreground)]" : "text-[var(--text-muted)]"
                }`}
              >
                <IconComp className="h-4 w-4" strokeWidth={1.75} />
                <span>{tab.label}</span>
                {tab.badge && tab.badge > 0 ? (
                  <span className="absolute top-1.5 right-[22%] h-2 w-2 rounded-full bg-[var(--danger)]" />
                ) : null}
              </Link>
            );
          })}
        </nav>
      </div>

      {/* 移动端侧栏抽屉 */}
      <Drawer open={mobileMenuOpen} onOpenChange={setMobileMenuOpen}>
        <DrawerContent title="导航" side="left" className="p-0">
          <div className="h-full">{renderSidebarBody(false, true)}</div>
        </DrawerContent>
      </Drawer>

      {/* ⌘K 全局命令面板 */}
      <Dialog open={commandOpen} onOpenChange={setCommandOpen}>
        <DialogContent title="命令面板" description="快速跳转页面、项目空间或知识文档">
          <CommandPalette
            items={commandItems}
            placeholder="搜索页面、项目、文档或操作…"
            onSelect={handleCommandSelect}
            onClose={() => setCommandOpen(false)}
            autoFocus
          />
        </DialogContent>
      </Dialog>

      {/* 访问令牌弹层 */}
      <Dialog open={authOpen} onOpenChange={setAuthOpen}>
        <DialogContent
          title="访问令牌"
          description="仅保存在当前浏览器本地存储，用于请求 /rpc 与 /ws。"
        >
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              setStoredToken(tokenInput);
              setAuthOpen(false);
              void qc.invalidateQueries();
              window.location.reload();
            }}
          >
            <FormField label="Bearer Token">
              <PasswordField
                label=""
                aria-label="Bearer Token"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder="输入 PIPA_MASTER_SECRET"
                messages={{ showPassword: "显示令牌", hidePassword: "隐藏令牌" }}
              />
            </FormField>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => setAuthOpen(false)}>
                取消
              </Button>
              <Button type="submit" variant="primary">
                保存并重连
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* 全局快捷新建项目与任务 */}
      <CreateProjectDialog
        open={newProjectOpen}
        onOpenChange={setNewProjectOpen}
        roles={roles}
        onCreated={(proj) => {
          void navigate({ to: "/projects/$projectId/overview", params: { projectId: proj.id } });
        }}
      />
      <CreateTaskDialog
        open={newTaskOpen}
        onOpenChange={setNewTaskOpen}
        projects={projects}
        roles={roles}
        onCreated={(task) => {
          void navigate({ to: "/tasks/$taskId", params: { taskId: task.id } });
        }}
      />
      <OnboardingDialog
        open={onboardingOpen}
        roles={roles}
        onClose={() => setOnboardingOpen(false)}
        onModelSaved={() => {
          void qc.invalidateQueries({ queryKey: qk.llm() });
          void qc.invalidateQueries({ queryKey: qk.conciergeStatus() });
        }}
        onCompleted={(opts) => {
          if (opts?.openChat) {
            void navigate({ to: "/chat", search: opts.draft ? { draft: opts.draft } : {} });
          }
        }}
      />
    </div>
  );
}
