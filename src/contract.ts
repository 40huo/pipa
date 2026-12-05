// 客户端（桌面 App / TUI 扩展 / Web）与内核共用的独立接口契约。
// 客户端只经该契约与传输层交互，不直接引入 Kernel / Store / Vault 内部实现。
// 纯数据定义：不依赖 Bun、Node 或 pi，供各客户端直接复用。

/**
 * Worker 失败的结构化原因。代码只记事实，含义与该重派还是问人写在 runbook。
 * timeout：超过角色时限；stall：长时间无活动；aborted：人手动停止；
 * error：会话出错；interrupted：内核重启时打断。
 */
export type FailureReason = "timeout" | "stall" | "aborted" | "error" | "interrupted";

/** 模型向人提的问题。 */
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
  /** 超时时刻（epoch 毫秒），避免按本地墙钟字符串跨时区反推；旧账本缺省时按 timeoutAt 回退。 */
  timeoutAtMs?: number;
  /** expired：等到超时，不再可答。 */
  status: "pending" | "answered" | "cancelled" | "expired";
  answer?: unknown;
  /** 筛选展示时各任务的修订；防止旧选项覆盖后来的人工作业。 */
  triageRevisions?: Record<string, string>;
  answeredAt?: string;
}

/**
 * 一次会话运行消耗的 token 与费用：把模型每次调用上报的用量累加起来。
 * 记的是事实；贵不贵、值不值由人或模型判断。
 */
export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** 模型目录估的费用（美元）；模型没有定价时是 0。 */
  cost: number;
}

/** 任务与一次 Worker 尝试的绑定。 */
export interface Assignment {
  id: string;
  taskId: string;
  role: string;
  status: "queued" | "running" | "done" | "failed" | "aborted";
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  /** 启动前、进入 running 后的预期任务修订。 */
  queuedRevision?: string;
  taskRevision?: string;
  terminalProjected?: boolean;
  terminalRevision?: string;
  permissionProfile?: "trusted" | "restricted";
  reason?: string;
  /** 失败的结构化原因；done 时没有。 */
  failureReason?: FailureReason;
  lastText?: string;
  sessionFile?: string;
  /** 这一次尝试的用量；内核被打断而没走到收尾的尝试没有。 */
  usage?: TokenUsage;
}

