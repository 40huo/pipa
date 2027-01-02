import { errorMessage } from "@/lib/utils.ts";
import type {
  AgentRole,
  BbEntrySummary,
  ChatReceipt,
  ChatScope,
  ChatThread,
  ConciergeMessageItem,
  Project,
} from "@pipa/protocol";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toastManager } from "@/components/ui/toast.tsx";
import {
  type DraftAttachment,
  getChatSendState,
  isPreviewableImageFile,
  prepareModelImageForUpload,
  validateDraftAdditions,
} from "../../lib/chat-attachments.ts";
import { PRESENCE_STATE_META } from "../../lib/format.ts";
import { api, qk } from "../../lib/query.ts";
import { deleteAttachment, rpcCall, uploadAttachment } from "../../lib/rpc.ts";
import {
  CHAT_BOTTOM_PIN_THRESHOLD_PX,
  createScrollPinState,
  resolvePinStateOnScroll,
} from "../../lib/scroll-pin.ts";
import { inspectLiveChatStream } from "../../lib/stream-reconcile.ts";
import { reduceTraceSteps } from "../../lib/trace-adapter.ts";
import { useRealtime } from "../../lib/realtime-context.tsx";

export interface ChatPageProps {
  activeThreadId?: string;
  lockedProjectId?: string;
  initialDraft?: string;
}

/** 构造全线程统一的 chat.send RPC 载荷，确保默认全局、自定义全局与项目线程的中途 Steer 完全拉齐 */
export function buildChatSendRpcRequest(opts: {
  threadId: string;
  text: string;
  attachmentIds: string[];
  mode?: "queue" | "steer";
  contextProjectId?: string;
}): {
  method: "chat.send";
  params: {
    threadId: string;
    text: string;
    mode: "queue" | "steer";
    attachmentIds?: string[];
    contextProjectId?: string;
  };
} | null {
  const text = opts.text.trim();
  const attachmentIds = opts.attachmentIds;
  if (!text && attachmentIds.length === 0) return null;
  const mode: "queue" | "steer" = opts.mode === "steer" ? "steer" : "queue";
  const contextProjectId =
    opts.threadId === "concierge" && opts.contextProjectId?.trim()
      ? opts.contextProjectId.trim()
      : undefined;
  return {
    method: "chat.send",
    params: {
      threadId: opts.threadId,
      text,
      mode,
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      ...(contextProjectId ? { contextProjectId } : {}),
    },
  };
}

