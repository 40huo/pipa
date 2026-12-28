// 单机自托管 Bun 编排器（PiPa v3）：
// - 冷启动自动发现并调度所有活跃日程（无需人工先打开项目）
// - 事务级 Outbox 崩溃重启自动补送
// - 全量挂载 TaskRun 留档、划词审阅、可配置级联汇报周期、口径库、三段式回执与 IM Webhook 推送
import type {
  ActionGate,
  BbEntrySummary,
  DomainEvent,
  OutboxRecord,
  PushNotification,
  ScheduleFireMeta,
  Subscription,
} from "@pipa/protocol";
import type { BlobStore, SandboxHost, SecretProxy } from "@pipa/platform";
import { BunSqliteDB, MemoryAlarmHost, MemoryBlobStore } from "@pipa/platform/bun";
import {
  ActionGateService,
  AgentConfigService,
  AgentPackageService,
  AlarmMultiplexer,
  applyCoreMigrations,
  DocCommentService,
  ExecutionReceiptService,
  ImChannelService,
  LlmConfigService,
  MutationIdempotencyService,
  OutboxService,
  ReportCadenceService,
  ReviewRuleService,
  TaskRunService,
  UnifiedBlackboard,
  WorkspaceService,
} from "@pipa/core";
import { broadcastImPush, type ImPushDeliveryResult } from "@pipa/connectors";
import {
  DynamicModelsRegistry,
  FAKE_MODEL_REF,
  createRuntimeHost,
  McpClientManager,
  RuntimeRunner,
  type ProjectSession,
  type RuntimeContext,
  type RuntimeRegistry,
  type RuntimeModelRef,
  type RuntimeModels,
} from "@pipa/runtime";
import { mkdir } from "node:fs/promises";

export interface LocalOrchestratorOptions {
  /** SQLite 文件路径（传 ":memory:" 用于纯内存测试） */
  dbPath?: string;
  /** 可选持久化目录（每个项目的 pi-durable SQLite 独立落盘，便于崩溃续跑测试） */
  piDir?: string;
  blobs?: BlobStore;
  sandbox?: SandboxHost;
  secrets?: SecretProxy;
  fetchImpl?: typeof fetch;
  now?: () => number;
  defaultTimezone?: string;
  masterSecret?: string;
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
  executeExternalAction?: (payload: {
    action: string;
    params: Record<string, unknown>;
  }) => Promise<string>;
}

interface ProjectUnit {
  projectId: string;
  alarmHost: MemoryAlarmHost;
  schedules: AlarmMultiplexer;
  runtime: ProjectSession;
}

