// 客户端（桌面 App / TUI 扩展 / Web）与内核共用的独立接口契约。
// 客户端只经该契约与传输层交互，不直接引入 Kernel / Store / Vault 内部实现。
import type { ArtifactExportResult, ArtifactPreview } from "./artifacts.ts";
import type { AuditEvent } from "./audit.ts";
import type { ContextUsageView, SlashCommandView } from "./host.ts";
import type { TranscriptItem } from "./kernel.ts";
import type { NotifyChannelView } from "./notify.ts";
import type { MetaTarget, ProposalView } from "./proposals.ts";
import type { AvailableSkill, McpDef, RoleDetail, RoleSaveInput } from "./roles.ts";
import type {
  ScheduleDef,
  ScheduleDraftInput,
  ScheduleDstCandidate,
  ScheduleInfo,
  ScheduleKind,
  SchedulePreview,
  SchedulePreviewSlot,
} from "./scheduler.ts";
import type { Assignment, ConnectorHealth, Decision, ScheduleDelivery } from "./state.ts";

export type {
  ArtifactExportResult,
  ArtifactPreview,
  Assignment,
  AuditEvent,
  AvailableSkill,
  ConnectorHealth,
  ContextUsageView,
  Decision,
  McpDef,
  MetaTarget,
  NotifyChannelView,
  ProposalView,
  RoleDetail,
  RoleSaveInput,
  ScheduleDef,
  ScheduleDelivery,
  ScheduleDraftInput,
  ScheduleDstCandidate,
  ScheduleInfo,
  ScheduleKind,
  SchedulePreview,
  SchedulePreviewSlot,
  SlashCommandView,
  TranscriptItem,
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
  /** 在等哪些任务先完成（frontmatter 的 blocked_by）；都在 done / dropped 时内核会清掉。 */
  blockedBy?: string[];
  /** 是否经人显式授权允许 Worker 直接将此任务置为 done。 */
  allowWorkerDone?: boolean;
}

export interface ConnectorView {
  id: string;
  run: string;
  items?: string;
  map: { id: string; title: string; url?: string; time?: string };
  /** 前置条件（如 "dws"）。 */
  if?: string;
  timeoutSeconds?: number;
  /** 本机 .pipa/local.json 是否已授权当前命令原文。 */
  authorized: boolean;
  health?: ConnectorHealth;
}

export interface ProposalsInfo {
  proposals: ProposalView[];
  runbook: string;
  memory: string;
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

/** 后台服务实例状态（Unix socket 握手与 system.status 返回）。 */
export interface DaemonStatusInfo {
  instanceId: string;
  setup: boolean;
  vault?: string;
  vaultId?: string;
  pid: number;
  startedAt: string;
  socketPath: string;
  terminalSession?: string;
}

/** GET /api/state 或 state.snapshot */
export interface StateSnapshot {
  /** 为 true 表示还没有指定 vault，页面应显示首次设置。 */
  setup: boolean;
  vault?: string;
  timezone: string;
  /** 本地日期 YYYY-MM-DD。 */
  now: string;
  /** 今天的日期，用来筛“今日”。 */
  today: string;
  tasks: TaskView[];
  /** 未回答的排在前面。 */
  decisions: Decision[];
  assignments: Assignment[];
  schedules: ScheduleInfo[];
  connectors: ConnectorView[];
  system: SystemInfo;
}

/** GET /api/tasks/:id 或 tasks.get */
export interface TaskDetail {
  path: string;
  meta: Record<string, unknown>;
  body: string;
  assignments: Assignment[];
  /** 产物目录下的文件，相对路径。 */
  artifacts: string[];
  running: boolean;
}

/** GET /api/router 或 router.info */
export interface RouterInfo {
  busy: boolean;
  /** 当前生效的模型，形如 "provider/model"。 */
  model?: string;
  /** 输入框 `/` 浮层的命令清单；由 pi SDK 会话自动发现，前端不硬编码。 */
  commands?: SlashCommandView[];
  /** Router 会话当前的上下文占用；没有可用读数时缺省。 */
  contextUsage?: ContextUsageView;
  transcript: TranscriptItem[];
}

/** GET /api/models 或 router.models；POST /api/router/model 的 body 是 { ref }。 */
export interface ModelsInfo {
  current?: string;
  models: { ref: string; label: string; provider: string; reasoning: boolean }[];
}

/** GET /api/roles */
export interface RolesInfo {
  roles: RoleDetail[];
  skills: AvailableSkill[];
  tools: string[];
}

/** POST /api/tasks 或 tasks.create */
export interface CreateTaskBody {
  title: string;
  instructions?: string;
  priority?: string;
  body?: string;
  /** 为 true 时建完立刻派给 Worker（用 generalist 角色）。 */
  dispatch?: boolean;
  /** 为 true 时显式授权 Worker 直接将此任务标记为 done（跳过验收）。 */
  allowWorkerDone?: boolean;
}

export interface DispatchTaskInput {
  instructions?: string;
  role?: string;
  fresh?: boolean;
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

/** SSE / NDJSON 上的事件：{ seq, type, data, t }。 */
export interface BusEvent<T = unknown> {
  seq: number;
  type: string;
  data: T;
  t: string;
}

export interface Notification {
  level: "info" | "ask" | "urgent";
  title: string;
  text: string;
  taskId?: string;
  decisionId?: string;
}

export interface ScheduleRun {
  id: string;
  late: boolean;
  at: string;
  manual?: boolean;
}

/** 客户端需要处理的实时事件类型。 */
export interface ClientEvents {
  /** 单个任务的属性变了。 */
  task: { id: string; meta: Record<string, unknown> };
  /** 任务目录有变化（文件被改），重新拉状态。 */
  tasks: undefined;
  decision: Decision;
  assignment: Assignment;
  notification: Notification;
  /** Router 忙闲变化；queued 表示这条消息排进了队列。 */
  router: { busy: boolean; queued?: boolean };
  /** Router 单个 assistant 步骤起止边界，供前端按真实步骤分层渲染。 */
  router_step: { phase: "start" | "end"; durationMs?: number };
  /** Router 回复的文本增量。 */
  router_delta: { delta: string };
  /** Router 思考文本的增量。 */
  router_thinking: { delta: string };
  router_tool: { id: string; name: string; args?: unknown; end?: boolean; isError?: boolean; durationMs?: number; output?: string };
  router_error: { message: string };
  /** Worker 单个 assistant 步骤起止边界。 */
  worker_step: { taskId: string; assignmentId: string; phase: "start" | "end"; durationMs?: number };
  /** 某个任务的 Worker 回复的文本增量。 */
  worker_delta: { taskId: string; assignmentId: string; delta: string };
  /** Worker 思考文本的增量。 */
  worker_thinking: { taskId: string; assignmentId: string; delta: string };
  worker_tool: { taskId: string; assignmentId?: string; id?: string; name: string; args?: unknown; end?: boolean; isError?: boolean; durationMs?: number; output?: string };
  schedules: undefined;
  schedule_run: ScheduleRun;
  schedule_missed: { id: string; at: string };
  roles: undefined;
  state: undefined;
}

export type ApiError = { error: string };

export const STATUSES = ["candidate", "ready", "running", "review", "waiting", "done", "blocked", "failed", "dropped"] as const;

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
