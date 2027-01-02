// @pipa/protocol — 零运行时依赖，前后端与单机 Bun 内核共享的唯一数据契约（PiPa v3）

/** PiPa 当前统一版本（与根 package.json、/health、/healthz、settings.info 与前端展示对齐） */
export const PIPA_VERSION = "3.6.0";
/** PiPa 对外展示短版本（如 v3.6） */
export const PIPA_DISPLAY_VERSION = `v${PIPA_VERSION.split(".").slice(0, 2).join(".")}`;

export type IsoTimestamp = string;
export type ActorKind = "human" | "agent" | "system";

// ============================================================
// 1. 用户级统一文档库（Docs / 黑板，纯 Markdown + 不可变版本 + 划词评论）
// ============================================================

export type DocKind =
  | "global"
  | "charter"
  | "project_doc"
  | "task_detail"
  | "report"
  | "template"
  | "scratch";

export type MemoryLayer = "profile" | "semantic" | "episodic";

export interface BbFrontmatter {
  name?: string;
  description?: string;
  layer?: MemoryLayer;
  sourceRefs?: string[];
  updatedAt?: string;
}

export interface WorkingStateData {
  /** 用户历史纠正（中途纠偏、Steer 与审阅反馈） */
  userCorrections: string[];
  /** 长期约束与不可违背边界 */
  longTermConstraints: string[];
  /** 待答问题与待拍板事项 */
  openQuestions: string[];
  /** 已知缺口与待核实项 */
  knownGaps: string[];
  sourceRefs?: string[];
  updatedAt?: string;
}

export interface ConversationSearchHit {
  source: "concierge" | "origin";
  id: string;
  threadId: string | null;
  projectId: string | null;
  role: "user" | "assistant" | "system" | "external";
  channel?: OriginChannel | null;
  actorKind?: OriginActorKind | null;
  originMessageId?: string | null;
  turnId?: string | null;
  createdAt: number;
  excerpt: string;
  body: string;
  truncated: boolean;
}

export interface BbEntry {
  uri: string;
  title: string;
  body: string;
  tags: string[];
  rev: number;
  bbSeq: number;
  contentHash: string;
  projectId: string | null;
  docKind: DocKind;
  updatedBy: string;
  updatedAt: number;
  /** v3.3 短版本令牌（格式 v<rev>-<sha256前8位>） */
  versionToken?: string;
  /** v3.3 渐进式记忆元信息 */
  frontmatter?: BbFrontmatter | null;
  /** v3.8 三层记忆归属（profile / semantic / episodic，兼容扁平记忆为 null） */
  memoryLayer?: MemoryLayer | null;
}

export interface BbEntrySummary {
  uri: string;
  title: string;
  tags: string[];
  rev: number;
  bbSeq: number;
  contentHash: string;
  projectId: string | null;
  docKind: DocKind;
  updatedBy: string;
  updatedAt: number;
  /** v3.3 短版本令牌（格式 v<rev>-<sha256前8位>） */
  versionToken?: string;
  /** v3.3 渐进式记忆元信息 */
  frontmatter?: BbFrontmatter | null;
  /** v3.8 三层记忆归属（profile / semantic / episodic） */
  memoryLayer?: MemoryLayer | null;
  byteSize?: number;
  preview?: string;
}

export interface BbRevision {
  uri: string;
  rev: number;
  body: string;
  contentHash: string;
  message: string;
  updatedBy: string;
  createdAt: number;
}

export interface BbSearchHit {
  uri: string;
  title: string;
  rev: number;
  tags: string[];
  snippet: string;
  score: number;
  matchSource?: "fts" | "like" | "hybrid";
}

export interface BbWriteInput {
  uri: string;
  body: string;
  title?: string;
  tags?: string[];
  /** 旧版整数乐观锁版本号（Phase 2 暂兼容，Web 编辑器继续沿用） */
  expectedRev?: number;
  /** v3.3 短版本令牌乐观锁（格式 v<rev>-<sha256前8位>；新建传 "new"） */
  ifVersion?: string;
  projectId?: string | null;
  docKind?: DocKind;
  message?: string;
  updatedBy: string;
  /** 因果链防环：记录本次写入前已经触发过的 target 列表 */
  causalChain?: string[];
}

export type BbWriteResult =
  | { ok: true; entry: BbEntry; backlinks: string[]; warnings?: string[] }
  | {
      ok: false;
      conflict: true;
      uri: string;
      latestRev: number;
      latestBody: string;
      updatedBy: string;
      expectedVersion?: string;
      currentVersion?: string;
      updatedAt?: number;
    };

export type DocCommentStatus = "open" | "resolved";

