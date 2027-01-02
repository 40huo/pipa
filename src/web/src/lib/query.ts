// TanStack Query 统一缓存键、只读 RPC 查询与 SSE 增量失效映射
import type {
  AgentRole,
  BbEntry,
  BbEntrySummary,
  ChatScope,
  ConciergeStatus,
  DocComment,
  DocDiffLine,
  ImChannelProfile,
  LlmConfigSnapshot,
  McpServer,
  NowSnapshot,
  Project,
  ReportCadence,
  ReportRecord,
  ReviewRule,
  ScheduleRecord,
  ServerFrame,
  Skill,
  Task,
  WakeupFilter,
  InboxFilter,
  PlanStatus,
} from "@pipa/protocol";
import { QueryClient } from "@tanstack/react-query";
import { type RuntimeHealthItem, rpcCall } from "./rpc.ts";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      refetchOnWindowFocus: false,
      retry: 1,
    },
  },
});

export function refreshLlmQueries(qc: QueryClient, snapshot?: LlmConfigSnapshot) {
  if (snapshot) qc.setQueryData(qk.llm(), snapshot);
  for (const queryKey of [qk.llm(), qk.settings(), qk.conciergeStatus(), qk.chatContextAll()]) {
    void qc.invalidateQueries({ queryKey });
  }
}

interface BbGetResponse {
  entry?: BbEntry | null;
  backlinks?: string[];
  totalLines?: number;
}

/** 兼容解包 `bb.get` 返回值：后端返回 `{ entry: BbEntry }`，同时容错直传 BbEntry 或 null */
export function unwrapBbGetResult(res: BbGetResponse | BbEntry | null | undefined): BbEntry | null {
  if (!res || typeof res !== "object") return null;
  if ("entry" in res) {
    return res.entry ?? null;
  }
  if ("uri" in res && typeof res.uri === "string") {
    return res;
  }
  return null;
}

interface DocsDiffResponse {
  uri?: string;
  fromRev?: number;
  toRev?: number;
  lines?: DocDiffLine[];
}

/** 兼容解包 `docs.diff` 返回值：后端返回 `{ uri, fromRev, toRev, lines }`，同时容错直传数组 */
export function unwrapDocsDiffResult(
  res: DocsDiffResponse | DocDiffLine[] | null | undefined,
): DocDiffLine[] {
  if (!res) return [];
  if (Array.isArray(res)) return res;
  if (typeof res === "object" && Array.isArray(res.lines)) {
    return res.lines;
  }
  return [];
}