export class PipaLocalOrchestrator {
  private readonly opts: LocalOrchestratorOptions;
  private readonly now: () => number;
  private readonly units = new Map<string, ProjectUnit>();
  private readonly alarms = new Map<string, Pick<ProjectUnit, "alarmHost" | "schedules">>();
  private readonly openProjectSession: (id: string) => Promise<ProjectSession>;
  readonly registry: RuntimeRegistry;
  readonly runner: RuntimeRunner;
  readonly mcp: McpClientManager;
  private readonly dynamicModels = new DynamicModelsRegistry();
  private readonly bbListeners = new Set<
    (entry: BbEntrySummary, event: DomainEvent) => Promise<void> | void
  >();
  private readonly gateCreatedListeners = new Set<(gate: ActionGate) => Promise<void> | void>();
  private readonly gateResolvedListeners = new Set<(gate: ActionGate) => Promise<void> | void>();
  private readonly pushListeners = new Set<(msg: PushNotification) => Promise<void> | void>();
  readonly db: BunSqliteDB;
  readonly blobs: BlobStore;
  readonly outbox: OutboxService;
  readonly idempotency: MutationIdempotencyService;
  readonly bb: UnifiedBlackboard;
  readonly workspace: WorkspaceService;
  readonly agents: AgentConfigService;
  readonly packages: AgentPackageService;
  readonly taskRuns: TaskRunService;
  readonly comments: DocCommentService;
  readonly rules: ReviewRuleService;
  readonly reports: ReportCadenceService;
  readonly gates: ActionGateService;
  readonly receipts: ExecutionReceiptService;
  readonly llmConfig: LlmConfigService;
  readonly imChannels: ImChannelService;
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
      now: this.now,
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
          await this.deliverSubscriptionWake(sub, event.id, event.payload);
        }
      },
    });

    this.workspace = new WorkspaceService(this.db, this.bb, this.now);
    this.agents = new AgentConfigService(db, opts.masterSecret);
    this.packages = new AgentPackageService(this.agents);
    this.taskRuns = new TaskRunService(this.db, this.now);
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
          await this.dispatchPush(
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
        await this.dispatchPush(msg);
      },
      onResolved: async (gate, verifiedPayload) => {
        for (const listener of this.gateResolvedListeners) {
          await listener(gate);
        }
        if (!gate.taskId) return;
        if (gate.focusId.startsWith("run:")) {
          return this.runner.resumeGate(gate.focusId.slice(4), gate.id, {
            decision: gate.status === "approved" ? "approved" : "rejected",
            verifiedPayload, resolution: gate.resolution ?? undefined,
          });
        }
        const unit = await this.getOrOpenProject(gate.projectId);
        await unit.runtime.signalGate(gate.taskId, gate.id, {
          decision: gate.status === "approved" ? "approved" : "rejected",
          verifiedPayload,
          resolution: gate.resolution ?? undefined,
        });
      },
    });
    this.mcp = new McpClientManager({
      agents: this.agents, receipts: this.receipts, blobs: this.blobs, bb: this.bb, fetchImpl: opts.fetchImpl,
    });
    const host = createRuntimeHost({
      agents: this.agents, mcp: this.mcp, piDir: opts.piDir,
      context: id => this.runtimeContext(id),
    });
    this.registry = host.registry;
    this.openProjectSession = host.openProjectSession;
    this.runner = new RuntimeRunner(this);
  }

  private async dispatchPush(msg: PushNotification, channelIds?: readonly string[]): Promise<void> {
    this.pushedNotifications.push(msg);
    await this.opts.onPush?.(msg);
    for (const listener of this.pushListeners) {
      await listener(msg);
    }
    if (msg.urgency === "silent") return;
    const channels = await this.imChannels.listStored(true);
    if (channels.length === 0) return;
    const results = await broadcastImPush(channels, msg, {
      channelIds,
      fetchImpl: this.opts.fetchImpl,
      nowMs: this.now(),
    });
    if (results.length > 0) {
      await this.opts.onImPushResults?.(results);
    }
  }

  private async deliverSubscriptionWake(
    sub: Subscription,
    eventId: string,
    eventPayload: Record<string, unknown>,
  ): Promise<void> {
    if (!sub.target.startsWith("project:")) return;
    const targetProjectId = sub.target.slice("project:".length);
    const unit = await this.getOrOpenProject(targetProjectId);
    await unit.runtime.enqueue({
      idempotencyKey: `${eventId}:${targetProjectId}`,
      text: `[跨项目文档变更] 订阅原因：${sub.reason || sub.pattern}\n${JSON.stringify(eventPayload)}`,
      triggerHeader: `bb.written uri=${String(eventPayload.uri ?? "")}`,
      wait: false,
    });
  }

  private async deliverOutboxItem(item: OutboxRecord): Promise<void> {
    if (item.eventType === "schedule.fired") {
      if (!item.target.startsWith("project:")) return;
      const projectId = item.target.slice("project:".length);
      const payload = item.payload as { meta: ScheduleFireMeta; event: DomainEvent };
      const unit = await this.getOrOpenProject(projectId);
      await this.opts.onScheduleFired?.(projectId, payload.meta);
      const totalTag = payload.meta.estimatedTotal
        ? `${payload.meta.runIndex}/${payload.meta.estimatedTotal}`
        : `${payload.meta.runIndex}`;
      await unit.runtime.enqueue({
        idempotencyKey: payload.event.idempotencyKey ?? payload.event.id,
        text: payload.meta.wakePrompt,
        triggerHeader: `schedule.fired id=${payload.meta.scheduleId} run=${totalTag} is_final=${payload.meta.isFinal}`,
        wait: false,
      });
      return;
    }

    if (item.eventType === "bb.written.fanout") {
      const payload = item.payload as {
        eventId: string;
        subscription: Subscription;
        eventPayload: Record<string, unknown>;
      };
      await this.deliverSubscriptionWake(
        payload.subscription,
        payload.eventId,
        payload.eventPayload,
      );
      return;
    }
  }

  /** 补送所有未投递的 Outbox 记录（崩溃重启后自动恢复，不丢任何定时唤醒或跨项目联动） */
  async drainOutbox(currentMs = this.now()): Promise<{ delivered: number; failed: number }> {
    return this.outbox.drain((item) => this.deliverOutboxItem(item), currentMs);
  }

  subscribeRealtime(listeners: {
    onBbWritten?: (entry: BbEntrySummary, event: DomainEvent) => Promise<void> | void;
    onGateCreated?: (gate: ActionGate) => Promise<void> | void;
    onGateResolved?: (gate: ActionGate) => Promise<void> | void;
    onPush?: (msg: PushNotification) => Promise<void> | void;
  }): void {
    if (listeners.onBbWritten) this.bbListeners.add(listeners.onBbWritten);
    if (listeners.onGateCreated) this.gateCreatedListeners.add(listeners.onGateCreated);
    if (listeners.onGateResolved) this.gateResolvedListeners.add(listeners.onGateResolved);
    if (listeners.onPush) this.pushListeners.add(listeners.onPush);
  }

  static async open(opts: LocalOrchestratorOptions = {}): Promise<PipaLocalOrchestrator> {
    if (opts.piDir) {
      await mkdir(opts.piDir, { recursive: true });
    }
    const db = new BunSqliteDB(opts.dbPath ?? ":memory:");
    await applyCoreMigrations(db);
    const orch = new PipaLocalOrchestrator(opts, db);
    await orch.workspace.ensureEvergreenProject();
    await orch.reports.ensureDefaultCadences();
    await orch.reloadLlmProviders();
    await orch.runner.recover(orch.now());
    // 冷启动自动发现并武装所有活跃日程（无人打开项目也能准时触发）
    await orch.discoverActiveSchedules();
    if (opts.autoDrainOnOpen !== false && !opts.deferDeliveryToOutbox) {
      await orch.drainOutbox();
    }
    return orch;
  }

  /** 冷启动自动发现 SQLite 中所有存在活跃日程的项目，逐一打开并武装闹钟 */
  async discoverActiveSchedules(): Promise<string[]> {
    const rows = await this.db.query<{ target: string }>(
      `SELECT DISTINCT target FROM schedules
       WHERE status = 'active' AND next_fire_at IS NOT NULL`,
    );
    const opened: string[] = [];
    for (const row of rows) {
      if (!row.target.startsWith("project:")) continue;
      const projectId = row.target.slice("project:".length);
      await this.getOrOpenProject(projectId);
      opened.push(projectId);
    }
    return opened;
  }

  async reloadLlmProviders(): Promise<void> {
    const records = await this.llmConfig.listStored();
    const activeRef = this.dynamicModels.syncProviders(records);
    if (this.opts.modelsForProject) return;
    for (const unit of this.units.values()) {
      await unit.runtime.setDefaultModel(activeRef);
    }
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

  async getOrOpenProject(projectId: string): Promise<ProjectUnit> {
    const existing = this.units.get(projectId);
    if (existing) return existing;

    const { schedules, alarmHost } = this.projectAlarms(projectId);
    const runtime = await this.openProjectSession(projectId);
    const unit = { projectId, alarmHost, schedules, runtime };
    this.units.set(projectId, unit);
    await schedules.armNext();
    return unit;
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
      sandbox: this.opts.sandbox,
      deferDeliveryToOutbox: this.opts.deferDeliveryToOutbox,
      readBlackboardScript: async (uri) => {
        const res = await this.bb.read(uri);
        return res?.entry.body ?? null;
      },
      onFire: async (meta, event: DomainEvent) => {
        await this.opts.onScheduleFired?.(projectId, meta);
        const unitRef = await this.getOrOpenProject(projectId);
        const totalTag = meta.estimatedTotal
          ? `${meta.runIndex}/${meta.estimatedTotal}`
          : `${meta.runIndex}`;
        await unitRef.runtime.enqueue({
          idempotencyKey: event.idempotencyKey ?? event.id,
          text: meta.wakePrompt,
          triggerHeader: `schedule.fired id=${meta.scheduleId} run=${totalTag} is_final=${meta.isFinal}`,
          wait: false,
        });
      },
    });

    const alarms = { schedules, alarmHost };
    this.alarms.set(projectId, alarms);
    return alarms;
  }

  private runtimeContext(projectId: string): RuntimeContext {
    const { schedules } = this.projectAlarms(projectId);
    return {
      projectId, target: `project:${projectId}`,
      dispatch: request => this.runner.run({ ...request, workerOnly: true }),
      models: this.opts.modelsForProject
        ? this.opts.modelsForProject(projectId)
        : this.dynamicModels.models,
      defaultModel: this.opts.modelsForProject
        ? (this.opts.defaultModel ?? FAKE_MODEL_REF)
        : this.dynamicModels.getActiveModelRef(),
      defaultTimezone: this.opts.defaultTimezone ?? "Asia/Shanghai",
      bb: this.bb,
      workspace: this.workspace,
      schedules,
      gates: this.gates,
      taskRuns: this.taskRuns,
      reviewRules: this.rules,
      receipts: this.receipts,
      blobs: this.blobs,
      sandbox: this.opts.sandbox ?? {
        async runScript() {
          return { ok: true, output: { wakeLlm: true } };
        },
        async execContainer() {
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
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
          await this.dispatchPush(msg);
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
      if (!this.units.has(pid)) {
        await this.getOrOpenProject(pid);
      }
    }

    const all: ScheduleFireMeta[] = [];
    for (const unit of this.units.values()) {
      const fired = await unit.schedules.onAlarm(currentMs);
      all.push(...fired);
    }

    if (!this.opts.deferDeliveryToOutbox) {
      await this.drainOutbox(currentMs);
    }
    return all;
  }

  async waitAllIdle(): Promise<void> {
    for (const unit of this.units.values()) {
      await unit.runtime.waitForIdle();
    }
  }

  async close(): Promise<void> {
    await this.runner.close();
    for (const unit of this.units.values()) {
      await unit.runtime.close();
    }
    this.units.clear();
    this.db.close();
  }
}