export interface DocComment {
  id: string;
  uri: string;
  docRev: number;
  anchorQuote: string;
  anchorContext: string;
  body: string;
  author: string;
  status: DocCommentStatus;
  parentId: string | null;
  resolvedBy: string | null;
  resolvedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface DocCommentCreateInput {
  uri: string;
  docRev?: number;
  anchorQuote: string;
  anchorContext?: string;
  body: string;
  author: string;
  parentId?: string | null;
}

export interface DocDiffLine {
  kind: "same" | "added" | "removed";
  text: string;
}

// ============================================================
// 2. 项目、任务与 L1 强制不可变执行留档（Global -> Project -> Task -> TaskRun）
// ============================================================

export type ProjectStatus = "active" | "paused" | "archived";
export type ProjectPermissionMode = "standard" | "read_only" | "strict";

import type { RoleCapabilities } from "./agents.ts";

export interface EffectiveRolePermission extends RoleCapabilities {
  roleId: string;
  slug: string;
  name: string;
  allowedTools: string[];
  requiresManualDispatch: boolean;
  requiresShellApproval: boolean;
  summary: string;
  reasons: string[];
}

export interface ProjectPermissionSummary {
  permissionMode: ProjectPermissionMode;
  repoConfigured: boolean;
  lead: EffectiveRolePermission | null;
  workers: EffectiveRolePermission[];
}

export type * from "./chat.ts";
export type * from "./jobs.ts";
export type * from "./workflows.ts";
import type { TaskBlocker, TaskPriority, WorkflowFrame } from "./workflows.ts";
import type {
  TraceStep,
  ExecutionChunk,
  ChatAttachmentSummary,
  ChatCompactionSummary,
  ThreadContextUsage,
} from "./chat.ts";
import type { CheckEvidence, CommitDelivery } from "./jobs.ts";

export interface ProjectRepoConfig {
  /** 代码仓库标识（如 github.com/org/repo 或本地仓库名） */
  repoRef: string;
  /** 仓库本地路径或已登记的目录别名 */
  localPath?: string | null;
  /** 默认基线分支（如 main / feature/v3） */
  defaultBranch?: string | null;
  /** 可选固定的默认基线提交 SHA */
  defaultBaseSha?: string | null;
  /** 受信 Runner 列表（"server" 或 nodeId）；留空表示不限制 */
  trustedRunners?: string[];
  /** 独立 git worktree 存放根目录（留空由控制面托管） */
  worktreeRoot?: string | null;
}

/** 写入时允许只给目录，持久化后的项目始终有仓库标识。 */
export type ProjectRepoConfigInput = Omit<ProjectRepoConfig, "repoRef"> & { repoRef?: string | null };

export interface ProjectRepoInspection {
  resolvedPath: string | null;
  exists: boolean;
  isGitRepo: boolean;
  suggestedRepoRef: string | null;
  currentBranch: string | null;
  headSha: string | null;
  availableWorkdirs: string[];
  availableRunners: string[];
  error?: string;
}

export interface TaskDisconnectSnapshot {
  nodeId: string;
  runId: string;
  repoRef: string | null;
  worktreePath: string | null;
  branch: string | null;
  baseSha: string | null;
  dirtyFiles: string[];
  dirty: boolean;
  headSha?: string | null;
  reason: string;
  capturedAt: number;
  reconciled: boolean;
  reconciledAt?: number | null;
  reconciledBy?: string | null;
  reconcileNote?: string | null;
}

export interface WriteLease {
  id: string;
  resourceKey: string;
  taskId: string;
  ownerRunId: string;
  nodeId: string;
  worktreePath: string | null;
  branch: string | null;
  status: "active" | "released";
  acquiredAt: number;
  updatedAt: number;
  releasedAt: number | null;
}

export interface Project {
  permissionMode: ProjectPermissionMode;
  leadRoleId: string | null;
  description: string;
  instructionsMd: string;
  repoConfig?: ProjectRepoConfig | null;
  id: string;
  slug: string;
  title: string;
  status: ProjectStatus;
  charterUri: string;
  pulseText: string;
  goalRevision: number;
  updatedAt: number;
}

export type * from "./agents.ts";

export type TaskStatus = "todo" | "doing" | "waiting" | "in_review" | "done" | "cancelled";

export type TaskStatusInput = TaskStatus | "open" | "running";

/** v3.3 任务等待/受阻细分原因（保持 TaskStatus 枚举不变，避免破坏既有回归） */
export type TaskWaitReason =
  | "needs_human"
  | "watch_url"
  | "action_gate"
  | "runner_offline"
  | "failed";

export type OriginChannel =
  | "web"
  | "feishu"
  | "dingtalk"
  | "telegram"
  | "email"
  | "webhook";

export type OriginActorKind = "human" | "external";

export interface OriginAttachmentRef {
  kind: "bb" | "blob";
  ref: string;
  name?: string;
  mime?: string;
  size?: number;
}

/** v3.3 原始用户/外部意图只读溯源引用（供 TaskDetail 抽屉展示与 Worker 回溯） */
export interface OriginIntentRef {
  messageId: string;
  channel: OriginChannel;
  actorKind: OriginActorKind;
  excerpt: string;
  truncated?: boolean;
  createdAt: number;
  attachmentRefs?: OriginAttachmentRef[];
}

export type UrlWatchStatus = "active" | "triggered" | "expired" | "cancelled" | "failed";

/** 外部事件订阅摘要，展示完整目标 URL，不包含请求头或凭证配置。 */
export interface UrlWatchSummary {
  id: string;
  taskId: string;
  displayTarget: string;
  conditionSummary: string;
  status: UrlWatchStatus;
  intervalSec: number;
  consecutiveFailures?: number;
  lastCheckedAt: number | null;
  lastCheckOutcome: string | null;
  nextCheckAt: number | null;
  expiresAt: number;
}

export type PresenceState = "active" | "present" | "away";
export type WakeKind = "quiet" | "time_limit" | "catch_up";
export type ConciergeMessageKind = "message" | "silent_ack" | "catch_up_digest" | "compaction_boundary";
export type ConciergeMessageCategory = "needs_you" | "finished" | "failed" | "general";
export type SilentReason =
  | "nothing_to_add"
  | "not_for_me"
  | "asked_to_be_quiet"
  | "holding_updates";

export interface ConciergeMessageItem {
  threadId?: string;
  turnId?: string | null;
  traceSteps?: TraceStep[];
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  createdAt: number;
  kind?: ConciergeMessageKind;
  category?: ConciergeMessageCategory;
  silentReason?: SilentReason;
  attachedOutputs?: string[];
  attachments?: ChatAttachmentSummary[];
  compaction?: ChatCompactionSummary;
  notify?: boolean;
  originMessageId?: string | null;
  isUserInitiated?: boolean;
}

export interface Task extends CommitDelivery {
  autonomyMode?: import("./workflows.ts").AutonomyMode | null;
  effectiveAutonomyMode?: import("./workflows.ts").AutonomyMode;
  checkPause?: import("./jobs.ts").CheckPause | null;
  checkResults?: CheckEvidence[];
  parentTaskId?: string | null;
  stage?: number | null;
  requiresHumanReview?: boolean;
  priority?: TaskPriority;
  dispatchMode?: import("./chat.ts").DispatchMode;
  blockedBy?: TaskBlocker[];
  blockedCount?: number;
  roleId: string | null;
  note: string;
  id: string;
  projectId: string;
  title: string;
  status: TaskStatus;
  docUri: string;
  requestText: string;
  outcomeAt: number | null;
  createdAt: number;
  updatedAt: number;
  /** v3.3 细分等待/受阻原因 */
  waitReason?: TaskWaitReason | null;
  waitSummary?: string | null;
  activeWatchCount?: number;
  nextWatchAt?: number | null;
  lastFailureSummary?: string | null;
  originMessageId?: string | null;
  /** 隔离执行与仓库归属字段（非研发项目可为空） */
  nodeId?: string | null;
  repoRef?: string | null;
  worktreePath?: string | null;
  branch?: string | null;
  baseSha?: string | null;
  ownerRunId?: string | null;
  disconnectSnapshot?: TaskDisconnectSnapshot | null;
}

export type TaskRunStatus = "queued" | "running" | "done" | "failed" | "cancelled" | "retried";

export interface EvidenceRef {
  uri: string;
  rev: number;
  sha256: string;
}

export interface TaskRunUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
}

