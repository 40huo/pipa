import type { TaskGraphInput } from "./workflows.ts";
import type {
  AgentRole, BbEntrySummary, ConciergeMessageItem, FocusStreamChunk, ModelRetry, Project, ProjectStatus,
  ProjectPermissionMode, ProjectPermissionSummary, ProjectRepoConfigInput, ProjectRepoInspection,
  ReportCadence, ReportCadenceUpsertInput,
  Task, TaskDetail, TaskRun, TaskRunUsage, TaskStatus, TaskStatusInput,
} from "./index.ts";

export type ChatScope = "global" | `project:${string}`;
export type ChatAttachmentKind = "image" | "text" | "binary";
export type CompactionTrigger = "manual" | "soft_threshold" | "hard_threshold" | "overflow";
export type ContextUsageLevel = "normal" | "soft_warn" | "hard_limit";

export interface ChatCompactionSummary {
  id: string;
  threadId: string;
  trigger: CompactionTrigger;
  focus: string | null;
  summary: string;
  preTokens: number;
  postTokens: number;
  contextWindow: number;
  compactedMessages: number;
  keptMessages: number;
  createdAt: number;
}

export interface ThreadContextUsage {
  threadId: string;
  modelRef: string;
  /** 当前活跃入模上下文 Token 数（含最近实测 assistant usage 或估算值） */
  contextTokens: number;
  /** 当前模型真实 contextWindow（来自模型目录或用户自定义覆盖） */
  contextWindow: number;
  /** 上下文占用率（0..1+） */
  ratio: number;
  /** 指标来源：measured（基于最近 assistant 实测 usage）或 estimated（纯估算） */
  source: "measured" | "estimated";
  /** 软阈值比例（默认 0.70） */
  softThresholdRatio: number;
  /** 硬阈值比例（默认 0.85） */
  hardThresholdRatio: number;
  /** 当前占用水位 */
  level: ContextUsageLevel;
  /** 当前活跃分段入模的非系统消息条数 */
  activeMessageCount: number;
  /** 当前线程是否已存在落盘的阶段交接分段 */
  hasCompaction: boolean;
  /** 当前线程累计压缩次数 */
  compactionCount: number;
  /** 最近一次压缩摘要 */
  lastCompaction?: ChatCompactionSummary | null;
  updatedAt: number;
}

export interface ChatCompactResult {
  threadId: string;
  compacted: boolean;
  reason?: string;
  compaction?: ChatCompactionSummary | null;
  contextUsage: ThreadContextUsage;
}

export interface ChatAttachmentSummary {
  id: string;
  threadId: string;
  projectId: string | null;
  messageId: string | null;
  filename: string;
  mimeType: string;
  kind: ChatAttachmentKind;
  sizeBytes: number;
  sha256: string;
  width: number | null;
  height: number | null;
  bbUri: string | null;
  url: string;
  previewUrl: string | null;
  createdAt: number;
}

export interface ChatThread {
  id: string;
  scope: ChatScope;
  projectId: string | null;
  title: string;
  isDefault: boolean;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  lastMessage: string | null;
}

export interface ProjectDetail {
  project: Project;
  permissionSummary?: ProjectPermissionSummary;
  leadRole: AgentRole | null;
  taskStats: Record<TaskStatus | "total", number>;
  documents: BbEntrySummary[];
  threads: ChatThread[];
}

export type DispatchMode = "auto_lead" | "direct_worker" | "backlog_only";
export interface TaskCreateParams extends TaskGraphInput {
  requiredChecks?: import("./jobs.ts").RequiredCheck[];
  prRef?: string;
  title: string;
  projectId?: string;
  roleId?: string | null;
  dispatchMode?: DispatchMode;
  requestText?: string;
  briefMd?: string;
  note?: string;
  status?: TaskStatusInput;
  outcomeAt?: number;
  actor?: "agent" | "human";
}

export interface CadencePreset {
  id: string;
  name: string;
  cadences: ReportCadenceUpsertInput[];
}

