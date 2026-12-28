import { hashPayload, type TaskRunService } from "@pipa/core";
import type { TaskRun, TaskRunUsage } from "@pipa/protocol";
import type { RuntimeRegistry } from "./registry.ts";
import { RoleCompiler, type RoleCompilerDeps } from "./role-compiler.ts";
import type { AgentRunHandle, CompiledRunSpec, GateDecisionPayload, RuntimeEvent } from "./spi.ts";

export interface RunRequest {
  roleId: string;
  workerOnly?: boolean;
  projectId: string;
  taskId?: string;
  inputText: string;
  idempotencyKey: string;
  triggerHeader?: string;
  resumeSessionId?: string;
  workspaceDir?: string;
  maxDurationMs?: number;
  maxCostUsd?: number;
  signal?: AbortSignal;
  onEvent?: (event: RuntimeEvent) => void;
}

interface RunnerDeps extends RoleCompilerDeps {
  taskRuns: TaskRunService;
  registry: RuntimeRegistry;
}

function cap(value: number | undefined, max: number) {
  if (value !== undefined && (!Number.isFinite(value) || value <= 0)) throw new Error("运行上限必须为正数");
  return Math.min(value ?? max, max);
}

interface ActiveRun {
  abort: AbortController;
  handle?: AgentRunHandle;
  result: Promise<TaskRun>;
  hash: string;
}

export class RuntimeRunner {
  private readonly deps: RunnerDeps;
  private readonly compiler: RoleCompiler;
  private readonly active = new Map<string, ActiveRun>();
  private closed = false;

  constructor(deps: RunnerDeps) {
    this.deps = deps;
    this.compiler = new RoleCompiler(deps);
  }

  async run(input: RunRequest): Promise<TaskRun> {
    const { signal, onEvent, ...params } = input;
    if (!input.idempotencyKey?.trim() || !input.inputText?.trim()) throw new Error("执行需要幂等键和任务说明");
    const runId = await hashPayload(["run", input.idempotencyKey]);
    const hash = await hashPayload(params);
    if (this.closed) throw new Error("运行器已关闭");
    const existing = this.active.get(runId);
    if (existing) {
      if (existing.hash !== hash) throw new Error("执行幂等键冲突");
      return existing.result;
    }
    const abort = new AbortController();
    const result = this.execute(input, runId, abort).finally(() => this.active.delete(runId));
    this.active.set(runId, { abort, result, hash });
    return result;
  }