export interface TaskRun extends CommitDelivery {
  traceSteps?: TraceStep[];
  roleId: string | null;
  runtimeId: string;
  nodeId: string;
  sessionId: string | null;
  repoRef?: string | null;
  worktreePath?: string | null;
  branch?: string | null;
  baseSha?: string | null;
  ownerRunId?: string | null;
  id: string;
  taskId: string;
  projectId: string;
  focusId: string;
  status: TaskRunStatus;
  requestText: string;
  artifactUris: string[];
  evidenceRefs: EvidenceRef[];
  summary: string;
  outcomeAt: number;
  startedAt: number;
  endedAt: number | null;
  usage: TaskRunUsage;
}

// ============================================================
// 3. 用户可配置的级联汇报周期引擎（report_cadences & reports）
// ============================================================

export type CadenceScheduleKind = "interval_days" | "calendar" | "cron";
export type CalendarUnit = "month" | "quarter" | "half_year" | "year";

export type CadenceScheduleConfig =
  | {
      kind: "interval_days";
      intervalDays: number;
      anchorDate: string; // YYYY-MM-DD
      timezone: string;
      runTime?: string; // HH:mm
    }
  | {
      kind: "calendar";
      unit: CalendarUnit;
      fiscalStartMonth?: number; // 1..12, 默认 1
      timezone: string;
      runTime?: string;
    }
  | {
      kind: "cron";
      expr: string;
      timezone: string;
    };

export type CadenceProjectScope =
  | { mode: "all" }
  | { mode: "projects"; projectIds: string[] };

export type CadenceSourcePolicy =
  | { kind: "raw_tasks" }
  | { kind: "upstream_cadence"; upstreamCadenceId: string };

export interface CadenceReviewPolicy {
  requireHumanApproval: boolean;
  imChannels: string[];
  overdueRemindHours?: number;
}

