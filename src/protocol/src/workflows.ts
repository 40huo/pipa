import type {
  ActionGate, ActionGateGrantScope, BudgetConfigInput, BudgetGuardState, DispatchMode, LlmCatalogEntry, LlmConfigSnapshot,
  LlmFetchModelsInput, LlmProviderUpsertInput, NotificationPolicy, NotificationPolicyInput,
  Task, TaskGateGrant, TaskListFilter, TaskStatus, TaskStatusInput, TypingHeartbeatInput, TypingHeartbeatResult,
  UsageAnalyticsSnapshot, V34RpcMethods,
} from "./index.ts";

export type TaskPriority = "urgent" | "high" | "medium" | "low" | "none";
export type AutonomyMode = "supervised" | "manual";
export interface TaskGraphInput {
  autonomyMode?: AutonomyMode | null;
  parentTaskId?: string | null;
  stage?: number | null;
  requiresHumanReview?: boolean;
  blockedBy?: string[];
  priority?: TaskPriority;
}
export interface TaskUpdateParams extends TaskGraphInput {
  id: string;
  title?: string;
  status?: TaskStatusInput;
  roleId?: string | null;
  dispatchMode?: DispatchMode;
  note?: string;
  requestText?: string;
  outcomeAt?: number;
  actor?: "human" | "agent";
}
export interface TaskBlocker {
  taskId: string;
  title: string;
  status: TaskStatus;
  stage: number | null;
  via: "manual" | "stage";
}
export interface TaskChildren {
  stages: { stage: number; total: number; done: number; tasks: Task[] }[];
  unstaged: Task[];
}
export type InboxSource =
  | "scheduled_agent"
  | "webhook"
  | "im_channel"
  | "email"
  | "manual"
  | "memory_proposal"
  | "skill_proposal";
export type InboxStatus = "new" | "planned" | "promoted" | "snoozed" | "dismissed";
export type PlanStatus = "draft" | "approved" | "partially_promoted" | "archived";

export type MemoryProposalOperation = "create" | "update";
export type MemoryDistillTriggerKind = "idle_schedule" | "compaction_hook" | "manual";

export interface MemoryProposalPayload {
  kind: "memory_proposal";
  targetUri: string;
  layer: import("./index.ts").MemoryLayer | null;
  operation: MemoryProposalOperation;
  baseVersionToken: string;
  baseRev: number;
  rationale: string;
  proposedBody: string;
  sourceRefs: string[];
  diffLines: import("./index.ts").DocDiffLine[];
  triggerKind: MemoryDistillTriggerKind;
  adoption?: {
    adoptedAt: number;
    adoptedBy: string;
    rev: number;
    versionToken: string;
  } | null;
  dismissal?: {
    dismissedAt: number;
    dismissedBy: string;
    reason?: string | null;
  } | null;
}

export interface MemoryProposalAdoptInput {
  id: string;
  actor?: "human" | "agent";
  expectedVersion?: string;
  proposedBody?: string;
}

export type MemoryProposalAdoptResult =
  | {
      ok: true;
      item: InboxItem;
      entry: import("./index.ts").BbEntry;
    }
  | {
      ok: false;
      conflict: true;
      code: "VERSION_CONFLICT";
      item: InboxItem;
      uri: string;
      expectedVersion: string;
      currentVersion: string;
      latestRev: number;
      updatedBy: string;
      latestBodyPreview: string;
      latestDiffLines: import("./index.ts").DocDiffLine[];
    };

export interface MemoryDistillState {
  enabled: boolean;
  idleThresholdMs: number;
  cooldownMs: number;
  lastRunAt: number | null;
  lastWindowEndAt: number;
  pendingCompactionId: string | null;
  pendingCompactionAt: number | null;
  lastCompactionId: string | null;
  lastTriggerKind: MemoryDistillTriggerKind | null;
  lastStatus: string | null;
  lastError: string | null;
  pendingProposalsCount: number;
  updatedAt: number;
}

export interface MemoryDistillConfigInput {
  enabled?: boolean;
  idleThresholdMs?: number;
  cooldownMs?: number;
}

