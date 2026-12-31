// 对话工作台（Coss UI · T3 Code / Multica Flush-Left 风格）
// - 全局模式（/chat, /chat/$threadId）：236px 会话侧栏并发聚合 global 与所有项目 project:<id> 独立线程
// - 项目锁定模式（/projects/$projectId/chat）：仅展示该项目独立对话，上下文严格隔离
// - 助手消息完全 Flush-Left（无左侧头像占位列），顶层直接紧贴 <AgentTraceTimeline /> 与 <MarkdownRenderer />
import type {
  AgentRole,
  BbEntrySummary,
  ChatScope,
  ChatThread,
  ConciergeMessageItem,
  Project,
} from "@pipa/protocol";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  ArrowDown,
  AtSign,
  FileText,
  FolderKanban,
  MessageSquare,
  MoreHorizontal,
  PanelLeft,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  SquarePen,
  VolumeX,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { Button } from "@/components/ui/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group";
import { Kbd } from "@/components/ui/kbd";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Sheet, SheetPopup } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip";
import {
  CONCIERGE_CATEGORY_META,
  formatDateTime,
  formatRelativeTime,
  PRESENCE_STATE_META,
  SILENT_REASON_TEXT,
  WAKE_KIND_LABEL,
} from "../lib/format.ts";
import { api, qk, v34Rpc } from "../lib/query.ts";
import { rpcCall } from "../lib/rpc.ts";
import { inspectLiveChatStream } from "../lib/stream-reconcile.ts";
import { reduceTraceSteps } from "../lib/trace-adapter.ts";
import { useWs } from "../lib/ws-context.tsx";
import { AgentTraceTimeline } from "../components/AgentTraceTimeline.tsx";
import { CopyButton } from "../components/CopyButton.tsx";
import { MarkdownRenderer } from "../components/MarkdownRenderer.tsx";
import { ChatModelMenu } from "../components/ModelMenu.tsx";
import { StatusDot } from "../components/StatusDot.tsx";

export interface ChatWorkspaceProps {
  activeThreadId?: string;
  lockedProjectId?: string;
  initialDraft?: string;
}