export interface ReportCadence {
  id: string;
  slug: string;
  name: string;
  enabled: boolean;
  schedule: CadenceScheduleConfig;
  projectScope: CadenceProjectScope;
  sourcePolicy: CadenceSourcePolicy;
  templateDocUri: string | null;
  reviewPolicy: CadenceReviewPolicy;
  createdAt: number;
  updatedAt: number;
}

export interface ReportCadenceUpsertInput {
  id?: string;
  slug: string;
  name: string;
  enabled?: boolean;
  schedule: CadenceScheduleConfig;
  projectScope: CadenceProjectScope;
  sourcePolicy: CadenceSourcePolicy;
  templateDocUri?: string | null;
  reviewPolicy?: Partial<CadenceReviewPolicy>;
}

export type ReportStatus = "draft" | "in_review" | "approved";

export interface UpstreamReportRef {
  reportId: string;
  cadenceId: string;
  periodKey: string;
  docUri: string;
  approvedRev: number;
  approvedSha256: string;
}

export interface ReportAuditGap {
  kind:
    | "missing_run"
    | "duplicate_task_outcome"
    | "missing_evidence"
    | "unapproved_upstream"
    | "open_review_comments";
  severity: "warning" | "error";
  refId: string;
  message: string;
}

export interface ReportAuditResult {
  checkedAt: number;
  totalRunsInPeriod: number;
  uniqueTaskOutcomes: number;
  referencedRunCount: number;
  gaps: ReportAuditGap[];
  clean: boolean;
}

export interface ReportSemanticReview {
  reviewedAt: number;
  passed: boolean;
  findings: string[];
  appliedRuleIds: string[];
}

export interface ReportRecord {
  id: string;
  cadenceId: string;
  periodKey: string;
  periodStart: number;
  periodEnd: number;
  docUri: string;
  status: ReportStatus;
  approvedRev: number | null;
  approvedSha256: string | null;
  approvedBy: string | null;
  approvedAt: number | null;
  sourceRunIds: string[];
  sourceReportRefs: UpstreamReportRef[];
  auditResult: ReportAuditResult | null;
  semanticReview: ReportSemanticReview | null;
  createdAt: number;
  updatedAt: number;
}

// ============================================================
// 4. 两级口径与偏好库（review_rules）
// ============================================================

export type ReviewRuleStatus = "proposed" | "active" | "rejected";

export interface ReviewRule {
  id: string;
  /** 'global' 或 'project:<id>' */
  scope: string;
  title: string;
  ruleText: string;
  status: ReviewRuleStatus;
  triggerPattern: string;
  evidenceCommentIds: string[];
  occurrences: number;
  createdBy: string;
  approvedBy: string | null;
  createdAt: number;
  updatedAt: number;
}

// ============================================================
// 5. 一等公民定时与主动唤醒 + 事务级持久化 Outbox
// ============================================================

export type ScheduleKind = "at" | "every" | "cron" | "idle";
export type ScheduleStatus = "active" | "paused" | "completed" | "cancelled";
export type MisfirePolicy = "skip" | "fire_once_late";

export interface TaskDetail {
  task: Task;
  runs: TaskRun[];
  /** v3.3 原始用户/外部消息只读溯源 */
  originIntentRef?: OriginIntentRef | null;
  /** v3.3 关联外部事件订阅摘要（活跃优先，含最近终态） */
  activeWatches?: UrlWatchSummary[];
}

export interface TaskListFilter {
  parentTaskId?: string | null;
  projectId?: string;
  roleId?: string;
  status?: TaskStatusInput | TaskStatusInput[];
  limit?: number;
}

export interface ConciergeNextWakeHint {
  kind: WakeKind;
  scheduledAt?: number;
}

export interface ConciergeStatus {
  roleId: string;
  roleName: string;
  sessionId: string;
  model: string;
  hasRealModel: boolean;
  availableWorkerRoles: Array<{ id: string; slug: string; name: string; description: string }>;
  /** v3.3 用户三态在场与防打扰唤醒状态 */
  presenceState?: PresenceState;
  lastUserActivityAt?: number | null;
  holdingUpdatesCount?: number;
  nextWakeHint?: ConciergeNextWakeHint | null;
  quietHoursActive?: boolean;
  typingActive?: boolean;
}

export interface ScheduleSpec {
  title: string;
  kind: ScheduleKind;
  /** at: ISO时间 | every: '1m'/'1h' | cron: 五段cron | idle: '30m' */
  expr: string;
  /** IANA 时区，如 'Asia/Shanghai' */
  timezone: string;
  /** 可选绝对起效时刻 (ISO 或 epoch ms) */
  startAt?: string | number;
  /** 可选绝对截止时刻 (ISO 或 epoch ms) */
  endAt?: string | number;
  /** 可选每日允许窗口，如 '08:00-23:00' */
  activeWindow?: string;
  maxRuns?: number;
  misfirePolicy?: MisfirePolicy;
  graceSec?: number;
  /** 可选 0-Token 预检脚本黑板 URI */
  scriptUri?: string;
  taskId?: string;
  /** 可选绑定的 Worker 角色 ID；省略或为 concierge 时唤醒全局总管家 */
  roleId?: string | null;
  wakePrompt: string;
}

