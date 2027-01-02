import { join } from "node:path";
import { hashPayload, type AgentConfigService } from "@pipa/core";
import type { AgentRole, ChatThread, TaskRunUsage } from "@pipa/protocol";
import type { McpClientManager } from "../../mcp-client.ts";
import { allowedBuiltins, projectLeadRepoRoot, projectLeadTools, workerLabel, workerPermissions } from "../../role-compiler.ts";
import type { AgentRunHandle, AgentRuntimeAdapter, CompiledRunSpec, RuntimeEvent } from "../../spi.ts";
import { ConversationIdle } from "../../host.ts";
import { openBunPiStorage } from "../../pi-adapter/bun-sqlite.ts";
import { diffUsage } from "../../pi-adapter/focus-stream.ts";
import { PipaFocusRuntime, type PipaFocusRuntimeOptions } from "../../pi-adapter/harness.ts";
import { parseModelRef } from "../../pi-adapter/models.ts";

export type RuntimeContext = Omit<PipaFocusRuntimeOptions, "storage" | "run">;
export type ConciergeSession = Pick<
  PipaFocusRuntime,
  | "abort"
  | "enqueue"
  | "watchFocus"
  | "listMessages"
  | "signalGate"
  | "setDefaultModel"
  | "supportsImageInput"
  | "activeModelLabel"
  | "getContextUsage"
  | "compactNow"
  | "updateConciergeConfig"
  | "isBusy"
  | "waitForIdle"
  | "close"
>;
export type ProjectSession = ConciergeSession;

export interface PiDurableOptions {
  agents: AgentConfigService;
  mcp: McpClientManager;
  piDir?: string;
  context: (projectId: string, threadId?: string) => RuntimeContext;
}

export class PiDurableAdapter implements AgentRuntimeAdapter {
  readonly id = "pi-durable";
  readonly kind = "pi-durable";
  readonly capabilities = {
    durablePause: true,
    streaming: true,
    supportsMcpAttach: true,
    supportsSteer: true,
    supportsCancel: true,
  };
  private readonly opts: PiDurableOptions;
  private readonly sessions = new Set<string>();
  private readonly handles = new Set<AgentRunHandle>();
  private closed = false;

  constructor(opts: PiDurableOptions) {
    this.opts = opts;
  }

  async healthCheck() {
    return { ok: !this.closed };
  }

  private async storage(name: string, resume = false) {
    if (!/^[\w-]+$/.test(name)) throw new Error("会话标识含非法字符");
    if (!this.opts.piDir) return PipaFocusRuntime.memoryStorage();
    const path = join(this.opts.piDir, `${name}.sqlite`);
    if (resume && !(await Bun.file(path).exists())) throw new Error("会话存储缺失，未重新执行");
    return openBunPiStorage(path);
  }

  async resolveRole(roleIdOrSlug: string) {
    const direct = await this.opts.agents.getRole(roleIdOrSlug);
    if (direct) return direct;
    const all = await this.opts.agents.listRoles();
    return all.find((r) => r.slug === roleIdOrSlug) ?? null;
  }

