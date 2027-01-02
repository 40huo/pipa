// 单机自托管 Bun 编排器（PiPa v3.5）：
// - 全局默认对话兼容旧入口，其他全局与项目线程懒加载独立持久会话
// - 定时日程支持绑定 role_id 直派 Worker 或唤醒全局总管家；冷启动自动发现并调度所有活跃日程
// - 事务级 Outbox 崩溃重启自动补送；飞书/钉钉/Telegram 入站双向路由至全局总管家
import {
  type ActionGate,
  type AgentRole,
  type BbEntrySummary,
  type BudgetGuardState,
  type ChatCompactResult,
  type ConciergeNextWakeHint,
  type ChatThread,
  type ChatReceipt,
  type ProjectDetail,
  type TaskCreateParams,
  type ConciergeStatus,
  type DomainEvent,
  type ExecutionReceipt,
  type ImChannelProfile,
  type MemoryDistillRunResult,
  type MemoryDistillTriggerKind,
  PIPA_VERSION,
  type PresenceState,
  type PushNotification,
  type ScheduleFireMeta,
  type SilentReason,
  type TaskDetail,
  type TaskRerunLaunchResult,
  type TaskRun,
  type TaskRunCancelResult,
  type TaskRunSteerResult,
  type TeachDraftResult,
  type ThreadContextUsage,
  type TypingHeartbeatInput,
  type TypingHeartbeatResult,
  type WorkflowFrame,
} from "@pipa/protocol";
import type { BlobStore, SandboxHost, SecretProxy } from "@pipa/platform";
import { BunSandboxHost, BunSqliteDB, MemoryAlarmHost, MemoryBlobStore } from "@pipa/platform/bun";
import {
  ActionGateService,
  AgentConfigService,
  AgentPackageService,
  AlarmMultiplexer,
  applyCoreMigrations,
  BudgetService,
  buildSkillDocUri,
  ChatAttachmentService,
  ConciergeStateService,
  ChatService,
  DEFAULT_FALLBACK_MODEL_METADATA,
  ExecutionTraceService,
  type AggregatedPresenceContext,
  type ConciergeStateOptions,
  DocCommentService,
  ExecutionReceiptService,
  GitWorktreeManager,
  hashPayload,
  ImChannelService,
  LlmConfigService,
  MemoryDistillService,
  type MemoryDistillServiceOptions,
  MutationIdempotencyService,
  type MutationReceipt,
  normalizeSkillSlug,
  NotificationPolicyService,
  OriginMessageService,
  OutboxService,
  parseCompactCommand,
  parseTeachTraceMeta,
  ReportCadenceService,
  ReviewRuleService,
  RunnerJobService,
  searchConversationArchives,
  TaskRunService,
  UnifiedBlackboard,
  UrlWatchService,
  type UrlWatchServiceOptions,
  WorkspaceService,
  WorkflowStore,
  WriteLeaseService,
  InboxService,
  WakeupService,
  type DeliveryType,
} from "@pipa/core";
import type {
  ExternalSignal,
  ImCardCallbackEvent,
  ImPushDeliveryResult,
  ImStreamTransportFactory,
} from "@pipa/connectors";
import {
  AcpRuntimeAdapter,
  classifyContextLevel,
  DEFAULT_HARD_THRESHOLD_RATIO,
  DEFAULT_SOFT_THRESHOLD_RATIO,
  McpBridge,
  type AcpConfig,
  type CompactionThresholds,
  DynamicModelsRegistry,
  FAKE_MODEL_REF,
  createRuntimeHost,
  McpClientManager,
  parseModelRef,
  projectLeadRepoRoot,
  projectPermissionSummary,
  resolveCompactionConfig,
  runMemoryDistillAnalysis,
  runSkillDistillAnalysis,
  runTeachDraftAnalysis,
  RuntimeRunner,
  type ConciergeSession,
  type RuntimeContext,
  type RuntimeRegistry,
  type RuntimeModelRef,
  type RuntimeModels,
  type UserInput,
} from "@pipa/runtime";
import { RunnerHub } from "./runner-hub.ts";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { backupSqliteOnline, type BackupResult } from "./backup.ts";
import { createChatSessions, type ChatSessions } from "./chat-sessions.ts";
import { createOutboxDelivery } from "./outbox-delivery.ts";
import { createMessaging } from "./messaging.ts";
import { executeImCardCallback, type ImCardActionExecutionResult } from "./im-card-actions.ts";
import { ImIngressManager, type ImIngressManagerOptions } from "./im-ingress-manager.ts";
import { DaemonJobExecutor } from "./job-runner.ts";

export interface LocalOrchestratorOptions {
  /** SQLite 文件路径（传 ":memory:" 用于纯内存测试） */
  dbPath?: string;
  /** 可选持久化目录（每个项目的 pi-durable SQLite 独立落盘，便于崩溃续跑测试） */
  piDir?: string;
  /** 可选沙箱根目录（默认位于 dbPath 同级的 sandboxes/） */
  sandboxRoot?: string;
  /** 可选控制面数据目录（禁止工作树与 SQLite/主密钥目录重叠） */
  controlDataDir?: string;
  blobs?: BlobStore;
  sandbox?: SandboxHost;
  secrets?: SecretProxy;
  fetchImpl?: typeof fetch;
  now?: () => number;
  defaultTimezone?: string;
  masterSecret?: string;
  acp?: AcpConfig;
  gateWaitMs?: number;
  /** 外部 MCP 工具启用按需 tool_search 的数量阈值（默认 10；<= 阈值保持全量直出） */
  mcpToolSearchThreshold?: number;
  /** 启动时自动补送未投递的 Outbox（默认 true） */
  autoDrainOnOpen?: boolean;
  /** 仅测试用：将定时唤醒和订阅扇出延迟到 Outbox，模拟投递前崩溃 */
  deferDeliveryToOutbox?: boolean;
  modelsForProject?: (projectId: string) => RuntimeModels;
  defaultModel?: RuntimeModelRef;
  onPush?: (msg: PushNotification) => Promise<void> | void;
  onImPushResults?: (results: ImPushDeliveryResult[]) => Promise<void> | void;
  onScheduleFired?: (projectId: string, meta: ScheduleFireMeta) => Promise<void> | void;
  onBbWritten?: (entry: BbEntrySummary, event: DomainEvent) => Promise<void> | void;
  onGateCreated?: (gate: ActionGate) => Promise<void> | void;
  onGateResolved?: (gate: ActionGate) => Promise<void> | void;
  /** 可选注入式 WebSocket 传输工厂，供飞书/钉钉长连接离线测试使用 */
  imStreamTransport?: ImStreamTransportFactory;
  /** 启动时自动拉起已启用的 polling / stream IM 入站通道（默认 true） */
  autoStartImIngress?: boolean;
  /** 可选 IM 入站轮询/长连接参数覆盖（如测试用短退避时间） */
  imIngressOptions?: Omit<ImIngressManagerOptions, "fetchImpl" | "transport" | "now">;
  conciergeStateOptions?: Omit<ConciergeStateOptions, "now">;
  compaction?: CompactionThresholds;
  memoryDistill?: Omit<MemoryDistillServiceOptions, "now">;
  watchOptions?: Omit<UrlWatchServiceOptions, "now" | "encryptionSecret" | "fetchImpl" | "secrets">;
  /** runner_offline 任务在 Now 浮出前的静默等待阈值（默认 30min） */
  runnerOfflineAlertMs?: number;
  executeExternalAction?: (payload: {
    action: string;
    params: Record<string, unknown>;
  }) => Promise<string>;
}

interface ProjectUnit {
  projectId: string;
  alarmHost: MemoryAlarmHost;
  schedules: AlarmMultiplexer;
  runtime: ConciergeSession;
}

export class PipaLocalOrchestrator {
  private readonly opts: LocalOrchestratorOptions;
  private readonly controlDataDir?: string;
  private readonly sandbox: SandboxHost;
  private readonly now: () => number;
  private readonly sessions: ChatSessions;
  private readonly delivery: ReturnType<typeof createOutboxDelivery>;
  private readonly messaging: ReturnType<typeof createMessaging>;
  private readonly alarms = new Map<string, Pick<ProjectUnit, "alarmHost" | "schedules">>();
  private readonly pendingReplies = new Set<Promise<void>>();
  private readonly startedAt = Date.now();
  private draining = false;
  private closed = false;
  private shutdownPromise: Promise<void> | null = null;
  readonly registry: RuntimeRegistry;
  readonly bridge: McpBridge;
  readonly nodes: RunnerHub;
  readonly runner: RuntimeRunner;
  readonly mcp: McpClientManager;
  private readonly dynamicModels = new DynamicModelsRegistry();
  private readonly bbListeners = new Set<
    (entry: BbEntrySummary, event: DomainEvent) => Promise<void> | void
  >();
  private readonly gateCreatedListeners = new Set<(gate: ActionGate) => Promise<void> | void>();
  private readonly gateResolvedListeners = new Set<(gate: ActionGate) => Promise<void> | void>();
  private readonly pushListeners = new Set<(msg: PushNotification) => Promise<void> | void>();
  private readonly conciergeStateListeners = new Set<
    (payload: {
      presenceState: PresenceState;
      holdingUpdatesCount: number;
      nextWakeHint: ConciergeNextWakeHint | null;
      lastSilentReason: SilentReason | null;
      lastSilentAt: number | null;
      lastSilentUserInitiated: boolean;
      quietHoursActive?: boolean;
      typingActive?: boolean;
    }) => Promise<void> | void
  >();
  private readonly contextUsageListeners = new Set<
    (usage: ThreadContextUsage) => Promise<void> | void
  >();
  private readonly activeChatTurns = new Map<string, string>();
  private unsubscribeActiveChatTrace: (() => void) | null = null;
  readonly db: BunSqliteDB;
  readonly blobs: BlobStore;
  readonly attachments: ChatAttachmentService;
  private readonly inflightAttachmentIds = new Set<string>();
  readonly outbox: OutboxService;
  readonly idempotency: MutationIdempotencyService;
  readonly bb: UnifiedBlackboard;
  readonly workspace: WorkspaceService;
  readonly inbox: InboxService;
  readonly memoryDistill: MemoryDistillService;
  readonly wakeups: WakeupService;
  private readonly workflowListeners = new Set<(frame: WorkflowFrame) => void>();
  readonly chat: ChatService;
  readonly traces: ExecutionTraceService;
  readonly originMessages: OriginMessageService;
  readonly conciergeState: ConciergeStateService;
  readonly urlWatches: UrlWatchService;
  readonly runnerOfflineAlertMs?: number;
  readonly agents: AgentConfigService;
  readonly packages: AgentPackageService;
  readonly taskRuns: TaskRunService;
  readonly jobs: RunnerJobService;
  readonly jobExecutor: DaemonJobExecutor;
  readonly leases: WriteLeaseService;
  readonly worktrees: GitWorktreeManager;
  readonly comments: DocCommentService;
  readonly rules: ReviewRuleService;
  readonly reports: ReportCadenceService;
  readonly gates: ActionGateService;
  readonly receipts: ExecutionReceiptService;
  readonly llmConfig: LlmConfigService;
  readonly budget: BudgetService;
  readonly notificationPolicy: NotificationPolicyService;
  readonly imChannels: ImChannelService;
  readonly imIngress: ImIngressManager;
  readonly pushedNotifications: PushNotification[] = [];