export interface ScheduleRecord {
  id: string;
  target: string; // 'hub' | 'project:<id>'
  taskId: string | null;
  roleId: string | null;
  title: string;
  kind: ScheduleKind;
  expr: string;
  timezone: string;
  startAt: number | null;
  endAt: number | null;
  activeWindow: string | null;
  maxRuns: number | null;
  runsCount: number;
  nextFireAt: number | null;
  lastFiredAt: number | null;
  misfirePolicy: MisfirePolicy;
  graceSec: number;
  scriptUri: string | null;
  wakePrompt: string;
  status: ScheduleStatus;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface ScheduleFireMeta {
  scheduleId: string;
  taskId?: string | null;
  roleId?: string | null;
  title: string;
  scheduledFor: number;
  firedAt: number;
  lagMs: number;
  runIndex: number;
  estimatedTotal?: number;
  isFinal: boolean;
  startAt: number | null;
  endAt: number | null;
  timezone: string;
  wakePrompt: string;
  precheckSummary?: string;
}

export type OutboxStatus = "pending" | "delivered" | "failed";

export interface OutboxRecord {
  id: string;
  idempotencyKey: string;
  eventType: string;
  target: string;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  createdAt: number;
  deliveredAt: number | null;
}

// ============================================================
// 6. 安全门控 Action Gate + 三段式外部回执（execution_receipts）
// ============================================================

export type ActionGateKind = "approve" | "takeover";
export type ActionGateStatus = "pending" | "approved" | "rejected" | "expired";
export type ActionGateGrantScope = "once" | "task_similar";

export interface TaskGateGrant {
  id: string;
  taskId: string;
  projectId: string;
  toolName: string;
  scopeFingerprint: string;
  scopeSummary: string;
  sourceGateId: string;
  goalRevision: number;
  status: "active" | "revoked" | "expired";
  grantedBy: string;
  createdAt: number;
  revokedAt: number | null;
}

export interface ActionGate {
  id: string;
  projectId: string;
  focusId: string;
  /** pi-durable 挂起工具任务 ID，供批准后精确 signal 唤醒 */
  taskId?: string;
  /** 关联业务任务 ID（tasks.id；用于本任务内同类操作范围授权，严禁跨任务复用） */
  businessTaskId?: string | null;
  /** 触发审批的工具类别（http_request / sandbox_exec / mcp / external_action） */
  toolName?: string | null;
  /** 确定性安全范围指纹（用于任务内同类操作匹配） */
  scopeFingerprint?: string | null;
  /** 面向人类的明文范围摘要（如 "HTTP POST https://api.example.com"） */
  scopeSummary?: string | null;
  /** 批准时选择的授权范围（once / task_similar） */
  grantScope?: ActionGateGrantScope | null;
  kind: ActionGateKind;
  title: string;
  preview: string;
  payloadJson: string;
  payloadHash: string;
  goalRevision: number;
  snapshotHash: string | null;
  status: ActionGateStatus;
  resolution: string | null;
  createdAt: number;
  resolvedAt: number | null;
  /** v3.3 关联业务任务标题（经 focus_id -> task_runs.task_id 聚合推导） */
  taskTitle?: string;
}

export type ReceiptSessionStatus = "accepted" | "failed";
export type ReceiptModelStatus = "completed" | "failed";
export type ReceiptDeliveryStatus = "claimed" | "delivered" | "failed" | "unknown_halt";

export interface ExecutionReceipt {
  id: string;
  gateId: string;
  idempotencyKey: string;
  action: string;
  payloadHash: string;
  goalRevision: number;
  snapshotHash: string | null;
  sessionStatus: ReceiptSessionStatus;
  modelStatus: ReceiptModelStatus;
  deliveryStatus: ReceiptDeliveryStatus;
  externalRef: string | null;
  attempts: number;
  lastError: string | null;
  claimedAt: number;
  settledAt: number | null;
  updatedAt: number;
}

// ============================================================
// 7. 事件与黑板跨项目订阅
// ============================================================

export type DomainEventType =
  | WorkflowFrame["type"]
  | "human.msg"
  | "bb.written"
  | "external.in"
  | "schedule.fired"
  | "focus.done"
  | "gate.created"
  | "gate.resolved"
  | "task_run.started"
  | "task_run.recorded"
  | "report.generated"
  | "report.approved"
  | "receipt.updated";

export interface DomainEvent<TPayload = Record<string, unknown>> {
  seq?: number;
  id: string;
  type: DomainEventType;
  target: string | null;
  idempotencyKey?: string;
  payload: TPayload;
  createdAt: number;
}

export interface Subscription {
  id: string;
  target: string; // 'hub' | 'project:<id>'
  /** URI 前缀（如 'bb://projects/alpha/'）或标签（'tag:travel'） */
  pattern: string;
  reason: string;
  createdAt: number;
}

// ============================================================
// 8. 注意力纤维 Focus 规格
// ============================================================

export type FocusKind = "concierge" | "project_lead" | "worker";
export type NotifyUrgency = "silent" | "normal" | "critical";
/** 三级对人打断门控：L0 静默 / L1 只进主对话或暂缓 / L2 主动打断直达 IM */
export type NotificationInterruptionLevel = "L0" | "L1" | "L2";

export interface NotificationPolicy {
  quietHoursEnabled: boolean;
  /** 本地免打扰开始时间（"HH:mm"，如 "23:00"） */
  quietHoursStart: string;
  /** 本地免打扰结束时间（"HH:mm"，如 "08:00"，支持跨午夜） */
  quietHoursEnd: string;
  /** 免打扰判定时区（IANA，默认 "Asia/Shanghai"） */
  quietHoursTimezone: string;
  /** Web 端 active 在场时是否抑制重复外发到 IM 的普通推送（默认 true） */
  suppressImWhenWebActive: boolean;
  /** Web 打字礼让心跳 TTL（毫秒，默认 15000） */
  typingYieldTtlMs: number;
  updatedAt: number;
}

export type NotificationPolicyInput = Partial<Omit<NotificationPolicy, "updatedAt">>;

export interface TypingHeartbeatInput {
  threadId?: string | null;
  typing: boolean;
  ttlMs?: number;
}

export interface TypingHeartbeatResult {
  typingActive: boolean;
  expiresAt: number | null;
}

export interface FocusSpec {
  id: string;
  kind: FocusKind;
  projectId?: string;
  parentFocusId?: string;
  objective: string;
  mountUris: string[];
  allowedTools: string[];
  readonlyPrefixes?: string[];
  modelHint?: "fast" | "strong";
  maxCostUsd: number;
  timezone?: string;
}

export type ModelRetry = { kind: "retry"; attempt: number; retryFrom: number; retryAt: number; error: string };

export type FocusStreamChunk =
  | ModelRetry
  | { kind: "text_delta"; text: string }
  | { kind: "thinking_delta"; text: string }
  | { kind: "tool_start"; callId: string; tool: string; summary: string; argsJson?: string }
  | { kind: "tool_end"; callId: string; ok: boolean; tool?: string; resultPreview?: string; spillUri?: string; errorText?: string; durationMs?: number }
  | { kind: "state"; state: "running" | "waiting_gate" | "idle" | "done" | "aborted" };

// ============================================================
// 9. JSON-RPC & SSE 协议帧 + Now 快照
// ============================================================

export interface RpcRequest {
  id: string;
  method: string;
  params?: Record<string, unknown>;
  clientMutationId?: string;
}

export type RpcResponse =
  | { id: string; ok: true; result: unknown }
  | { id: string; ok: false; error: { code: string; message: string; detail?: unknown } };

export interface ActiveChatRef {
  threadId: string;
  turnId: string;
}

export interface ActiveTaskRef {
  taskId: string;
  runId: string;
}

export interface PresenceUpdateInput {
  clientId: string;
  activeView: "chat" | "projects" | "now" | "docs" | "tasks" | "studio";
  activeUri?: string | null;
  activeTaskId?: string | null;
  conciergeOpen: boolean;
  visible: boolean;
  deviceId?: string;
}

export interface SyncConciergeState {
  presenceState: PresenceState;
  holdingUpdatesCount: number;
  nextWakeHint?: ConciergeNextWakeHint | null;
  lastSilentReason?: SilentReason | null;
  lastSilentAt?: number | null;
  lastSilentUserInitiated?: boolean;
  quietHoursActive?: boolean;
  typingActive?: boolean;
}

export type ServerFrame =
  | WorkflowFrame
  | {
      type: "sync";
      clientId: string;
      activeChats: ActiveChatRef[];
      activeTasks: ActiveTaskRef[];
      conciergeState: SyncConciergeState;
      headBbSeq: number;
      headEventSeq: number;
    }
  | { type: "chat.stream"; threadId: string; turnId: string; seq: number; chunk: ExecutionChunk }
  | { type: "chat.context"; contextUsage: ThreadContextUsage }
  | { type: "task.stream"; taskId: string; runId: string; seq: number; chunk: ExecutionChunk }
  | { type: "delta.bb"; entries: BbEntrySummary[]; headBbSeq: number }
  | { type: "gate.created"; gate: ActionGate }
  | { type: "gate.resolved"; gateId: string; status: ActionGateStatus }
  | { type: "notification"; notification: PushNotification }
  | ({ type: "concierge.state" } & SyncConciergeState);

export type PushCardKind = "action_gate" | "inbox_plan" | "task_review";

export type PushCardActionKind =
  | "gate.approve_once"
  | "gate.approve_task_similar"
  | "gate.reject"
  | "inbox_plan.promote_all"
  | "inbox_plan.dismiss"
  | "task.approve_done"
  | "task.request_redo";

export interface PushCardButton {
  label: string;
  style?: "primary" | "default" | "danger";
  action: PushCardActionKind;
  targetId: string;
  /** ActionGate 场景的防篡改载荷哈希 */
  payloadHash?: string;
}

export interface PushCardSpec {
  kind: PushCardKind;
  targetId: string;
  subtitle?: string;
  summary?: string;
  /** ActionGate 若支持任务内同类范围授权，展示人类可读范围摘要 */
  scopeSummary?: string | null;
  payloadHash?: string;
  buttons: PushCardButton[];
  /** 已处理回写文案（用于更新原卡片并隐藏操作按钮） */
  resolvedText?: string;
  resolvedStatus?: "approved" | "rejected" | "done" | "redo" | "dismissed" | "conflict";
}

export interface PushNotification {
  title: string;
  body: string;
  urgency: NotifyUrgency;
  /** 可选显式对人打断级别（L0 静默 / L1 只进主对话 / L2 主动打断直达 IM） */
  level?: NotificationInterruptionLevel;
  projectId?: string;
  gateId?: string;
  payloadHash?: string;
  reportId?: string;
  planId?: string;
  taskId?: string;
  /** 可选结构化交互卡片定义；不支持卡片的通道或显式降级时回退为纯文本 */
  card?: PushCardSpec;
}

export interface NowBackgroundSummary {
  runningTasks: number;
  watchingTasks: number;
  runnerWaitingTasks: number;
  holdingUpdatesCount: number;
}

export interface NowSnapshot {
  inboxNewCount?: number;
  pendingPlansCount?: number;
  activeWakeupsCount?: number;
  headEventSeq: number;
  headBbSeq: number;
  projects: Project[];
  pendingTasks: Task[];
  gates: ActionGate[];
  activeSchedules: ScheduleRecord[];
  pendingReports: ReportRecord[];
  proposedRules: ReviewRule[];
  /** v3.8 闲时自动提炼生成的待审记忆更新提案（来自 inbox_items source_kind='memory_proposal'） */
  memoryProposals?: import("./workflows.ts").InboxItem[];
  /** v3.8 闲时自动沉淀生成的待审技能草稿提案（来自 inbox_items source_kind='skill_proposal'） */
  skillProposals?: import("./workflows.ts").InboxItem[];
  unknownReceipts: ExecutionReceipt[];
  auditAlerts: Array<{ reportId: string; periodKey: string; docUri: string; gaps: ReportAuditGap[] }>;
  /** v3.3 后台静默推进中脉冲摘要 */
  backgroundSummary?: NowBackgroundSummary;
}

// ============================================================
// 10. IM Webhook 推送通道配置（飞书 / 钉钉 / Telegram / Generic Webhook）
// ============================================================

export type ImChannelKind = "feishu" | "dingtalk" | "telegram" | "webhook";
export type ImIngressMode = "webhook" | "polling" | "stream";
export type ImIngressConnectionState =
  | "idle"
  | "webhook"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "error"
  | "stopped";

export interface ImIngressRuntimeStatus {
  channelId: string;
  kind: ImChannelKind;
  ingressMode: ImIngressMode;
  state: ImIngressConnectionState;
  lastEventAt: number | null;
  lastError: string | null;
  reconnectAttempts: number;
  cursor?: string | null;
}

export interface ImChannelProfile {
  id: string;
  name: string;
  kind: ImChannelKind;
  endpointUrl: string;
  chatId: string;
  hasSecret: boolean;
  secretHint: string;
  enabled: boolean;
  /** 入站接入模式：webhook（需公网回调）| polling（Telegram Long Polling）| stream（飞书/钉钉长连接） */
  ingressMode?: ImIngressMode;
  /** 可选入站应用标识（飞书 App ID / 钉钉 Client ID） */
  appId?: string;
  /** 可选允许执行交互审批的绑定发送者 ID 白名单（open_id / staffId / Telegram user id） */
  allowedSenderIds?: string[];
  /** 长轮询持久化断点（如 Telegram getUpdates offset） */
  ingressCursor?: string | null;
  /** 运行态入站连接指示（im.list 返回时实时叠加） */
  runtimeStatus?: ImIngressRuntimeStatus;
  updatedAt: number;
}

export interface ImChannelUpsertInput {
  id?: string;
  name: string;
  kind: ImChannelKind;
  endpointUrl: string;
  chatId?: string;
  secret?: string;
  enabled?: boolean;
  ingressMode?: ImIngressMode;
  appId?: string;
  allowedSenderIds?: string[];
}

// ============================================================
// 11. 产品内置 LLM API 配置
// ============================================================

export type LlmApiProtocol =
  | "anthropic-messages"
  | "openai-completions"
  | "openai-responses"
  | "google-generative-ai";

export type LlmAuthMode = "api_key" | "oauth";

/** 模型费用单价（单位：USD / 1M tokens，与 pi-ai Model.cost 语义完全对齐） */
export interface LlmModelCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** 模型窗口与计费元数据 */
export interface LlmModelMetadata {
  contextWindow: number;
  maxTokens: number;
  cost: LlmModelCost;
  reasoning?: boolean;
  input?: Array<"text" | "image">;
}

/** 用户针对单个模型的部分覆盖配置（未填写字段回退内置目录或安全默认值） */
export interface LlmModelOverride {
  contextWindow?: number;
  maxTokens?: number;
  cost?: Partial<LlmModelCost>;
  reasoning?: boolean;
  input?: Array<"text" | "image">;
}

export interface LlmResolvedModelMetadata extends LlmModelMetadata {
  modelId: string;
  /** 元数据来源：custom（用户自定义覆盖）、catalog（内置目录匹配）、fallback（通用默认） */
  source: "custom" | "catalog" | "fallback";
  /** 命中的内置目录规则键（若有） */
  catalogMatch?: string | null;
}

export interface LlmCatalogEntry extends LlmModelMetadata {
  id: string;
  family: "anthropic" | "openai" | "google" | "deepseek" | "qwen" | "meta";
  label: string;
}

export interface LlmProviderProfile {
  id: string;
  name: string;
  protocol: LlmApiProtocol;
  baseUrl: string;
  authMode: LlmAuthMode;
  hasApiKey: boolean;
  apiKeyHint: string;
  models: string[];
  defaultModel: string;
  isDefault: boolean;
  /** 按模型 ID 存放的用户自定义单价与窗口覆盖 */
  modelOverrides?: Record<string, LlmModelOverride>;
  /** 各模型解析后的有效元数据（内置目录 + 用户覆盖合并后的只读视图） */
  resolvedModels?: Record<string, LlmResolvedModelMetadata>;
  updatedAt: number;
}

export interface LlmFetchModelsInput {
  id?: string;
  protocol: LlmApiProtocol;
  baseUrl: string;
  apiKey?: string;
}

export interface LlmProviderUpsertInput extends LlmFetchModelsInput {
  name: string;
  authMode?: LlmAuthMode;
  models: string[];
  defaultModel: string;
  modelOverrides?: Record<string, LlmModelOverride>;
  setAsDefault?: boolean;
}

export interface LlmConfigSnapshot {
  providers: LlmProviderProfile[];
  activeProviderId: string | null;
  activeModel: string | null;
}

export interface LlmProbeResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  discoveredModels?: string[];
}