export interface MemoryDistillRunResult {
  queued: boolean;
  ran?: boolean;
  reason?: string;
  triggerKind?: MemoryDistillTriggerKind;
  proposalsCreated?: number;
  skillProposalsCreated?: number;
  skippedDuplicates?: number;
  skippedInvalid?: number;
  windowStartMs?: number;
  windowEndMs?: number;
  jobId?: string | null;
}

export type SkillProposalOperation = "create" | "update";
export type SkillProposalTriggerKind = "teach_recorder" | "idle_schedule" | "manual";

export interface SkillProposalPayload {
  kind: "skill_proposal";
  slug: string;
  name: string;
  description: string;
  triggerScenarios: string[];
  injectMode: "on_demand" | "always";
  targetUri: string;
  operation: SkillProposalOperation;
  baseVersionToken: string;
  baseRev: number;
  rationale: string;
  contentMd: string;
  sourceRefs: string[];
  diffLines: import("./index.ts").DocDiffLine[];
  triggerKind: SkillProposalTriggerKind;
  dismissalFingerprint: string;
  adoption?: {
    adoptedAt: number;
    adoptedBy: string;
    rev: number;
    versionToken: string;
    skillId: string;
  } | null;
  dismissal?: {
    dismissedAt: number;
    dismissedBy: string;
    reason?: string | null;
  } | null;
}

export interface SkillProposalAdoptInput {
  id: string;
  actor?: "human" | "agent";
  slug?: string;
  name?: string;
  description?: string;
  injectMode?: "on_demand" | "always";
  expectedVersion?: string;
  contentMd?: string;
  bindRoleIds?: string[];
}

export type SkillProposalAdoptResult =
  | {
      ok: true;
      item: InboxItem;
      entry: import("./index.ts").BbEntry;
      skill: import("./index.ts").Skill;
    }
  | {
      ok: false;
      conflict: true;
      code: "VERSION_CONFLICT";
      item: InboxItem;
      uri: string;
      expectedVersion: string;
      currentVersion: string;
      latestRev: number;
      updatedBy: string;
      latestBodyPreview: string;
      latestDiffLines: import("./index.ts").DocDiffLine[];
    };

export type TeachStepKind = "navigate" | "click" | "type" | "api_call" | "note";

export interface TeachStepInput {
  kind: TeachStepKind;
  target?: string;
  value?: string;
  detail?: string;
  ts?: number;
}

export interface TeachTraceSummary {
  uri: string;
  title: string;
  skillSlug: string;
  projectId: string;
  stepCount: number;
  rev: number;
  updatedAt: number;
}

export interface TeachDraftResult {
  traceUri: string;
  skillUri: string;
  slug: string;
  name: string;
  description: string;
  injectMode: "on_demand" | "always";
  triggerScenarios: string[];
  baseVersionToken: string;
  baseRev: number;
  contentMd: string;
  executed: boolean;
  reason?: string;
}

export interface TeachApproveInput {
  traceUri?: string;
  slug: string;
  name: string;
  description?: string;
  injectMode?: "on_demand" | "always";
  contentMd: string;
  expectedVersion?: string;
  bindRoleIds?: string[];
  actor?: "human" | "agent";
}

export type TeachApproveResult =
  | {
      ok: true;
      uri: string;
      entry: import("./index.ts").BbEntry;
      skill: import("./index.ts").Skill;
    }
  | {
      ok: false;
      conflict: true;
      code: "VERSION_CONFLICT";
      uri: string;
      expectedVersion: string;
      currentVersion: string;
      latestRev: number;
      updatedBy: string;
      latestBodyPreview: string;
      latestDiffLines: import("./index.ts").DocDiffLine[];
    };
export interface InboxCollector {
  id: string;
  name: string;
  kind: InboxSource;
  enabled: boolean;
  scheduleExpr: string | null;
  timezone: string;
  roleId: string | null;
  collectorPrompt: string;
  targetProjectId: string | null;
  autoPromote: boolean;
  hasWebhookToken: boolean;
  lastRunAt: number | null;
  nextRunAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}
