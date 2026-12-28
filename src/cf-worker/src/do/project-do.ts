// ProjectDO：单项目持久化执行容器（内嵌 DO SQLite 专供 pi-durable，黑板与日程读写统一 D1）
import type { DomainEvent, EdgeRpcMethod, ScheduleSpec } from "@pipa/protocol";
import type { EdgeHost, EdgeInvokeResult } from "@pipa/platform";
import {
  CloudflareSandboxHost,
  D1UnifiedDB,
  DoAlarmHost,
  R2BlobStore,
} from "@pipa/platform/cloudflare";
import {
  ActionGateService,
  AlarmMultiplexer,
  AllowlistedSecretProxy,
  applyCoreMigrations,
  LlmConfigService,
  UnifiedBlackboard,
  WorkspaceService,
} from "@pipa/core";
import { DynamicModelsRegistry, PipaFocusRuntime } from "@pipa/runtime";
import { openDurableObjectSqliteStorage } from "@pipa/runtime/cloudflare";
import type { DurableObjectState } from "@cloudflare/workers-types";
import type { Env } from "../env.ts";

export class ProjectDO {
  private readonly state: DurableObjectState;
  private readonly env: Env;
  private readonly db: D1UnifiedDB;
  private readonly blobs: R2BlobStore;
  private readonly alarmHost: DoAlarmHost;
  private readonly llmConfig: LlmConfigService;
  private readonly dynamicModels = new DynamicModelsRegistry();
  private lastLlmVersion = "";
  private projectId: string | null = null;
  private runtime: PipaFocusRuntime | null = null;
  private schedules: AlarmMultiplexer | null = null;
  private watchAttached = false;
  private migrated = false;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
    this.db = new D1UnifiedDB(env.USER_D1);
    this.blobs = new R2BlobStore(env.R2);
    this.alarmHost = new DoAlarmHost(state.storage);
    this.llmConfig = new LlmConfigService(this.db, { encryptionSecret: env.MASTER_SECRET });
  }

  /** 检查 D1 中用户配置的 LLM 供应商是否有更新，若有则热同步到当前 ProjectDO 运行时 */
  private async syncLlmIfChanged(): Promise<void> {
    const meta = await this.db.first<{ cnt: number; max_ts: number | null }>(
      `SELECT COUNT(*) AS cnt, MAX(updated_at) AS max_ts FROM llm_providers`,
    );
    const ver = `${meta?.cnt ?? 0}:${meta?.max_ts ?? 0}`;
    if (ver === this.lastLlmVersion) return;
    const records = await this.llmConfig.listStored();
    const activeRef = this.dynamicModels.syncProviders(records);
    this.lastLlmVersion = ver;
    if (this.runtime) {
      await this.runtime.setDefaultModel(activeRef);
    }
  }

  private async ensureBooted(projectIdHint?: string): Promise<{
    projectId: string;
    runtime: PipaFocusRuntime;
    schedules: AlarmMultiplexer;
  }> {
    if (!this.migrated) {
      await applyCoreMigrations(this.db);
      this.migrated = true;
    }

    if (!this.projectId) {
      const saved = await this.state.storage.get<string>("_pipa_project_id");
      const resolved = projectIdHint ?? saved ?? "personal-ops";
      if (!saved) await this.state.storage.put("_pipa_project_id", resolved);
      this.projectId = resolved;
    }

    if (this.runtime && this.schedules) {
      await this.syncLlmIfChanged();
      return { projectId: this.projectId, runtime: this.runtime, schedules: this.schedules };
    }

    const projectId = this.projectId;
    const target = `project:${projectId}`;

    const bb = new UnifiedBlackboard(this.db, {
      onEvent: async (event, matched) => {
        const hubId = this.env.USER_HUB.idFromName("default");
        const hub = this.env.USER_HUB.get(hubId);
        await hub.fetch("https://hub.internal/internal/fanout", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ event, subscriptions: matched }),
        });
      },
    });
    const workspace = new WorkspaceService(this.db, bb);
    const gates = new ActionGateService(this.db, {
      onCreated: async (gate) => {
        const hub = this.env.USER_HUB.get(this.env.USER_HUB.idFromName("default"));
        await hub.fetch("https://hub.internal/internal/gate-event", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "created", gate }),
        });
      },
    });

    const edgeHost: EdgeHost = {
      invoke: async (
        nodeId: string,
        pid: string,
        method: EdgeRpcMethod,
        params: Record<string, unknown>,
        timeoutMs?: number,
      ): Promise<EdgeInvokeResult> => {
        const hub = this.env.USER_HUB.get(this.env.USER_HUB.idFromName("default"));
        const res = await hub.fetch("https://hub.internal/internal/edge-rpc", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ nodeId, projectId: pid, method, params, timeoutMs }),
        });
        return (await res.json()) as EdgeInvokeResult;
      },
      listOnlineNodes: async (): Promise<string[]> => {
        const hub = this.env.USER_HUB.get(this.env.USER_HUB.idFromName("default"));
        const res = await hub.fetch("https://hub.internal/internal/edge-nodes");
        const data = (await res.json()) as { nodes?: string[] };
        return data.nodes ?? [];
      },
    };

    const schedules = new AlarmMultiplexer({
      target,
      db: this.db,
      alarmHost: this.alarmHost,
      onFire: async (meta, event) => {
        const rt = this.runtime;
        if (!rt) return;
        const totalTag = meta.estimatedTotal ? `${meta.runIndex}/${meta.estimatedTotal}` : `${meta.runIndex}`;
        await rt.enqueue({
          idempotencyKey: event.idempotencyKey ?? event.id,
          text: meta.wakePrompt,
          triggerHeader: `schedule.fired id=${meta.scheduleId} run=${totalTag} is_final=${meta.isFinal}`,
          wait: false,
        });
      },
    });

    // DO 内置 SQLite 仅存放 pi-durable 的 pi_* 执行断点表，知识全在 D1 统一黑板
    const piStorage = await openDurableObjectSqliteStorage(
      this.state.storage.sql as unknown as Parameters<typeof openDurableObjectSqliteStorage>[0],
      { prefix: "pi_" },
    );

    // 从 D1 产品内置 LLM 配置表加载全部用户配置（零环境变量依赖，实时热更新）
    await this.syncLlmIfChanged();

    const runtime = await PipaFocusRuntime.open({
      projectId,
      target,
      storage: piStorage,
      models: this.dynamicModels.models,
      defaultModel: this.dynamicModels.getActiveModelRef(),
      defaultTimezone: this.env.DEFAULT_TIMEZONE ?? "Asia/Shanghai",
      bb,
      workspace,
      schedules,
      gates,
      blobs: this.blobs,
      sandbox: new CloudflareSandboxHost({ containerRunner: this.env.SANDBOX_RUNNER }),
      edge: edgeHost,
      secrets: new AllowlistedSecretProxy([]),
      messaging: {
        async dispatchToTarget() {},
        pushNotify: async (msg) => {
          const hub = this.env.USER_HUB.get(this.env.USER_HUB.idFromName("default"));
          await hub.fetch("https://hub.internal/internal/notify", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(msg),
          });
        },
      },
      onWake: (wake) => {
        if (wake.at) {
          void this.alarmHost.setAlarm(wake.at);
        }
      },
    });

    await runtime.ensureRootFocus({
      kind: "project_lead",
      projectId,
      objective: `负责项目 ${projectId} 的拆解、派工、验收与对人汇报`,
      mountUris: [],
      allowedTools: [],
      maxCostUsd: 5,
    });

    this.runtime = runtime;
    this.schedules = schedules;
    return { projectId, runtime, schedules };
  }

  async alarm(): Promise<void> {
    const { schedules, runtime } = await this.ensureBooted();
    await schedules.onAlarm();
    runtime.harness.resume();
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/internal/message" && request.method === "POST") {
      const body = (await request.json()) as {
        projectId: string;
        text: string;
        idempotencyKey: string;
        mode?: "queue" | "steer";
      };
      const { runtime } = await this.ensureBooted(body.projectId);
      const res = await runtime.enqueue({
        idempotencyKey: body.idempotencyKey,
        text: body.text,
        triggerHeader: "human.msg",
        mode: body.mode,
        wait: false,
      });
      return Response.json({ ok: true, ...res });
    }

    if (url.pathname === "/internal/event" && request.method === "POST") {
      const body = (await request.json()) as {
        projectId: string;
        event: DomainEvent;
        reason?: string;
      };
      const { runtime } = await this.ensureBooted(body.projectId);
      const res = await runtime.enqueue({
        idempotencyKey: body.event.idempotencyKey ?? body.event.id,
        text: `[跨项目黑板变更] 订阅原因：${body.reason || "关注更新"}\n${JSON.stringify(body.event.payload)}`,
        triggerHeader: `${body.event.type} id=${body.event.id}`,
        wait: false,
      });
      return Response.json({ ok: true, ...res });
    }

    if (url.pathname === "/internal/schedule" && request.method === "POST") {
      const body = (await request.json()) as {
        projectId: string;
        spec: ScheduleSpec;
        createdBy: string;
      };
      const { schedules } = await this.ensureBooted(body.projectId);
      const created = await schedules.create(body.spec, body.createdBy);
      return Response.json({ ok: true, schedule: created });
    }

    if (url.pathname === "/internal/gate-signal" && request.method === "POST") {
      const body = (await request.json()) as {
        projectId: string;
        taskId: string;
        gateId: string;
        decision: "approved" | "rejected";
        verifiedPayload: unknown;
        resolution?: string;
      };
      const { runtime } = await this.ensureBooted(body.projectId);
      const signalResult = await runtime.signalGate(body.taskId, body.gateId, {
        decision: body.decision,
        verifiedPayload: body.verifiedPayload,
        resolution: body.resolution,
      });
      return Response.json({ ok: true, signalResult });
    }

    if (url.pathname === "/internal/messages" && request.method === "GET") {
      const projectId = url.searchParams.get("projectId") ?? "personal-ops";
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const { runtime } = await this.ensureBooted(projectId);
      const messages = await runtime.listMessages(undefined, limit);
      return Response.json({ ok: true, messages });
    }

    if (url.pathname === "/internal/schedule/toggle" && request.method === "POST") {
      const body = (await request.json()) as {
        projectId: string;
        id: string;
        status: "active" | "paused" | "cancelled";
      };
      const { schedules } = await this.ensureBooted(body.projectId);
      const updated = await schedules.setStatus(body.id, body.status);
      return Response.json({ ok: true, schedule: updated });
    }

    if (url.pathname === "/internal/watch-start" && request.method === "POST") {
      const body = (await request.json()) as { projectId: string };
      const { projectId, runtime } = await this.ensureBooted(body.projectId);
      if (!this.watchAttached) {
        this.watchAttached = true;
        await runtime.watchFocus(undefined, (chunk) => {
          const hub = this.env.USER_HUB.get(this.env.USER_HUB.idFromName("default"));
          void hub.fetch("https://hub.internal/internal/stream-chunk", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ projectId, focusId: "root", chunk }),
          });
        });
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === "/internal/schedule/run-now" && request.method === "POST") {
      const body = (await request.json()) as { projectId: string };
      const { schedules } = await this.ensureBooted(body.projectId);
      const fired = await schedules.onAlarm(Date.now());
      return Response.json({ ok: true, fired });
    }

    return new Response("Not Found", { status: 404 });
  }
}