  private async execute(input: RunRequest, runId: string, abort: AbortController): Promise<TaskRun> {
    const { taskRuns, workspace, registry } = this.deps;
    const { projectId, roleId, inputText, triggerHeader, resumeSessionId, workspaceDir } = input;
    const taskId = input.taskId ?? `task-${runId}`;
    const previous = await taskRuns.getRun(runId);
    if (previous) {
      if (previous.taskId !== taskId || previous.projectId !== projectId ||
          previous.requestText !== inputText || previous.roleId !== roleId) throw new Error("执行幂等键冲突");
      return previous;
    }
    const role = await this.compiler.compile(roleId, projectId);
    if (input.workerOnly && role.kind !== "worker") throw new Error("只能派发 Worker 角色");
    const adapter = registry.resolve(role);
    if (role.mcpTools.length && !adapter.capabilities.supportsMcpAttach) throw new Error("运行时不支持挂载 MCP");
    if (workspaceDir && (!role.policy.allowShell || !role.policy.allowedWorkdirs.includes(workspaceDir))) {
      throw new Error("工作目录未获角色授权");
    }
    const maxDurationMs = cap(input.maxDurationMs, role.policy.maxRunMinutes * 60_000);
    const maxCostUsd = cap(input.maxCostUsd, role.policy.maxCostUsd);
    const nodeId = adapter.kind === "remote-node" ? adapter.id.slice(7) : "server";
    if (resumeSessionId) {
      const prior = (await taskRuns.listRuns({ taskId })).find(r =>
        r.projectId === projectId && r.roleId === role.id && r.runtimeId === role.runtimeId &&
        r.nodeId === nodeId && r.sessionId === resumeSessionId && r.status !== "running");
      if (!prior) throw new Error("禁止跨任务、角色或节点复用会话");
    }
    if (input.taskId) {
      const task = await workspace.getTask(taskId);
      if (task?.projectId !== projectId || ["done", "cancelled"].includes(task.status)) {
        throw new Error("任务不存在、已关闭或不属于指定项目");
      }
    } else {
      await workspace.createTask({
        id: taskId, projectId, title: inputText.slice(0, 80), requestText: inputText, roleId, actor: "agent",
      });
    }
    const spec: CompiledRunSpec = {
      runId, taskId, projectId, role, inputText, triggerHeader, resumeSessionId, workspaceDir,
      idempotencyKey: input.idempotencyKey, maxDurationMs, maxCostUsd,
    };
    await taskRuns.startRun({
      id: runId, projectId, taskId, requestText: inputText, roleId, runtimeId: role.runtimeId, nodeId,
    });

    const active = this.active.get(runId)!;
    const artifacts = new Set<string>();
    let usage: TaskRunUsage = {};
    let summary = "";
    let status: "failed" | "cancelled" | "done" = "failed";
    const cancel = () => abort.abort("执行已中止");
    const timer = setTimeout(() => abort.abort("执行超时"), maxDurationMs);
    if (input.signal?.aborted) cancel();
    input.signal?.addEventListener("abort", cancel, { once: true });
    const { signal } = abort;
    const stop = async (handle: AgentRunHandle) => {
      // 故障适配器也不能无限拖住终态留档。
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          handle.cancel(String(signal.reason)),
          new Promise<void>(resolve => { deadline = setTimeout(resolve, 1000); }),
        ]);
      } catch {
        summary += "（运行时未确认取消）";
      } finally {
        clearTimeout(deadline);
      }
    };
    const consume = async () => {
      signal.throwIfAborted();
      const handle = await adapter.startRun(spec);
      if (signal.aborted) return stop(handle);
      active.handle = handle;
      if (handle.runId !== runId || !handle.sessionId) throw new Error("运行时返回了错误的执行或会话标识");
      await taskRuns.bindSession(runId, handle.sessionId);
      for await (const event of handle.events()) {
        signal.throwIfAborted();
        if (event.kind === "usage") {
          const u = event.usage;
          const counts = [u.inputTokens, u.outputTokens, u.costUsd];
          if (counts.some(v => v !== undefined && (!Number.isFinite(v) || v < 0))) throw new Error("无效用量");
          usage = {
            inputTokens: Math.max(usage.inputTokens ?? 0, u.inputTokens ?? 0),
            outputTokens: Math.max(usage.outputTokens ?? 0, u.outputTokens ?? 0),
            costUsd: Math.max(usage.costUsd ?? 0, u.costUsd ?? 0),
          };
          if (usage.costUsd! > maxCostUsd) abort.abort("超出执行费用上限");
          signal.throwIfAborted();
        } else if (event.kind === "artifact") artifacts.add(event.uri);
        else if (event.kind === "text_delta") summary += event.text;
        input.onEvent?.(event);
        if (event.kind === "finished") {
          if (!["done", "cancelled", "failed"].includes(event.status)) throw new Error("无效运行时终态");
          status = event.status;
          summary = event.text || summary;
          return;
        }
      }
      throw new Error("运行时结束但未返回终态");
    };
    try {
      const aborted = new Promise<never>((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      await Promise.race([consume(), aborted]);
    } catch (err) {
      status = signal.aborted ? "cancelled" : "failed";
      const reason = signal.aborted ? String(signal.reason) : err instanceof Error ? err.message : "运行时异常";
      summary = [summary, reason].filter(Boolean).join("\n");
      if (!signal.aborted) abort.abort(reason);
      if (active.handle) await stop(active.handle);
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", cancel);
    }
    return taskRuns.finishRun(runId, { status, summary, usage, artifactUris: [...artifacts] });
  }

  cancel(runId: string) {
    this.active.get(runId)?.abort.abort("执行已中止");
  }

  async resumeGate(runId: string, gateId: string, decision: GateDecisionPayload) {
    const handle = this.active.get(runId)?.handle;
    if (!handle?.resumeGate) throw new Error("执行已结束或不支持恢复审批");
    await handle.resumeGate(gateId, decision);
  }

  async close() {
    this.closed = true;
    const runs = [...this.active.values()];
    for (const run of runs) run.abort.abort("运行器关闭");
    await Promise.all(runs.map(r => r.result));
    await this.deps.registry.close();
  }
}