  private constructor(opts: LocalOrchestratorOptions, db: BunSqliteDB) {
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
    this.db = db;
    this.blobs = opts.blobs ?? new MemoryBlobStore();
    this.outbox = new OutboxService(this.db, { now: this.now });
    this.idempotency = new MutationIdempotencyService(this.db, this.now);
    this.llmConfig = new LlmConfigService(this.db, {
      encryptionSecret: opts.masterSecret,
      fetchImpl: opts.fetchImpl,
      now: this.now,
    });
    this.budget = new BudgetService(this.db, {
      now: this.now,
      defaultTimezone: opts.defaultTimezone,
    });
    this.notificationPolicy = new NotificationPolicyService(this.db, {
      now: this.now,
      defaultTimezone: opts.defaultTimezone,
    });
    this.imChannels = new ImChannelService(this.db, {
      encryptionSecret: opts.masterSecret,
      now: this.now,
    });
    if (opts.onBbWritten) this.bbListeners.add(opts.onBbWritten);
    if (opts.onGateCreated) this.gateCreatedListeners.add(opts.onGateCreated);
    if (opts.onGateResolved) this.gateResolvedListeners.add(opts.onGateResolved);

    this.bb = new UnifiedBlackboard(this.db, {
      now: this.now,
      deferFanoutToOutbox: opts.deferDeliveryToOutbox,
      onEvent: async (event, matched) => {
        if (event.type === "bb.written") {
          const payload = event.payload as {
            uri: string;
            title: string;
            rev: number;
            bbSeq: number;
            contentHash: string;
            tags: string[];
            projectId: string | null;
            docKind: BbEntrySummary["docKind"];
            updatedBy: string;
          };
          const summary: BbEntrySummary = {
            uri: payload.uri,
            title: payload.title,
            tags: payload.tags,
            rev: payload.rev,
            bbSeq: payload.bbSeq,
            contentHash: payload.contentHash ?? "",
            projectId: payload.projectId ?? null,
            docKind: payload.docKind ?? "global",
            updatedBy: payload.updatedBy,
            updatedAt: event.createdAt,
          };
          for (const listener of this.bbListeners) {
            await listener(summary, event);
          }
        }
        // 非延迟模式下即时扇出；若中途失败，outbox 仍保持 pending 供崩溃后补送
        for (const sub of matched) {
          await this.delivery.deliverSubscriptionWake(sub, event.id, event.payload);
        }
      },
    });

    this.chat = new ChatService(db, this.now);
    this.attachments = new ChatAttachmentService(db, this.blobs, this.bb, this.now);
    this.traces = new ExecutionTraceService(db, this.now);
    this.unsubscribeActiveChatTrace = this.traces.subscribe((target, chunk) => {
      if (!("threadId" in target)) return;
      const terminal =
        chunk.kind === "finished" ||
        (chunk.kind === "state" &&
          (chunk.state === "idle" || chunk.state === "done" || chunk.state === "aborted"));
      if (terminal) {
        if (this.activeChatTurns.get(target.threadId) === target.turnId) {
          this.activeChatTurns.delete(target.threadId);
        }
      } else {
        this.activeChatTurns.set(target.threadId, target.turnId);
      }
    });
    const store = new WorkflowStore(db, this.now, (frames, deliveries) => {
      for (const frame of frames) {
        for (const listener of this.workflowListeners) listener(frame);
        if (!this.draining && !this.closed && this.messaging) {
          if (frame.type === "inbox.updated" && frame.entity === "plan") {
            const p = this.messaging
              .notifyInboxPlanDraft(frame.id)
              .catch(() => {})
              .finally(() => this.pendingReplies.delete(p));
            this.pendingReplies.add(p);
          } else if (frame.type === "task.updated") {
            const p = this.messaging
              .notifyTaskInReview(frame.taskId)
              .catch(() => {})
              .finally(() => this.pendingReplies.delete(p));
            this.pendingReplies.add(p);
          }
        }
      }
      for (const type of deliveries) this.wakeDeliveries(type);
    });
    const controlDataDir =
      opts.controlDataDir ??
      (opts.dbPath && opts.dbPath !== ":memory:" ? dirname(opts.dbPath) : undefined);
    this.controlDataDir = controlDataDir ? resolve(controlDataDir) : undefined;
    const sandboxRoot =
      opts.sandboxRoot ??
      (controlDataDir ? join(controlDataDir, "sandboxes") : join(tmpdir(), "pipa-worktrees"));
    this.worktrees = new GitWorktreeManager({
      sandboxRoot,
      controlDataDir,
      workdirAliases: opts.acp?.workdirs,
    });
    this.workspace = new WorkspaceService(this.db, this.bb, this.now, store, this.worktrees);
    this.inbox = new InboxService(this.workspace.graph, opts.defaultTimezone);
    this.memoryDistill = new MemoryDistillService(this.db, {
      ...opts.memoryDistill,
      now: this.now,
    });
    this.wakeups = new WakeupService(store, opts.defaultTimezone);
    this.originMessages = new OriginMessageService(this.db, this.now);
    this.conciergeState = new ConciergeStateService(this.db, {
      ...opts.conciergeStateOptions,
      now: this.now,
    });
    this.runnerOfflineAlertMs = opts.runnerOfflineAlertMs;
    this.urlWatches = new UrlWatchService(this.db, {
      ...opts.watchOptions,
      now: this.now,
      encryptionSecret: opts.masterSecret,
      fetchImpl: opts.fetchImpl,
      secrets: opts.secrets,
    }, store);
    this.agents = new AgentConfigService(db, opts.masterSecret);
    this.packages = new AgentPackageService(this.agents);
    this.leases = new WriteLeaseService(this.db, this.now, {
      onReleased: () => {
        this.wakeDeliveries("task.dispatch");
        this.wakeRetries();
      },
    });
    this.taskRuns = new TaskRunService(this.db, this.now, store, this.leases);
    this.jobs = new RunnerJobService(this.db, this.now);
    this.sandbox =
      opts.sandbox ??
      new BunSandboxHost({
        workspaceRoot: sandboxRoot,
        controlDataDir,
        workdirAliases: opts.acp?.workdirs,
      });
    this.comments = new DocCommentService(this.db, this.now);
    this.rules = new ReviewRuleService(this.db, this.now);
    this.receipts = new ExecutionReceiptService(this.db, this.now);

    this.reports = new ReportCadenceService(
      {
        db: this.db,
        bb: this.bb,
        taskRuns: this.taskRuns,
        comments: this.comments,
        rules: this.rules,
      },
      {
        now: this.now,
        onReportReadyForReview: async (report, cadence) => {
          await this.messaging.dispatchPush(
            {
              title: `周期汇报待审：${cadence.name} · ${report.periodKey}`,
              body: `文档 ${report.docUri} 已完成 0-Token 漏档核对（${report.auditResult?.clean ? "齐全" : `发现 ${report.auditResult?.gaps.length ?? 0} 项提醒`}），请前往审阅并确认锁版。`,
              urgency: "normal",
              reportId: report.id,
            },
            cadence.reviewPolicy.imChannels,
          );
        },
      },
    );

    this.gates = new ActionGateService(this.db, {
      now: this.now,
      onCreated: async (gate) => {
        for (const listener of this.gateCreatedListeners) {
          await listener(gate);
        }
      },
      onPush: async (msg) => {
        await this.messaging.dispatchPush(msg, undefined, { bypassKind: "action_gate" });
      },
      onResolved: async (gate, verifiedPayload) => {
        for (const listener of this.gateResolvedListeners) {
          await listener(gate);
        }
        if (!gate.taskId) {
          if (gate.focusId.startsWith("run:")) {
            this.bridge.resolved(gate);
            this.wakeRetries();
          }
          return;
        }
        if (gate.focusId.startsWith("run:")) {
          return this.runner.resumeGate(gate.focusId.slice(4), gate.id, {
            decision: gate.status === "approved" ? "approved" : "rejected",
            verifiedPayload, resolution: gate.resolution ?? undefined,
          });
        }
        const concierge = gate.focusId.startsWith("thread:")
          ? await this.threadSession(await this.chat.get(gate.focusId.slice(7)))
          : await this.getConcierge();
        await concierge.runtime.signalGate(gate.taskId, gate.id, {
          decision: gate.status === "approved" ? "approved" : "rejected",
          verifiedPayload,
          resolution: gate.resolution ?? undefined,
        });
      },
    }, store);
    this.mcp = new McpClientManager({
      agents: this.agents, receipts: this.receipts, blobs: this.blobs, bb: this.bb, fetchImpl: opts.fetchImpl,
    });
    const host = createRuntimeHost({
      agents: this.agents, mcp: this.mcp, piDir: opts.piDir,
      context: (id, threadId) => this.runtimeContext(id, threadId),
    });
    this.registry = host.registry;
    this.sessions = createChatSessions(this, opts, this.dynamicModels, host.openConciergeSession);
    this.messaging = createMessaging(this, opts, this.now, this.pendingReplies, this.pushListeners);
    this.imIngress = new ImIngressManager(this, {
      ...opts.imIngressOptions,
      fetchImpl: opts.fetchImpl,
      transport: opts.imStreamTransport,
      now: this.now,
    });
    this.delivery = createOutboxDelivery(this, this.sessions, this.now, opts);
    if (opts.acp) {
      for (const id of Object.keys(opts.acp.runtimes))
        this.registry.registerAcp(new AcpRuntimeAdapter(id as `acp:${string}`, opts.acp));
    }
    this.bridge = new McpBridge(this, opts.gateWaitMs);
    this.nodes = new RunnerHub(this.db, this.registry, this.now, () => this.wakeRetries());
    this.jobExecutor = new DaemonJobExecutor({
      jobs: this.jobs,
      taskRuns: this.taskRuns,
      workspace: this.workspace,
      traces: this.traces,
      sandbox: this.sandbox,
      sandboxRoot,
      controlDataDir,
      dispatchRemoteJob: (nodeId, payload) => this.nodes.runJob(nodeId, payload),
    });
    this.runner = new RuntimeRunner({
      agents: this.agents,
      workspace: this.workspace,
      rules: this.rules,
      bb: this.bb,
      taskRuns: this.taskRuns,
      registry: this.registry,
      bridge: this.bridge,
      traces: this.traces,
      worktrees: this.worktrees,
      mcpToolSearchThreshold: opts.mcpToolSearchThreshold,
      now: this.now,
      onDeferred: (run, target, gateId) => this.onDeferred(run, target, gateId),
      onRunFinished: async () => {
        await this.checkBudgetAlerts();
      },
    });
  }

