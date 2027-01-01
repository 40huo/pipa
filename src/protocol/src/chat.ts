import type { TaskGraphInput } from "./workflows.ts";
import type {
  AgentRole, BbEntrySummary, ConciergeMessageItem, FocusStreamChunk, ModelRetry, Project, ProjectStatus,
  ProjectRepoConfigInput, ProjectRepoInspection, ReportCadence, ReportCadenceUpsertInput,
  Task, TaskDetail, TaskRun, TaskRunUsage, TaskStatus, TaskStatusInput,
} from "./index.ts";

export type ChatScope = "global" | `project:${string}`;
export type ChatAttachmentKind = "image" | "text" | "binary";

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
  title?: string;
  leadRoleId?: string | null;
  description?: string;
  instructionsMd?: string;
  repoConfig?: ProjectRepoConfigInput | null;
  status?: ProjectStatus;
  pulseText?: string;
}
export interface ChatReceipt {
  threadId: string;
  turnId: string;
  submissionId: string;
  status?: "done" | "unanswered";
  answerText?: string;
  budgetWarning?: string | null;
}
type Method<P, R> = { params: P; result: R };
type ScopeFilter = { scope?: ChatScope; projectId?: string };

// 对接 /rpc 时由客户端在写请求外层提供 clientMutationId。
export interface V34RpcMethods {
  "projects.create": Method<ProjectFields & { title: string; slug?: string; charterMd?: string }, Project>;
  "projects.update": Method<ProjectFields & { id: string; bumpGoalRevision?: boolean }, Project | null>;
  "projects.inspectRepo": Method<{ localPath?: string; actor?: "human" }, ProjectRepoInspection>;
  "projects.detail": Method<{ id: string }, ProjectDetail | null>;
  "chat.threads.list": Method<ScopeFilter, ChatThread[]>;
  "chat.threads.create": Method<ScopeFilter & { title?: string }, ChatThread>;
  "chat.messages.list": Method<{ threadId: string; limit?: number }, { messages: ConciergeMessageItem[] }>;
  "chat.send": Method<{ threadId: string; text?: string; attachmentIds?: string[]; mode?: "queue" | "steer"; wait?: boolean }, ChatReceipt>;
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
