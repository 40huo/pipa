// 单机自托管 Bun 编排器：与 Cloudflare Serverless 100% 共享核心包，支持单文件 SQLite WAL 与多项目跨黑板联动
import type {
  ActionGate,
  BbEntrySummary,
  DomainEvent,
  PushNotification,
  ScheduleFireMeta,
} from "@pipa/protocol";
import type { BlobStore, EdgeHost, SandboxHost, SecretProxy } from "@pipa/platform";
import { BunSqliteDB, MemoryAlarmHost, MemoryBlobStore } from "@pipa/platform/bun";
import {
  ActionGateService,
  AlarmMultiplexer,
  applyCoreMigrations,
  LlmConfigService,
  UnifiedBlackboard,
  WorkspaceService,
} from "@pipa/core";
import {
  DynamicModelsRegistry,
  FAKE_MODEL_REF,
  MemoryStorage,
  PipaFocusRuntime,
  type RuntimeModelRef,
  type RuntimeModels,
  type RuntimeStorage,
} from "@pipa/runtime";
import { openBunPiStorage } from "@pipa/runtime/bun";
import { join } from "node:path";

export interface LocalOrchestratorOptions {
  /** SQLite 文件路径（传 ":memory:" 用于纯内存测试） */
  dbPath?: string;
  /** 可选持久化目录（每个项目的 pi-durable SQLite 独立落盘，便于崩溃续跑测试） */
  piDir?: string;
  blobs?: BlobStore;
  sandbox?: SandboxHost;
  edge?: EdgeHost;
  secrets?: SecretProxy;
  fetchImpl?: typeof fetch;
  now?: () => number;
  defaultTimezone?: string;
  /** 可选主密钥（用于静态加密存储在 SQLite 中的 LLM API Key） */
  masterSecret?: string;
  /** 为不同项目提供对应模型（测试中可按项目注入不同脚本模型；生产留空自动使用产品内置 LLM 配置表热重载） */
  modelsForProject?: (projectId: string) => RuntimeModels;
  defaultModel?: RuntimeModelRef;
  onPush?: (msg: PushNotification) => Promise<void> | void;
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
  runtime: PipaFocusRuntime;
}

export class PipaLocalOrchestrator {
  private readonly opts: LocalOrchestratorOptions;
  private readonly now: () => number;
  private readonly units = new Map<string, ProjectUnit>();
  private readonly dynamicModels = new DynamicModelsRegistry();
  private edgeHost: EdgeHost | undefined;
  private readonly bbListeners = new Set<(entry: BbEntrySummary, event: DomainEvent) => Promise<void> | void>();
  private readonly gateCreatedListeners = new Set<(gate: ActionGate) => Promise<void> | void>();
  private readonly gateResolvedListeners = new Set<(gate: ActionGate) => Promise<void> | void>();
  private readonly pushListeners = new Set<(msg: PushNotification) => Promise<void> | void>();
  readonly db: BunSqliteDB;
  readonly blobs: BlobStore;
  readonly bb: UnifiedBlackboard;
  readonly workspace: WorkspaceService;
  readonly gates: ActionGateService;
  readonly llmConfig: LlmConfigService;
  readonly pushedNotifications: PushNotification[] = [];

  private constructor(opts: LocalOrchestratorOptions, db: BunSqliteDB) {
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
    this.edgeHost = opts.edge;
    this.db = db;
    this.blobs = opts.blobs ?? new MemoryBlobStore();
    this.llmConfig = new LlmConfigService(this.db, {
      encryptionSecret: opts.masterSecret,
      now: this.now,
    });
    if (opts.onBbWritten) this.bbListeners.add(opts.onBbWritten);
    if (opts.onGateCreated) this.gateCreatedListeners.add(opts.onGateCreated);
    if (opts.onGateResolved) this.gateResolvedListeners.add(opts.onGateResolved);

    this.bb = new UnifiedBlackboard(this.db, {
      now: this.now,
      onEvent: async (event, matched) => {
        if (event.type === "bb.written") {
          const payload = event.payload as {
            uri: string;
            title: string;
            rev: number;
            bbSeq: number;
            tags: string[];
            updatedBy: string;
          };
          const summary: BbEntrySummary = {
            uri: payload.uri,
            title: payload.title,
            tags: payload.tags,
            rev: payload.rev,
            bbSeq: payload.bbSeq,
            updatedBy: payload.updatedBy,
            updatedAt: event.createdAt,
          };
          for (const listener of this.bbListeners) {
            await listener(summary, event);
          }
        }
        // 跨项目黑板变更自动扇出唤醒所有订阅的项目主管
        for (const sub of matched) {
          if (!sub.target.startsWith("project:")) continue;
          const targetProjectId = sub.target.slice("project:".length);
          const unit = await this.getOrOpenProject(targetProjectId);
          await unit.runtime.enqueue({
            idempotencyKey: `${event.id}:${targetProjectId}`,
            text: `[跨项目黑板变更] 订阅原因：${sub.reason || sub.pattern}\n${JSON.stringify(event.payload)}`,
            triggerHeader: `${event.type} uri=${String(event.payload.uri ?? "")}`,
            wait: false,
          });
        }
      },
    });

    this.workspace = new WorkspaceService(this.db, this.bb, this.now);
    this.gates = new ActionGateService(this.db, {
      now: this.now,
      onCreated: async (gate) => {
        for (const listener of this.gateCreatedListeners) {
          await listener(gate);
        }
      },
      onPush: async (msg) => {
        this.pushedNotifications.push(msg);
        await this.opts.onPush?.(msg);
      },
      onResolved: async (gate, verifiedPayload) => {
        for (const listener of this.gateResolvedListeners) {
          await listener(gate);
        }
        if (!gate.taskId) return;
        const unit = await this.getOrOpenProject(gate.projectId);
        await unit.runtime.signalGate(gate.taskId, gate.id, {
          decision: gate.status === "approved" ? "approved" : "rejected",
          verifiedPayload,
          resolution: gate.resolution ?? undefined,
        });
      },
    });
  }