  /** 评估当前全局日/月预算，并在首次跨越 80% 软告警或 100% 硬熔断线时发出通知 */
  async checkBudgetAlerts(nowMs = this.now()): Promise<BudgetGuardState> {
    const { state, triggered } = await this.budget.evaluateAndRecordAlerts(nowMs);
    for (const alert of triggered) {
      await this.messaging.dispatchPush(
        {
          title: alert.title,
          body: alert.body,
          urgency: alert.level === "hard_limit" ? "critical" : "normal",
        },
        undefined,
        {
          bypassKind: alert.level === "hard_limit" ? "budget_limit" : undefined,
          isBudgetAlert: true,
        },
      );
    }
    return state;
  }

  // 只唤醒续跑记录，避免递归投递尚在执行的日程。终态后再检查一次，覆盖“刚断线就重连”。
  private wakeRetries() {
    this.wakeDeliveries("runtime.retry");
  }

  private wakeDeliveries(eventType: "runtime.retry" | "concierge.wake" | DeliveryType, currentMs = this.now()) {
    if (this.opts.deferDeliveryToOutbox || this.draining || this.closed) return;
    const delivery = this.outbox.drain(this.delivery.deliverOutboxItem, currentMs, 50, eventType)
      .then(() => {}, () => console.warn("执行唤醒暂未投递，等待下轮检查"))
      .finally(() => this.pendingReplies.delete(delivery));
    this.pendingReplies.add(delivery);
  }

  /** 对话会话从运行态收敛为空闲后，异步补送在会话忙/中途 Steer 期间挂起合批的待审进展 */
  private wakePendingConciergeUpdates(currentMs = this.now()) {
    this.wakeDeliveries("concierge.wake", currentMs);
  }

  onDeferred(run: TaskRun, target: string, gateId?: string) {
    this.wakeRetries();
    if (!gateId && target !== "server") {
      const notification = this.messaging.dispatchPush({
        title: "任务等待执行节点上线", body: `${target} · ${run.taskId}，重连后将自动补跑`,
        urgency: "normal", projectId: run.projectId,
      }).catch(() => console.warn("等待节点提醒发送失败，任务已进入待办"))
        .finally(() => this.pendingReplies.delete(notification));
      this.pendingReplies.add(notification);
    }
  }

  /** 对 unknown_halt 外部回执显式触发穿透 Away 静默的安全提醒 */
  async notifyUnknownHalt(receipt: ExecutionReceipt): Promise<void> {
    await this.messaging.dispatchPush(
      {
        title: `外部动作回执未知（已止血 0 重发）：${receipt.action}`,
        body: `gate=${receipt.gateId} receipt=${receipt.id}，请前往 Now 人工核实。`,
        urgency: "critical",
        gateId: receipt.gateId,
        payloadHash: receipt.payloadHash,
      },
      undefined,
      { bypassKind: "unknown_halt" },
    );
  }

  async emitConciergeState(): Promise<void> {
    if (this.conciergeStateListeners.size === 0) return;
    const nowMs = this.now();
    const [snap, quietHoursActive] = await Promise.all([
      this.conciergeState.getSnapshot(nowMs),
      this.notificationPolicy.isQuietHoursActive(nowMs),
    ]);
    const payload = {
      presenceState: snap.presenceState,
      holdingUpdatesCount: snap.holdingUpdatesCount,
      nextWakeHint: snap.nextWakeHint,
      lastSilentReason: snap.lastSilentReason,
      lastSilentAt: snap.lastSilentAt,
      lastSilentUserInitiated: snap.lastSilentUserInitiated,
      quietHoursActive,
      typingActive: this.conciergeState.isTypingActive(nowMs),
    };
    for (const listener of this.conciergeStateListeners) {
      await listener(payload);
    }
  }

  /** 更新 Web 输入框打字礼让心跳；停止输入且不在免打扰时段时触发合批吐出暂存更新 */
  async setTypingState(
    input: TypingHeartbeatInput,
    nowMs = this.now(),
  ): Promise<TypingHeartbeatResult> {
    const policy = await this.notificationPolicy.getPolicy();
    const res = this.conciergeState.setTyping(
      {
        threadId: input.threadId,
        typing: Boolean(input.typing),
        ttlMs: input.ttlMs ?? policy.typingYieldTtlMs,
      },
      nowMs,
    );
    if (res.wasTyping && !res.typingActive) {
      const quietHoursActive = await this.notificationPolicy.isQuietHoursActive(nowMs);
      if (!quietHoursActive) {
        const woke = await this.conciergeState.checkAndEnqueueDueWake(nowMs, {
          quietHoursActive: false,
          typingActive: false,
          forceFlushQuiet: true,
        });
        if (woke && !this.opts.deferDeliveryToOutbox) {
          await this.drainOutbox(nowMs);
        }
      }
    }
    if (res.wasTyping !== res.typingActive) {
      await this.emitConciergeState();
    }
    return { typingActive: res.typingActive, expiresAt: res.expiresAt };
  }

  isThreadRunning(threadId: string): boolean {
    return this.activeChatTurns.has(threadId);
  }

  /** 判断当前是否有活跃会话轮次，避免闲时记忆提炼与前台对话争抢 */
  isSystemBusyForDistill(): boolean {
    return this.activeChatTurns.size > 0;
  }