/** 聚合全局与各项目独立线程列表，按 id 去重并保持最新活跃排序 */
export function mergeChatThreads(lists: ChatThread[][]): ChatThread[] {
  const byId = new Map<string, ChatThread>();
  for (const list of lists) {
    for (const t of list) {
      const prev = byId.get(t.id);
      if (!prev || t.updatedAt >= prev.updatedAt) {
        byId.set(t.id, t);
      }
    }
  }
  return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function ChatWorkspace({
  activeThreadId,
  lockedProjectId,
  initialDraft = "",
}: ChatWorkspaceProps) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const {
    chatStreams,
    clearChatStream,
    presenceState,
    holdingUpdatesCount,
  } = useWs();

  const [threadListOpen, setThreadListOpen] = useState(true);
  const [mobileThreadsOpen, setMobileThreadsOpen] = useState(false);
  const [threadSearch, setThreadSearch] = useState("");
  const [draft, setDraft] = useState(initialDraft);
  const [contextProjectId, setContextProjectId] = useState<string>("");
  const [sendError, setSendError] = useState<string | null>(null);
  const [docPickerOpen, setDocPickerOpen] = useState(false);
  const [docSearch, setDocSearch] = useState("");
  const [pinnedBottom, setPinnedBottom] = useState(true);

  const scrollViewportRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (initialDraft) setDraft(initialDraft);
  }, [initialDraft]);

  const projectsQuery = useQuery({
    queryKey: qk.projects(),
    queryFn: api.projects,
  });
  const rolesQuery = useQuery({
    queryKey: qk.roles(),
    queryFn: api.roles,
  });
  const docsQuery = useQuery({
    queryKey: qk.docsList(),
    queryFn: api.docsList,
  });
  const statusQuery = useQuery({
    queryKey: qk.conciergeStatus(),
    queryFn: api.conciergeStatus,
  });

  const projects: Project[] = projectsQuery.data ?? [];
  const roles: AgentRole[] = rolesQuery.data ?? [];
  const docs: BbEntrySummary[] = docsQuery.data ?? [];

  const scopeFilter: ChatScope | undefined = lockedProjectId
    ? (`project:${lockedProjectId}` as ChatScope)
    : undefined;

  // P0 修复 #3：全局模式并发拉取 global + 每个项目的 project:<id> 独立线程，确保「项目独立对话」分组完整呈现
  const threadScopesToFetch = useMemo<ChatScope[]>(() => {
    if (scopeFilter) return [scopeFilter];
    const scopes: ChatScope[] = ["global"];
    for (const p of projects) {
      if (p.status !== "archived") {
        scopes.push(`project:${p.id}` as ChatScope);
      }
    }
    return scopes;
  }, [scopeFilter, projects]);

  const threadQueries = useQueries({
    queries: threadScopesToFetch.map((scope) => ({
      queryKey: qk.chatThreads(scope),
      queryFn: () => api.chatThreads(scope),
    })),
  });

  const threadsLoading = threadQueries.some((q) => q.isLoading);
  const threads = useMemo(
    () => mergeChatThreads(threadQueries.map((q) => q.data ?? [])),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [threadQueries.map((q) => q.dataUpdatedAt).join(",")],
  );

  const resolvedThreadId =
    activeThreadId || (lockedProjectId ? `project:${lockedProjectId}` : "concierge");

  const activeThread = useMemo(
    () => threads.find((t) => t.id === resolvedThreadId) ?? null,
    [threads, resolvedThreadId],
  );

  const currentProjectId = lockedProjectId ?? activeThread?.projectId ?? null;
  const currentProject = useMemo(
    () => (currentProjectId ? (projects.find((p) => p.id === currentProjectId) ?? null) : null),
    [projects, currentProjectId],
  );

  const activeRole = useMemo(() => {
    if (currentProject?.leadRoleId && currentProject.leadRoleId !== "concierge") {
      return (
        roles.find(
          (r) => r.id === currentProject.leadRoleId || r.slug === currentProject.leadRoleId,
        ) ??
        roles.find((r) => r.kind === "concierge") ??
        null
      );
    }
    return roles.find((r) => r.kind === "concierge") ?? null;
  }, [currentProject, roles]);

  const actorName = activeRole?.name ?? (currentProject ? "项目主管" : "总管家");

  const projectDocs = useMemo(
    () =>
      currentProjectId
        ? docs.filter((d) => d.projectId === currentProjectId)
        : docs.filter((d) => d.docKind !== "scratch").slice(0, 12),
    [docs, currentProjectId],
  );

  const messagesQuery = useQuery({
    queryKey: qk.chatMessages(resolvedThreadId),
    queryFn: () => api.chatMessages(resolvedThreadId, 120),
    enabled: Boolean(resolvedThreadId),
  });

  const visibleMessages: ConciergeMessageItem[] = useMemo(() => {
    const raw = messagesQuery.data?.messages ?? [];
    return raw.filter((m) => {
      if (m.kind === "silent_ack") return m.isUserInitiated === true;
      return true;
    });
  }, [messagesQuery.data?.messages]);

  const liveStream = chatStreams[resolvedThreadId];
  const liveVm = useMemo(
    () =>
      liveStream && liveStream.trace.steps.length > 0
        ? reduceTraceSteps(liveStream.trace.steps, { isLive: liveStream.active })
        : null,
    [liveStream],
  );

  const liveInspection = useMemo(
    () => inspectLiveChatStream(liveStream, visibleMessages, liveVm?.text ?? ""),
    [liveStream, visibleMessages, liveVm?.text],
  );
  const isRunning = liveInspection.isTurnRunning;

  const prevTurnRef = useRef<{ threadId: string; active: boolean; turnId?: string } | null>(null);
  useEffect(() => {
    const prev = prevTurnRef.current;
    const rawActive = Boolean(liveStream?.active);
    prevTurnRef.current = { threadId: resolvedThreadId, active: rawActive, turnId: liveStream?.turnId };
    // 仅在同一线程内发生 active: true -> false 时刷新历史并清理，避免切线程误清目标线程
    if (prev && prev.threadId === resolvedThreadId && prev.active && !rawActive) {
      void qc.invalidateQueries({ queryKey: qk.chatMessages(resolvedThreadId) }).then(() => {
        clearChatStream(resolvedThreadId);
      });
    }
  }, [liveStream?.active, liveStream?.turnId, qc, resolvedThreadId, clearChatStream]);

  // 当已落盘消息包含同 turnId 的 finished 终态（或已完成）时，立即收敛清除残留实时块
  useEffect(() => {
    if (liveInspection.shouldClear) {
      clearChatStream(resolvedThreadId);
    }
  }, [liveInspection.shouldClear, clearChatStream, resolvedThreadId]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const el = scrollViewportRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    setPinnedBottom(true);
  }, []);

  useEffect(() => {
    if (pinnedBottom) {
      scrollToBottom("auto");
    }
  }, [visibleMessages.length, isRunning, liveVm?.text, liveVm?.segments.length, pinnedBottom, scrollToBottom]);

  useEffect(() => {
    setSendError(null);
    setPinnedBottom(true);
  }, [resolvedThreadId]);

  const sendMutation = useMutation({
    mutationFn: async (opts: { text: string; mode?: "queue" | "steer" }) => {
      const text = opts.text.trim();
      if (!text) return;
      if (resolvedThreadId === "concierge" && (opts.mode === "steer" || contextProjectId)) {
        return rpcCall(
          "concierge.send",
          {
            text,
            mode: opts.mode ?? "queue",
            ...(contextProjectId ? { projectId: contextProjectId } : {}),
          },
          { mutate: true },
        );
      }
      return v34Rpc("chat.send", { threadId: resolvedThreadId, text }, { mutate: true });
    },
    onSuccess: () => {
      setSendError(null);
      setDraft("");
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
      }
      void qc.invalidateQueries({ queryKey: qk.chatMessages(resolvedThreadId) });
      void qc.invalidateQueries({ queryKey: ["chat", "threads"] });
      setPinnedBottom(true);
    },
    onError: (err) => {
      setSendError(err instanceof Error ? err.message : String(err));
    },
  });

  const abortMutation = useMutation({
    mutationFn: () => v34Rpc("chat.abort", { threadId: resolvedThreadId }, { mutate: true }),
    onError: (err) => setSendError(err instanceof Error ? err.message : String(err)),
  });

  const flushMutation = useMutation({
    mutationFn: () => rpcCall("concierge.flushHolding", {}, { mutate: true }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.conciergeStatus() });
      void qc.invalidateQueries({ queryKey: qk.chatMessages("concierge") });
    },
  });

  const createThreadMutation = useMutation({
    mutationFn: async (scope?: ChatScope) => {
      const targetScope: ChatScope =
        scope ??
        (lockedProjectId
          ? (`project:${lockedProjectId}` as ChatScope)
          : currentProjectId
            ? (`project:${currentProjectId}` as ChatScope)
            : "global");
      return v34Rpc(
        "chat.threads.create",
        {
          scope: targetScope,
          title: `新对话 ${new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}`,
        },
        { mutate: true },
      );
    },
    onSuccess: (thread) => {
      void qc.invalidateQueries({ queryKey: ["chat", "threads"] });
      setMobileThreadsOpen(false);
      if (lockedProjectId) {
        void navigate({
          to: "/projects/$projectId/chat/$threadId",
          params: { projectId: lockedProjectId, threadId: thread.id },
        });
      } else {
        void navigate({
          to: "/chat/$threadId",
          params: { threadId: thread.id },
        });
      }
    },
    onError: (err) => setSendError(err instanceof Error ? err.message : String(err)),
  });

  const handleOpenDoc = useCallback(
    (uri: string) => {
      void navigate({ to: "/docs", search: { uri } });
    },
    [navigate],
  );

  const filteredThreads = useMemo(() => {
    const q = threadSearch.trim().toLowerCase();
    if (!q) return threads;
    return threads.filter(
      (t) =>
        t.title.toLowerCase().includes(q) || (t.lastMessage ?? "").toLowerCase().includes(q),
    );
  }, [threads, threadSearch]);

  const globalThreads = useMemo(
    () => filteredThreads.filter((t) => t.scope === "global"),
    [filteredThreads],
  );

  const threadsByProject = useMemo(() => {
    const map = new Map<string, ChatThread[]>();
    for (const t of filteredThreads) {
      const pid =
        t.projectId ?? (t.scope.startsWith("project:") ? t.scope.slice("project:".length) : null);
      if (!pid) continue;
      const list = map.get(pid) ?? [];
      list.push(t);
      map.set(pid, list);
    }
    return map;
  }, [filteredThreads]);

  const filteredDocRefs = useMemo(() => {
    const q = docSearch.trim().toLowerCase();
    const base = currentProjectId
      ? docs.filter((d) => d.projectId === currentProjectId || !d.projectId)
      : docs;
    const list = q
      ? base.filter((d) => d.title.toLowerCase().includes(q) || d.uri.toLowerCase().includes(q))
      : base;
    return list.slice(0, 12);
  }, [docs, currentProjectId, docSearch]);

  const selectThread = (thread: ChatThread) => {
    setMobileThreadsOpen(false);
    if (lockedProjectId) {
      void navigate({
        to: "/projects/$projectId/chat/$threadId",
        params: { projectId: lockedProjectId, threadId: thread.id },
      });
    } else {
      void navigate({
        to: "/chat/$threadId",
        params: { threadId: thread.id },
      });
    }
  };

  const handleSubmit = (mode: "queue" | "steer" = "queue") => {
    if (!draft.trim() || sendMutation.isPending) return;
    sendMutation.mutate({ text: draft, mode });
  };

  const renderThreadItem = (thread: ChatThread) => {
    const selected = thread.id === resolvedThreadId;
    const running = Boolean(chatStreams[thread.id]?.active);
    return (
      <button
        key={thread.id}
        type="button"
        onClick={() => selectThread(thread)}
        className={cn(
          "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors",
          selected
            ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
            : "text-sidebar-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {running ? (
            <span className="size-1.5 shrink-0 rounded-full bg-info" />
          ) : (
            <span
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                selected ? "bg-foreground" : "bg-transparent",
              )}
            />
          )}
          <span className="truncate text-[12.5px] leading-snug">
            {thread.title || "未命名对话"}
          </span>
        </div>
        <span className="shrink-0 font-mono text-[11px] tabular-nums leading-snug text-muted-foreground">
          {formatRelativeTime(thread.updatedAt)}
        </span>
      </button>
    );
  };

  const renderThreadSidebar = () => (
    <div className="flex h-full flex-col bg-sidebar text-sidebar-foreground">
      {/* 顶栏 44px 与主侧栏、主画布齐平 */}
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-sidebar-border px-2.5">
        <span className="text-[13px] font-medium text-foreground">
          {lockedProjectId ? "项目会话" : "会话"}
        </span>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={lockedProjectId ? "新建项目对话" : "新建对话"}
                loading={createThreadMutation.isPending}
                onClick={() => createThreadMutation.mutate(scopeFilter ?? "global")}
              />
            }
          >
            <SquarePen />
          </TooltipTrigger>
          <TooltipPopup side="bottom">
            {lockedProjectId ? "新建项目对话" : "新建对话"}
          </TooltipPopup>
        </Tooltip>
      </div>

      {/* 紧凑搜索框 */}
      <div className="border-b border-sidebar-border px-2 py-1.5">
        <InputGroup className="h-[26px]">
          <InputGroupAddon align="inline-start">
            <Search className="size-3.5 text-muted-foreground" />
          </InputGroupAddon>
          <InputGroupInput
            value={threadSearch}
            onChange={(e) => setThreadSearch(e.target.value)}
            placeholder="搜索会话…"
            aria-label="搜索会话"
            className="h-[26px] text-xs"
          />
        </InputGroup>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-2.5 px-2 py-2">
          {threadsLoading ? (
            <div className="flex flex-col gap-1.5 px-1">
              <Skeleton className="h-6 w-full" />
              <Skeleton className="h-6 w-4/5" />
              <Skeleton className="h-6 w-full" />
            </div>
          ) : (
            <>
              {!lockedProjectId ? (
                <div className="flex flex-col gap-0.5">
                  <div className="px-2 pb-0.5 text-[11px] font-medium text-muted-foreground">
                    全局总管家
                  </div>
                  {globalThreads.length > 0 ? (
                    globalThreads.map(renderThreadItem)
                  ) : (
                    <div className="px-2 py-1 text-xs text-muted-foreground">暂无全局会话</div>
                  )}
                </div>
              ) : null}

              <div className="flex flex-col gap-2">
                <div className="px-2 text-[11px] font-medium text-muted-foreground">
                  {lockedProjectId ? "本项目对话线程" : "项目独立对话"}
                </div>

                {lockedProjectId ? (
                  <div className="flex flex-col gap-0.5">
                    {filteredThreads.map(renderThreadItem)}
                  </div>
                ) : threadsByProject.size === 0 ? (
                  <div className="px-2 py-1 text-xs text-muted-foreground">暂无项目会话</div>
                ) : (
                  [...threadsByProject.entries()].map(([pid, list]) => {
                    const proj = projects.find((p) => p.id === pid);
                    return (
                      <div key={pid} className="flex flex-col gap-0.5">
                        <div className="flex items-center justify-between px-2 py-0.5 text-[11px] text-muted-foreground">
                          <Link
                            to="/projects/$projectId/overview"
                            params={{ projectId: pid }}
                            className="flex min-w-0 items-center gap-1 text-inherit no-underline hover:text-foreground"
                          >
                            <FolderKanban className="size-3 shrink-0 opacity-75" />
                            <span className="truncate">{proj?.title ?? pid}</span>
                          </Link>
                          <span className="font-mono tabular-nums">{list.length}</span>
                        </div>
                        {list.map(renderThreadItem)}
                      </div>
                    );
                  })
                )}
              </div>
            </>
          )}
        </div>
      </ScrollArea>
    </div>
  );

  const effectivePresence = statusQuery.data?.presenceState ?? presenceState;
  const presenceMeta = PRESENCE_STATE_META[effectivePresence];
  const effectiveHolding = statusQuery.data?.holdingUpdatesCount ?? holdingUpdatesCount;

  const starterSuggestions = currentProject
    ? [
        `请梳理「${currentProject.title}」当前进展与阻塞项`,
        "帮我拆解下一步可执行任务并分派给合适角色",
        "检查本项目挂载文档并总结关键结论",
      ]
    : [
        "帮我盘点今天有哪些需要拍板或受阻的事项",
        "创建一个新项目或梳理近期任务优先级",
        "查一下最近更新的知识文档并汇总重点",
      ];

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden">
      {/* 桌面紧凑会话栏：236px */}
      {threadListOpen ? (
        <aside className="hidden w-[236px] shrink-0 border-r border-border lg:block">
          {renderThreadSidebar()}
        </aside>
      ) : null}

      {/* 主对话画布 */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {/* 顶栏 44px 与左侧栏齐平 */}
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border bg-background px-3 sm:px-4">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Button
              variant="ghost"
              size="icon-xs"
              className="hidden lg:inline-flex"
              aria-label={threadListOpen ? "收起会话列表" : "展开会话列表"}
              onClick={() => setThreadListOpen((v) => !v)}
            >
              <PanelLeft />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              className="lg:hidden"
              aria-label="打开会话列表"
              onClick={() => setMobileThreadsOpen(true)}
            >
              <MessageSquare />
            </Button>

            {currentProject ? (
              <Breadcrumb className="min-w-0">
                <BreadcrumbList>
                  <BreadcrumbItem className="hidden sm:inline-flex">
                    <BreadcrumbLink render={<Link to="/projects/$projectId/overview" params={{ projectId: currentProject.id }} />}>
                      <span className="max-w-[140px] truncate">{currentProject.title}</span>
                    </BreadcrumbLink>
                  </BreadcrumbItem>
                  <BreadcrumbSeparator className="hidden sm:inline-flex" />
                  <BreadcrumbItem>
                    <BreadcrumbPage className="max-w-[180px] truncate">
                      {activeThread?.title ?? "独立对话"}
                    </BreadcrumbPage>
                  </BreadcrumbItem>
                </BreadcrumbList>
              </Breadcrumb>
            ) : (
              <div className="flex min-w-0 items-center gap-2">
                <Badge variant="outline" size="sm" className="shrink-0">
                  <Sparkles className="size-3" />
                  <span>全局</span>
                </Badge>
                <h1 className="min-w-0 truncate text-[13.5px] font-medium text-foreground">
                  {activeThread?.title ?? "总管家"}
                </h1>
              </div>
            )}

            {currentProject ? (
              <Badge variant="secondary" size="sm" className="hidden shrink-0 xl:inline-flex">
                {actorName}
              </Badge>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {!currentProject && effectiveHolding > 0 ? (
              <Button
                variant="outline"
                size="xs"
                loading={flushMutation.isPending}
                onClick={() => flushMutation.mutate()}
              >
                立即汇报 <span className="font-mono tabular-nums">{effectiveHolding}</span> 项
              </Button>
            ) : null}

            {/* 全局在场状态 */}
            {!currentProject ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span className="hidden cursor-default items-center px-1 sm:inline-flex">
                      <StatusDot
                        status={
                          effectivePresence === "active"
                            ? "online"
                            : effectivePresence === "present"
                              ? "degraded"
                              : "idle"
                        }
                        label={presenceMeta.label}
                      />
                    </span>
                  }
                />
                <TooltipPopup side="bottom">
                  {presenceMeta.tooltip}
                  {statusQuery.data?.nextWakeHint
                    ? ` · 下次：${WAKE_KIND_LABEL[statusQuery.data.nextWakeHint.kind]}`
                    : ""}
                </TooltipPopup>
              </Tooltip>
            ) : null}

            <Menu>
              <MenuTrigger
                render={
                  <Button variant="ghost" size="icon-xs" aria-label="会话操作" />
                }
              >
                <MoreHorizontal />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem
                  onClick={() => {
                    void qc.invalidateQueries({ queryKey: qk.chatMessages(resolvedThreadId) });
                    void qc.invalidateQueries({ queryKey: ["chat", "threads"] });
                  }}
                >
                  <RefreshCw />
                  <span>刷新对话历史</span>
                </MenuItem>
                <MenuItem
                  onClick={() =>
                    createThreadMutation.mutate(
                      scopeFilter ??
                        (currentProjectId ? (`project:${currentProjectId}` as ChatScope) : "global"),
                    )
                  }
                >
                  <Plus />
                  <span>新建同域对话</span>
                </MenuItem>
                {currentProject ? (
                  <>
                    <MenuSeparator />
                    <MenuItem
                      onClick={() =>
                        void navigate({
                          to: "/projects/$projectId/overview",
                          params: { projectId: currentProject.id },
                        })
                      }
                    >
                      <FolderKanban />
                      <span>跳转到项目概览</span>
                    </MenuItem>
                  </>
                ) : null}
              </MenuPopup>
            </Menu>
          </div>
        </div>

        {/* 居中 Flush-Left 消息阅读流 */}
        <div
          ref={scrollViewportRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
            setPinnedBottom(dist < 90);
          }}
          className="pipa-scroll-thin relative flex-1 overflow-y-auto px-4 py-5"
        >
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-5">
            {messagesQuery.isLoading ? (
              <div className="flex flex-col gap-4">
                <Skeleton className="h-10 w-2/3 self-end" />
                <Skeleton className="h-5 w-40" />
                <Skeleton className="h-16 w-full" />
              </div>
            ) : visibleMessages.length === 0 && !isRunning ? (
              <div className="flex flex-col items-center justify-center gap-4 py-14 text-center">
                <div className="flex size-10 items-center justify-center rounded-xl border border-border bg-muted text-foreground">
                  <Sparkles className="size-4" />
                </div>
                <div className="flex flex-col gap-1">
                  <h2 className="text-lg font-semibold tracking-tight text-foreground">
                    {currentProject ? currentProject.title : "总管家已就绪"}
                  </h2>
                  <p className="text-sm text-muted-foreground">
                    {currentProject
                      ? `独立项目空间 · 当前主管：${actorName} · 对话与全局总管家互不干扰`
                      : "全站对话主入口，支持跨项目统筹、任务派工与知识文档读写"}
                  </p>
                </div>
                <div className="grid w-full max-w-lg gap-2">
                  {starterSuggestions.map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => {
                        setDraft(s);
                        textareaRef.current?.focus();
                      }}
                      className="cursor-pointer rounded-lg border border-border bg-card px-3.5 py-2 text-left text-sm text-muted-foreground transition-colors hover:border-input hover:bg-accent/50 hover:text-foreground"
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              visibleMessages.map((msg) => {
                if (msg.kind === "silent_ack") {
                  return (
                    <div
                      key={msg.id}
                      className="flex items-center gap-2 border-l-2 border-border pl-2.5 text-xs text-muted-foreground"
                    >
                      <VolumeX className="size-3.5 shrink-0" />
                      <span>
                        {msg.silentReason
                          ? SILENT_REASON_TEXT[msg.silentReason]
                          : "已收到，当前无需回复"}
                      </span>
                    </div>
                  );
                }

                if (msg.role === "user") {
                  return (
                    <div key={msg.id} className="group flex flex-col items-end gap-1">
                      <div className="max-w-[85%] rounded-xl border border-border bg-muted/60 px-3.5 py-2.5 text-sm whitespace-pre-wrap text-foreground">
                        {msg.text}
                      </div>
                      <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                        <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                          {formatDateTime(msg.createdAt)}
                        </span>
                        <CopyButton value={msg.text} label="复制" />
                      </div>
                    </div>
                  );
                }

                const catMeta = msg.category ? CONCIERGE_CATEGORY_META[msg.category] : null;
                const hidePersistedTraceForLive =
                  Boolean(
                    liveInspection.dedupePersistedTraceForTurnId &&
                      msg.turnId === liveInspection.dedupePersistedTraceForTurnId,
                  );
                const hasTrace =
                  !hidePersistedTraceForLive &&
                  Boolean(msg.traceSteps && msg.traceSteps.length > 0);

                return (
                  <article key={msg.id} className="flex min-w-0 flex-col gap-2 pl-0">
                    {/* 顶层 Trace 与正文完全左对齐（pl-0）；无 Trace 时显示紧凑单行元信息 */}
                    {hasTrace ? (
                      <AgentTraceTimeline
                        steps={msg.traceSteps!}
                        isLive={false}
                        actorName={actorName}
                        onOpenDoc={handleOpenDoc}
                        trailing={
                          <div className="flex items-center gap-2">
                            <span className="text-[11px] text-muted-foreground">{actorName}</span>
                            <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                              {formatDateTime(msg.createdAt)}
                            </span>
                            {catMeta ? (
                              <Badge size="sm" variant={catMeta.variant}>
                                {catMeta.label}
                              </Badge>
                            ) : null}
                            {msg.text ? <CopyButton value={msg.text} label="复制回答" /> : null}
                          </div>
                        }
                      />
                    ) : (
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-medium text-foreground">{actorName}</span>
                        <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                          {formatDateTime(msg.createdAt)}
                        </span>
                        {catMeta ? (
                          <Badge size="sm" variant={catMeta.variant}>
                            {catMeta.label}
                          </Badge>
                        ) : null}
                        {msg.text ? (
                          <CopyButton value={msg.text} label="复制回答" className="ms-auto" />
                        ) : null}
                      </div>
                    )}

                    {msg.text ? (
                      <MarkdownRenderer content={msg.text} onOpenDoc={handleOpenDoc} />
                    ) : null}

                    {msg.attachedOutputs && msg.attachedOutputs.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5 pt-0.5">
                        {msg.attachedOutputs.map((uri) => (
                          <button
                            key={uri}
                            type="button"
                            onClick={() => handleOpenDoc(uri)}
                            className="inline-flex h-[22px] max-w-full cursor-pointer items-center gap-1 rounded-md border border-border bg-muted/60 px-2 font-mono text-[11px] text-foreground transition-colors hover:bg-accent"
                          >
                            <FileText className="size-3 shrink-0 text-muted-foreground" />
                            <span className="max-w-[260px] truncate">{uri}</span>
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </article>
                );
              })
            )}

            {/* 实时流式输出（Flush-Left，经 turnId 去重守卫防僵尸块与 post_message 重复正文） */}
            {liveInspection.showLiveBlock && liveStream ? (
              <article className="flex min-w-0 flex-col gap-2 pl-0">
                <AgentTraceTimeline
                  steps={liveStream.trace.steps}
                  isLive
                  actorName={actorName}
                  onOpenDoc={handleOpenDoc}
                  trailing={
                    <Badge size="sm" variant={liveVm?.activeRetryId ? "warning" : "info"}>
                      <Spinner className="size-2.5" />
                      <span>{liveVm?.activeRetryId ? "重试中" : "回复中"}</span>
                    </Badge>
                  }
                />
                {liveVm?.text && !liveInspection.suppressLiveText ? (
                  <MarkdownRenderer content={liveVm.text} onOpenDoc={handleOpenDoc} />
                ) : null}
              </article>
            ) : null}
          </div>

          {!pinnedBottom ? (
            <div className="sticky bottom-3 mt-4 flex justify-center">
              <Button variant="outline" size="xs" onClick={() => scrollToBottom("smooth")}>
                <ArrowDown />
                <span>回到底部</span>
              </Button>
            </div>
          ) : null}
        </div>

        {/* 底部高质感 Coss Composer */}
        <div className="shrink-0 bg-background px-4 pt-1 pb-3">
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
            {sendError ? (
              <Alert variant="error">
                <AlertTitle>发送失败</AlertTitle>
                <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                  <span>{sendError}</span>
                  <Button variant="outline" size="xs" onClick={() => handleSubmit("queue")}>
                    重试
                  </Button>
                </AlertDescription>
              </Alert>
            ) : null}

            <div className="rounded-xl border border-input bg-card shadow-xs/5 transition-shadow focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/20">
              <textarea
                ref={textareaRef}
                aria-label="输入消息"
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value);
                  e.currentTarget.style.height = "auto";
                  e.currentTarget.style.height = `${Math.min(200, e.currentTarget.scrollHeight)}px`;
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === "Escape" && isRunning) {
                    e.preventDefault();
                    abortMutation.mutate();
                    return;
                  }
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    handleSubmit(isRunning ? "steer" : "queue");
                  }
                }}
                rows={1}
                placeholder={
                  currentProject
                    ? `给「${currentProject.title}」主管 ${actorName} 发消息…`
                    : "给总管家发消息，Enter 发送，Shift+Enter 换行…"
                }
                className="min-h-16 max-h-[200px] w-full resize-none bg-transparent px-3.5 pt-2.5 pb-1.5 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none sm:min-h-[44px]"
              />

              <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 pt-1 pb-2">
                <div className="contents sm:flex sm:min-w-0 sm:flex-wrap sm:items-center sm:gap-1.5">
                  <Popover open={docPickerOpen} onOpenChange={setDocPickerOpen}>
                    <PopoverTrigger
                      render={<Button variant="ghost" size="xs" />}
                    >
                      <AtSign />
                      <span>引用文档</span>
                    </PopoverTrigger>
                    <PopoverPopup align="start" className="w-72 p-2.5">
                      <div className="flex flex-col gap-2">
                        <InputGroup className="h-7">
                          <InputGroupAddon align="inline-start">
                            <Search className="size-3.5 text-muted-foreground" />
                          </InputGroupAddon>
                          <InputGroupInput
                            value={docSearch}
                            onChange={(e) => setDocSearch(e.target.value)}
                            placeholder="搜索文档标题或 URI…"
                            aria-label="搜索文档"
                            className="h-7 text-xs"
                          />
                        </InputGroup>
                        <div className="pipa-scroll-thin flex max-h-52 flex-col gap-0.5 overflow-y-auto">
                          {filteredDocRefs.map((d) => (
                            <button
                              key={d.uri}
                              type="button"
                              onClick={() => {
                                setDraft(
                                  (prev) =>
                                    `${prev}${prev && !prev.endsWith(" ") ? " " : ""}${d.uri} `,
                                );
                                setDocPickerOpen(false);
                                textareaRef.current?.focus();
                              }}
                              className="flex w-full cursor-pointer flex-col rounded-md px-2 py-1.5 text-left hover:bg-accent"
                            >
                              <span className="truncate text-xs font-medium text-foreground">
                                {d.title || d.uri}
                              </span>
                              <span className="truncate font-mono text-[11px] text-muted-foreground">
                                {d.uri}
                              </span>
                            </button>
                          ))}
                        </div>
                      </div>
                    </PopoverPopup>
                  </Popover>

                  {!currentProject && resolvedThreadId === "concierge" && projects.length > 0 ? (
                    <Menu>
                      <MenuTrigger render={<Button variant="ghost" size="xs" />}>
                        <FolderKanban />
                        <span className="max-w-[140px] truncate">
                          {contextProjectId
                            ? `上下文：${projects.find((p) => p.id === contextProjectId)?.title ?? "项目"}`
                            : "全局上下文"}
                        </span>
                      </MenuTrigger>
                      <MenuPopup align="start">
                        <MenuItem onClick={() => setContextProjectId("")}>
                          全局上下文（不限定项目）
                        </MenuItem>
                        <MenuSeparator />
                        {projects
                          .filter((p) => p.status === "active")
                          .map((p) => (
                            <MenuItem key={p.id} onClick={() => setContextProjectId(p.id)}>
                              {p.title}
                            </MenuItem>
                          ))}
                      </MenuPopup>
                    </Menu>
                  ) : currentProject ? (
                    <Badge variant="outline" size="sm" className="max-w-[160px]">
                      <span className="truncate">隔离：{currentProject.title}</span>
                    </Badge>
                  ) : null}
                  <ChatModelMenu roleModelRef={activeRole?.modelRef} />
                </div>

                <div className="ms-auto flex shrink-0 items-center gap-1.5">
                  {isRunning ? (
                    <>
                      <Button
                        variant="destructive-outline"
                        size="sm"
                        loading={abortMutation.isPending}
                        onClick={() => abortMutation.mutate()}
                      >
                        中止
                      </Button>
                      <Button
                        variant="default"
                        size="sm"
                        disabled={!draft.trim() || sendMutation.isPending}
                        onClick={() => handleSubmit("steer")}
                      >
                        追加纠偏
                      </Button>
                    </>
                  ) : (
                    <>
                      <Kbd className="hidden sm:inline-flex">↵</Kbd>
                      <Button
                        variant="default"
                        size="sm"
                        disabled={!draft.trim()}
                        loading={sendMutation.isPending}
                        onClick={() => handleSubmit("queue")}
                      >
                        发送
                      </Button>
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 移动端会话抽屉 */}
      <Sheet open={mobileThreadsOpen} onOpenChange={setMobileThreadsOpen}>
        <SheetPopup side="left" showCloseButton={false} className="w-[260px] max-w-[82vw] p-0">
          {renderThreadSidebar()}
        </SheetPopup>
      </Sheet>
    </div>
  );
}

export function ChatPage(props: ChatWorkspaceProps) {
  return <ChatWorkspace {...props} />;
}
