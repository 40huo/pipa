// 全站单壳层 App Shell（Coss UI · T3 Code / Multica 超紧凑工作台）
// 严格遵循已审批定稿基准：
// - 一级主侧栏 216px（折叠 Rail 52px，行高 28px，顶栏统一 44px 齐平）
// - 768px..1279px 窄桌面默认自动收起为 52px Icon Rail，防止挤压双栏主画布
// - < 768px 隐藏侧栏，转为精简 44px 顶栏 + Sheet 抽屉 + 底部 5 项 Tab 栏
// - 全站仅「待决 (Now)」保留唯一强提醒数字徽标
import type { AgentRole, Project } from "@pipa/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  BellDot,
  BookOpen,
  Bot,
  CalendarClock,
  CheckSquare,
  Cpu,
  FolderKanban,
  Inbox,
  KeyRound,
  Menu,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useMediaQuery } from "@/hooks/use-media-query.ts";
import { cn } from "@/lib/utils.ts";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  Command,
  CommandDialog,
  CommandDialogPopup,
  CommandEmpty,
  CommandFooter,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
  CommandPanel,
  CommandSeparator,
} from "@/components/ui/command.tsx";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog.tsx";
import { Field, FieldLabel } from "@/components/ui/field.tsx";
import { Kbd, KbdGroup } from "@/components/ui/kbd.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { Sheet, SheetPopup } from "@/components/ui/sheet.tsx";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip.tsx";
import { api, qk } from "../lib/query.ts";
import { getStoredToken, RpcError, setStoredToken } from "../lib/rpc.ts";
import { computeInboxBadgeState } from "../lib/workflows-view.ts";
import { useRealtime } from "../lib/realtime-context.tsx";
import { CreateProjectDialog } from "./CreateProjectDialog.tsx";
import { CreateTaskDialog } from "./CreateTaskDialog.tsx";
import { ONBOARDING_STORAGE_KEY, OnboardingDialog } from "./OnboardingDialog.tsx";
import { SecretInput } from "./SecretInput.tsx";
import { StatusDot } from "./StatusDot.tsx";
import { type ThemeMode, ThemeToggle } from "./ThemeToggle.tsx";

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

interface CommandEntry {
  id: string;
  label: string;
  group: "导航" | "快捷操作" | "项目" | "文档";
  keywords: string;
  icon: ReactNode;
}

interface AppShellProps {
  children: ReactNode;
}