export type ExecutionChunk =
  | FocusStreamChunk
  | { kind: "steer"; text: string; actor?: "human" }
  | { kind: "usage"; usage: TaskRunUsage }
  | { kind: "artifact"; uri: string }
  | { kind: "error"; errorText: string }
  | { kind: "finished"; status: "done" | "failed" | "cancelled" | "retried"; text: string };

export type TraceStep = {
  seq: number;
  createdAt: number;
  threadId?: string;
  turnId?: string;
  messageId?: string;
  taskId?: string;
  runId?: string;
} & TraceData;

export type TraceData =
  | ModelRetry
  | { kind: "thinking"; text: string }
  | { kind: "text"; text: string }
  | { kind: "status"; state: string }
  | { kind: "tool_start"; callId: string; toolName: string; argsJson: string; summary: string }
  | { kind: "tool_end"; callId: string; toolName: string; ok: boolean; resultPreview: string;
      durationMs: number; spillUri?: string; errorText?: string }
  | Exclude<ExecutionChunk, FocusStreamChunk>;

export interface ProjectFields {
  permissionMode?: ProjectPermissionMode;
  title?: string;
  leadRoleId?: string | null;
  description?: string;
  instructionsMd?: string;
  repoConfig?: ProjectRepoConfigInput | null;
  status?: ProjectStatus;
  pulseText?: string;
}
export interface ProjectCreateParams extends ProjectFields {
  title: string;
  slug?: string;
  charterMd?: string;
}
export interface ProjectUpdateParams extends ProjectFields {
  id: string;
  bumpGoalRevision?: boolean;
}
export interface ChatReceipt {
  threadId: string;
  turnId: string;
  submissionId: string;
  steered?: boolean;
  status?: "done" | "unanswered";
  answerText?: string;
  budgetWarning?: string | null;
  compaction?: ChatCompactionSummary | null;
  contextUsage?: ThreadContextUsage;
}
type Method<P, R> = { params: P; result: R };
type ScopeFilter = { scope?: ChatScope; projectId?: string };

// 对接 /rpc 时由客户端在写请求外层提供 clientMutationId。
export interface V34RpcMethods {
  "projects.create": Method<ProjectCreateParams, Project>;
  "projects.update": Method<ProjectUpdateParams, Project | null>;
  "projects.inspectRepo": Method<{ localPath?: string; actor?: "human" }, ProjectRepoInspection>;
  "projects.detail": Method<{ id: string }, ProjectDetail | null>;
  "chat.threads.list": Method<ScopeFilter, ChatThread[]>;
  "chat.threads.create": Method<ScopeFilter & { title?: string }, ChatThread>;
  "chat.messages.list": Method<{ threadId: string; limit?: number }, { messages: ConciergeMessageItem[]; contextUsage?: ThreadContextUsage }>;
  "chat.context.get": Method<{ threadId: string }, ThreadContextUsage>;
  "chat.compact": Method<{ threadId: string; focus?: string }, ChatCompactResult>;
  "chat.send": Method<{ threadId: string; text?: string; attachmentIds?: string[]; mode?: "queue" | "steer"; contextProjectId?: string; wait?: boolean }, ChatReceipt>;
  "chat.abort": Method<{ threadId: string }, { aborted: boolean }>;
  "tasks.create": Method<TaskCreateParams, Task>;
  "tasks.get": Method<{ id: string }, TaskDetail | null>;
  "task_runs.list": Method<Partial<Pick<TaskRun, "projectId" | "taskId" | "status">> &
    { fromOutcomeAt?: number; toOutcomeAt?: number; limit?: number }, TaskRun[]>;
  "traces.byMessage": Method<{ messageId: string }, TraceStep[]>;
  "traces.byTurn": Method<{ threadId: string; turnId: string }, TraceStep[]>;
  "traces.byRun": Method<{ runId: string }, TraceStep[]>;
  "traces.spill": Method<{ uri: string }, { text: string } | null>;
  "cadences.presets.list": Method<Record<string, never>, CadencePreset[]>;
  "cadences.presets.install": Method<{ presetId: string }, ReportCadence[]>;
}