// ============================================================
// 12. 全局费用预算护栏与 Token / Prompt Cache 聚合视图
// ============================================================

export type BudgetStatusLevel = "ok" | "soft_warn" | "hard_limit";

export interface BudgetConfig {
  enabled: boolean;
  /** 全局日预算上限（USD），null 表示不限制 */
  dailyLimitUsd: number | null;
  /** 全局月预算上限（USD），null 表示不限制 */
  monthlyLimitUsd: number | null;
  /** 软告警比例（0 < r < 1，默认 0.8 即 80%） */
  softWarnRatio: number;
  /** 日/月归期时区（默认 Asia/Shanghai） */
  timezone: string;
  /** 触达硬熔断时，是否允许用户手动发起的对话/任务放行（默认 true，放行并提示） */
  allowManualWhenExceeded: boolean;
  /** 触达硬熔断时，是否放行关键告警（action_gate / unknown_halt / critical，默认 true） */
  allowCriticalAlertsWhenExceeded: boolean;
  updatedAt: number;
}

export type BudgetConfigInput = Partial<Omit<BudgetConfig, "updatedAt">>;

export interface BudgetPeriodStatus {
  periodKey: string;
  periodStart: number;
  periodEnd: number;
  spentUsd: number;
  limitUsd: number | null;
  ratio: number | null;
  level: BudgetStatusLevel;
}

export interface BudgetGuardState {
  config: BudgetConfig;
  level: BudgetStatusLevel;
  /** 是否处于 100% 硬熔断态（暂停非关键后台采集与非紧急自动提醒） */
  hardCircuitOpen: boolean;
  daily: BudgetPeriodStatus;
  monthly: BudgetPeriodStatus;
  warningMessage: string | null;
}

export interface UsageMetrics {
  runCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  /** Prompt Cache 命中率（0..1）：cacheRead / (input + cacheRead + cacheWrite) */
  cacheHitRate: number;
  costUsd: number;
}

export interface UsageBucketItem extends UsageMetrics {
  key: string;
  label: string;
  subtitle?: string;
}

export interface UsageAnalyticsSnapshot {
  generatedAt: number;
  timezone: string;
  days: number;
  budget: BudgetGuardState;
  today: UsageMetrics;
  thisMonth: UsageMetrics;
  rangeTotal: UsageMetrics;
  byDay: UsageBucketItem[];
  byMonth: UsageBucketItem[];
  byProject: UsageBucketItem[];
  byRole: UsageBucketItem[];
}