export interface ConnectorHealth {
  fails: number;
  lastOk?: string;
  lastError?: string;
  backoffUntil?: string;
  lastCreated?: number;
  skipped?: string;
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

/** 90-Meta/schedules.yaml 里的一条。 */
export interface ScheduleDef {
  id: string;
  /** 可选展示名称，便于桌面端列表阅读。 */
  label?: string;
  /** 一次性本地墙钟时刻，如 "2026-12-06T03:00:00"（按配置时区）。与 cron/every/idle 互斥。 */
  at?: string;
  /** 五段 cron，按配置的时区（亦兼容 Croner ISO 时刻字符串）。 */
  cron?: string;
  /** 固定间隔，如 "10m"。与 cron 二选一。 */
  every?: string;
  /** 只在这个本地时间窗口内触发，如 "07:00-22:00"。 */
  window?: string;
  /** 补跑宽限，默认 2h；为 0 表示错过就跳过。 */
  catchUp?: string;
  /** 闲时任务：只在这些窗口内、且系统空闲时触发。 */
  idle?: { windows: string[] };
  /** 触发后先执行采集。 */
  intake?: boolean;
  /** 对账：触发时只数积压（ready 且没在跑的任务），有积压才叫 Router。 */
  reconcile?: boolean;
  /** 触发后给 Router 的唤醒消息；省略则只做事（例如只采集）。 */
  wake?: string;
}

export type ScheduleKind = "at" | "cron" | "every" | "idle";

export interface ScheduleInfo {
  def: ScheduleDef;
  kind?: ScheduleKind;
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
  /** 一次性：相对当前提交时刻的分钟数（会在预览/保存时固化为绝对墙钟）。 */
  afterMinutes?: number;
  /** 一次性：本地墙钟 "YYYY-MM-DDTHH:mm" 或 "YYYY-MM-DDTHH:mm:ss"。 */
  at?: string;
  /** 固定间隔："10m" / "2h" 等。 */
  every?: string;
  /** 周期 cron："0 9 * * 1-5" 等。 */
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
  /** 对「30 分钟后」固化后的绝对本地墙钟（用于保存为 def.at）。 */
  resolvedAt?: string;
  occurrences: SchedulePreviewSlot[];
  dstWarning?: string;
  dstCandidates?: ScheduleDstCandidate[];
}

export type ArtifactPreview =
  | { kind: "text"; path: string; size: number; text: string }
  | { kind: "unsupported"; path: string; size: number; reason: string };

export interface ArtifactExportResult {
  path: string;
  size: number;
  bytesBase64: string;
}

/**
 * 谁做的。kernel 是内核自己的事实性改动（置 running、记失败、补送……）；router / worker 是模型经工具做的；
 * human 是人在页面上的操作，以及内核之外对任务笔记的修改（通常是人在 Obsidian 里改）。
 */
export type Actor = "human" | "router" | "worker" | "kernel";

/** 审计日志里的一行：谁、何时、做了什么、对哪个任务。只记事实，不记内容。 */
export interface AuditEvent {
  /** 本地墙钟，无时区后缀。 */
  t: string;
  actor: Actor;
  action: string;
  taskId?: string;
  [field: string]: unknown;
}

export interface NotifyChannelView {
  enabled: boolean;
  webhookConfigured: boolean;
  webhookHost?: string;
  levels: ("info" | "ask" | "urgent")[];
}

export type NotifyLevel = NotifyChannelView["levels"][number];
export interface NotifySettings extends NotifyChannelView { revision: string }
export interface NotifySaveInput {
  revision: string;
  enabled: boolean;
  levels: NotifyLevel[];
  /** 缺省保留、null 清除、字符串替换；响应永不返回完整 URL。 */
  webhookUrl?: string | null;
}
export interface TaskArchivePreview { ids: string[]; revision: string }
export interface TaskArchiveResult { archived: string[]; count: number }

export type MetaTarget = "runbook" | "memory";

export interface ProposalView {
  name: string;
  title: string;
  updatedAt: string;
  target?: MetaTarget;
  content: string;
}

/** MCP server 的连接定义，字段与 pi 的 mcp.json 同形。 */
export interface McpDef {
  name: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  exposure?: "direct" | "codemode" | "deferred";
  description?: string;
  enabled?: boolean;
  timeout?: number;
}

export interface AvailableSkill {
  name: string;
  description?: string;
  source: "vault" | "home" | "meta";
}

export interface RoleDetail {
  name: string;
  description: string;
  extends?: string;
  model?: string;
  thinking?: string;
  maxMinutes?: number;
  prompt: "append" | "replace";
  /** 是否允许该角色的 Worker 直接将任务置为 done（跳过 Router 验收）；默认 false。 */
  allowDone?: boolean;
  tools?: string[];
  skills: string[];
  mcp: McpDef[];
  body: string;
  builtin: boolean;
  trusted?: boolean;
  effective: {
    tools: string[];
    skills: string[];
    mcp: string[];
    model?: string;
    maxMinutes: number;
    allowDone: boolean;
  };
  error?: string;
}

export interface RoleSaveInput {
  name: string;
  description?: string;
  extends?: string;
  model?: string;
  thinking?: string;
  maxMinutes?: number;
  prompt?: "append" | "replace";
  allowDone?: boolean;
  tools?: string[];
  skills?: string[];
  mcp?: McpDef[];
  body?: string;
}

export interface TranscriptItem {
  role: "user" | "assistant" | "toolResult";
  text: string;
  /** 转录的本地墙钟时间，旧记录可能没有。 */
  at?: string;
  /** 单次模型响应的实测时间与用量，供对话页合计。 */
  durationMs?: number;
  outcome?: "stop" | "error" | "aborted";
  usage?: Omit<TokenUsage, "cost">;
  /** 模型的思考文本（被安全策略脱敏的思考不外传），仅 assistant 行有。 */
  thinking?: string;
  calls?: { id: string; name: string; args: string }[];
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
}

/** 上下文占用的只读投影：pi SDK 的 ContextUsage 原样转出，null 表示模型还没给出可用估算。 */
export interface ContextUsageView {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface SlashCommandView {
  name: string;
  description?: string;
  argumentHint?: string;
  source: "prompt" | "skill";
}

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

export interface ManagedRole {
  name: string;
  description: string;
  body: string;
  builtin: boolean;
  trusted: boolean;
  extends?: string;
  effective: RoleDetail["effective"];
  error?: string;
  revision: string;
}
export type ConnectorDefinition = Omit<ConnectorView, "authorized" | "health">;
export interface ManagementInfo {
  roles: ManagedRole[];
  connectors: ConnectorView[];
  connectorRevision: string;
  connectorError?: string;
}
export type ManagementChange =
  | { kind: "role.create"; name: string; description: string; body: string }
  | { kind: "role.edit"; name: string; revision: string; description: string; body: string }
  | { kind: "role.delete"; name: string; revision: string }
  | { kind: "connector.save"; revision: string; definition: ConnectorDefinition }
  | { kind: "connector.delete" | "connector.revoke"; revision: string; id: string };

export interface ProposalsInfo {
  proposals: ProposalView[];
  runbook: string;
  memory: string;
}

/** 编辑时记住读取的版本，不把旧草稿写到后来修改的文件上。 */
export interface ReviewInfo extends ProposalsInfo {
  revisions: Record<MetaTarget, string>;
  proposalRevisions: Record<string, string>;
}
export interface MetaSaveInput {
  target: MetaTarget;
  content: string;
  revision: string;
}
export type ProposalResolveInput = { name: string; revision: string } & (
  { action: "dismiss" } | { action: "apply"; document: MetaSaveInput }
);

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