/** 全站唯一 Query Key 工厂，供页面查询与 SSE 增量失效精确对齐 */
export const qk = {
  now: () => ["now", "snapshot"] as const,
  roles: () => ["roles"] as const,
  skills: () => ["skills"] as const,
  teachTraces: () => ["teach", "traces"] as const,
  runtimes: () => ["runtimes"] as const,
  llm: () => ["llm"] as const,
  llmCatalog: () => ["llm", "catalog"] as const,
  budget: () => ["budget"] as const,
  notificationPolicy: () => ["notifications", "policy"] as const,
  usageSummary: (days = 30) => ["usage", "summary", days] as const,
  usageSummaryAll: () => ["usage", "summary"] as const,
  im: () => ["im"] as const,
  settings: () => ["settings", "info"] as const,
  projects: () => ["projects"] as const,
  projectRepoOptions: () => ["projectRepoOptions"] as const,
  projectDetailsAll: () => ["project"] as const,
  projectDetail: (projectId: string) => ["project", projectId, "detail"] as const,
  conciergeStatus: () => ["concierge", "status"] as const,
  chatThreads: (scope?: ChatScope | "all") => ["chat", "threads", scope ?? "all"] as const,
  chatMessages: (threadId: string) => ["chat", "messages", threadId] as const,
  chatContext: (threadId: string) => ["chat", "context", threadId] as const,
  chatContextAll: () => ["chat", "context"] as const,
  tasks: (filters?: { projectId?: string; roleId?: string; status?: string }) =>
    ["tasks", filters?.projectId ?? "", filters?.roleId ?? "", filters?.status ?? ""] as const,
  tasksAll: () => ["tasks"] as const,
  taskDetail: (taskId: string) => ["task", taskId] as const,
  taskChildren: (parentTaskId: string) => ["task", parentTaskId, "children"] as const,
  runnerJobs: (taskId: string) => ["runner-jobs", taskId] as const,
  runnerJobLogs: (runId: string) => ["runner-job-logs", runId] as const,
  inboxCollectors: () => ["inbox", "collectors"] as const,
  inboxSchedule: () => ["inbox", "schedule"] as const,
  inboxItemsAll: () => ["inbox", "items"] as const,
  inboxItems: (filter?: InboxFilter) =>
    ["inbox", "items", filter?.status ?? "all", filter?.collectorId ?? "", filter?.projectId ?? ""] as const,
  inboxPlansAll: () => ["inbox", "plans"] as const,
  inboxPlans: (status?: PlanStatus) => ["inbox", "plans", status ?? "all"] as const,
  inboxPlan: (id: string) => ["inbox", "plan", id] as const,
  wakeupsAll: () => ["wakeups"] as const,
  wakeups: (filter?: WakeupFilter) =>
    ["wakeups", filter?.status ?? "all", filter?.targetKind ?? "all", filter?.targetId ?? ""] as const,
  wakeupEventsAll: () => ["wakeup-events"] as const,
  wakeupEvents: (wakeupId?: string) => ["wakeup-events", wakeupId ?? "all"] as const,
  traceByRun: (runId: string) => ["traces", "run", runId] as const,
  docsList: () => ["docs", "list"] as const,
  docDetail: (uri: string) => ["docs", "detail", uri] as const,
  docComments: (uri: string) => ["docs", "comments", uri] as const,
  docRevisions: (uri: string) => ["docs", "revisions", uri] as const,
  cadences: () => ["studio", "cadences"] as const,
  cadencePresets: () => ["studio", "presets"] as const,
  reports: () => ["docs", "reports"] as const,
  rules: () => ["docs", "rules"] as const,
  schedules: () => ["studio", "schedules"] as const,
};

