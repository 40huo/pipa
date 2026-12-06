import type {
  AuditEvent, ReviewInfo, MetaSaveInput, ProposalResolveInput, ManagementInfo, ManagementChange,
  NotifySaveInput, NotifySettings, TaskArchivePreview, TaskArchiveResult,
  ArtifactExportResult,
  ArtifactPreview,
  CreateTaskBody,
  DaemonStatusInfo,
  Decision,
  DispatchTaskInput,
  ModelsInfo,
  ProtocolError,
  RouterInfo,
  ScheduleDraftInput,
  ScheduleInfo,
  SchedulePreview,
  ScheduleSaveInput,
  ServerFrame,
  StateSnapshot,
  TaskDetail,
  TranscriptItem,
} from "./types";

export type ConnStatus = "disconnected" | "connecting" | "connected" | "reconnecting" | "error";

export type EventFrame = Extract<ServerFrame, { type: "event" }>;

export class RpcClientError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(err: ProtocolError) {
    super(err.message);
    this.name = "RpcClientError";
    this.code = err.code;
    this.details = err.details;
  }
}

// 只有本地传输错误才表示回执丢失；同名服务端错误不应误走恢复。
export class UnacknowledgedRpcError extends RpcClientError {}

export class WriteOutcomeUnknown extends Error {
  readonly requestId: string;

  constructor(requestId: string) {
    super(`未能确认后台是否已接收。请先查看原 Vault 中的结果，不要直接重复提交。请求编号：${requestId}`);
    this.name = "WriteOutcomeUnknown";
    this.requestId = requestId;
  }
}

export type TrackedWrite = "router.message" | "tasks.create" | "schedules.runNow" | "review.save" | "review.resolve" | "management.change" | "tasks.archive" | "notify.save" | "notify.test";
export type RequestReceipt = { requestId: string; method: string } & (
  { ok: true; result: unknown } | { ok: false; error: ProtocolError }
);

export interface PipaTransport {
  readonly kind: "real" | "fake";
  connect(opts?: { autoLaunchDaemon?: boolean; vaultHint?: string }): Promise<void>;
  disconnect(): void;
  onEvent(listener: (frame: EventFrame) => void): () => void;
  onConnectionChange(listener: (status: ConnStatus, error?: string) => void): () => void;
  onResync(listener: (snapshot: StateSnapshot, status: DaemonStatusInfo) => void): () => void;

  systemStatus(): Promise<DaemonStatusInfo>;
  vaultSelect(vault: string): Promise<DaemonStatusInfo>;
  shutdownDaemon(): Promise<void>;
  snapshot(): Promise<StateSnapshot>;
  archivePreview(vaultId: string): Promise<TaskArchivePreview>;
  archiveTasks(vaultId: string, revision: string): Promise<TaskArchiveResult>;
  notifyGet(vaultId: string): Promise<NotifySettings>;
  notifySave(vaultId: string, input: NotifySaveInput): Promise<NotifySettings>;
  notifyTest(vaultId: string, revision: string): Promise<void>;
  managementGet(vaultId: string): Promise<ManagementInfo>;
  managementChange(vaultId: string, input: ManagementChange): Promise<void>;
  reviewGet(vaultId: string): Promise<ReviewInfo>;
  reviewSave(vaultId: string, input: MetaSaveInput): Promise<void>;
  reviewResolve(vaultId: string, input: ProposalResolveInput): Promise<void>;
  auditTail(vaultId: string, limit: number): Promise<AuditEvent[]>;

  decisionsGet(id: string): Promise<Decision>;
  decisionsAnswer(id: string, answer: unknown, requestId?: string): Promise<Decision>;

  tasksGet(id: string): Promise<TaskDetail>;
  tasksTranscript(id: string): Promise<TranscriptItem[]>;
  tasksArtifactPreview(id: string, path: string): Promise<ArtifactPreview>;
  tasksArtifactExport(id: string, path: string): Promise<ArtifactExportResult>;
  tasksCreate(input: CreateTaskBody, requestId?: string): Promise<{ id: string }>;
  tasksSetStatus(id: string, status: string, requestId?: string): Promise<void>;
  tasksSetOptions(id: string, allowWorkerDone: boolean, requestId?: string): Promise<void>;
  tasksDispatch(id: string, input?: DispatchTaskInput, requestId?: string): Promise<{ status: string; assignmentId: string }>;
  tasksAbort(id: string, requestId?: string): Promise<void>;
  tasksMessage(id: string, text: string, requestId?: string): Promise<void>;

  routerInfo(): Promise<RouterInfo>;
  routerMessage(text: string, mode?: "steer" | "auto", requestId?: string): Promise<void>;
  routerAbort(): Promise<void>;
  routerRotate(): Promise<void>;
  routerModels(): Promise<ModelsInfo>;
  routerSetModel(ref: string): Promise<void>;

  schedulesList(): Promise<ScheduleInfo[]>;
  schedulesPreview(input: ScheduleDraftInput): Promise<SchedulePreview>;
  schedulesUpsert(input: ScheduleSaveInput, requestId?: string): Promise<ScheduleInfo[]>;
  schedulesRemove(id: string, requestId?: string): Promise<ScheduleInfo[]>;
  schedulesToggle(id: string, disabled: boolean, requestId?: string): Promise<void>;
  schedulesRunNow(id: string, requestId?: string): Promise<void>;
}

export function newRequestId(prefix = "req"): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
