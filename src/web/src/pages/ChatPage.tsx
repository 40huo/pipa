// 对话工作台（v3.4 一级全宽主入口 + 项目独立对话复用）
// - 全局模式（/chat, /chat/$threadId）：左侧可折叠会话列表（全局总管家 + 按项目分组）+ 主对话画布
// - 项目锁定模式（/projects/$projectId/chat）：仅展示该项目独立对话，上下文与全局总管家严格隔离
// - ADE 级 Trace：实时 chat.stream 与刷新后的持久化 message.traceSteps 统一复用 <AgentTraceTimeline />
import type {
  AgentRole,
  BbEntrySummary,
  ChatScope,
  ChatThread,
  ConciergeMessageItem,
  Project,
} from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  ArrowDown,
  AtSign,
  FileText,
  FolderKanban,
  MessageSquare,
  PanelLeft,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
  Square,
  VolumeX,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { reduceTraceSteps } from "../lib/trace-adapter.ts";
import { useWs } from "../lib/ws-context.tsx";
import { AgentTraceTimeline } from "../components/AgentTraceTimeline.tsx";
import { AgentStatus } from "../components/arc/agent-status/agent-status.tsx";
import { Alert } from "../components/arc/alert/alert.tsx";
import { Avatar } from "../components/arc/avatar/avatar.tsx";
import { Badge } from "../components/arc/badge/badge.tsx";
import { Button } from "../components/arc/button/button.tsx";
import { CopyButton } from "../components/arc/copy-button/copy-button.tsx";
import { Drawer, DrawerContent } from "../components/arc/drawer/drawer.tsx";
import { DropdownMenu } from "../components/arc/dropdown-menu/dropdown-menu.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../components/arc/popover/popover.tsx";
import { SearchField } from "../components/arc/search-field/search-field.tsx";
import { Skeleton } from "../components/arc/skeleton/skeleton.tsx";
import { StatusDot } from "../components/arc/status-dot/status-dot.tsx";
import { Tooltip } from "../components/arc/tooltip/tooltip.tsx";
import { MarkdownRenderer } from "../components/MarkdownRenderer.tsx";

export interface ChatWorkspaceProps {
  /** 指定当前打开的线程 ID（缺省则选中全局 concierge 或项目默认线程） */
  activeThreadId?: string;
  /** 若传入则锁定为项目独立对话视图 */
  lockedProjectId?: string;
  /** 预设输入草稿 */
  initialDraft?: string;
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
    subscribeChatThread,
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

  const scopeFilter: ChatScope | undefined = lockedProjectId
    ? (`project:${lockedProjectId}` as ChatScope)
    : undefined;

  const threadsQuery = useQuery({
    queryKey: qk.chatThreads(scopeFilter),
    queryFn: () => api.chatThreads(scopeFilter),
  });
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

  const threads: ChatThread[] = threadsQuery.data ?? [];
  const projects: Project[] = projectsQuery.data ?? [];
  const roles: AgentRole[] = rolesQuery.data ?? [];
  const docs: BbEntrySummary[] = docsQuery.data ?? [];

  const resolvedThreadId =
    activeThreadId ||
    (lockedProjectId ? `project:${lockedProjectId}` : "concierge");

  const activeThread = useMemo(
    () => threads.find((t) => t.id === resolvedThreadId) ?? null,
    [threads, resolvedThreadId],
  );

  const currentProjectId = lockedProjectId ?? activeThread?.projectId ?? null;
  const currentProject = useMemo(
    () => (currentProjectId ? projects.find((p) => p.id === currentProjectId) ?? null : null),
    [projects, currentProjectId],
  );

