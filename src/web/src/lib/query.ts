// TanStack Query 统一缓存键、类型化 v3.4 RPC 调用封装与 WebSocket 增量失效映射
import type {
  AgentRole,
  BbEntry,
  BbEntrySummary,
  CadencePreset,
  ChatScope,
  ChatThread,
  ConciergeStatus,
  DocComment,
  DocDiffLine,
  ImChannelProfile,
  LlmConfigSnapshot,
  McpServer,
  NowSnapshot,
  Project,
  ProjectDetail,
  ReportCadence,
  ReportRecord,
  ReviewRule,
  ScheduleRecord,
  ServerFrame,
  Skill,
  Task,
  TaskDetail,
  TraceStep,
  V34RpcMethods,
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

export function v34Rpc<K extends keyof V34RpcMethods>(
  method: K,
  params: V34RpcMethods[K]["params"],
  opts?: { mutate?: boolean; clientMutationId?: string },
): Promise<V34RpcMethods[K]["result"]> {
  return rpcCall<V34RpcMethods[K]["result"]>(
    method,
    params as unknown as Record<string, unknown>,
    opts,
  );
}

export interface BbGetResponse {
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
    return res as BbEntry;
  }
  return null;
}

export interface DocsDiffResponse {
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

/** 全站唯一 Query Key 工厂，供页面查询与 WS 增量失效精确对齐 */
export const qk = {
  now: () => ["now", "snapshot"] as const,
  roles: () => ["roles"] as const,
  skills: () => ["skills"] as const,
  mcps: () => ["mcps"] as const,
  runtimes: () => ["runtimes"] as const,
  llm: () => ["llm"] as const,
  im: () => ["im"] as const,
  settings: () => ["settings", "info"] as const,
  projects: () => ["projects"] as const,
  projectDetail: (projectId: string) => ["project", projectId, "detail"] as const,
  conciergeStatus: () => ["concierge", "status"] as const,
  chatThreads: (scope?: ChatScope | "all") => ["chat", "threads", scope ?? "all"] as const,
  chatMessages: (threadId: string) => ["chat", "messages", threadId] as const,
  tasks: (filters?: { projectId?: string; roleId?: string; status?: string }) =>
    ["tasks", filters?.projectId ?? "", filters?.roleId ?? "", filters?.status ?? ""] as const,
  tasksAll: () => ["tasks"] as const,
  taskDetail: (taskId: string) => ["task", taskId] as const,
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
    case "chat.stream": {
      if (frame.chunk.kind === "finished") {
        void qc.invalidateQueries({ queryKey: qk.chatMessages(frame.threadId) });
        void qc.invalidateQueries({ queryKey: ["chat", "threads"] });
        void qc.invalidateQueries({ queryKey: qk.tasksAll() });
        void qc.invalidateQueries({ queryKey: qk.now() });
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
        void qc.invalidateQueries({ queryKey: qk.tasksAll() });
        void qc.invalidateQueries({ queryKey: qk.now() });
      }
      return;
    }
    case "concierge.state": {
      void qc.invalidateQueries({ queryKey: qk.conciergeStatus() });
      void qc.invalidateQueries({ queryKey: qk.now() });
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
  mcps: () => rpcCall<McpServer[]>("mcp.list"),
  runtimes: () => rpcCall<RuntimeHealthItem[]>("runtimes.list"),
  llm: () => rpcCall<LlmConfigSnapshot>("llm.list"),
  im: () => rpcCall<ImChannelProfile[]>("im.list"),
  settings: () =>
    rpcCall<{ runtime: string; version: string; defaultModel: string; hasRealModel: boolean }>(
      "settings.info",
    ),
  projects: () => rpcCall<Project[]>("projects.list"),
  projectDetail: (id: string) => v34Rpc("projects.detail", { id }),
  conciergeStatus: () => rpcCall<ConciergeStatus>("concierge.status"),
  chatThreads: (scope?: ChatScope) =>
    scope ? v34Rpc("chat.threads.list", { scope }) : v34Rpc("chat.threads.list", {}),
  chatMessages: (threadId: string, limit = 120) =>
    v34Rpc("chat.messages.list", { threadId, limit }),
  tasks: (filters?: { projectId?: string; roleId?: string; status?: string }) =>
    rpcCall<Task[]>("tasks.list", {
      ...(filters?.projectId ? { projectId: filters.projectId } : {}),
      ...(filters?.roleId ? { roleId: filters.roleId } : {}),
      ...(filters?.status ? { status: filters.status } : {}),
      limit: 500,
    }),
  taskDetail: (id: string) => v34Rpc("tasks.get", { id }),
  traceByRun: (runId: string) => v34Rpc("traces.byRun", { runId }),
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
  cadencePresets: () => v34Rpc("cadences.presets.list", {}),
  reports: () => rpcCall<ReportRecord[]>("reports.list"),
  rules: () => rpcCall<ReviewRule[]>("rules.list"),
  schedules: () => rpcCall<ScheduleRecord[]>("schedules.list"),
  spillRead: async (uri: string): Promise<string | null> => {
    if (uri.startsWith("trace://")) {
      const res = await v34Rpc("traces.spill", { uri });
      return res?.text ?? null;
    }
    if (uri.startsWith("bb://")) {
      const res = await rpcCall<BbGetResponse | BbEntry | null>("bb.get", { uri });
      return unwrapBbGetResult(res)?.body ?? null;
    }
    return null;
  },
};

export type { ChatThread, ProjectDetail, TaskDetail, TraceStep, CadencePreset, DocDiffLine };