  /** 执行受控只读记忆提炼分析，产出仅落入 Inbox 待人审阅，绝不私自覆盖 bb://memory/* */
  async executeMemoryDistillJob(input: {
    windowStartMs: number;
    windowEndMs: number;
    triggerKind: MemoryDistillTriggerKind;
    compactionId?: string | null;
    manual?: boolean;
  }): Promise<MemoryDistillRunResult> {
    const nowMs = this.now();
    try {
      const evidence = await this.memoryDistill.collectEvidence(
        input.windowStartMs,
        input.windowEndMs,
      );
      if (!evidence.hasEvidence) {
        await this.memoryDistill.markCompleted({
          windowEndMs: input.windowEndMs,
          compactionId: input.compactionId,
          proposalsCreated: 0,
          skippedDuplicates: 0,
          skippedInvalid: 0,
          nowMs,
        });
        return {
          queued: false,
          ran: true,
          reason: "no_new_evidence",
          triggerKind: input.triggerKind,
          proposalsCreated: 0,
          skippedDuplicates: 0,
          skippedInvalid: 0,
          windowStartMs: input.windowStartMs,
          windowEndMs: input.windowEndMs,
        };
      }

      const memSummaries = await this.bb.list({ prefix: "bb://memory/", limit: 40 });
      const existingMemories = [];
      for (const summary of memSummaries) {
        const read = await this.bb.read(summary.uri);
        if (!read) continue;
        existingMemories.push({
          uri: read.entry.uri,
          rev: read.entry.rev,
          versionToken: read.entry.versionToken,
          memoryLayer: read.entry.memoryLayer ?? null,
          body: read.entry.body,
        });
      }
      const dismissedHints = await this.memoryDistill.listDismissedHints(30);

      const conciergeRole = await this.sessions.lead();
      const modelRef = conciergeRole?.modelRef
        ? parseModelRef(conciergeRole.modelRef)
        : this.opts.modelsForProject
          ? (this.opts.defaultModel ?? FAKE_MODEL_REF)
          : this.dynamicModels.getActiveModelRef();
      const models = this.opts.modelsForProject
        ? this.opts.modelsForProject("personal-ops")
        : this.dynamicModels.models;

      const outcome = await runMemoryDistillAnalysis({
        models,
        modelRef,
        evidence,
        existingMemories,
        dismissedHints,
        nowMs,
      });

      if (!outcome.executed) {
        await this.memoryDistill.markFailed(
          outcome.reason === "model_unconfigured" ? "未配置可用模型，跳过记忆提炼" : "记忆提炼未执行",
          nowMs,
        );
        return {
          queued: false,
          ran: false,
          reason: outcome.reason ?? "skipped",
          triggerKind: input.triggerKind,
          proposalsCreated: 0,
          skippedDuplicates: 0,
          skippedInvalid: 0,
          windowStartMs: input.windowStartMs,
          windowEndMs: input.windowEndMs,
        };
      }

      let proposalsCreated = 0;
      let skillProposalsCreated = 0;
      let skippedDuplicates = 0;
      let skippedInvalid = outcome.invalidCount;

      for (const candidate of outcome.proposals) {
        try {
          const res = await this.inbox.createMemoryProposal(
            {
              targetUri: candidate.targetUri,
              title: candidate.title,
              rationale: candidate.rationale,
              proposedBody: candidate.proposedBody,
              sourceRefs: candidate.sourceRefs,
              triggerKind: input.triggerKind,
            },
            this.bb,
          );
          if (res.created) proposalsCreated += 1;
          else skippedDuplicates += 1;
        } catch {
          skippedInvalid += 1;
        }
      }

      // 复用 P1-1a 闲时与冷却管线：仅当窗口内存在新增成功 TaskRun 或示教轨迹时触发只读技能沉淀分析
      let skillUsageTriggered = false;
      if (evidence.taskRuns.length > 0 || evidence.teachTraces.length > 0) {
        const skillEvidence = await this.memoryDistill.collectRecentSkillContext(
          input.windowStartMs,
          input.windowEndMs,
        );
        const skillSummaries = await this.bb.list({ prefix: "bb://skills/", limit: 50 });
        const existingSkills = [];
        for (const summary of skillSummaries) {
          const read = await this.bb.read(summary.uri);
          if (!read) continue;
          const slugFromUri = read.entry.uri.replace(/^bb:\/\/skills\//, "").replace(/\.md$/i, "");
          existingSkills.push({
            uri: read.entry.uri,
            slug: normalizeSkillSlug(slugFromUri),
            rev: read.entry.rev,
            versionToken: read.entry.versionToken,
            body: read.entry.body,
          });
        }
        const dismissedSkillHints = await this.memoryDistill.listDismissedSkillHints(30);
        const skillOutcome = await runSkillDistillAnalysis({
          models,
          modelRef,
          evidence: skillEvidence,
          existingSkills,
          dismissedHints: dismissedSkillHints,
          nowMs,
        });
        if (skillOutcome.executed) {
          skillUsageTriggered = Boolean(skillOutcome.usage);
          skippedInvalid += skillOutcome.invalidCount;
          for (const candidate of skillOutcome.proposals) {
            try {
              const res = await this.inbox.createSkillProposal(
                {
                  slug: candidate.slug,
                  name: candidate.name,
                  description: candidate.description,
                  triggerScenarios: candidate.triggerScenarios,
                  injectMode: candidate.injectMode,
                  rationale: candidate.rationale,
                  contentMd: candidate.contentMd,
                  sourceRefs: candidate.sourceRefs,
                  triggerKind: input.triggerKind === "manual" ? "manual" : "idle_schedule",
                },
                this.bb,
              );
              if (res.created) skillProposalsCreated += 1;
              else skippedDuplicates += 1;
            } catch {
              skippedInvalid += 1;
            }
          }
        }
      }

      await this.memoryDistill.markCompleted({
        windowEndMs: input.windowEndMs,
        compactionId: input.compactionId,
        proposalsCreated: proposalsCreated + skillProposalsCreated,
        skippedDuplicates,
        skippedInvalid,
        nowMs: this.now(),
      });

      if (outcome.usage || skillUsageTriggered) {
        await this.checkBudgetAlerts();
      }

      return {
        queued: false,
        ran: true,
        triggerKind: input.triggerKind,
        proposalsCreated,
        skillProposalsCreated,
        skippedDuplicates,
        skippedInvalid,
        windowStartMs: input.windowStartMs,
        windowEndMs: input.windowEndMs,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.memoryDistill.markFailed(msg, this.now());
      throw err;
    }
  }

  /** 基于示教轨迹生成可编辑 SKILL.md 草稿预览（不直接落盘 bb://skills/，须经人审 approve） */
  async generateTeachDraft(input: {
    traceUri: string;
    title?: string;
    skillSlug?: string;
  }): Promise<TeachDraftResult> {
    const read = await this.bb.read(input.traceUri);
    if (!read) {
      throw new Error(`未找到示教轨迹：${input.traceUri}`);
    }
    const meta = parseTeachTraceMeta(
      read.entry.uri,
      read.entry.title,
      read.entry.body,
      read.entry.rev,
      read.entry.updatedAt,
    );
    const title = input.title?.trim() || meta.title;
    const skillSlug = normalizeSkillSlug(input.skillSlug?.trim() || meta.skillSlug || title);
    const skillUri = buildSkillDocUri(skillSlug);
    const existingSkill = (await this.bb.read(skillUri))?.entry ?? null;
    const baseVersionToken = existingSkill?.versionToken ?? "new";
    const baseRev = existingSkill?.rev ?? 0;

    const conciergeRole = await this.sessions.lead();
    const modelRef = conciergeRole?.modelRef
      ? parseModelRef(conciergeRole.modelRef)
      : this.opts.modelsForProject
        ? (this.opts.defaultModel ?? FAKE_MODEL_REF)
        : this.dynamicModels.getActiveModelRef();
    const models = this.opts.modelsForProject
      ? this.opts.modelsForProject(meta.projectId || "personal-ops")
      : this.dynamicModels.models;

    const outcome = await runTeachDraftAnalysis({
      models,
      modelRef,
      traceUri: read.entry.uri,
      title,
      skillSlug,
      traceBody: read.entry.body,
      existingSkillBody: existingSkill?.body ?? null,
      nowMs: this.now(),
    });
    if (outcome.usage) {
      await this.checkBudgetAlerts();
    }
    const finalSlug = normalizeSkillSlug(outcome.slug || skillSlug);
    const finalSkillUri = buildSkillDocUri(finalSlug);
    const finalExisting = finalSkillUri === skillUri ? existingSkill : (await this.bb.read(finalSkillUri))?.entry ?? null;
    return {
      traceUri: read.entry.uri,
      skillUri: finalSkillUri,
      slug: finalSlug,
      name: outcome.name,
      description: outcome.description,
      injectMode: outcome.injectMode,
      triggerScenarios: outcome.triggerScenarios,
      baseVersionToken: finalExisting?.versionToken ?? baseVersionToken,
      baseRev: finalExisting?.rev ?? baseRev,
      contentMd: outcome.contentMd,
      executed: outcome.executed,
      ...(outcome.reason ? { reason: outcome.reason } : {}),
    };
  }

  /** 手动触发一次只读记忆提炼分析（可选 wait=true 立即执行并返回统计结果） */
  async runMemoryDistillNow(opts?: { force?: boolean; wait?: boolean }): Promise<MemoryDistillRunResult> {
    const nowMs = this.now();
    const budgetState = await this.budget.getGuardState(nowMs);
    if (budgetState.hardCircuitOpen && !budgetState.config.allowManualWhenExceeded) {
      throw new Error(
        `BUDGET_EXCEEDED：${budgetState.warningMessage ?? "已达到全局预算上限，当前配置禁止手动触发记忆提炼"}`,
      );
    }
    const queued = await this.memoryDistill.evaluateAndEnqueueDue(nowMs, {
      force: opts?.force ?? true,
      triggerKind: "manual",
      skipIdleCheck: true,
    });
    if (!queued.queued) return queued;
    if (opts?.wait === false || this.opts.deferDeliveryToOutbox) {
      if (!this.opts.deferDeliveryToOutbox) {
        this.wakeDeliveries("memory.distill", nowMs);
      }
      return queued;
    }
    const state = await this.memoryDistill.getState();
    const res = await this.executeMemoryDistillJob({
      windowStartMs: queued.windowStartMs ?? 0,
      windowEndMs: queued.windowEndMs ?? nowMs,
      triggerKind: "manual",
      compactionId: state.pendingCompactionId,
      manual: true,
    });
    if (queued.jobId) {
      await this.db.run(
        `UPDATE outbox SET status = 'delivered', attempts = attempts + 1, delivered_at = ?
         WHERE idempotency_key = ? AND status != 'delivered'`,
        [this.now(), queued.jobId],
      );
    }
    return { ...res, jobId: queued.jobId };
  }

  async ensureProjectThread(projectId: string): Promise<ChatThread> {
    const id = `project:${projectId}`;
    await this.db.run(
      `INSERT OR IGNORE INTO chat_threads(id, scope, project_id, title, is_default, created_at)
       VALUES (?, ?, ?, '项目对话', 1, ?)`,
      [id, id, projectId, this.now()],
    );
    return this.chat.get(id);
  }

  async getThreadSession(threadId: string) {
    const thread = await this.chat.get(threadId);
    return this.sessions.threadSession(thread);
  }

  async emitContextUsage(usage: ThreadContextUsage): Promise<void> {
    if (this.contextUsageListeners.size === 0) return;
    for (const listener of this.contextUsageListeners) {
      await listener(usage);
    }
  }

  setPresenceContext(ctx: AggregatedPresenceContext): void {
    this.conciergeState.setViewContext(ctx);
  }

  async recordUserActivity(nowMs = this.now(), opts?: { deferDrain?: boolean }) {
    this.conciergeState.clearTyping();
    const res = await this.conciergeState.recordUserActivity(nowMs);
    const idleTargets = await this.db.query<{ target: string }>(
      `SELECT DISTINCT target FROM schedules WHERE status = 'active' AND kind = 'idle'`,
    );
    for (const row of idleTargets) {
      if (!row.target.startsWith("project:")) continue;
      const pid = row.target.slice("project:".length);
      await this.projectAlarms(pid).schedules.deferIdleSchedules(nowMs);
    }
    if (res.triggeredWake === "catch_up" && !this.opts.deferDeliveryToOutbox) {
      if (opts?.deferDrain) {
        this.wakePendingConciergeUpdates(nowMs);
      } else {
        await this.drainOutbox(nowMs);
      }
    }
    await this.emitConciergeState();
    return res;
  }

  async flushHolding(nowMs = this.now()) {
    const res = await this.conciergeState.triggerManualFlush(nowMs);
    if (res.wakeEnqueued && !this.opts.deferDeliveryToOutbox) {
      await this.drainOutbox(nowMs);
    }
    await this.emitConciergeState();
    return res;
  }

  async createTask(input: TaskCreateParams, mutationId: string, receipt?: MutationReceipt) {
    const projectId = input.projectId ?? "personal-ops";
    const actor = input.actor === "agent" ? "agent" : "human";
    const mode = input.dispatchMode ?? "auto_lead";
    return this.workspace.createTask({
      projectId, title: input.title, roleId: input.roleId, priority: input.priority,
      note: input.note, requestText: input.requestText, briefMd: input.briefMd,
      parentTaskId: input.parentTaskId, stage: input.stage, blockedBy: input.blockedBy,
      requiredChecks: input.requiredChecks, prRef: input.prRef, autonomyMode: input.autonomyMode,
      requiresHumanReview: input.requiresHumanReview, outcomeAt: input.outcomeAt, actor, updatedBy: actor,
      status: mode === "backlog_only" && actor === "human" ? "todo" : input.status,
      dispatchMode: actor === "human" ? mode : undefined, receipt,
      origin: actor === "human" ? { channel: "web", actorKind: "human", senderRef: "human:web",
        body: input.requestText || input.briefMd || input.title, idempotencyKey: `task-origin:${mutationId}` } : undefined,
    });
  }

  /** 补送所有未投递的 Outbox 记录（崩溃重启后自动恢复，不丢任何定时唤醒或跨项目联动） */
  async drainOutbox(currentMs = this.now()): Promise<{ delivered: number; failed: number }> {
    return this.outbox.drain(this.delivery.deliverOutboxItem, currentMs);
  }

  subscribeRealtime(listeners: {
    onWorkflow?: (frame: WorkflowFrame) => void;
    onBbWritten?: (entry: BbEntrySummary, event: DomainEvent) => Promise<void> | void;
    onGateCreated?: (gate: ActionGate) => Promise<void> | void;
    onGateResolved?: (gate: ActionGate) => Promise<void> | void;
    onPush?: (msg: PushNotification) => Promise<void> | void;
    onConciergeState?: (payload: {
      presenceState: PresenceState;
      holdingUpdatesCount: number;
      nextWakeHint: ConciergeNextWakeHint | null;
      lastSilentReason: SilentReason | null;
      lastSilentAt: number | null;
      lastSilentUserInitiated: boolean;
      quietHoursActive?: boolean;
      typingActive?: boolean;
    }) => Promise<void> | void;
    onContextUsage?: (usage: ThreadContextUsage) => Promise<void> | void;
  }): void {
    if (listeners.onWorkflow) this.workflowListeners.add(listeners.onWorkflow);
    if (listeners.onBbWritten) this.bbListeners.add(listeners.onBbWritten);
    if (listeners.onGateCreated) this.gateCreatedListeners.add(listeners.onGateCreated);
    if (listeners.onGateResolved) this.gateResolvedListeners.add(listeners.onGateResolved);
    if (listeners.onPush) this.pushListeners.add(listeners.onPush);
    if (listeners.onConciergeState) this.conciergeStateListeners.add(listeners.onConciergeState);
    if (listeners.onContextUsage) this.contextUsageListeners.add(listeners.onContextUsage);
  }

  static async open(opts: LocalOrchestratorOptions = {}): Promise<PipaLocalOrchestrator> {
    if (opts.piDir) {
      await mkdir(opts.piDir, { recursive: true });
    }
    const db = new BunSqliteDB(opts.dbPath ?? ":memory:");
    await applyCoreMigrations(db);
    const orch = new PipaLocalOrchestrator(opts, db);
    await orch.nodes.resetPresence();
    await orch.workspace.ensureEvergreenProject();
    await orch.reloadLlmProviders();
    await orch.runner.recover(orch.now());
    // 冷启动自动发现并武装所有活跃日程（无人打开项目也能准时触发）
    await orch.discoverActiveSchedules();
    if (opts.autoStartImIngress !== false) {
      await orch.syncImIngress();
    }
    if (opts.autoDrainOnOpen !== false && !opts.deferDeliveryToOutbox) {
      // 主管派活可能等待人工审批。必须先让服务能够接收审批，补送仍跟随停机排水。
      const asyncTypes: DeliveryType[] = ["task.dispatch", "inbox.plan", "inbox.collect", "wakeup.fired", "memory.distill"];
      await orch.outbox.drain(orch.delivery.deliverOutboxItem, orch.now(), 50, { except: asyncTypes });
      for (const type of asyncTypes) orch.wakeDeliveries(type);
    }
    return orch;
  }

  /** 冷启动自动发现 SQLite 中所有存在活跃日程的项目，逐一武装闹钟（无需启动每项目常驻主管会话） */
  async discoverActiveSchedules(): Promise<string[]> {
    const rows = await this.db.query<{ target: string }>(
      `SELECT DISTINCT target FROM schedules
       WHERE status = 'active' AND next_fire_at IS NOT NULL`,
    );
    const opened: string[] = [];
    for (const row of rows) {
      if (!row.target.startsWith("project:")) continue;
      const projectId = row.target.slice("project:".length);
      const alarms = this.projectAlarms(projectId);
      await alarms.schedules.armNext();
      opened.push(projectId);
    }
    return opened;
  }

  async resolveRole(roleIdOrSlug: string): Promise<AgentRole | null> {
    const direct = await this.agents.getRole(roleIdOrSlug);
    if (direct) return direct;
    const all = await this.agents.listRoles();
    return all.find((r) => r.slug === roleIdOrSlug) ?? null;
  }

  private threadSession(thread: ChatThread) {
    return this.sessions.threadSession(thread);
  }

  private threadState(threadId = "concierge") {
    return threadId === "concierge" ? this.conciergeState :
      new ConciergeStateService(this.db, { ...this.opts.conciergeStateOptions, now: this.now }, threadId);
  }

  async projectDetail(id: string, signal?: AbortSignal): Promise<ProjectDetail | null> {
    const project = await this.workspace.getProject(id);
    if (!project) return null;
    const [leadRole, taskStats, documents, threads, roles, repoRoot] = await Promise.all([
      this.sessions.lead(project.leadRoleId), this.chat.taskStats(id),
      this.bb.list({ projectId: id, limit: 500 }), this.chat.list(`project:${id}`),
      this.agents.listRoles(), projectLeadRepoRoot(project, this.worktrees, signal),
    ]);
    return { project, leadRole, taskStats, documents, threads,
      permissionSummary: projectPermissionSummary(project, leadRole, roles, !!repoRoot) };
  }

  async listChatMessages(threadId: string, limit = 50) {
    await this.chat.get(threadId);
    limit = Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.trunc(limit))) : 50;
    const messages = await this.threadState(threadId).listMessagesWithCompactions(limit);
    if (threadId === "concierge" && !messages.length) {
      // v3.2 尚无结构化消息时仍可从原本的持久会话读取。
      const role = await this.sessions.lead();
      if (role?.enabled) return (await this.getConcierge()).runtime.listMessages(undefined, limit);
    }
    return this.traces.withMessages(messages);
  }