  const activeRole = useMemo(() => {
    if (currentProject?.leadRoleId && currentProject.leadRoleId !== "concierge") {
      return (
        roles.find((r) => r.id === currentProject.leadRoleId || r.slug === currentProject.leadRoleId) ??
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

  // 先订阅实时流再查询历史（严格遵循协议文档要求）
  useEffect(() => {
    if (!resolvedThreadId) return;
    return subscribeChatThread(resolvedThreadId);
  }, [resolvedThreadId, subscribeChatThread]);

  const messagesQuery = useQuery({
    queryKey: qk.chatMessages(resolvedThreadId),
    queryFn: () => api.chatMessages(resolvedThreadId, 120),
    enabled: Boolean(resolvedThreadId),
  });

  const liveStream = chatStreams[resolvedThreadId];
  const isRunning = Boolean(liveStream?.active);
  const liveVm = useMemo(
    () =>
      liveStream && liveStream.trace.steps.length > 0
        ? reduceTraceSteps(liveStream.trace.steps, { isLive: liveStream.active })
        : null,
    [liveStream],
  );

  // 流结束时刷新归档消息并清空已完成流缓冲
  const prevActiveRef = useRef(isRunning);
  useEffect(() => {
    const was = prevActiveRef.current;
    prevActiveRef.current = isRunning;
    if (was && !isRunning) {
      void qc.invalidateQueries({ queryKey: qk.chatMessages(resolvedThreadId) }).then(() => {
        clearChatStream(resolvedThreadId);
      });
    }
  }, [isRunning, qc, resolvedThreadId, clearChatStream]);

  // 过滤后台静默事件：仅用户触发的 silent_ack 展示 1 行静音提示
  const visibleMessages: ConciergeMessageItem[] = useMemo(() => {
    const raw = messagesQuery.data?.messages ?? [];
    return raw.filter((m) => {
      if (m.kind === "silent_ack") return m.isUserInitiated === true;
      return true;
    });
  }, [messagesQuery.data?.messages]);

  // 自动滚动跟随到底部（当用户上滑浏览历史时解除锁定）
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
  }, [visibleMessages.length, liveVm?.text, liveVm?.segments.length, pinnedBottom, scrollToBottom]);

  // 切换会话时重置草稿错误与滚动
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
      void qc.invalidateQueries({ queryKey: qk.chatThreads() });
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
      void qc.invalidateQueries({ queryKey: qk.chatThreads() });
      void qc.invalidateQueries({ queryKey: qk.chatThreads(thread.scope) });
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

  // 分组会话列表
  const filteredThreads = useMemo(() => {
    const q = threadSearch.trim().toLowerCase();
    if (!q) return threads;
    return threads.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        (t.lastMessage ?? "").toLowerCase().includes(q),
    );
  }, [threads, threadSearch]);

  const globalThreads = useMemo(
    () => filteredThreads.filter((t) => t.scope === "global"),
    [filteredThreads],
  );

  const threadsByProject = useMemo(() => {
    const map = new Map<string, ChatThread[]>();
    for (const t of filteredThreads) {
      if (!t.projectId) continue;
      const list = map.get(t.projectId) ?? [];
      list.push(t);
      map.set(t.projectId, list);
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
        className={`flex h-11 w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 text-left transition-colors ${
          selected
            ? "bg-[var(--surface-muted)] text-[var(--foreground)] font-medium"
            : "text-[var(--text-secondary)] hover:bg-[var(--surface-muted)]/60 hover:text-[var(--foreground)]"
        }`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
              running
                ? "bg-[var(--info)]"
                : selected
                  ? "bg-[var(--accent)]"
                  : "bg-transparent"
            }`}
          />
          <span className="truncate text-sm">{thread.title || "未命名对话"}</span>
        </div>
        <span className="pipa-num shrink-0 text-[12px] text-[var(--text-muted)]">
          {formatRelativeTime(thread.updatedAt)}
        </span>
      </button>
    );
  };

  const renderThreadSidebar = () => (
    <div className="flex h-full flex-col bg-[var(--surface)]">
      <div className="space-y-2 border-b border-[var(--border-subtle)] p-3">
        <SearchField
          label="搜索会话"
          value={threadSearch}
          onValueChange={setThreadSearch}
          placeholder="搜索会话标题…"
        />
        <Button
          variant="secondary"
          size="sm"
          className="w-full"
          loading={createThreadMutation.isPending}
          onClick={() => createThreadMutation.mutate(scopeFilter ?? "global")}
        >
          <Plus className="h-3.5 w-3.5" />
          <span>{lockedProjectId ? "新建项目对话" : "新建对话"}</span>
        </Button>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto p-2 pipa-scroll-thin">
        {threadsQuery.isLoading ? (
          <div className="space-y-2 p-2">
            <Skeleton lines={4} />
          </div>
        ) : (
          <>
            {!lockedProjectId ? (
              <div className="space-y-0.5">
                <div className="px-2.5 py-1 text-xs font-medium text-[var(--text-muted)]">
                  全局总管家
                </div>
                {globalThreads.map(renderThreadItem)}
              </div>
            ) : null}

            <div className="space-y-2">
              {!lockedProjectId ? (
                <div className="px-2.5 pt-1 text-xs font-medium text-[var(--text-muted)]">
                  项目对话
                </div>
              ) : (
                <div className="px-2.5 pt-1 text-xs font-medium text-[var(--text-muted)]">
                  本项目对话线程
                </div>
              )}

              {lockedProjectId ? (
                <div className="space-y-0.5">
                  {filteredThreads.map(renderThreadItem)}
                </div>
              ) : (
                [...threadsByProject.entries()].map(([pid, list]) => {
                  const proj = projects.find((p) => p.id === pid);
                  return (
                    <div key={pid} className="space-y-0.5">
                      <div className="flex items-center justify-between px-2.5 py-0.5 text-xs text-[var(--text-secondary)]">
                        <Link
                          to="/projects/$projectId/overview"
                          params={{ projectId: pid }}
                          className="flex min-w-0 items-center gap-1.5 hover:text-[var(--foreground)] no-underline text-inherit"
                        >
                          <FolderKanban className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                          <span className="truncate">{proj?.title ?? pid}</span>
                        </Link>
                        <span className="pipa-num text-[var(--text-muted)]">{list.length}</span>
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
      {/* 桌面可折叠会话列 */}
      {threadListOpen ? (
        <aside className="hidden w-[260px] shrink-0 border-r border-[var(--border)] lg:block">
          {renderThreadSidebar()}
        </aside>
      ) : null}

      {/* 主对话画布 */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--background)]">
        {/* 顶栏（52px，严格 <= 3 组右侧控件） */}
        <div className="flex h-[52px] shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface)] px-3 sm:px-4">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              className="hidden lg:inline-flex"
              onClick={() => setThreadListOpen((v) => !v)}
              aria-label={threadListOpen ? "收起会话列表" : "展开会话列表"}
            >
              <PanelLeft className="h-4 w-4" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              className="lg:hidden"
              onClick={() => setMobileThreadsOpen(true)}
              aria-label="打开会话列表"
            >
              <MessageSquare className="h-4 w-4" />
            </Button>

            {currentProject ? (
              <Link
                to="/projects/$projectId/overview"
                params={{ projectId: currentProject.id }}
                className="hidden shrink-0 items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--surface-muted)] px-2 py-0.5 text-xs text-[var(--text-secondary)] hover:text-[var(--foreground)] sm:inline-flex no-underline"
              >
                <FolderKanban className="h-3 w-3" />
                <span className="max-w-[140px] truncate">{currentProject.title}</span>
              </Link>
            ) : (
              <Badge size="sm" tone="neutral">
                <span className="inline-flex items-center gap-1">
                  <Sparkles className="h-3 w-3" />
                  总管家
                </span>
              </Badge>
            )}

            <h1 className="min-w-0 truncate text-sm font-medium text-[var(--foreground)]">
              {activeThread?.title ?? (currentProject ? `${currentProject.title} · 项目对话` : "默认工作流对话")}
            </h1>
            {currentProject ? (
              <span className="hidden text-xs text-[var(--text-muted)] xl:inline">
                （与全局对话隔离 · 主管：{actorName}）
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {/* 上下文摘要 Popover */}
            <Popover>
              <PopoverTrigger asChild>
                <Button variant="secondary" size="sm">
                  <FileText className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">
                    上下文 <span className="pipa-num">{projectDocs.length}</span>
                  </span>
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-72 p-3">
                <div className="space-y-2">
                  <div className="text-xs font-medium text-[var(--foreground)]">
                    {currentProject ? `「${currentProject.title}」注入上下文` : "全局常用知识索引"}
                  </div>
                  <div className="text-xs text-[var(--text-muted)]">
                    当前主管：{actorName}
                  </div>
                  {projectDocs.length === 0 ? (
                    <div className="py-2 text-xs text-[var(--text-muted)]">暂无关联文档</div>
                  ) : (
                    <div className="max-h-48 space-y-1 overflow-y-auto pipa-scroll-thin">
                      {projectDocs.map((doc) => (
                        <button
                          key={doc.uri}
                          type="button"
                          onClick={() => handleOpenDoc(doc.uri)}
                          className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-[var(--surface-muted)]"
                        >
                          <span className="truncate text-[var(--foreground)]">
                            {doc.title || doc.uri}
                          </span>
                          <span className="pipa-mono shrink-0 text-[var(--text-muted)]">
                            v{doc.rev}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </PopoverContent>
            </Popover>

            {/* 全局在场感知 */}
            {!currentProject ? (
              <Tooltip
                content={`${presenceMeta.tooltip}${
                  statusQuery.data?.nextWakeHint
                    ? ` · 下次：${WAKE_KIND_LABEL[statusQuery.data.nextWakeHint.kind]}`
                    : ""
                }`}
              >
                <div className="hidden sm:flex items-center px-1">
                  <StatusDot
                    status={
                      effectivePresence === "active"
                        ? "online"
                        : effectivePresence === "present"
                          ? "away"
                          : "offline"
                    }
                    label={presenceMeta.label}
                    size="sm"
                  />
                </div>
              </Tooltip>
            ) : null}

            <DropdownMenu
              label="更多"
              items={[
                {
                  label: "刷新对话历史",
                  icon: <RefreshCw className="h-3.5 w-3.5" />,
                  onSelect: () => {
                    void qc.invalidateQueries({ queryKey: qk.chatMessages(resolvedThreadId) });
                    void qc.invalidateQueries({ queryKey: qk.chatThreads() });
                  },
                },
                {
                  label: "新建同域对话",
                  icon: <Plus className="h-3.5 w-3.5" />,
                  onSelect: () => createThreadMutation.mutate(scopeFilter ?? (currentProjectId ? (`project:${currentProjectId}` as ChatScope) : "global")),
                },
                ...(currentProject
                  ? [
                      {
                        label: "返回项目概览",
                        icon: <FolderKanban className="h-3.5 w-3.5" />,
                        separatorBefore: true,
                        onSelect: () => {
                          void navigate({
                            to: "/projects/$projectId/overview",
                            params: { projectId: currentProject.id },
                          });
                        },
                      },
                    ]
                  : []),
              ]}
            />
          </div>
        </div>

        {/* holdingUpdates 柔和暂存条（仅全局总管家） */}
        {!currentProject && effectiveHolding > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-muted)] px-4 py-2 text-xs">
            <span className="text-[var(--text-secondary)]">
              后台有 <span className="pipa-num font-medium text-[var(--foreground)]">{effectiveHolding}</span> 条低打扰进展暂存待合并
            </span>
            <Button
              variant="secondary"
              size="sm"
              loading={flushMutation.isPending}
              onClick={() => flushMutation.mutate()}
            >
              立即查看
            </Button>
          </div>
        ) : null}

        {/* 消息阅读流（居中 780px） */}
        <div
          ref={scrollViewportRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
            setPinnedBottom(dist < 90);
          }}
          className="relative flex-1 overflow-y-auto px-4 py-6 pipa-scroll-thin"
        >
          <div className="mx-auto flex w-full max-w-[780px] flex-col gap-6">
            {messagesQuery.isLoading ? (
              <div className="space-y-5">
                <Skeleton lines={2} avatar />
                <Skeleton lines={3} avatar />
                <Skeleton lines={2} avatar />
              </div>
            ) : visibleMessages.length === 0 && !isRunning ? (
              <div className="flex flex-col items-center justify-center py-14 text-center space-y-5">
                <Avatar name={actorName} size="lg" />
                <div className="space-y-1.5">
                  <h2 className="font-[var(--font-display)] text-xl font-medium text-[var(--foreground)]">
                    {currentProject ? `${currentProject.title}` : "总管家已就绪"}
                  </h2>
                  <p className="text-sm text-[var(--text-secondary)]">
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
                      className="cursor-pointer rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-left text-sm text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--foreground)]"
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
                      className="flex items-center justify-center gap-2 py-1 text-xs text-[var(--text-muted)]"
                    >
                      <VolumeX className="h-3.5 w-3.5 shrink-0" />
                      <span>
                        {msg.silentReason ? SILENT_REASON_TEXT[msg.silentReason] : "已收到，当前无需回复"}
                      </span>
                    </div>
                  );
                }

                if (msg.role === "user") {
                  return (
                    <div key={msg.id} className="group flex flex-col items-end gap-1">
                      <div className="max-w-[82%] rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-muted)] px-4 py-2.5 text-sm whitespace-pre-wrap text-[var(--foreground)]">
                        {msg.text}
                      </div>
                      <div className="flex items-center gap-1.5 opacity-0 transition-opacity group-hover:opacity-100">
                        <span className="pipa-num text-[12px] text-[var(--text-muted)]">
                          {formatDateTime(msg.createdAt)}
                        </span>
                        <CopyButton value={msg.text} label="复制" />
                      </div>
                    </div>
                  );
                }

                const catMeta = msg.category ? CONCIERGE_CATEGORY_META[msg.category] : null;
                return (
                  <article key={msg.id} className="flex flex-col gap-2 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Avatar name={actorName} size="sm" />
                      <span className="text-sm font-medium text-[var(--foreground)]">
                        {actorName}
                      </span>
                      {catMeta ? (
                        <Badge size="sm" tone={catMeta.tone}>
                          {catMeta.label}
                        </Badge>
                      ) : null}
                      <span className="pipa-num text-xs text-[var(--text-muted)]">
                        {formatDateTime(msg.createdAt)}
                      </span>
                    </div>

                    <div className="space-y-3 pl-9 min-w-0">
                      {msg.traceSteps && msg.traceSteps.length > 0 ? (
                        <AgentTraceTimeline
                          steps={msg.traceSteps}
                          isLive={false}
                          actorName={actorName}
                          onOpenDoc={handleOpenDoc}
                        />
                      ) : null}

                      {msg.text ? (
                        <MarkdownRenderer content={msg.text} onOpenDoc={handleOpenDoc} />
                      ) : null}

                      {msg.attachedOutputs && msg.attachedOutputs.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {msg.attachedOutputs.map((uri) => (
                            <button
                              key={uri}
                              type="button"
                              onClick={() => handleOpenDoc(uri)}
                              className="pipa-mono inline-flex cursor-pointer items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--surface-muted)] px-2 py-0.5 text-xs text-[var(--foreground)] hover:border-[var(--border-strong)]"
                            >
                              <FileText className="h-3 w-3 text-[var(--text-muted)]" />
                              <span className="max-w-[260px] truncate">{uri}</span>
                            </button>
                          ))}
                        </div>
                      ) : null}

                      <div className="flex items-center gap-2 pt-0.5">
                        {msg.text ? <CopyButton value={msg.text} label="复制回答" /> : null}
                      </div>
                    </div>
                  </article>
                );
              })
            )}

            {/* 实时流式输出 */}
            {isRunning && liveStream ? (
              <article className="flex flex-col gap-2 min-w-0">
                <div className="flex items-center gap-2">
                  <Avatar name={actorName} size="sm" status="online" />
                  <span className="text-sm font-medium text-[var(--foreground)]">{actorName}</span>
                  <Badge size="sm" tone="info" dot>
                    回复中
                  </Badge>
                </div>
                <div className="space-y-3 pl-9 min-w-0">
                  {liveStream.trace.steps.length > 0 ? (
                    <AgentTraceTimeline
                      steps={liveStream.trace.steps}
                      isLive
                      actorName={actorName}
                      onOpenDoc={handleOpenDoc}
                    />
                  ) : null}
                  {liveVm?.text ? (
                    <MarkdownRenderer content={liveVm.text} onOpenDoc={handleOpenDoc} />
                  ) : null}
                </div>
              </article>
            ) : null}
          </div>

          {!pinnedBottom ? (
            <div className="sticky bottom-3 mt-4 flex justify-center">
              <Button variant="secondary" size="sm" onClick={() => scrollToBottom("smooth")}>
                <ArrowDown className="h-3.5 w-3.5" />
                <span>回到底部</span>
              </Button>
            </div>
          ) : null}
        </div>

        {/* 底部输入区 */}
        <div className="shrink-0 bg-[var(--background)] px-4 pb-4 pt-2">
          <div className="mx-auto w-full max-w-[780px] space-y-2">
            {sendError ? (
              <Alert tone="danger" title="发送失败">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>{sendError}</span>
                  <Button variant="secondary" size="sm" onClick={() => handleSubmit("queue")}>
                    重试
                  </Button>
                </div>
              </Alert>
            ) : null}

            {isRunning ? (
              <div className="flex items-center justify-between gap-2 px-1">
                <AgentStatus
                  status="working"
                  agent={{ name: actorName }}
                  activity={{ label: `${actorName} 正在思考与执行` }}
                  idleLabel="就绪"
                  emptyText="暂无活动"
                  openLabel="展开详情"
                />
              </div>
            ) : null}

            <div className="rounded-2xl border border-[var(--border-strong)] bg-[var(--surface-raised)] p-2.5">
              <textarea
                ref={textareaRef}
                aria-label="输入消息"
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value);
                  e.currentTarget.style.height = "auto";
                  e.currentTarget.style.height = `${Math.min(180, e.currentTarget.scrollHeight)}px`;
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
                className="w-full resize-none bg-transparent px-1.5 py-1 text-[var(--text-field)] leading-relaxed text-[var(--foreground)] placeholder:text-[var(--text-muted)] focus:outline-none"
              />

              <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <Popover open={docPickerOpen} onOpenChange={setDocPickerOpen}>
                    <PopoverTrigger asChild>
                      <Button variant="ghost" size="sm">
                        <AtSign className="h-3.5 w-3.5" />
                        <span>引用文档</span>
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent align="start" className="w-72 p-2.5 space-y-2">
                      <SearchField
                        label="搜索文档"
                        value={docSearch}
                        onValueChange={setDocSearch}
                        placeholder="搜索文档标题或 URI…"
                      />
                      <div className="max-h-52 space-y-0.5 overflow-y-auto pipa-scroll-thin">
                        {filteredDocRefs.map((d) => (
                          <button
                            key={d.uri}
                            type="button"
                            onClick={() => {
                              setDraft((prev) => `${prev}${prev && !prev.endsWith(" ") ? " " : ""}${d.uri} `);
                              setDocPickerOpen(false);
                              textareaRef.current?.focus();
                            }}
                            className="flex w-full cursor-pointer flex-col rounded-md px-2 py-1.5 text-left hover:bg-[var(--surface-muted)]"
                          >
                            <span className="truncate text-xs font-medium text-[var(--foreground)]">
                              {d.title || d.uri}
                            </span>
                            <span className="pipa-mono truncate text-[12px] text-[var(--text-muted)]">
                              {d.uri}
                            </span>
                          </button>
                        ))}
                      </div>
                    </PopoverContent>
                  </Popover>

                  {!currentProject && resolvedThreadId === "concierge" && projects.length > 0 ? (
                    <DropdownMenu
                      label={
                        contextProjectId
                          ? `上下文：${projects.find((p) => p.id === contextProjectId)?.title ?? "项目"}`
                          : "全局上下文"
                      }
                      items={[
                        {
                          label: "全局上下文（不限定项目）",
                          onSelect: () => setContextProjectId(""),
                        },
                        ...projects
                          .filter((p) => p.status === "active")
                          .map((p) => ({
                            label: `关联：${p.title}`,
                            onSelect: () => setContextProjectId(p.id),
                          })),
                      ]}
                    />
                  ) : currentProject ? (
                    <span className="truncate rounded-md bg-[var(--surface-muted)] px-2 py-1 text-xs text-[var(--text-secondary)]">
                      作用域：{currentProject.title}
                    </span>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {isRunning ? (
                    <>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={!draft.trim() || sendMutation.isPending}
                        onClick={() => handleSubmit("steer")}
                      >
                        <Zap className="h-3.5 w-3.5" />
                        <span>插话</span>
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={abortMutation.isPending}
                        onClick={() => abortMutation.mutate()}
                      >
                        <Square className="h-3 w-3" />
                        <span>停止</span>
                      </Button>
                    </>
                  ) : (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={!draft.trim()}
                      loading={sendMutation.isPending}
                      onClick={() => handleSubmit("queue")}
                    >
                      <Send className="h-3.5 w-3.5" />
                      <span>发送</span>
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 移动端会话列表抽屉 */}
      <Drawer open={mobileThreadsOpen} onOpenChange={setMobileThreadsOpen}>
        <DrawerContent title="会话列表" side="left" className="p-0">
          <div className="h-full">{renderThreadSidebar()}</div>
        </DrawerContent>
      </Drawer>
    </div>
  );
}

export function ChatPage(props: ChatWorkspaceProps) {
  return <ChatWorkspace {...props} />;
}