  /** 旧入口继续复用 concierge.sqlite，其余对话只使用服务端派生的独立文件名。 */
  async openConciergeSession(thread?: ChatThread, lead?: AgentRole): Promise<{
    roleId: string;
    roleName: string;
    sessionId: string;
    runtime: ConciergeSession;
  }> {
    const allRoles = await this.opts.agents.listRoles();
    const role = lead ?? allRoles.find((r) => r.kind === "concierge");
    if (!role || !role.enabled) {
      throw new Error("总管家角色（concierge）不存在或已停用，请先在角色配置中启用");
    }
    const projectId = thread?.projectId ?? "personal-ops";
    const sessionId = thread?.id ?? "concierge";
    const context = this.opts.context(projectId, sessionId);
    const project = thread?.projectId ? await context.workspace.getProject(projectId) : null;
    if (thread?.projectId && !project) throw new Error("对话所属项目不存在");
    const allowedTools = project
      ? projectLeadTools(role, !!await projectLeadRepoRoot(project, context.worktrees))
      : allowedBuiltins(role);
    const model = role.modelRef ? parseModelRef(role.modelRef) : context.defaultModel;
    const runtime = await PipaFocusRuntime.open({
      ...context,
      defaultModel: model,
      projectScope: Boolean(project),
      conciergePrompt: role.systemPrompt,
      thinkingLevel: role.thinkingLevel,
      resolveRole: (id) => this.resolveRole(id),
      listWorkerRoles: async (scope, ready) =>
        (await this.opts.agents.listRoles())
          .filter((r) => r.enabled && r.kind === "worker")
          .map(r => ({
            id: r.id, slug: r.slug, name: r.name, description: r.description,
            label: scope ? workerLabel(workerPermissions(r, scope, !!ready)) : undefined,
          })),
      storage: await this.storage(sessionId === "concierge" ? sessionId : `chat-${await hashPayload(sessionId)}`),
    });
    await runtime.ensureRootFocus({
      kind: "concierge",
      projectId,
      objective: project ? `统筹项目 ${project.title}` : "全局总管家：统一受理需求、归类项目、派发 Worker 角色与协调汇报。",
      mountUris: project ? [project.charterUri] : [],
      allowedTools,
      readonlyPrefixes: ["bb://profile/policies.yaml", "bb://scratch/uploads/"],
      maxCostUsd: role.policy.maxCostUsd,
      timezone: context.defaultTimezone,
    });
    return {
      roleId: role.id,
      roleName: role.name,
      sessionId,
      runtime,
    };
  }

  async openProjectSession(projectId: string): Promise<ProjectSession> {
    const context = this.opts.context(projectId);
    const runtime = await PipaFocusRuntime.open({
      ...context,
      storage: await this.storage(`project-${projectId}`),
    });
    const proj = await context.workspace.getProject(projectId);
    await runtime.ensureRootFocus({
      kind: "project_lead",
      projectId,
      objective: `负责项目 ${proj?.title ?? projectId}`,
      mountUris: proj ? [proj.charterUri] : [],
      allowedTools: [],
      maxCostUsd: 5,
      timezone: context.defaultTimezone,
    });
    return runtime;
  }

  async startRun(spec: CompiledRunSpec): Promise<AgentRunHandle> {
    const sessionId = spec.resumeSessionId ?? spec.runId;
    if (this.closed || this.sessions.has(sessionId)) throw new Error("运行时已关闭或会话忙");
    if (spec.resumeSessionId && !this.opts.piDir) throw new Error("复用会话需要持久化目录");
    this.sessions.add(sessionId);
    try {
      const handle = await this.openRun(spec, sessionId);
      this.handles.add(handle);
      return handle;
    } catch (err) {
      this.sessions.delete(sessionId);
      throw err;
    }
  }