  /** 读取线程实时上下文占用率（已打开会话直接实测，未打开空线程零副作用返回 0%） */
  async getChatContextUsage(threadId: string): Promise<ThreadContextUsage> {
    const thread = await this.chat.get(threadId);
    const open = await this.sessions.getOpenSession(thread.id);
    if (open) {
      return open.runtime.getContextUsage();
    }

    const state = this.threadState(thread.id);
    const [stats, recentMsgs] = await Promise.all([
      state.getCompactionStats(),
      state.listMessages(50),
    ]);
    if (recentMsgs.length > 0 || stats.count > 0) {
      try {
        const unit = await this.threadSession(thread);
        return await unit.runtime.getContextUsage();
      } catch {
        // 角色停用或会话不可打开时安全降级为基于 SQLite 历史的估算视图
      }
    }

    const project = thread.projectId ? await this.workspace.getProject(thread.projectId) : null;
    const role = await this.sessions.lead(project?.leadRoleId);
    const modelRef = role?.modelRef
      ? parseModelRef(role.modelRef)
      : this.opts.modelsForProject
        ? (this.opts.defaultModel ?? FAKE_MODEL_REF)
        : this.dynamicModels.getActiveModelRef();
    const models = this.opts.modelsForProject
      ? this.opts.modelsForProject(thread.projectId ?? "personal-ops")
      : this.dynamicModels.models;
    const resolvedModel = models.getModel(modelRef.provider, modelRef.modelId);
    const contextWindow =
      resolvedModel?.contextWindow && resolvedModel.contextWindow > 0
        ? Math.floor(resolvedModel.contextWindow)
        : DEFAULT_FALLBACK_MODEL_METADATA.contextWindow;
    const cfg = resolveCompactionConfig(this.opts.compaction);
    const cutoffTs = stats.latest?.createdAt ?? Number.NEGATIVE_INFINITY;
    const activeMsgs = recentMsgs.filter((m) => m.createdAt > cutoffTs);
    const baseTokens = stats.latest ? stats.latest.postTokens : 0;
    const tailChars = activeMsgs.reduce((acc, m) => acc + m.text.length, 0);
    const contextTokens = Math.round(baseTokens + Math.ceil(tailChars / 3.5));
    const ratio = contextWindow > 0 ? contextTokens / contextWindow : 0;

    return {
      threadId: thread.id,
      modelRef: `${modelRef.provider}/${modelRef.modelId}`,
      contextTokens,
      contextWindow,
      ratio,
      source: "estimated",
      softThresholdRatio: cfg.softThresholdRatio ?? DEFAULT_SOFT_THRESHOLD_RATIO,
      hardThresholdRatio: cfg.hardThresholdRatio ?? DEFAULT_HARD_THRESHOLD_RATIO,
      level: classifyContextLevel(ratio, cfg.softThresholdRatio, cfg.hardThresholdRatio),
      activeMessageCount: activeMsgs.length + (stats.latest ? 1 : 0),
      hasCompaction: stats.count > 0,
      compactionCount: stats.count,
      lastCompaction: stats.latest,
      updatedAt: Math.max(
        recentMsgs.at(-1)?.createdAt ?? 0,
        stats.latest?.createdAt ?? 0,
        thread.updatedAt ?? 0,
      ),
    };
  }

