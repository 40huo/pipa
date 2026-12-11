// 单机自托管 Bun 编排器：与 Cloudflare Serverless 100% 共享核心包，支持单文件 SQLite WAL 与多项目跨黑板联动
import type { DomainEvent, PushNotification, ScheduleFireMeta } from "@pipa/protocol";
import type { BlobStore, EdgeHost, SandboxHost, SecretProxy } from "@pipa/platform";
import { BunSqliteDB, MemoryAlarmHost, MemoryBlobStore } from "@pipa/platform/bun";
import {
  ActionGateService,
  AlarmMultiplexer,
  applyCoreMigrations,
  UnifiedBlackboard,
  WorkspaceService,
} from "@pipa/core";
import {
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
  /** 为不同项目提供对应模型（测试中可按项目注入不同脚本模型） */
  modelsForProject: (projectId: string) => RuntimeModels;
  defaultModel?: RuntimeModelRef;
  onPush?: (msg: PushNotification) => Promise<void> | void;
  onScheduleFired?: (projectId: string, meta: ScheduleFireMeta) => Promise<void> | void;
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
  readonly db: BunSqliteDB;
  readonly blobs: BlobStore;
  readonly bb: UnifiedBlackboard;
  readonly workspace: WorkspaceService;
  readonly gates: ActionGateService;
  readonly pushedNotifications: PushNotification[] = [];

  private constructor(opts: LocalOrchestratorOptions, db: BunSqliteDB) {
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
    this.db = db;
    this.blobs = opts.blobs ?? new MemoryBlobStore();

    this.bb = new UnifiedBlackboard(this.db, {
      now: this.now,
      onEvent: async (event, matched) => {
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
      onPush: async (msg) => {
        this.pushedNotifications.push(msg);
        await this.opts.onPush?.(msg);
      },
      onResolved: async (gate, verifiedPayload) => {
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

  static async open(opts: LocalOrchestratorOptions): Promise<PipaLocalOrchestrator> {
    const db = new BunSqliteDB(opts.dbPath ?? ":memory:");
    await applyCoreMigrations(db);
    const orch = new PipaLocalOrchestrator(opts, db);
    await orch.workspace.ensureEvergreenProject();
    return orch;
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
      models: this.opts.modelsForProject(projectId),
      defaultModel: this.opts.defaultModel ?? FAKE_MODEL_REF,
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
      edge: this.opts.edge,
      secrets: this.opts.secrets,
      fetchImpl: this.opts.fetchImpl,
      messaging: {
        dispatchToTarget: async () => {},
        pushNotify: async (msg) => {
          this.pushedNotifications.push(msg);
          await this.opts.onPush?.(msg);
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