  private async openRun(spec: CompiledRunSpec, sessionId: string): Promise<AgentRunHandle> {
    const { role, runId, projectId } = spec;
    const { mcp, agents } = this.opts;
    const context = this.opts.context(projectId);
    const model = role.modelRef ? parseModelRef(role.modelRef) : context.defaultModel;
    let stream!: ReadableStreamDefaultController<RuntimeEvent>;
    const events = new ReadableStream<RuntimeEvent>({
      start(controller) {
        stream = controller;
      },
    });
    let ended = false;
    const emit = (event: RuntimeEvent) => {
      if (!ended && stream.desiredSize !== null) stream.enqueue(event);
    };
    const runtime = await PipaFocusRuntime.open({
      ...context,
      defaultModel: model,
      storage: await this.storage(`run-${sessionId}`, !!spec.resumeSessionId),
      run: { spec, agents, mcp, onArtifact: (uri) => emit({ kind: "artifact", uri }) },
    });
    let stopWatch: (() => Promise<void>) | undefined;
    let completion: Promise<void> | undefined;
    let started = false;
    const close = async () => {
      ended = true;
      this.handles.delete(handle);
      try {
        await stopWatch?.();
      } finally {
        await runtime.close();
        this.sessions.delete(sessionId);
      }
    };
    const finish = (event: RuntimeEvent) => {
      emit(event);
      if (stream.desiredSize !== null) stream.close();
    };
    const execute = async () => {
      try {
        const base = await runtime.usageBase(runId);
        const usage = (v: Required<TaskRunUsage>) =>
          emit({
            kind: "usage",
            usage: diffUsage(v, base),
          });
        stopWatch = await runtime.watchFocus(undefined, emit, usage);
        if (ended) {
          stream.close();
          return;
        }
        if (spec.recovering) {
          // 人工决议可能已提交到控制面，但信号尚未来得及送达 pi。
          for (const gate of await context.gates.resolvedForRun(runId)) {
            await handle.resumeGate!(gate.id, {
              decision: gate.status === "approved" ? "approved" : "rejected",
              verifiedPayload: JSON.parse(gate.payloadJson),
              resolution: gate.resolution ?? undefined,
            });
          }
        }
        const result = await runtime.enqueue({
          idempotencyKey: runId,
          text: spec.inputText,
          triggerHeader: spec.triggerHeader,
          wait: true,
        });
        usage(await runtime.usage());
        finish({
          kind: "finished",
          status: result.status === "done" ? "done" : "failed",
          text: result.answerText ?? "",
        });
      } catch {
        finish({ kind: "finished", status: "failed", text: "内置运行时执行失败" });
      } finally {
        await close();
      }
    };
    const handle: AgentRunHandle = {
      runId,
      sessionId,
      async *events() {
        if (started || ended) throw new Error("执行事件流不可重复消费");
        started = true;
        completion = execute();
        try {
          yield* events;
        } finally {
          if (!ended) await handle.cancel("事件流已关闭");
          await completion;
        }
      },
      async steer(text) {
        if (ended || !started) {
          throw new Error("RUN_NOT_RUNNING：当前执行已结束或尚未进入运行态，无法中途纠偏");
        }
        try {
          await runtime.enqueue({
            idempotencyKey: crypto.randomUUID(),
            text,
            triggerHeader: "human.steer",
            mode: "steer",
            whenIdle: "reject",
          });
        } catch (err) {
          if (err instanceof ConversationIdle || (err instanceof Error && err.name === "ConversationIdle")) {
            throw new Error("RUN_NOT_RUNNING：当前执行已结束，无法中途纠偏");
          }
          throw err;
        }
      },
      async resumeGate(gateId, decision) {
        const gate = await context.gates.get(gateId);
        if (!gate?.taskId || gate.focusId !== `run:${runId}` || gate.status !== decision.decision) {
          throw new Error("审批与当前执行不匹配");
        }
        const verifiedPayload = JSON.parse(gate.payloadJson);
        if ((await hashPayload(verifiedPayload)) !== gate.payloadHash)
          throw new Error("审批载荷与锁定值不符");
        await runtime.signalGate(gate.taskId, gateId, { ...decision, verifiedPayload });
      },
      async cancel() {
        if (ended) return;
        ended = true;
        if (!started) return close();
        await runtime.abort();
        await completion;
      },
    };
    try {
      await runtime.ensureRootFocus({
        kind: role.kind,
        projectId,
        objective: spec.inputText,
        maxCostUsd: spec.maxCostUsd,
        allowedTools: [...role.builtinTools, ...role.mcpTools.map((t) => t.name)],
        readonlyPrefixes: role.readonlyPrefixes,
        mountUris: [],
      });
    } catch (err) {
      await close();
      throw err;
    }
    return handle;
  }

  async close() {
    this.closed = true;
    await Promise.all([...this.handles].map((h) => h.cancel("运行时关闭")));
    this.opts.mcp.close();
  }
}