/** 按后端真实发射的 ServerFrame 精准失效对应 Query Key（不做全站刷新） */
export function invalidateQueriesForFrame(qc: QueryClient, frame: ServerFrame): void {
  switch (frame.type) {
    case "delta.bb": {
      void qc.invalidateQueries({ queryKey: qk.docsList() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      void qc.invalidateQueries({ queryKey: qk.projects() });
      for (const entry of frame.entries) {
        void qc.invalidateQueries({ queryKey: qk.docDetail(entry.uri) });
        void qc.invalidateQueries({ queryKey: qk.docComments(entry.uri) });
        void qc.invalidateQueries({ queryKey: qk.docRevisions(entry.uri) });
        if (entry.projectId) {
          void qc.invalidateQueries({ queryKey: qk.projectDetail(entry.projectId) });
        }
      }
      return;
    }
    case "gate.created":
    case "gate.resolved": {
      void qc.invalidateQueries({ queryKey: qk.now() });
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      return;
    }
    case "notification": {
      void qc.invalidateQueries({ queryKey: qk.now() });
      void qc.invalidateQueries({ queryKey: ["chat", "threads"] });
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      if (frame.notification.projectId) {
        void qc.invalidateQueries({ queryKey: qk.projectDetail(frame.notification.projectId) });
      }
      return;
    }
    case "chat.context": {
      qc.setQueryData(qk.chatContext(frame.contextUsage.threadId), frame.contextUsage);
      if (frame.contextUsage.hasCompaction) {
        void qc.invalidateQueries({ queryKey: qk.chatMessages(frame.contextUsage.threadId) });
      }
      return;
    }
    case "chat.stream": {
      if (frame.chunk.kind === "finished") {
        void qc.invalidateQueries({ queryKey: qk.chatMessages(frame.threadId) });
        void qc.invalidateQueries({ queryKey: qk.chatContext(frame.threadId) });
        void qc.invalidateQueries({ queryKey: ["chat", "threads"] });
        void qc.invalidateQueries({ queryKey: qk.tasksAll() });
        void qc.invalidateQueries({ queryKey: qk.now() });
        void qc.invalidateQueries({ queryKey: qk.budget() });
        void qc.invalidateQueries({ queryKey: qk.usageSummaryAll() });
        if (frame.threadId.startsWith("project:")) {
          const pid = frame.threadId.slice("project:".length);
          void qc.invalidateQueries({ queryKey: qk.projectDetail(pid) });
        }
      }
      return;
    }
    case "task.stream": {
      if (frame.chunk.kind === "finished") {
        void qc.invalidateQueries({ queryKey: qk.taskDetail(frame.taskId) });
        void qc.invalidateQueries({ queryKey: qk.traceByRun(frame.runId) });
        void qc.invalidateQueries({ queryKey: qk.runnerJobs(frame.taskId) });
        void qc.invalidateQueries({ queryKey: qk.runnerJobLogs(frame.runId) });
        void qc.invalidateQueries({ queryKey: qk.tasksAll() });
        void qc.invalidateQueries({ queryKey: qk.now() });
        void qc.invalidateQueries({ queryKey: qk.budget() });
        void qc.invalidateQueries({ queryKey: qk.usageSummaryAll() });
      }
      return;
    }
    case "concierge.state": {
      void qc.invalidateQueries({ queryKey: qk.conciergeStatus() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      return;
    }
    case "inbox.updated": {
      void qc.invalidateQueries({ queryKey: qk.now() });
      if (frame.entity === "collector") {
        void qc.invalidateQueries({ queryKey: qk.inboxCollectors() });
      } else if (frame.entity === "schedule") {
        void qc.invalidateQueries({ queryKey: qk.inboxSchedule() });
      } else if (frame.entity === "plan") {
        void qc.invalidateQueries({ queryKey: qk.inboxPlansAll() });
        void qc.invalidateQueries({ queryKey: qk.inboxPlan(frame.id) });
        void qc.invalidateQueries({ queryKey: qk.inboxItemsAll() });
      } else {
        void qc.invalidateQueries({ queryKey: qk.inboxItemsAll() });
        void qc.invalidateQueries({ queryKey: qk.inboxPlansAll() });
      }
      return;
    }
    case "task.updated": {
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      void qc.invalidateQueries({ queryKey: qk.taskDetail(frame.taskId) });
      void qc.invalidateQueries({ queryKey: qk.taskChildren(frame.taskId) });
      void qc.invalidateQueries({ queryKey: qk.runnerJobs(frame.taskId) });
      void qc.invalidateQueries({ queryKey: qk.now() });
      void qc.invalidateQueries({ queryKey: qk.wakeupsAll() });
      if (frame.parentTaskId) {
        void qc.invalidateQueries({ queryKey: qk.taskDetail(frame.parentTaskId) });
        void qc.invalidateQueries({ queryKey: qk.taskChildren(frame.parentTaskId) });
      }
      if (frame.projectId) {
        void qc.invalidateQueries({ queryKey: qk.projectDetail(frame.projectId) });
      }
      return;
    }
    case "wakeup.fired": {
      void qc.invalidateQueries({ queryKey: qk.wakeupsAll() });
      void qc.invalidateQueries({ queryKey: qk.wakeupEventsAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      return;
    }
    default:
      return;
  }
}

/** 常用只读 RPC 封装（统一类型） */
export const api = {
  now: () => rpcCall<NowSnapshot>("now.snapshot"),
  roles: () => rpcCall<AgentRole[]>("roles.list"),
  skills: () => rpcCall<Skill[]>("skills.list"),
  teachTraces: () => rpcCall("teach.list", { limit: 30 }),
  mcps: () => rpcCall<McpServer[]>("mcp.list"),
  runtimes: () => rpcCall<RuntimeHealthItem[]>("runtimes.list"),
  llm: () => rpcCall<LlmConfigSnapshot>("llm.list"),
  llmCatalog: () => rpcCall("llm.catalog", {}),
  budget: () => rpcCall("budget.get", {}),
  notificationPolicy: () => rpcCall("notifications.policy.get", {}),
  usageSummary: (days = 30) => rpcCall("usage.summary", { days }),
  im: () => rpcCall<ImChannelProfile[]>("im.list"),
  settings: () =>
    rpcCall<{ runtime: string; version: string; defaultModel: string; hasRealModel: boolean }>(
      "settings.info",
    ),
  projects: () => rpcCall<Project[]>("projects.list"),
  inspectRepo: (localPath?: string, signal?: AbortSignal) =>
    rpcCall("projects.inspectRepo", { localPath }, { signal }),
  projectDetail: (id: string) => rpcCall("projects.detail", { id }),
  conciergeStatus: () => rpcCall<ConciergeStatus>("concierge.status"),
  chatThreads: (scope?: ChatScope) =>
    scope ? rpcCall("chat.threads.list", { scope }) : rpcCall("chat.threads.list", {}),
  chatMessages: (threadId: string, limit = 120) =>
    rpcCall("chat.messages.list", { threadId, limit }),
  chatContext: (threadId: string) =>
    rpcCall("chat.context.get", { threadId }),
  tasks: (filters?: { projectId?: string; roleId?: string; status?: string }) =>
    rpcCall<Task[]>("tasks.list", {
      ...(filters?.projectId ? { projectId: filters.projectId } : {}),
      ...(filters?.roleId ? { roleId: filters.roleId } : {}),
      ...(filters?.status ? { status: filters.status } : {}),
      limit: 500,
    }),
  taskDetail: (id: string) => rpcCall("tasks.get", { id }),
  taskChildren: (parentTaskId: string) => rpcCall("tasks.children", { parentTaskId }),
  runnerJobs: (taskId: string) => rpcCall("runner.jobs.list", { taskId, limit: 100 }),
  runnerJobLogs: (runId: string, afterChunk?: number) =>
    rpcCall("runner.jobs.logs", { runId, ...(afterChunk !== undefined ? { afterChunk } : {}) }),
  inboxCollectors: () => rpcCall("inbox.collectors.list", {}),
  inboxSchedule: () => rpcCall("inbox.plans.schedule.get", {}),
  inboxItems: (filter?: InboxFilter) => rpcCall("inbox.items.list", filter ?? {}),
  inboxPlans: (status?: PlanStatus) =>
    rpcCall("inbox.plans.list", status ? { status } : {}),
  wakeups: (filter?: WakeupFilter) => rpcCall("wakeups.list", filter ?? {}),
  wakeupEvents: (wakeupId?: string) =>
    rpcCall("wakeups.events", wakeupId ? { wakeupId } : {}),
  traceByRun: (runId: string) => rpcCall("traces.byRun", { runId }),
  docsList: () => rpcCall<BbEntrySummary[]>("bb.list", { includePreview: false, limit: 500 }),
  docGet: async (uri: string): Promise<BbEntry | null> => {
    const res = await rpcCall<BbGetResponse | BbEntry | null>("bb.get", { uri });
    return unwrapBbGetResult(res);
  },
  docDiff: async (uri: string, fromRev: number, toRev: number): Promise<DocDiffLine[]> => {
    const res = await rpcCall<DocsDiffResponse | DocDiffLine[]>("docs.diff", {
      uri,
      fromRev,
      toRev,
    });
    return unwrapDocsDiffResult(res);
  },
  docComments: (uri: string) => rpcCall<DocComment[]>("docs.comments.list", { uri }),
  docRevisions: (uri: string) =>
    rpcCall<
      Array<{
        uri: string;
        rev: number;
        body: string;
        contentHash: string;
        message: string;
        updatedBy: string;
        createdAt: number;
      }>
    >("docs.revisions", { uri }),
  cadences: () => rpcCall<ReportCadence[]>("cadences.list"),
  cadencePresets: () => rpcCall("cadences.presets.list", {}),
  reports: () => rpcCall<ReportRecord[]>("reports.list"),
  rules: () => rpcCall<ReviewRule[]>("rules.list"),
  schedules: () => rpcCall<ScheduleRecord[]>("schedules.list"),
  spillRead: async (uri: string): Promise<string | null> => {
    if (uri.startsWith("trace://")) {
      const res = await rpcCall("traces.spill", { uri });
      return res?.text ?? null;
    }
    if (uri.startsWith("bb://")) {
      const res = await rpcCall<BbGetResponse | BbEntry | null>("bb.get", { uri });
      return unwrapBbGetResult(res)?.body ?? null;
    }
    return null;
  },
};