export type CollectorInput = Partial<Pick<InboxCollector, "id" | "name" | "kind" | "enabled" |
  "scheduleExpr" | "timezone" | "roleId" | "collectorPrompt" | "targetProjectId" | "autoPromote">> &
  { webhookToken?: string | null };
export interface InboxItem {
  id: string;
  collectorId: string | null;
  sourceKind: InboxSource;
  sourceRef: string | null;
  dedupeKey: string;
  title: string;
  bodyMd: string;
  externalUrl: string | null;
  trustLevel: "human" | "external_untrusted";
  suggestedProjectId: string | null;
  suggestedPriority: TaskPriority;
  status: InboxStatus;
  snoozeUntil: number | null;
  promotedTaskId: string | null;
  planId: string | null;
  rawPayload: unknown;
  createdAt: number;
  updatedAt: number;
}
export type InboxItemInput = { title: string } & Partial<Pick<InboxItem, "collectorId" | "sourceRef" |
  "dedupeKey" | "bodyMd" | "externalUrl" | "suggestedProjectId" | "suggestedPriority" | "rawPayload">>;
export type InboxIngestInput = Omit<InboxItemInput, "collectorId" | "suggestedProjectId"> &
  ({ dedupeKey: string } | { sourceRef: string });
export type InboxIngestReceipt = Pick<InboxItem, "id" | "status" | "promotedTaskId">;
export interface PlanTask {
  title: string;
  requestText?: string;
  roleId?: string | null;
  dispatchMode?: DispatchMode;
  priority?: TaskPriority;
  requiresHumanReview?: boolean;
}
export interface PlanStage { stage: number; tasks: PlanTask[] }
export interface PlanAction extends PlanTask {
  id: string;
  inboxItemIds: string[];
  projectId?: string | null;
  stages?: PlanStage[];
  reason: string;
  needsHumanDecision: boolean;
  promotedTaskId?: string;
}
export interface InboxPlan {
  id: string;
  title: string;
  status: PlanStatus;
  planDate: string;
  summaryMd: string;
  proposedActions: PlanAction[];
  createdByThreadId: string;
  createdAt: number;
  updatedAt: number;
}
export interface PlanInput {
  title: string;
  summaryMd?: string;
  proposedActions: Array<Omit<PlanAction, "id" | "promotedTaskId"> & { id?: string }>;
}
export interface PlanPromotion {
  planId: string;
  actions: Array<{ actionId: string } & Partial<PlanTask> & Pick<PlanAction, "projectId" | "stages">>;
}
export interface PlanningSchedule {
  scheduleExpr: string | null;
  timezone: string;
  nextRunAt: number | null;
  lastRunAt: number | null;
}
export interface InboxJob { queued: boolean; jobId: string | null; itemIds?: string[] }

export type WakeupKind = "condition" | "one_shot" | "recurring";
export type WakeupStatus = "active" | "fired" | "expired" | "cancelled";
export type WakeupTarget = "global_chat" | "project_chat" | "task_lead" | "role";
export type WakeupCondition = "until_task" | "until_tasks" | "until_children_done" | "until_url_watch";
export interface ConditionConfig {
  taskId?: string;
  taskIds?: string[];
  targetState?: "ready" | "done" | "ended" | "blocked";
  wakeOnBlocked?: boolean;
  parentTaskId?: string;
  upToStage?: number;
  watchId?: string;
}
export interface Wakeup {
  id: string;
  title: string;
  kind: WakeupKind;
  targetKind: WakeupTarget;
  targetId: string;
  conditionType: WakeupCondition | null;
  conditionConfig: ConditionConfig;
  fireAt: number | null;
  cronExpr: string | null;
  intervalSec: number | null;
  timezone: string;
  instructionMd: string;
  status: WakeupStatus;
  expiresAt: number;
  firedCount: number;
  maxFires: number | null;
  lastEvaluatedAt: number | null;
  lastFiredAt: number | null;
  lastError: string | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}