  /** 手动触发 `/compact [focus]` 或一键阶段交接 */
  async compactChat(input: { threadId: string; focus?: string }): Promise<ChatCompactResult> {
    const budgetState = await this.budget.getGuardState(this.now());
    if (budgetState.hardCircuitOpen && !budgetState.config.allowManualWhenExceeded) {
      throw new Error(
        `BUDGET_EXCEEDED：${budgetState.warningMessage ?? "已达到全局预算上限，当前配置禁止继续执行"}`,
      );
    }
    const thread = await this.chat.get(input.threadId);
    const unit = await this.threadSession(thread);
    await this.recordUserActivity();
    return unit.runtime.compactNow({
      focus: input.focus?.trim() || undefined,
      trigger: "manual",
    });
  }

  async sendChat(input: {
    threadId: string;
    turnId: string;
    text?: string;
    attachmentIds?: string[];
    wait?: boolean;
    mode?: "queue" | "steer";
    contextProjectId?: string;
  }): Promise<ChatReceipt> {
    const rawText = typeof input.text === "string" ? input.text : "";
    const attachmentIds = Array.isArray(input.attachmentIds)
      ? [
          ...new Set(
            input.attachmentIds
              .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
              .map((x) => x.trim()),
          ),
        ]
      : [];
    if (!rawText.trim() && attachmentIds.length === 0) {
      throw new Error("对话消息与附件不能同时为空");
    }
    // 手动 `/compact [focus]` 命令拦截：立即落盘阶段交接分段边界，不写入普通模型对话回合
    const compactCmd = attachmentIds.length === 0 ? parseCompactCommand(rawText) : null;
    if (compactCmd) {
      const compactRes = await this.compactChat({
        threadId: input.threadId,
        focus: compactCmd.focus || undefined,
      });
      return {
        threadId: compactRes.threadId,
        turnId: input.turnId,
        submissionId: compactRes.compaction?.id ?? `compact-noop-${input.turnId}`,
        status: "done",
        answerText: compactRes.compacted
          ? `已压缩早期上下文并落盘分段边界${compactCmd.focus ? `（关注焦点：${compactCmd.focus}）` : ""}`
          : (compactRes.reason ?? "当前分段尚无可供压缩的对话上下文"),
        compaction: compactRes.compaction ?? null,
        contextUsage: compactRes.contextUsage,
      };
    }
    const budgetState = await this.budget.getGuardState(this.now());
    if (budgetState.hardCircuitOpen && !budgetState.config.allowManualWhenExceeded) {
      throw new Error(
        `BUDGET_EXCEEDED：${budgetState.warningMessage ?? "已达到全局预算上限，当前配置禁止继续发起执行"}`,
      );
    }
    const thread = await this.chat.get(input.threadId);
    const unit = await this.threadSession(thread);
    const context = input.contextProjectId;

    for (const id of attachmentIds) {
      if (this.inflightAttachmentIds.has(id)) {
        throw new Error(`ATTACHMENT_BOUND：附件正在发送中，请勿重复引用（${id}）`);
      }
    }
    for (const id of attachmentIds) this.inflightAttachmentIds.add(id);

    try {
      const prepared = await this.attachments.prepareForSend({
        attachmentIds,
        threadId: thread.id,
        threadProjectId: thread.projectId,
        contextProjectId: context,
        modelSupportsImages: unit.runtime.supportsImageInput(),
        activeModelLabel: unit.runtime.activeModelLabel(),
      });

      await this.recordUserActivity(this.now(), { deferDrain: input.mode === "steer" });
      const origin = await this.originMessages.record({
        channel: "web",
        actorKind: "human",
        senderRef: "human:web",
        projectId: thread.projectId ?? context ?? null,
        body: rawText,
        attachmentRefs: prepared.originRefs,
        idempotencyKey: `origin:${input.turnId}`,
      });

      const baseModelText = context
        ? rawText
          ? `[项目上下文: ${context}] ${rawText}`
          : `[项目上下文: ${context}]`
        : rawText;
      const combinedModelText = [baseModelText, prepared.textAppendix]
        .filter((s) => s.trim().length > 0)
        .join("\n\n");

      const modelContent: UserInput =
        prepared.images.length > 0
          ? [
              ...(combinedModelText ? [{ type: "text" as const, text: combinedModelText }] : []),
              ...prepared.images,
            ]
          : combinedModelText;

      const displayText =
        attachmentIds.length > 0
          ? rawText
          : context
            ? `[项目上下文: ${context}] ${rawText}`
            : rawText;

      const receipt = await unit.runtime.enqueue({
        idempotencyKey: input.turnId,
        text: displayText,
        content: modelContent,
        attachments: prepared.summaries,
        attachmentIds: prepared.attachments.map((a) => a.id),
        triggerHeader: context ? `human.msg project=${context}` : "human.msg",
        originMessageId: origin.id,
        userInitiated: true,
        mode: input.mode,
        wait: input.wait,
      });
      return {
        threadId: thread.id,
        turnId: input.turnId,
        ...receipt,
        ...(budgetState.warningMessage ? { budgetWarning: budgetState.warningMessage } : {}),
      };
    } finally {
      for (const id of attachmentIds) this.inflightAttachmentIds.delete(id);
    }
  }

  abortChat(threadId: string) {
    return this.sessions.abortChat(threadId);
  }

  getConcierge() {
    return this.sessions.getConcierge();
  }

  reloadConciergeConfig() {
    return this.sessions.reloadConciergeConfig();
  }

  async getConciergeStatus(): Promise<ConciergeStatus> {
    const unit = await this.getConcierge();
    const modelStatus = this.getModelStatus();
    const nowMs = this.now();
    const [workers, wake, quietHoursActive] = await Promise.all([
      this.agents.listRoles(),
      this.conciergeState.getSnapshot(nowMs),
      this.notificationPolicy.isQuietHoursActive(nowMs),
    ]);
    return {
      roleId: unit.roleId,
      roleName: unit.roleName,
      sessionId: unit.sessionId,
      model: modelStatus.defaultModel,
      hasRealModel: modelStatus.hasRealModel,
      availableWorkerRoles: workers
        .filter((r) => r.enabled && r.kind === "worker")
        .map((r) => ({ id: r.id, slug: r.slug, name: r.name, description: r.description })),
      presenceState: wake.presenceState,
      lastUserActivityAt: wake.lastUserActivityAt,
      holdingUpdatesCount: wake.holdingUpdatesCount,
      nextWakeHint: wake.nextWakeHint,
      quietHoursActive,
      typingActive: this.conciergeState.isTypingActive(nowMs),
    };
  }

  reloadLlmProviders() {
    return this.sessions.reloadLlmProviders();
  }

  getModelStatus(): { defaultModel: string; hasRealModel: boolean } {
    if (this.opts.modelsForProject) {
      const m = this.opts.defaultModel ?? FAKE_MODEL_REF;
      return { defaultModel: `${m.provider}/${m.modelId}`, hasRealModel: false };
    }
    return {
      defaultModel: this.dynamicModels.getActiveLabel(),
      hasRealModel: this.dynamicModels.hasConfiguredProvider(),
    };
  }

  /** 打开项目的轻量日程多路复用器，共享全局唯一总管家会话（不新建每项目持久会话） */
  async getOrOpenProject(projectId: string): Promise<ProjectUnit> {
    const alarms = this.projectAlarms(projectId);
    await alarms.schedules.armNext();
    const concierge = await this.getConcierge();
    return { projectId, ...alarms, runtime: concierge.runtime };
  }

  /** 将入站 IM / Webhook 消息统一路由至全局总管家，并在 IM 通道有配置时异步双向回推回复 */
  async handleImInbound(
    projectId: string,
    event: DomainEvent,
    inboxUri: string,
    signal: ExternalSignal,
  ): Promise<void> {
    return this.messaging.handleImInbound(projectId, event, inboxUri, signal);
  }

  replyToIm(signal: ExternalSignal, text: string) {
    return this.messaging.replyToIm(signal, text);
  }

  /** 按 runId 独立取消一条正在运行或排队中的 TaskRun / 受限作业（不误杀同任务其他 Run） */
  async cancelRun(runId: string, reason = "执行已取消"): Promise<TaskRunCancelResult> {
    if (this.jobExecutor.has(runId)) {
      return this.jobExecutor.cancel(runId, reason);
    }
    const job = await this.jobs.get(runId);
    if (job && (job.status === "running" || job.status === "queued")) {
      return this.jobExecutor.cancel(runId, reason);
    }
    return this.runner.cancelRun(runId, reason);
  }

  /** 向运行中且具备 steer 能力的 Worker TaskRun 注入中途纠偏指令（受限作业与已结束/不支持 steer 的运行返回明确错误） */
  async steerRun(runId: string, text: string): Promise<TaskRunSteerResult> {
    const normalizedRunId = runId?.trim();
    if (normalizedRunId) {
      if (this.jobExecutor.has(normalizedRunId) || (await this.jobs.get(normalizedRunId))) {
        throw new Error("STEER_UNSUPPORTED：受限检查/构建作业不支持中途纠偏，请取消后重新运行");
      }
    }
    return this.runner.steerRun(runId, text);
  }

