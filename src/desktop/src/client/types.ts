// 桌面端客户端使用的共享契约类型（与 src/contract.ts / src/daemon/protocol.ts 保持精确同构，不含任何 Node/Bun 依赖）。

export type TaskStatus =
  | "candidate"
  | "ready"
  | "running"
  | "review"
  | "waiting"
  | "done"
  | "blocked"
  | "failed"
  | "dropped";

export const STATUSES: readonly TaskStatus[] = [
  "candidate",
  "ready",
  "running",
  "review",
  "waiting",
  "done",
  "blocked",
  "failed",
  "dropped",
];

export const STATUS_LABEL: Record<string, string> = {
  candidate: "候选",
  ready: "待做",
  running: "进行中",
  review: "待验收",
  waiting: "等回答",
  done: "已完成",
  blocked: "受阻",
  failed: "失败",
  dropped: "已取消",
};

export interface TaskView {
  id: string;
  title: string;
  status: string;
  priority?: string;
  planned?: string;
  role?: string;
  source?: string;
  sourceId?: string;
  url?: string;
  updated?: string;
  created?: string;
  blockedBy?: string[];
  allowWorkerDone?: boolean;
}

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

export interface Decision {
  id: string;
  kind: "triage" | "question" | "feedback" | "other";
  question: string;
  options?: string[];
  multi?: boolean;
  taskId?: string;
  level: "info" | "ask" | "urgent";
  createdAt: string;
  timeoutAt?: string;
  timeoutAtMs?: number;
  status: "pending" | "answered" | "cancelled" | "expired";
  answer?: unknown;
  triageRevisions?: Record<string, string>;
  answeredAt?: string;
}

export interface Assignment {
  id: string;
  taskId: string;
  role: string;
  status: "queued" | "running" | "done" | "failed" | "aborted";
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  reason?: string;
  failureReason?: "timeout" | "stall" | "aborted" | "error" | "interrupted";
  lastText?: string;
  usage?: TokenUsage;
}

export interface ScheduleDef {
  id: string;
  label?: string;
  at?: string;
  cron?: string;
  every?: string;
  window?: string;
  catchUp?: string;
  idle?: { windows: string[] };
  intake?: boolean;
  reconcile?: boolean;
  wake?: string;
}

export interface ScheduleDelivery {
  id: string;
  scheduleId: string;
  scheduledAtMs: number;
  scheduledAt: string;
  late: boolean;
  status: "planned" | "delivered" | "missed" | "cancelled";
  deliveredAt?: string;
  note?: string;
}

export interface ScheduleInfo {
  def: ScheduleDef;
  kind?: "at" | "cron" | "every" | "idle";
  lastRun?: string;
  nextRun?: string;
  missedAt?: string;
  cancelledAt?: string;
  disabled: boolean;
  deliveries?: ScheduleDelivery[];
}

export interface ScheduleDraftInput {
  id?: string;
  label?: string;
  kind: "at" | "every" | "cron";
  afterMinutes?: number;
  at?: string;
  every?: string;
  cron?: string;
  window?: string;
  catchUp?: string;
  intake?: boolean;
  wake?: string;
}

export interface ScheduleSaveInput {
  id: string;
  label?: string;
  kind: "at" | "every" | "cron";
  at?: string;
  every?: string;
  cron?: string;
  window?: string;
  catchUp?: string;
  intake?: boolean;
  wake?: string;
}

export interface SchedulePreviewSlot {
  at: string;
  weekday: string;
  timezone: string;
  display: string;
}

export interface ScheduleDstCandidate {
  at: string;
  offsetLabel: string;
  display: string;
}

export interface SchedulePreview {
  valid: boolean;
  error?: string;
  kind: "at" | "every" | "cron";
  timezone: string;
  resolvedAt?: string;
  occurrences: SchedulePreviewSlot[];
  dstWarning?: string;
  dstCandidates?: ScheduleDstCandidate[];
}

export interface ConnectorView {
  id: string;
  run: string;
  authorized: boolean;
  health?: { fails: number; lastOk?: string; lastError?: string; skipped?: string };
}

export interface SystemInfo {
  bun: string;
  pi: string;
  model?: string;
  routerBusy: boolean;
  maxWorkers: number;
  roles: { name: string; description?: string }[];
  scheduleError?: string;
  connectorError?: string;
}

export interface StateSnapshot {
  setup: boolean;
  vault?: string;
  timezone: string;
  now: string;
  today: string;
  tasks: TaskView[];
  decisions: Decision[];
  assignments: Assignment[];
  schedules: ScheduleInfo[];
  connectors: ConnectorView[];
  system: SystemInfo;
}

export interface TaskDetail {
  path: string;
  meta: Record<string, unknown>;
  body: string;
  assignments: Assignment[];
  artifacts: string[];
  running: boolean;
}

export interface TranscriptItem {
  role: "user" | "assistant" | "toolResult";
  text: string;
  at?: string;
  durationMs?: number;
  outcome?: "stop" | "error" | "aborted";
  usage?: Omit<TokenUsage, "cost">;
  thinking?: string;
  calls?: { id: string; name: string; args: string }[];
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
}

export interface SlashCommandView {
  name: string;
  description?: string;
  argumentHint?: string;
  source: "prompt" | "skill";
}

export interface ContextUsageView {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface RouterInfo {
  busy: boolean;
  model?: string;
  commands?: SlashCommandView[];
  contextUsage?: ContextUsageView;
  transcript: TranscriptItem[];
}

export interface ModelsInfo {
  current?: string;
  models: { ref: string; label: string; provider: string; reasoning: boolean }[];
}

export interface CreateTaskBody {
  title: string;
  instructions?: string;
  priority?: string;
  body?: string;
  dispatch?: boolean;
  allowWorkerDone?: boolean;
}

export interface DispatchTaskInput {
  instructions?: string;
  role?: string;
  fresh?: boolean;
}

export type ArtifactPreview =
  | { kind: "text"; path: string; size: number; text: string }
  | { kind: "unsupported"; path: string; size: number; reason: string };

export interface ArtifactExportResult {
  path: string;
  size: number;
  bytesBase64: string;
}

export interface DaemonStatusInfo {
  instanceId: string;
  setup: boolean;
  vault?: string;
  vaultId?: string;
  pid: number;
  startedAt: string;
  socketPath: string;
}

export interface NotificationPayload {
  level: "info" | "ask" | "urgent";
  title: string;
  text: string;
  taskId?: string;
  decisionId?: string;
}

export interface ProtocolError {
  code: string;
  message: string;
  details?: unknown;
}

export type ServerFrame =
  | {
      type: "hello_ok";
      id: string;
      protocolVersion: number;
      instanceId: string;
      vault?: string;
      vaultId?: string;
      setup: boolean;
      serverVersion: string;
      watermark: number;
    }
  | {
      type: "subscribed";
      id: string;
      instanceId: string;
      watermark: number;
      snapshot?: StateSnapshot;
      status?: DaemonStatusInfo;
    }
  | {
      type: "res";
      id: string;
      ok: true;
      result: unknown;
      watermark: number;
    }
  | {
      type: "res";
      id: string;
      ok: false;
      error: ProtocolError;
      watermark: number;
    }
  | {
      type: "event";
      instanceId: string;
      seq: number;
      event: string;
      data: unknown;
      t: string;
    }
  | {
      type: "pong";
      id: string;
      now: string;
    };