export type WakeupInput = Pick<Wakeup, "title" | "kind" | "targetKind" | "instructionMd"> &
  Partial<Pick<Wakeup, "targetId" | "conditionType" | "conditionConfig" | "fireAt" | "cronExpr" |
    "intervalSec" | "timezone" | "expiresAt" | "maxFires">> & { afterSec?: number };
export interface WakeupEvent {
  id: string;
  wakeupId: string;
  kind: "fired" | "cancelled" | "expired";
  facts: Record<string, unknown>;
  createdAt: number;
}
export type WorkflowFrame = { seq: number } & (
  | { type: "inbox.updated"; entity: "collector" | "item" | "plan" | "schedule"; id: string }
  | { type: "task.updated"; taskId: string; projectId: string; parentTaskId: string | null }
  | { type: "wakeup.fired"; wakeupId: string; eventId: string; firedCount: number }
);
export interface WakeupFilter { status?: WakeupStatus; targetKind?: WakeupTarget; targetId?: string }
export interface InboxFilter { status?: InboxStatus; collectorId?: string; projectId?: string; sourceKind?: InboxSource }
type Id = { id: string };
type Dependency = { taskId: string; blockedByTaskId: string };
type Method<P, R> = { params: P; result: R };
type Empty = Record<string, never>;
export interface V35RpcMethods extends V34RpcMethods {
  "llm.catalog": Method<Empty, LlmCatalogEntry[]>;
  "llm.fetchModels": Method<LlmFetchModelsInput, { models: string[] }>;
  "llm.upsert": Method<LlmProviderUpsertInput, LlmConfigSnapshot>;
  "llm.setDefault": Method<{ providerId: string; model?: string }, LlmConfigSnapshot>;
  "budget.get": Method<Empty, BudgetGuardState>;
  "budget.update": Method<BudgetConfigInput, BudgetGuardState>;
  "notifications.policy.get": Method<Empty, NotificationPolicy>;
  "notifications.policy.update": Method<NotificationPolicyInput, NotificationPolicy>;
  "notifications.typing": Method<TypingHeartbeatInput, TypingHeartbeatResult>;
  "usage.summary": Method<{ days?: number }, UsageAnalyticsSnapshot>;
  "tasks.list": Method<TaskListFilter, Task[]>;
  "tasks.update": Method<TaskUpdateParams, Task | null>;
  "tasks.deliver": Method<Id & { headSha?: string; prRef?: string }, Task>;
  "tasks.rollback": Method<Id & { actor?: "human"; expectedDeliveryRunId?: string | null; expectedOwnerRunId?: string | null }, import("./jobs.ts").TaskRollbackReceipt>;
  "tasks.confirmRetry": Method<Id & { actor?: "human"; failedRunId: string }, Task>;
  "tasks.reconcile": Method<Id & { note?: string; clearSnapshot?: boolean }, Task>;
  "tasks.complete": Method<Id & { actor?: TaskUpdateParams["actor"]; note?: string; outcomeAt?: number }, Task | null>;
  "tasks.children": Method<{ parentTaskId: string }, TaskChildren>;
  "tasks.dependencies.add": Method<Dependency, Task>;
  "tasks.dependencies.remove": Method<Dependency, Task>;
  "task_runs.get": Method<{ id?: string; runId?: string }, import("./index.ts").TaskRun | null>;
  "task_runs.cancel": Method<{ id?: string; runId?: string; reason?: string }, import("./jobs.ts").TaskRunCancelResult>;
  "task_runs.steer": Method<{ id?: string; runId?: string; text: string; actor?: "human" }, import("./jobs.ts").TaskRunSteerResult>;
  "runner.jobs.run": Method<import("./jobs.ts").RunnerJobInput, import("./jobs.ts").RunnerJobLaunchResult>;
  "runner.jobs.list": Method<{ taskId?: string; projectId?: string; kind?: import("./jobs.ts").RunnerJobKind; status?: import("./jobs.ts").RunnerJobStatus; limit?: number }, import("./jobs.ts").RunnerJob[]>;
  "runner.jobs.get": Method<{ id?: string; runId?: string }, import("./jobs.ts").RunnerJob | null>;
  "runner.jobs.logs": Method<{ runId: string; afterChunk?: number; limit?: number }, import("./jobs.ts").RunnerJobLogChunk[]>;
  "runner.jobs.cancel": Method<{ runId?: string; id?: string; reason?: string }, import("./jobs.ts").TaskRunCancelResult>;
  "inbox.collectors.list": Method<Empty, InboxCollector[]>;
  "inbox.collectors.upsert": Method<CollectorInput, InboxCollector>;
  "inbox.collectors.delete": Method<Id, { deleted: boolean }>;
  "inbox.collectors.runNow": Method<Id, InboxJob>;
  "inbox.items.list": Method<InboxFilter, InboxItem[]>;
  "inbox.items.create": Method<InboxItemInput, InboxItem>;
  "inbox.items.updateStatus": Method<Id & { status: "new" | "dismissed" | "snoozed"; snoozeUntil?: number }, InboxItem>;
  "inbox.items.snooze": Method<Id & { snoozeUntil: number }, InboxItem>;
  "inbox.items.dismiss": Method<Id, InboxItem>;
  "inbox.memoryProposals.adopt": Method<MemoryProposalAdoptInput, MemoryProposalAdoptResult>;
  "inbox.memoryProposals.dismiss": Method<Id & { actor?: "human" | "agent"; reason?: string }, InboxItem>;
  "inbox.skillProposals.adopt": Method<SkillProposalAdoptInput, SkillProposalAdoptResult>;
  "inbox.skillProposals.dismiss": Method<Id & { actor?: "human" | "agent"; reason?: string }, InboxItem>;
  "memory.distill.status": Method<Empty, MemoryDistillState>;
  "memory.distill.update": Method<MemoryDistillConfigInput, MemoryDistillState>;
  "memory.distill.runNow": Method<{ force?: boolean; wait?: boolean }, MemoryDistillRunResult>;
  "teach.start": Method<{ title: string; projectId?: string }, { id: string; title: string; skillSlug: string; projectId: string; traceUri: string; steps: TeachStepInput[] }>;
  "teach.list": Method<{ limit?: number }, TeachTraceSummary[]>;
  "teach.step": Method<{ traceUri: string } & TeachStepInput, { uri: string; rev: number }>;
  "teach.finish": Method<{ traceUri: string; title: string; projectId?: string; skillSlug?: string; wait?: boolean }, { traceUri: string; skillUri: string; prompt: string }>;
  "teach.draft": Method<{ traceUri: string; title?: string; skillSlug?: string }, TeachDraftResult>;
  "teach.approve": Method<TeachApproveInput, TeachApproveResult>;
  "inbox.plans.list": Method<{ status?: PlanStatus }, InboxPlan[]>;
  "inbox.plans.get": Method<Id, InboxPlan | null>;
  "inbox.plans.generate": Method<Empty, InboxJob>;
  "inbox.plans.promote": Method<PlanPromotion, { plan: InboxPlan; tasks: Task[] }>;
  "inbox.plans.schedule.get": Method<Empty, PlanningSchedule>;
  "inbox.plans.schedule.set": Method<{ scheduleExpr: string | null; timezone?: string }, PlanningSchedule>;
  "wakeups.list": Method<WakeupFilter, Wakeup[]>;
  "wakeups.get": Method<Id, Wakeup | null>;
  "wakeups.create": Method<WakeupInput, Wakeup>;
  "wakeups.cancel": Method<Id, Wakeup>;
  "wakeups.triggerNow": Method<Id, Wakeup>;
  "wakeups.events": Method<{ wakeupId?: string }, WakeupEvent[]>;
  "gates.resolve": Method<
    {
      gateId: string;
      payloadHash: string;
      decision: "approved" | "rejected";
      grantScope?: ActionGateGrantScope;
      resolution?: string;
      expectedGoalRevision?: number;
    },
    { gate: ActionGate; verifiedPayload: unknown; grant?: TaskGateGrant | null }
  >;
  "gates.grants.list": Method<{ taskId: string; includeInactive?: boolean }, TaskGateGrant[]>;
  "now.snapshot": Method<Empty, import("./index.ts").NowSnapshot>;
}