  /**
   * 轻量任务退回/换角重跑（三要素交接：原需求 + 交付文档 + 人工备注与上轮执行摘要）：
   * - 保留原 taskId，不新建重复任务；每次重跑追加一条不可变 task_run，完工停留在 in_review
   * - 先落库 queued 态 TaskRun 并脱离 HTTP 生命周期后台排队执行（默认立即返回 runId + 当前状态）
   * - 仅当显式传 wait=true 时等待后台完成并返回完整 TaskDetail（仍不绑定 HTTP AbortSignal）
   */
  async rerunTask(input: {
    taskId: string;
    roleId?: string | null;
    note?: string;
    instruction?: string;
    workspaceDir?: string;
    idempotencyKey: string;
    wait?: boolean;
    signal?: AbortSignal;
  }): Promise<TaskDetail | TaskRerunLaunchResult> {
    void input.signal;
    const initial = await this.workspace.getTask(input.taskId);
    if (!initial) throw new Error(`未找到任务：${input.taskId}`);
    if (initial.status === "done" || initial.status === "cancelled") {
      throw new Error(`任务已处于终态（${initial.status}），不可直接重跑`);
    }
    const budgetState = await this.budget.getGuardState(this.now());
    if (budgetState.hardCircuitOpen && !budgetState.config.allowManualWhenExceeded) {
      throw new Error(
        `BUDGET_EXCEEDED：${budgetState.warningMessage ?? "已达到全局预算上限，当前配置禁止继续发起重跑"}`,
      );
    }
    const targetRoleRef = input.roleId ?? initial.roleId ?? "researcher";
    const role = await this.resolveRole(targetRoleRef);
    if (!role?.enabled || role.kind !== "worker") {
      throw new Error(`重跑角色不存在、已停用或不是 Worker 角色：${targetRoleRef}`);
    }

    const queueOwnerRunId = await hashPayload(["run", input.idempotencyKey]);
    const existingRun = await this.taskRuns.getRun(queueOwnerRunId);
    if (existingRun) {
      if (input.wait) {
        const task = (await this.workspace.getTask(initial.id))!;
        const runs = await this.taskRuns.listRuns({ taskId: initial.id });
        const originIntentRef = task.originMessageId
          ? await this.originMessages.getIntentRef(task.originMessageId)
          : null;
        const activeWatches = await this.urlWatches.listForTaskDetail(initial.id);
        return { task, runs, originIntentRef, activeWatches };
      }
      const task = (await this.workspace.getTask(initial.id))!;
      const runs = await this.taskRuns.listRuns({ taskId: initial.id });
      return {
        runId: existingRun.id,
        taskId: existingRun.taskId,
        status: existingRun.status,
        queued: existingRun.status === "queued",
        run: existingRun,
        task,
        runs,
      };
    }

    const busyBefore = this.runner.isTaskBusy(initial.id);
    const placeholderText =
      [initial.requestText || initial.title, input.instruction?.trim()].filter(Boolean).join("\n") ||
      initial.title;
    const enqueuedRun = await this.taskRuns.enqueueRun({
      id: queueOwnerRunId,
      humanDispatch: true,
      revisedInstruction: !!input.instruction?.trim() || role.id !== initial.roleId,
      taskId: initial.id,
      projectId: initial.projectId,
      roleId: role.id,
      runtimeId: role.runtimeId,
      nodeId: "server",
      ownerRunId: queueOwnerRunId,
      requestText: placeholderText,
    });

    const jobPromise = this.leases
      .withTaskQueue(initial.id, queueOwnerRunId, async () => {
        const curRun = await this.taskRuns.getRun(queueOwnerRunId);
        if (!curRun || curRun.status !== "queued") {
          const task = (await this.workspace.getTask(initial.id))!;
          const runs = await this.taskRuns.listRuns({ taskId: initial.id });
          const originIntentRef = task.originMessageId
            ? await this.originMessages.getIntentRef(task.originMessageId)
            : null;
          const activeWatches = await this.urlWatches.listForTaskDetail(initial.id);
          return { task, runs, originIntentRef, activeWatches };
        }

        const cur = await this.workspace.getTask(input.taskId);
        if (!cur) throw new Error(`未找到任务：${input.taskId}`);
        if (cur.status === "done" || cur.status === "cancelled") {
          await this.taskRuns.cancelQueuedRun(queueOwnerRunId, `任务已处于终态（${cur.status}），重跑已取消`);
          throw new Error(`任务已处于终态（${cur.status}），不可直接重跑`);
        }
        const effectiveRoleRef = input.roleId ?? cur.roleId ?? "researcher";
        const effectiveRole = await this.resolveRole(effectiveRoleRef);
        if (!effectiveRole?.enabled || effectiveRole.kind !== "worker") {
          await this.taskRuns.cancelQueuedRun(queueOwnerRunId, `重跑角色不可用：${effectiveRoleRef}`);
          throw new Error(`重跑角色不存在、已停用或不是 Worker 角色：${effectiveRoleRef}`);
        }

        const updatedNote = input.note !== undefined ? input.note : cur.note;
        await this.workspace.updateTask(
          cur.id,
          { roleId: effectiveRole.id, note: updatedNote, status: "doing" },
          "human",
        );

        const priorRuns = (await this.taskRuns.listRuns({ taskId: cur.id })).filter(
          (r) => r.id !== queueOwnerRunId && r.status !== "queued",
        );
        const lastRun = priorRuns.at(-1);
        const handoffLines = [
          `## 任务需求`,
          cur.requestText || cur.title,
          `关联交付文档：${cur.docUri}`,
        ];
        if (updatedNote) {
          handoffLines.push("", "## 人工备注 / 退回意见", updatedNote);
        }
        if (input.instruction?.trim()) {
          handoffLines.push("", "## 本轮补充指令", input.instruction.trim());
        }
        if (lastRun) {
          handoffLines.push(
            "",
            `## 上一轮执行参考（run=${lastRun.id}, role=${lastRun.roleId ?? "unknown"}, status=${lastRun.status}）`,
            lastRun.summary || "（无摘要）",
          );
          if (lastRun.artifactUris.length > 0) {
            handoffLines.push(`产物：${lastRun.artifactUris.join(", ")}`);
          }
          if (lastRun.worktreePath) {
            handoffLines.push(
              `隔离工作树：${lastRun.worktreePath}${lastRun.branch ? ` (branch=${lastRun.branch})` : ""}`,
            );
          }
        }
        const handoffText = handoffLines.join("\n");
        const runParams = {
          roleId: effectiveRole.id,
          humanDispatch: true,
          workerOnly: true,
          projectId: cur.projectId,
          taskId: cur.id,
          workspaceDir: input.workspaceDir,
          originMessageId: cur.originMessageId ?? undefined,
          inputText: handoffText,
          triggerHeader: "task.rerun",
          idempotencyKey: input.idempotencyKey,
        };
        const reqHash = await hashPayload(runParams);
        await this.runner.launchPreQueued(runParams, queueOwnerRunId, reqHash, cur.id);

        const task = (await this.workspace.getTask(cur.id))!;
        const runs = await this.taskRuns.listRuns({ taskId: cur.id });
        const originIntentRef = task.originMessageId
          ? await this.originMessages.getIntentRef(task.originMessageId)
          : null;
        const activeWatches = await this.urlWatches.listForTaskDetail(cur.id);
        return { task, runs, originIntentRef, activeWatches };
      })
      .catch(async (err) => {
        const cur = await this.taskRuns.getRun(queueOwnerRunId);
        if (cur?.status === "queued") {
          await this.taskRuns.cancelQueuedRun(
            queueOwnerRunId,
            err instanceof Error ? err.message : String(err),
          );
        }
        throw err;
      });

    if (input.wait) {
      return await jobPromise;
    }

    // 异步模式：后台异常不变成未捕获 Rejection，终态已落库
    void jobPromise.catch(() => {});
    await Promise.resolve();
    const currentRun = (await this.taskRuns.getRun(queueOwnerRunId)) ?? enqueuedRun;
    const task = (await this.workspace.getTask(initial.id))!;
    const runs = await this.taskRuns.listRuns({ taskId: initial.id });
    return {
      runId: currentRun.id,
      taskId: currentRun.taskId,
      status: currentRun.status,
      queued: currentRun.status === "queued" || busyBefore,
      run: currentRun,
      task,
      runs,
    };
  }

  private projectAlarms(projectId: string) {
    const current = this.alarms.get(projectId);
    if (current) return current;
    const target = `project:${projectId}`;
    const alarmHost = new MemoryAlarmHost();

    const schedules = new AlarmMultiplexer({
      target,
      db: this.db,
      alarmHost,
      now: this.now,
      getLastUserActivityAt: async () =>
        (await this.conciergeState.getSnapshot(this.now())).lastUserActivityAt,
      sandbox: this.opts.sandbox,
      deferDeliveryToOutbox: this.opts.deferDeliveryToOutbox,
      readBlackboardScript: async (uri) => {
        const res = await this.bb.read(uri);
        return res?.entry.body ?? null;
      },
      onFire: async (meta, event: DomainEvent) => {
        await this.delivery.deliverScheduleWake(projectId, meta, event);
      },
    });

    const alarms = { schedules, alarmHost };
    this.alarms.set(projectId, alarms);
    return alarms;
  }

