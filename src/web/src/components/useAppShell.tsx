import type { AgentRole, Project } from "@pipa/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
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
  MessageSquare,
  Plug,
  Plus,
  Settings,
  SlidersHorizontal,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useMediaQuery } from "@/hooks/use-media-query.ts";
import { api, qk } from "../lib/query.ts";
import { getStoredToken, RpcError } from "../lib/rpc.ts";
import { computeInboxBadgeState } from "../lib/workflows-view.ts";
import { useRealtime } from "../lib/realtime-context.tsx";
import { ONBOARDING_STORAGE_KEY } from "./OnboardingDialog.tsx";
import type { ThemeMode } from "./ThemeToggle.tsx";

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

export function useAppShell() {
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

  const mobileNavItems = [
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
      badgeKind: inboxBadge.kind,
      active: pathname.startsWith("/inbox") || pathname.startsWith("/now"),
    },
    {
      key: "projects",
      label: "项目",
      to: "/projects" as const,
      icon: FolderKanban,
      active: pathname.startsWith("/projects"),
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

  // 桌面侧栏已有独立的项目分组。
  const navItems = mobileNavItems.filter((item) => item.key !== "projects");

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

  return {
    navigate, qc, mobileNavItems, collapsed, mobileMenuOpen, setMobileMenuOpen, commandOpen,
    setCommandOpen, commandQuery, setCommandQuery, newProjectOpen, setNewProjectOpen, newTaskOpen,
    setNewTaskOpen, authOpen, setAuthOpen, tokenInput, setTokenInput, onboardingOpen,
    setOnboardingOpen, authNeeded, projects, roles, commandGroups, handleCommandSelect,
    sidebar: {
      connected, chatStreams, pathname, toggleSidebar, setMobileMenuOpen, setCommandOpen,
      setNewProjectOpen, setAuthOpen, theme, handleThemeChange, authNeeded, activeProjects,
      inboxBadge, anyChatRunning, navItems, studioNavItems, activeStudioTab,
    },
  };
}