  /** 注册实时事件监听器（供 WebSocket Hub 在打开编排器后挂接） */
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

  /** 挂接实时 EdgeHost（确保后续或动态创建的 ProjectUnit 可调用在线 pipa-edge 节点） */
  setEdgeHost(edge: EdgeHost): void {
    this.edgeHost = edge;
  }

  async listOnlineEdgeNodes(): Promise<string[]> {
    return (await this.edgeHost?.listOnlineNodes()) ?? [];
  }

  /** 当离线的 pipa-edge 节点恢复上线时，自动向等待中的项目主管投递 edge.online 唤醒事件 */
  async notifyEdgeOnline(nodeId: string, waitingProjects: string[]): Promise<void> {
    for (const projectId of waitingProjects) {
      const unit = await this.getOrOpenProject(projectId);
      await unit.runtime.enqueue({
        idempotencyKey: `edge.online:${nodeId}:${projectId}:${this.now()}`,
        text: `本地节点 "${nodeId}" 已恢复上线，你可以继续执行此前因离线挂起的本地操作。`,
        triggerHeader: `edge.online node=${nodeId}`,
        wait: false,
      });
    }
  }

  static async open(opts: LocalOrchestratorOptions = {}): Promise<PipaLocalOrchestrator> {
    const db = new BunSqliteDB(opts.dbPath ?? ":memory:");
    await applyCoreMigrations(db);
    const orch = new PipaLocalOrchestrator(opts, db);
    await orch.workspace.ensureEvergreenProject();
    await orch.reloadLlmProviders();
    return orch;
  }

  /** 从 SQLite 热重载所有用户配置的 LLM 供应商，并立即更新全部已打开项目的活跃模型 */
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

    const target = `project:${projectId}`;
    const alarmHost = new MemoryAlarmHost();
    let unitRef: ProjectUnit | null = null;

    const schedules = new AlarmMultiplexer({
      target,
      db: this.db,
      alarmHost,
      now: this.now,
      sandbox: this.opts.sandbox,
      readBlackboardScript: async (uri) => {
        const res = await this.bb.read(uri);
        return res?.entry.body ?? null;
      },
      onFire: async (meta, event: DomainEvent) => {
        await this.opts.onScheduleFired?.(projectId, meta);
        if (!unitRef) return;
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

    const storage: RuntimeStorage = this.opts.piDir
      ? await openBunPiStorage(join(this.opts.piDir, `project-${projectId}.sqlite`), {
          prefix: "pi_",
        })
      : new MemoryStorage();

    const runtime = await PipaFocusRuntime.open({
      projectId,
      target,
      storage,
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
      blobs: this.blobs,
      sandbox: this.opts.sandbox ?? {
        async runScript() {
          return { ok: true, output: { wakeLlm: true } };
        },
        async execContainer() {
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      edge: {
        invoke: async (nodeId, pid, method, params, timeoutMs) => {
          if (!this.edgeHost) {
            return {
              ok: false,
              offline: true,
              error: `当前未启用本地 Edge 桥接，节点 "${nodeId}" 不可达。`,
            };
          }
          return this.edgeHost.invoke(nodeId, pid, method, params, timeoutMs);
        },
        listOnlineNodes: async () => (await this.edgeHost?.listOnlineNodes()) ?? [],
      },
      secrets: this.opts.secrets,
      fetchImpl: this.opts.fetchImpl,
      messaging: {
        dispatchToTarget: async () => {},
        pushNotify: async (msg) => {
          this.pushedNotifications.push(msg);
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
          await this.opts.onPush?.(msg);
          for (const listener of this.pushListeners) {
            await listener(msg);
          }
        },
      },
      now: this.now,
      executeExternalAction: this.opts.executeExternalAction,
    });

    const proj = await this.workspace.getProject(projectId);
    await runtime.ensureRootFocus({
      kind: "project_lead",
      projectId,
      objective: `负责项目 ${proj?.title ?? projectId}`,
      mountUris: proj ? [proj.charterUri] : [],
      allowedTools: [],
      maxCostUsd: 5,
      timezone: this.opts.defaultTimezone ?? "Asia/Shanghai",
    });

    unitRef = { projectId, alarmHost, schedules, runtime };
    this.units.set(projectId, unitRef);
    await schedules.armNext();
    return unitRef;
  }

  /** 触发当前时钟下所有已打开项目的到期日程 */
  async tickAlarms(currentMs = this.now()): Promise<ScheduleFireMeta[]> {
    const all: ScheduleFireMeta[] = [];
    for (const unit of this.units.values()) {
      const fired = await unit.schedules.onAlarm(currentMs);
      all.push(...fired);
    }
    return all;
  }

  async waitAllIdle(): Promise<void> {
    for (const unit of this.units.values()) {
      await unit.runtime.waitForIdle();
    }
  }

  async close(): Promise<void> {
    for (const unit of this.units.values()) {
      await unit.runtime.close();
    }
    this.units.clear();
    this.db.close();
  }
}