export function AppShell({ children }: AppShellProps) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { connected, chatStreams, updatePresenceContext } = useRealtime();
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  const isWideDesktop = useMediaQuery("(min-width: 1280px)");
  const storedCollapsed = useSyncExternalStore(
    subscribeSidebar,
    readSidebarCollapsed,
    () => false,
  );
  // 窄桌面 (768px..1279px) 默认收起为 52px Icon Rail，允许当前会话临时手动展开
  const [narrowExpandOverride, setNarrowExpandOverride] = useState(false);

  useEffect(() => {
    if (isWideDesktop) {
      setNarrowExpandOverride(false);
    }
  }, [isWideDesktop]);

  const collapsed = isWideDesktop ? storedCollapsed : !narrowExpandOverride;

  const toggleSidebar = () => {
    if (isWideDesktop) {
      setSidebarCollapsed(!storedCollapsed);
    } else {
      setNarrowExpandOverride((v) => !v);
    }
  };

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const [commandQuery, setCommandQuery] = useState("");
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [tokenInput, setTokenInput] = useState(() => getStoredToken());
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [theme, setTheme] = useState<ThemeMode>("light");

  // 初始化主题（与 index.html 防闪烁脚本同步）
  useEffect(() => {
    try {
      const saved = localStorage.getItem(THEME_KEY);
      const next: ThemeMode =
        saved === "dark" || saved === "light"
          ? saved
          : window.matchMedia("(prefers-color-scheme: dark)").matches
            ? "dark"
            : "light";
      setTheme(next);
      document.documentElement.classList.toggle("dark", next === "dark");
      document.documentElement.style.colorScheme = next;
    } catch {
      // 忽略存储限制
    }
  }, []);

  const handleThemeChange = (next: ThemeMode) => {
    setTheme(next);
    document.documentElement.classList.toggle("dark", next === "dark");
    document.documentElement.style.colorScheme = next;
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      // 忽略存储限制
    }
  };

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

  useEffect(() => {
    const view: "chat" | "projects" | "now" | "docs" | "tasks" | "studio" =
      pathname.startsWith("/projects")
        ? "projects"
        : pathname.startsWith("/inbox") || pathname.startsWith("/now")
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
        if (window.matchMedia("(min-width: 1280px)").matches) {
          setSidebarCollapsed(!readSidebarCollapsed());
        } else {
          setNarrowExpandOverride((v) => !v);
        }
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

  // 全站唯一强提醒数字徽标：仅在存在人工待决项时显示红底徽标；仅新线索/草案时显示柔和灰底数字
  const inboxBadge = useMemo(() => computeInboxBadgeState(nowQuery.data), [nowQuery.data]);

  const anyChatRunning = useMemo(
    () => Object.values(chatStreams).some((s) => s.active),
    [chatStreams],
  );

  const navItems = [
    {
      key: "chat",
      label: "对话",
      to: "/chat" as const,
      icon: MessageSquare,
      active: pathname === "/" || pathname.startsWith("/chat"),
    },
    {
      key: "inbox",
      label: "收件箱",
      to: "/inbox" as const,
      icon: Inbox,
      active: pathname.startsWith("/inbox") || pathname.startsWith("/now"),
    },
    {
      key: "tasks",
      label: "任务",
      to: "/tasks" as const,
      icon: CheckSquare,
      active: pathname.startsWith("/tasks"),
    },
    {
      key: "docs",
      label: "文档",
      to: "/docs" as const,
      icon: BookOpen,
      active: pathname.startsWith("/docs"),
    },
  ];

  const studioNavItems = [
    {
      tab: "agents" as const,
      label: "角色与能力",
      icon: Bot,
      keywords: "studio agents roles skills mcp 角色 能力 配置",
    },
    {
      tab: "automations" as const,
      label: "自动化",
      icon: CalendarClock,
      keywords: "studio automations schedules cadences 自动化 日程 汇报 模板 配置",
    },
    {
      tab: "models" as const,
      label: "模型与节点",
      icon: Cpu,
      keywords: "studio models llm runtime 模型 节点 供应商 配置",
    },
    {
      tab: "integrations" as const,
      label: "外部通道",
      icon: Plug,
      keywords: "studio integrations im webhook feishu dingtalk telegram 外部 通道 配置",
    },
    {
      tab: "system" as const,
      label: "系统与导出",
      icon: Settings,
      keywords: "studio system export backup 系统 导出 备份 配置",
    },
  ];

  const activeStudioTab = useMemo(() => {
    if (pathname === "/studio" || pathname === "/studio/") return "agents";
    if (!pathname.startsWith("/studio/")) return null;
    const raw = pathname.slice("/studio/".length).split("/")[0];
    if (raw === "roles") return "agents";
    if (raw === "cadences" || raw === "automation") return "automations";
    if (
      raw === "agents" ||
      raw === "automations" ||
      raw === "models" ||
      raw === "integrations" ||
      raw === "system"
    ) {
      return raw;
    }
    return "agents";
  }, [pathname]);

  const commandGroups = useMemo(() => {
    const q = commandQuery.trim().toLowerCase();
    const all: CommandEntry[] = [
      { id: "nav-chat", label: "对话（总管家）", group: "导航", keywords: "chat concierge 对话 总管家", icon: <MessageSquare className="size-4" /> },
      { id: "nav-inbox", label: "收件箱（线索与规划）", group: "导航", keywords: "inbox plan collectors 收件箱 线索 规划 采集", icon: <Inbox className="size-4" /> },
      { id: "nav-decisions", label: "待决拍板", group: "导航", keywords: "now gates approve 待决 审批 验收", icon: <BellDot className="size-4" /> },
      { id: "nav-projects", label: "全部项目空间", group: "导航", keywords: "projects 项目", icon: <FolderKanban className="size-4" /> },
      { id: "nav-tasks", label: "全部任务台账", group: "导航", keywords: "tasks board 任务", icon: <CheckSquare className="size-4" /> },
      { id: "nav-docs", label: "通用知识库", group: "导航", keywords: "docs markdown 文档", icon: <BookOpen className="size-4" /> },
      ...studioNavItems.map((item) => {
        const IconComp = item.icon;
        return {
          id: `nav-studio-${item.tab}`,
          label: item.label,
          group: "导航" as const,
          keywords: item.keywords,
          icon: <IconComp className="size-4" />,
        };
      }),
      { id: "act-new-task", label: "新建任务", group: "快捷操作", keywords: "create task 新建任务", icon: <Plus className="size-4" /> },
      { id: "act-new-project", label: "新建项目空间", group: "快捷操作", keywords: "create project 新建项目", icon: <Plus className="size-4" /> },
      { id: "act-theme", label: theme === "dark" ? "切换为亮色主题" : "切换为暗色主题", group: "快捷操作", keywords: "theme dark light 主题", icon: <SlidersHorizontal className="size-4" /> },
      { id: "act-token", label: "配置访问令牌", group: "快捷操作", keywords: "token auth 令牌", icon: <KeyRound className="size-4" /> },
    ];
    for (const p of activeProjects.slice(0, 12)) {
      all.push({
        id: `proj:${p.id}`,
        label: p.title,
        group: "项目",
        keywords: `${p.slug} ${p.description} ${p.title}`.toLowerCase(),
        icon: <FolderKanban className="size-4" />,
      });
    }
    for (const d of (docsQuery.data ?? []).slice(0, 20)) {
      all.push({
        id: `doc:${d.uri}`,
        label: d.title || d.uri,
        group: "文档",
        keywords: `${d.uri} ${d.title} ${d.tags.join(" ")}`.toLowerCase(),
        icon: <BookOpen className="size-4" />,
      });
    }
    const filtered = q
      ? all.filter(
          (item) =>
            item.label.toLowerCase().includes(q) ||
            item.keywords.toLowerCase().includes(q),
        )
      : all;
    const groups: Array<{ name: CommandEntry["group"]; items: CommandEntry[] }> = [];
    for (const name of ["导航", "快捷操作", "项目", "文档"] as const) {
      const items = filtered.filter((i) => i.group === name);
      if (items.length > 0) groups.push({ name, items });
    }
    return groups;
  }, [activeProjects, commandQuery, docsQuery.data, theme]);

  const handleCommandSelect = (id: string) => {
    setCommandOpen(false);
    setCommandQuery("");
    if (id === "nav-chat") void navigate({ to: "/chat" });
    else if (id === "nav-inbox") void navigate({ to: "/inbox" });
    else if (id === "nav-decisions") void navigate({ to: "/inbox", search: { view: "decisions" } });
    else if (id === "nav-projects") void navigate({ to: "/projects" });
    else if (id === "nav-tasks") void navigate({ to: "/tasks" });
    else if (id === "nav-docs") void navigate({ to: "/docs" });
    else if (id.startsWith("nav-studio-")) {
      const tab = id.slice("nav-studio-".length) as
        | "agents"
        | "automations"
        | "models"
        | "integrations"
        | "system";
      void navigate({ to: "/studio/$tab", params: { tab } });
    }
    else if (id === "act-new-task") setNewTaskOpen(true);
    else if (id === "act-new-project") setNewProjectOpen(true);
    else if (id === "act-theme") handleThemeChange(theme === "dark" ? "light" : "dark");
    else if (id === "act-token") setAuthOpen(true);
    else if (id.startsWith("proj:")) {
      void navigate({
        to: "/projects/$projectId/overview",
        params: { projectId: id.slice(5) },
      });
    } else if (id.startsWith("doc:")) {
      void navigate({ to: "/docs", search: { uri: id.slice(4) } });
    }
  };

  const renderSidebarBody = (isRail: boolean, inMobileDrawer = false) => (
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

  return (
    <div className="flex h-[100dvh] w-full overflow-hidden bg-background text-foreground">
      {/* 桌面可折叠 Sidebar：216px 展开 / 52px Rail */}
      <aside
        className={cn(
          "hidden shrink-0 border-r border-sidebar-border transition-[width] duration-150 md:block",
          collapsed ? "w-[52px]" : "w-[216px]",
        )}
      >
        {renderSidebarBody(collapsed)}
      </aside>

      {/* 主内容区域 */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* 移动端精简 44px 顶栏 */}
        <header className="flex h-11 shrink-0 items-center justify-between border-b border-border bg-sidebar px-3 md:hidden">
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="打开菜单"
              onClick={() => setMobileMenuOpen(true)}
            >
              <Menu />
            </Button>
            <span className="text-sm font-semibold tracking-tight">PiPa</span>
          </div>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="搜索命令"
              onClick={() => setCommandOpen(true)}
            >
              <Search />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="新建任务"
              onClick={() => setNewTaskOpen(true)}
            >
              <Plus />
            </Button>
          </div>
        </header>

        {/* 路由出口 */}
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {authNeeded ? (
            <div className="flex h-full items-center justify-center p-6">
              <div className="flex max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-card p-6 text-center">
                <KeyRound className="size-6 text-warning-foreground" />
                <h2 className="text-base font-semibold">需要访问令牌</h2>
                <p className="text-sm text-muted-foreground">
                  当前服务端已启用主密钥鉴权，请输入令牌以继续访问 PiPa 工作台。
                </p>
                <Button variant="default" onClick={() => setAuthOpen(true)}>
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
          className="grid h-13 shrink-0 grid-cols-5 border-t border-border bg-sidebar md:hidden"
        >
          {[
            {
              label: "对话",
              to: "/chat" as const,
              icon: MessageSquare,
              active: pathname === "/" || pathname.startsWith("/chat"),
            },
            {
              label: "收件箱",
              to: "/inbox" as const,
              icon: Inbox,
              active: pathname.startsWith("/inbox") || pathname.startsWith("/now"),
              badgeKind: inboxBadge.kind,
            },
            {
              label: "项目",
              to: "/projects" as const,
              icon: FolderKanban,
              active: pathname.startsWith("/projects"),
            },
            {
              label: "任务",
              to: "/tasks" as const,
              icon: CheckSquare,
              active: pathname.startsWith("/tasks"),
            },
            {
              label: "文档",
              to: "/docs" as const,
              icon: BookOpen,
              active: pathname.startsWith("/docs"),
            },
          ].map((tab) => {
            const IconComp = tab.icon;
            return (
              <Link
                key={tab.to}
                to={tab.to}
                className={cn(
                  "relative flex flex-col items-center justify-center gap-0.5 text-[11px] no-underline",
                  tab.active ? "font-medium text-foreground" : "text-muted-foreground",
                )}
              >
                <IconComp className="size-4" strokeWidth={1.75} />
                <span>{tab.label}</span>
                {tab.badgeKind && tab.badgeKind !== "none" ? (
                  <span
                    className={cn(
                      "absolute top-1.5 right-[24%] size-1.5 rounded-full",
                      tab.badgeKind === "decision" ? "bg-destructive" : "bg-muted-foreground",
                    )}
                  />
                ) : null}
              </Link>
            );
          })}
        </nav>
      </div>

      {/* 移动端侧栏抽屉 */}
      <Sheet open={mobileMenuOpen} onOpenChange={setMobileMenuOpen}>
        <SheetPopup side="left" showCloseButton={false} className="w-[248px] max-w-[82vw] p-0">
          {renderSidebarBody(false, true)}
        </SheetPopup>
      </Sheet>

      {/* ⌘K 全局命令面板（Coss CommandDialog） */}
      <CommandDialog open={commandOpen} onOpenChange={setCommandOpen}>
        <CommandDialogPopup>
          <Command value={commandQuery} onValueChange={setCommandQuery}>
            <CommandInput placeholder="搜索页面、项目、文档或操作…" />
            <CommandPanel>
              <CommandEmpty>没有找到匹配的结果</CommandEmpty>
              <CommandList>
                {commandGroups.map((group, gi) => (
                  <div key={group.name}>
                    {gi > 0 ? <CommandSeparator /> : null}
                    <CommandGroup>
                      <CommandGroupLabel>{group.name}</CommandGroupLabel>
                      {group.items.map((item) => (
                        <CommandItem
                          key={item.id}
                          value={item.label}
                          onClick={() => handleCommandSelect(item.id)}
                        >
                          <span className="text-muted-foreground">{item.icon}</span>
                          <span className="min-w-0 flex-1 truncate">{item.label}</span>
                        </CommandItem>
                      ))}
                    </CommandGroup>
                  </div>
                ))}
              </CommandList>
            </CommandPanel>
            <CommandFooter>
              <div className="flex items-center gap-3">
                <span className="inline-flex items-center gap-1">
                  <Kbd>↑</Kbd>
                  <Kbd>↓</Kbd>
                  <span>选择</span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <Kbd>↵</Kbd>
                  <span>打开</span>
                </span>
              </div>
              <span className="inline-flex items-center gap-1">
                <Kbd>Esc</Kbd>
                <span>关闭</span>
              </span>
            </CommandFooter>
          </Command>
        </CommandDialogPopup>
      </CommandDialog>

      {/* 访问令牌弹层 */}
      <Dialog open={authOpen} onOpenChange={setAuthOpen}>
        <DialogPopup className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>访问令牌</DialogTitle>
            <DialogDescription>
              仅保存在当前浏览器本地存储，用于请求 /rpc 与 /api/events。
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <form
              id="auth-token-form"
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                setStoredToken(tokenInput);
                setAuthOpen(false);
                void qc.invalidateQueries();
                window.location.reload();
              }}
            >
              <Field>
                <FieldLabel>Bearer Token</FieldLabel>
                <SecretInput
                  aria-label="Bearer Token"
                  value={tokenInput}
                  onChange={(e) => setTokenInput(e.target.value)}
                  placeholder="输入 PIPA_MASTER_SECRET"
                  showLabel="显示令牌"
                  hideLabel="隐藏令牌"
                />
              </Field>
            </form>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>取消</DialogClose>
            <Button type="submit" form="auth-token-form" variant="default">
              保存并重连
            </Button>
          </DialogFooter>
        </DialogPopup>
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