/** 聚合全局与各项目独立线程列表，按 id 去重并保持最新活跃排序 */
function mergeChatThreads(lists: ChatThread[][]): ChatThread[] {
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

export function useChat({
  activeThreadId,
  lockedProjectId,
  initialDraft = "",
}: ChatPageProps) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const {
    chatStreams,
    clearChatStream,
    presenceState,
    holdingUpdatesCount,
  } = useRealtime();

  const [threadListOpen, setThreadListOpen] = useState(true);
  const [mobileThreadsOpen, setMobileThreadsOpen] = useState(false);
  const [threadSearch, setThreadSearch] = useState("");
  const [draft, setDraft] = useState(initialDraft);
  const [draftAttachments, setDraftAttachments] = useState<DraftAttachment[]>([]);
  const [contextProjectId, setContextProjectId] = useState<string>("");
  const [sendError, setSendError] = useState<string | null>(null);
  const [docPickerOpen, setDocPickerOpen] = useState(false);
  const [docSearch, setDocSearch] = useState("");
  const [pinnedBottom, setPinnedBottom] = useState(true);

  const scrollViewportRef = useRef<HTMLDivElement | null>(null);
  const scrollContentRef = useRef<HTMLDivElement | null>(null);
  const pinStateRef = useRef(createScrollPinState(true, 0));
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const activeThreadIdRef = useRef<string>("");
  const draftAttachmentsRef = useRef<DraftAttachment[]>([]);
  draftAttachmentsRef.current = draftAttachments;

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
    ? `project:${lockedProjectId}`
    : undefined;

  // 全局模式并发拉取 global + 每个项目的 project:<id> 独立线程，确保「项目独立对话」分组完整呈现
  const threadScopesToFetch = useMemo<ChatScope[]>(() => {
    if (scopeFilter) return [scopeFilter];
    const scopes: ChatScope[] = ["global"];
    for (const p of projects) {
      if (p.status !== "archived") {
        scopes.push(`project:${p.id}`);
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
  activeThreadIdRef.current = resolvedThreadId;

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

  const messagesQuery = useQuery({
    queryKey: qk.chatMessages(resolvedThreadId),
    queryFn: () => api.chatMessages(resolvedThreadId, 120),
    enabled: Boolean(resolvedThreadId),
  });

  const contextUsageQuery = useQuery({
    queryKey: qk.chatContext(resolvedThreadId),
    queryFn: () => api.chatContext(resolvedThreadId),
    enabled: Boolean(resolvedThreadId),
  });

  const contextUsage = contextUsageQuery.data ?? messagesQuery.data?.contextUsage ?? null;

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

  const liveThinkingLength = useMemo(() => {
    if (!liveVm) return 0;
    let total = 0;
    for (const seg of liveVm.segments) {
      if (seg.kind === "thinking") total += seg.text.length;
    }
    return total;
  }, [liveVm]);
  const liveTraceVersion = liveStream?.trace.steps.length ?? 0;

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const el = scrollViewportRef.current;
    if (!el) return;
    if (behavior === "smooth" && typeof el.scrollTo === "function") {
      // 记录起点以便后续 smooth 滚动中间帧不被误判为用户上滑
      pinStateRef.current = { pinned: true, lastScrollTop: el.scrollTop };
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } else {
      el.scrollTop = el.scrollHeight;
      pinStateRef.current = { pinned: true, lastScrollTop: el.scrollTop };
    }
    setPinnedBottom((prev) => (prev ? prev : true));
  }, []);

  const handleViewportScroll = useCallback((el: HTMLElement) => {
    const next = resolvePinStateOnScroll(
      pinStateRef.current,
      {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        clientHeight: el.clientHeight,
      },
      CHAT_BOTTOM_PIN_THRESHOLD_PX,
    );
    pinStateRef.current = next;
    setPinnedBottom((prev) => (prev === next.pinned ? prev : next.pinned));
  }, []);

  useEffect(() => {
    if (pinnedBottom && pinStateRef.current.pinned) {
      scrollToBottom("auto");
    }
  }, [
    visibleMessages.length,
    isRunning,
    liveVm?.text,
    liveVm?.segments.length,
    liveThinkingLength,
    liveTraceVersion,
    pinnedBottom,
    scrollToBottom,
  ]);

  // 监听消息内容与视口尺寸变化，覆盖流式 thinking/工具输出/Markdown 渲染及输入框增高等场景
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const viewport = scrollViewportRef.current;
    const content = scrollContentRef.current;
    if (!viewport && !content) return;
    const observer = new ResizeObserver(() => {
      if (pinStateRef.current.pinned) {
        scrollToBottom("auto");
      }
    });
    if (content) observer.observe(content);
    if (viewport) observer.observe(viewport);
    return () => observer.disconnect();
  }, [scrollToBottom]);

  const revokeDraftPreviews = useCallback((items: readonly DraftAttachment[]) => {
    if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
    for (const item of items) {
      if (item.localPreviewUrl) URL.revokeObjectURL(item.localPreviewUrl);
    }
  }, []);

  useEffect(() => {
    return () => {
      revokeDraftPreviews(draftAttachmentsRef.current);
    };
  }, [revokeDraftPreviews]);

  useEffect(() => {
    setSendError(null);
    setDraftAttachments((prev) => {
      revokeDraftPreviews(prev);
      return [];
    });
    pinStateRef.current = createScrollPinState(true, 0);
    setPinnedBottom(true);
  }, [resolvedThreadId, revokeDraftPreviews]);

  const runAttachmentUpload = useCallback(
    async (localId: string, file: File, targetThreadId: string, targetProjectId: string | null) => {
      try {
        const modelImage = await prepareModelImageForUpload(file);
        const uploaded = await uploadAttachment({
          file,
          threadId: targetThreadId,
          projectId: targetProjectId,
          modelImage,
        });
        if (activeThreadIdRef.current !== targetThreadId) {
          void deleteAttachment(uploaded.id).catch(() => {});
          return;
        }
        setDraftAttachments((prev) =>
          prev.map((item) =>
            item.localId === localId
              ? {
                  ...item,
                  status: "ready",
                  error: null,
                  uploaded,
                  filename: uploaded.filename,
                  mimeType: uploaded.mimeType,
                  isImage: uploaded.kind === "image",
                }
              : item,
          ),
        );
      } catch (err) {
        if (activeThreadIdRef.current !== targetThreadId) return;
        setDraftAttachments((prev) =>
          prev.map((item) =>
            item.localId === localId
              ? { ...item, status: "error", error: errorMessage(err) }
              : item,
          ),
        );
      }
    },
    [],
  );

  const addFiles = useCallback(
    (incomingFiles: File[]) => {
      if (incomingFiles.length === 0) return;
      const { accepted, errors } = validateDraftAdditions(
        draftAttachmentsRef.current,
        incomingFiles,
      );
      if (errors.length > 0) {
        toastManager.add({
          title: "部分附件未添加",
          description: errors.join("；"),
          type: "warning",
        });
      }
      if (accepted.length === 0) return;

      const targetThreadId = resolvedThreadId;
      const targetProjectId = currentProjectId;
      const newItems: DraftAttachment[] = accepted.map((file) => {
        const isImg = isPreviewableImageFile(file);
        const localPreviewUrl =
          isImg && typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
            ? URL.createObjectURL(file)
            : null;
        return {
          localId: `att-local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          file,
          filename: file.name || "attachment",
          sizeBytes: file.size,
          mimeType: file.type || "application/octet-stream",
          isImage: isImg,
          localPreviewUrl,
          status: "uploading",
          error: null,
          uploaded: null,
        };
      });

      setDraftAttachments((prev) => [...prev, ...newItems]);
      for (const item of newItems) {
        void runAttachmentUpload(item.localId, item.file, targetThreadId, targetProjectId);
      }
    },
    [resolvedThreadId, currentProjectId, runAttachmentUpload],
  );

  const retryAttachment = useCallback(
    (localId: string) => {
      const target = draftAttachmentsRef.current.find((item) => item.localId === localId);
      if (!target) return;
      setDraftAttachments((prev) =>
        prev.map((item) =>
          item.localId === localId ? { ...item, status: "uploading", error: null } : item,
        ),
      );
      void runAttachmentUpload(localId, target.file, resolvedThreadId, currentProjectId);
    },
    [resolvedThreadId, currentProjectId, runAttachmentUpload],
  );

  const removeAttachment = useCallback((localId: string) => {
    const target = draftAttachmentsRef.current.find((item) => item.localId === localId);
    if (!target) return;
    if (target.localPreviewUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(target.localPreviewUrl);
    }
    setDraftAttachments((prev) => prev.filter((item) => item.localId !== localId));
    if (target.uploaded?.id) {
      void deleteAttachment(target.uploaded.id).catch(() => {});
    }
  }, []);

  const sendMutation = useMutation({
    mutationFn: async (opts: {
      text: string;
      attachmentIds: string[];
      mode?: "queue" | "steer";
    }): Promise<ChatReceipt | undefined> => {
      const request = buildChatSendRpcRequest({
        threadId: resolvedThreadId,
        text: opts.text,
        attachmentIds: opts.attachmentIds,
        mode: opts.mode,
        contextProjectId,
      });
      if (!request) return undefined;
      return rpcCall(request.method, request.params, { mutate: true });
    },
    onSuccess: (receipt) => {
      setSendError(null);
      setDraft("");
      setDraftAttachments((prev) => {
        revokeDraftPreviews(prev);
        return [];
      });
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
      }
      if (receipt?.contextUsage) {
        qc.setQueryData(qk.chatContext(resolvedThreadId), receipt.contextUsage);
      } else {
        void qc.invalidateQueries({ queryKey: qk.chatContext(resolvedThreadId) });
      }
      if (receipt?.compaction) {
        toastManager.add({
          title: "已压缩早期上下文",
          description: receipt.answerText || "已生成结构化阶段交接摘要并落盘分段边界",
          type: "success",
        });
      } else if (receipt?.submissionId?.startsWith("compact-noop-")) {
        toastManager.add({
          title: "无需压缩",
          description: receipt.answerText || "当前分段尚无可供压缩的对话上下文",
          type: "info",
        });
      }
      void qc.invalidateQueries({ queryKey: qk.chatMessages(resolvedThreadId) });
      void qc.invalidateQueries({ queryKey: ["chat", "threads"] });
      pinStateRef.current = createScrollPinState(true, scrollViewportRef.current?.scrollTop ?? 0);
      setPinnedBottom(true);
    },
    onError: (err) => {
      setSendError(errorMessage(err));
    },
  });

  const compactMutation = useMutation({
    mutationFn: (focus?: string) =>
      rpcCall(
        "chat.compact",
        {
          threadId: resolvedThreadId,
          ...(focus?.trim() ? { focus: focus.trim() } : {}),
        },
        { mutate: true },
      ),
    onSuccess: (res) => {
      setSendError(null);
      qc.setQueryData(qk.chatContext(resolvedThreadId), res.contextUsage);
      void qc.invalidateQueries({ queryKey: qk.chatMessages(resolvedThreadId) });
      void qc.invalidateQueries({ queryKey: ["chat", "threads"] });
      if (res.compacted) {
        toastManager.add({
          title: "阶段交接已完成",
          description: res.compaction?.focus
            ? `已按焦点「${res.compaction.focus}」压缩早期上下文`
            : "已将早期上下文压缩为结构化 Handoff 摘要",
          type: "success",
        });
      } else {
        toastManager.add({
          title: "无需压缩",
          description: res.reason ?? "当前分段尚无可供压缩的对话上下文",
          type: "info",
        });
      }
    },
    onError: (err) => {
      const msg = errorMessage(err);
      setSendError(msg);
      toastManager.add({
        title: "压缩上下文失败",
        description: msg,
        type: "error",
      });
    },
  });

  const abortMutation = useMutation({
    mutationFn: () => rpcCall("chat.abort", { threadId: resolvedThreadId }, { mutate: true }),
    onError: (err) => setSendError(errorMessage(err)),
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
          ? `project:${lockedProjectId}`
          : currentProjectId
            ? `project:${currentProjectId}`
            : "global");
      return rpcCall(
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
    onError: (err) => setSendError(errorMessage(err)),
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

  const sendState = useMemo(
    () => getChatSendState(draft, draftAttachments, sendMutation.isPending),
    [draft, draftAttachments, sendMutation.isPending],
  );

  const handleSubmit = (mode: "queue" | "steer" = "queue") => {
    if (!sendState.canSend) return;
    sendMutation.mutate({
      text: draft,
      attachmentIds: sendState.readyAttachmentIds,
      mode,
    });
  };

  const effectivePresence = statusQuery.data?.presenceState ?? presenceState;
  const presenceMeta = PRESENCE_STATE_META[effectivePresence];
  const effectiveHolding = statusQuery.data?.holdingUpdatesCount ?? holdingUpdatesCount;

  return {
    navigate, qc, threadListOpen, setThreadListOpen, mobileThreadsOpen, setMobileThreadsOpen,
    statusQuery, scopeFilter, resolvedThreadId, activeThread, currentProjectId, currentProject,
    actorName, flushMutation, createThreadMutation, compactMutation, contextUsage, isRunning,
    effectivePresence, presenceMeta, effectiveHolding,
    threads: {
      lockedProjectId, chatStreams, threadSearch, setThreadSearch, projects, scopeFilter,
      threadsLoading, resolvedThreadId, createThreadMutation, filteredThreads, globalThreads,
      threadsByProject, selectThread,
    },
    messages: {
      setDraft, pinnedBottom, scrollViewportRef, scrollContentRef, textareaRef, currentProject,
      actorName, messagesQuery, visibleMessages, liveStream, liveVm, liveInspection, isRunning,
      scrollToBottom, handleViewportScroll, handleOpenDoc,
    },
    composer: {
      draft, setDraft, draftAttachments, sendState, addFiles, retryAttachment, removeAttachment,
      fileInputRef, contextProjectId, setContextProjectId, sendError, docPickerOpen,
      setDocPickerOpen, docSearch, setDocSearch, textareaRef, projects, resolvedThreadId,
      currentProject, activeRole, actorName, isRunning, sendMutation, abortMutation,
      filteredDocRefs, handleSubmit,
    },
  };
}