  private runtimeContext(projectId: string, threadId?: string): RuntimeContext {
    const { schedules } = this.projectAlarms(projectId);
    return {
      controlDataDir: this.controlDataDir,
      worktrees: this.worktrees,
      projectId, target: `project:${projectId}`,
      dispatch: request => this.runner.run({ ...request, workerOnly: true }),
      resolveRole: (id) => this.resolveRole(id),
      getSchedulesForProject: (pid) => this.projectAlarms(pid).schedules,
      models: this.opts.modelsForProject
        ? this.opts.modelsForProject(projectId)
        : this.dynamicModels.models,
      defaultModel: this.opts.modelsForProject
        ? (this.opts.defaultModel ?? FAKE_MODEL_REF)
        : this.dynamicModels.getActiveModelRef(),
      defaultTimezone: this.opts.defaultTimezone ?? "Asia/Shanghai",
      bb: this.bb,
      workspace: this.workspace, inbox: this.inbox, wakeups: this.wakeups,
      originMessages: this.originMessages,
      conciergeState: this.threadState(threadId),
      searchConversations: (searchOpts) => searchConversationArchives(this.db, searchOpts),
      traces: this.traces,
      urlWatches: this.urlWatches,
      onConciergeStateChanged: () => {
        void this.emitConciergeState();
      },
      onUsageRecorded: async () => {
        await this.checkBudgetAlerts();
      },
      onContextUsageChanged: async (usage) => {
        await this.emitContextUsage(usage);
      },
      onCompactionRecorded: async (compaction) => {
        await this.memoryDistill.noteCompaction(compaction);
      },
      onTurnIdle: () => {
        this.wakePendingConciergeUpdates();
      },
      compaction: this.opts.compaction,
      onImplicitReply: async ({ turnId, text }) => {
        await this.db.run(
          `INSERT INTO events (id, type, target, payload, created_at)
           VALUES (?, 'focus.done', 'hub', ?, ?)`,
          [
            `implicit-${this.now()}-${Math.random().toString(36).slice(2, 8)}`,
            JSON.stringify({
              kind: "concierge.implicit_reply",
              warning: true,
              turnId,
              length: text.length,
            }),
            this.now(),
          ],
        );
      },
      schedules,
      gates: this.gates,
      taskRuns: this.taskRuns,
      reviewRules: this.rules,
      receipts: this.receipts,
      blobs: this.blobs,
      sandbox: this.sandbox,
      secrets: this.opts.secrets,
      fetchImpl: this.opts.fetchImpl,
      messaging: {
        dispatchToTarget: async () => {},
        pushNotify: async (msg) => {
          await this.db.run(
            `INSERT INTO events (id, type, target, payload, created_at)
             VALUES (?, 'focus.done', ?, ?, ?)`,
            [
              `notify-${this.now()}-${Math.random().toString(36).slice(2, 8)}`,
              msg.projectId ? `project:${msg.projectId}` : "hub",
              JSON.stringify({ kind: "notification", ...msg }),
              this.now(),
            ],
          );
          await this.messaging.dispatchPush(msg);
        },
      },
      now: this.now,
      executeExternalAction: this.opts.executeExternalAction,
    };
  }

  /**
   * 触发当前时钟下所有到期活跃日程（即使项目此前从未被打开过，也会自动从 SQLite 发现并打开），
   * 并顺带补送任何待投递 Outbox 记录。
   */
  async tickAlarms(currentMs = this.now()): Promise<ScheduleFireMeta[]> {
    const dueTargets = await this.db.query<{ target: string }>(
      `SELECT DISTINCT target FROM schedules
       WHERE status = 'active' AND next_fire_at IS NOT NULL AND next_fire_at <= ?`,
      [currentMs],
    );
    for (const row of dueTargets) {
      if (!row.target.startsWith("project:")) continue;
      const pid = row.target.slice("project:".length);
      this.projectAlarms(pid);
    }

    const all: ScheduleFireMeta[] = [];
    for (const alarm of this.alarms.values()) {
      const fired = await alarm.schedules.onAlarm(currentMs);
      all.push(...fired);
    }

    // 检查外部 URL 监听到期轮询（0-Token 确定性求值，命中原子写 Outbox）
    await this.urlWatches.tickDue(currentMs);
    // 清理超过 24 小时且未发送的孤儿草稿附件（已绑定历史附件严禁物理删除）
    await this.attachments.cleanupExpiredDrafts(currentMs);
    this.inbox.tick(currentMs);
    this.wakeups.tick(currentMs);

    // 检查 Quiet Wake / Time Limit Wake 单飞入队 Outbox（尊重免打扰时段与打字礼让）
    const quietHoursActive = await this.notificationPolicy.isQuietHoursActive(currentMs);
    const woke = await this.conciergeState.checkAndEnqueueDueWake(currentMs, {
      quietHoursActive,
      typingActive: this.conciergeState.isTypingActive(currentMs),
    });
    if (woke) {
      await this.emitConciergeState();
    }

    // 检查全局日/月预算并触发软告警/硬熔断状态同步
    await this.checkBudgetAlerts(currentMs);

    // 评估闲时记忆自动提炼（空闲 + 冷却 + 有新证据才入队，无新证据 0-Token 跳过）
    await this.memoryDistill.evaluateAndEnqueueDue(currentMs, {
      busy: this.isSystemBusyForDistill(),
    });

    if (!this.opts.deferDeliveryToOutbox) {
      await this.drainOutbox(currentMs);
    }
    return all;
  }

  async waitAllIdle(): Promise<void> {
    await this.sessions.waitForIdle();
    while (this.pendingReplies.size > 0) {
      await Promise.allSettled([...this.pendingReplies]);
      await this.sessions.waitForIdle();
    }
  }

  /** 同步无公网 IM 入站连接（Telegram Long Polling / 飞书钉钉 Stream 长连接） */
  async syncImIngress(): Promise<void> {
    if (this.draining || this.closed) return;
    await this.imIngress.syncChannels();
  }

  /** 返回所有 IM 通道配置并实时叠加运行态入站连接状态 */
  async listImChannelsWithStatus(): Promise<ImChannelProfile[]> {
    const profiles = await this.imChannels.listProfiles();
    return this.imIngress.enrichProfiles(profiles);
  }

  /** 受控执行三端 IM 交互卡片回调（actor="human" + 渠道身份校验 + clientMutationId 幂等） */
  async handleImCardCallback(
    callback: ImCardCallbackEvent,
    opts?: { fetchImpl?: typeof fetch },
  ): Promise<ImCardActionExecutionResult> {
    return executeImCardCallback(this, callback, {
      fetchImpl: opts?.fetchImpl ?? this.opts.fetchImpl,
      now: this.now,
    });
  }

  /** 标记服务进入优雅停机排水态（停接新单，/healthz 返回 503） */
  beginDrain(): void {
    this.draining = true;
  }

  isDraining(): boolean {
    return this.draining;
  }

  /** 对当前在线 SQLite WAL 数据库执行 VACUUM INTO 热备并校验完整性 */
  async backup(destPath: string): Promise<BackupResult> {
    return backupSqliteOnline(this.db, destPath);
  }

  /** 汇总 DB / Scheduler / Outbox / 在线节点健康状态（不泄露令牌、路径或敏感信息） */
  async healthReport(): Promise<{
    ok: boolean;
    status: "ok" | "draining" | "degraded";
    runtime: "bun-daemon";
    version: string;
    uptimeSec: number;
    draining: boolean;
    db: { ok: boolean; journalMode?: string; error?: string };
    scheduler: { activeCount: number; nextFireAt: number | null; running: boolean };
    outbox: { pending: number; failed: number };
    nodes: { online: number; offline: number; revoked: number; total: number };
  }> {
    let dbStatus: { ok: boolean; journalMode?: string; error?: string };
    let scheduler = { activeCount: 0, nextFireAt: null as number | null, running: !this.draining && !this.closed };
    let outbox = { pending: 0, failed: 0 };
    let nodes = { online: 0, offline: 0, revoked: 0, total: 0 };

    try {
      const probe = await this.db.first<{ journal_mode?: string }>("PRAGMA journal_mode");
      dbStatus = { ok: true, journalMode: probe?.journal_mode ?? "unknown" };

      const [schedRow, outboxRows, nodeList] = await Promise.all([
        this.db.first<{ cnt: number; next_fire: number | null }>(
          `SELECT COUNT(*) AS cnt, MIN(next_fire_at) AS next_fire
           FROM schedules WHERE status = 'active'`,
        ),
        this.db.query<{ status: string; cnt: number }>(
          `SELECT status, COUNT(*) AS cnt FROM outbox WHERE status IN ('pending', 'failed') GROUP BY status`,
        ),
        this.nodes.list(),
      ]);

      scheduler = {
        activeCount: Number(schedRow?.cnt ?? 0),
        nextFireAt: schedRow?.next_fire ?? null,
        running: !this.draining && !this.closed,
      };
      for (const r of outboxRows) {
        if (r.status === "pending") outbox.pending = Number(r.cnt);
        if (r.status === "failed") outbox.failed = Number(r.cnt);
      }
      nodes.total = nodeList.length;
      for (const n of nodeList) {
        if (n.status === "online") nodes.online += 1;
        else if (n.status === "revoked") nodes.revoked += 1;
        else nodes.offline += 1;
      }
    } catch (err) {
      dbStatus = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const status = !dbStatus.ok ? "degraded" : this.draining || this.closed ? "draining" : "ok";
    return {
      ok: status === "ok",
      status,
      runtime: "bun-daemon",
      version: PIPA_VERSION,
      uptimeSec: Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000)),
      draining: this.draining || this.closed,
      db: dbStatus,
      scheduler,
      outbox,
      nodes,
    };
  }

  /**
   * 优雅停机：停接新单 -> 等待在途 IM 回复（受 timeoutMs 约束）-> 关闭执行器/节点/总管家 -> WAL 检查点落盘 -> 关闭 DB
   */
  async gracefulShutdown(opts: { timeoutMs?: number } = {}): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.draining = true;
    const timeoutMs = opts.timeoutMs ?? 15_000;
    this.shutdownPromise = (async () => {
      await this.imIngress.stopAll();
      const deadline = performance.now() + timeoutMs;
      while (this.pendingReplies.size > 0 && performance.now() < deadline) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.allSettled([...this.pendingReplies]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.max(0, deadline - performance.now()));
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
      await this.jobExecutor.close();
      await this.runner.close();
      this.nodes.close();
      await this.sessions.close();
      this.unsubscribeActiveChatTrace?.();
      this.unsubscribeActiveChatTrace = null;
      this.activeChatTurns.clear();
      this.alarms.clear();
      if (!this.closed) {
        try {
          if (this.opts.dbPath && this.opts.dbPath !== ":memory:") {
            this.db.raw.exec("PRAGMA wal_checkpoint(TRUNCATE);");
          }
        } catch {
          // 停机阶段 checkpoint 异常不阻塞 DB 安全关闭
        }
        this.closed = true;
        this.db.close();
      }
    })();
    return this.shutdownPromise;
  }

  async close(): Promise<void> {
    await this.gracefulShutdown({ timeoutMs: 2_000 });
  }
}
