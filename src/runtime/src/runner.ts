import {
  assertTrustedRunner,
  hashPayload,
  inspectWorktreeState,
  type ExecutionTraceService,
  type RunIntent,
  type TaskRunService,
} from "@pipa/core";
import { NodeOffline } from "./adapters/remote-node/index.ts";
import type { McpBridge } from "./mcp-bridge.ts";
import type {
  ActionGate,
  TaskDisconnectSnapshot,
  TaskRun,
  TaskRunCancelResult,
  TaskRunSteerResult,
  TaskRunUsage,
} from "@pipa/protocol";
import type { RuntimeRegistry } from "./registry.ts";
import { RoleCompiler, workspaceRevision, type RoleCompilerDeps } from "./role-compiler.ts";
import type {
  AgentRunHandle,
  AgentRuntimeAdapter,
  CompiledRunSpec,
  GateDecisionPayload,
  RuntimeEvent,
} from "./spi.ts";

export interface RunRequest {
  /** 仅供已鉴权的人工派发入口使用，重试和模型工具不能继承。 */
  humanDispatch?: boolean;
  collectorId?: string;
  roleId: string;
  workerOnly?: boolean;
  toolLimit?: string[];
  projectId: string;
  taskId?: string;
  originMessageId?: string;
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
  bridge?: McpBridge;
  traces?: ExecutionTraceService;
  now?: () => number;
  onDeferred?: (run: TaskRun, target: string, gateId?: string) => void;
  onRunFinished?: (run: TaskRun) => Promise<void> | void;
}

interface Continuation {
  priorId: string;
  policyHash: string;
  approval?: ActionGate;
}

function cap(value: number | undefined, max: number) {
  if (value !== undefined && (!Number.isFinite(value) || value <= 0)) throw new Error("运行上限必须为正数");
  return Math.min(value ?? max, max);
}

interface ActiveRun {
  taskId: string;
  abort: AbortController;
  adapter?: AgentRuntimeAdapter;
  handle?: AgentRunHandle;
  trace?: ReturnType<ExecutionTraceService["recorder"]>;
  result: Promise<TaskRun>;
  hash: string;
  ready: () => void;
  queued: boolean;
}

export interface StartedRun {
  runId: string;
  taskId: string;
  status: TaskRun["status"];
  queued: boolean;
  run: TaskRun;
  done: Promise<TaskRun>;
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

  run(input: RunRequest) {
    return this.submit(input);
  }

  /** 入队、同步派发与恢复共用授权入口。模型提供的目录只能匹配已有授权，不能充当本机仓库根。 */
  private async authorize(input: RunRequest, recovering = false) {
    const { workspace, registry, worktrees } = this.deps;
    const project = await workspace.getProject(input.projectId);
    if (!project) throw new Error("项目不存在");
    if (project.permissionMode === "strict" && !input.humanDispatch && !recovering)
      throw new Error("FORBIDDEN_AUTONOMY：严格审批项目须经人工确认派发");
    const repo = project.repoConfig;
    const role = await this.compiler.compile(input.roleId, input.projectId, input.toolLimit, {
      project, repoReady: !!(repo && worktrees?.hasLocalRepoPath(repo.localPath)),
    });
    if (input.workerOnly && role.kind !== "worker") throw new Error("只能派发 Worker 角色");
    let workspaceDir = input.workspaceDir?.trim() || undefined;
    const local = role.executionTarget === "server" && role.runtimeId === "pi-durable";
    const { workspaceAccess, allowShell, allowedWorkdirs } = role.policy;
    if (local && repo) {
      assertTrustedRunner(repo, "server");
      if (workspaceDir) {
        const localReady = !!(worktrees?.hasLocalRepoPath(repo.localPath));
        const root = localReady && worktrees ? await worktrees.resolveLocalRepoRoot(repo, input.signal) : null;
        const matchesProject = root && worktrees
          ? await worktrees.matchesProjectDir(workspaceDir, repo, root)
          : workspaceDir === repo.localPath;
        if (matchesProject) {
          if (workspaceAccess === "none") {
            if (!localReady)
              throw new Error("项目本地仓库未就绪，请绑定本机 Git 目录或选用已授权目录别名的远端角色");
            throw new Error("角色没有本项目的代码工作目录访问权限，请选用代码只读或隔离工作树可写的角色");
          }
          workspaceDir = undefined;
        }
      }
    }
    // 外部 CLI 的目录是执行节点上的别名，不能把本机路径或仓库授权透传过去。
    if (workspaceDir && (!allowShell || !allowedWorkdirs.includes(workspaceDir)))
      throw new Error("跨项目工作目录未授权。使用本项目仓库请省略 workspace_dir，外部目录请由人在角色 allowedWorkdirs 中授权别名");
    const adapter = registry.resolve(role, !!this.deps.bridge, workspaceDir);
    if (role.mcpTools.length && !adapter.capabilities.supportsMcpAttach)
      throw new Error("运行时不支持挂载 MCP");
    const nodeId = adapter.kind === "remote-node" ? adapter.id.slice(7) : "server";
    if (!local) assertTrustedRunner(repo, nodeId);
    // 采集授权来自内部调度，不从模型参数、角色包或用户输入推导。
    if (input.collectorId) {
      role.builtinTools = [...role.builtinTools.filter(t => t === "http_request" || t === "skill_read"), "inbox_add_item"];
    }
    const { kind, policy, runtimeId, executionTarget, builtinTools, skills, mcpTools } = role;
    const policyHash = await hashPayload({
      kind,
      policy,
      permissionMode: role.permissionMode,
      ...(local && repo ? { repoConfig: repo } : {}),
      runtimeId,
      executionTarget,
      builtinTools,
      skills,
      mcpTools,
    });
    return { role, project, adapter, nodeId, workspaceDir, policyHash };
  }

  /**
   * 异步持久化启动：先校验并落库 queued 态 TaskRun，再脱离调用方 HTTP 生命周期后台运行，
   * 立即返回 runId 与当前状态（若同任务已有活跃写租约，queued=true 且保持 FIFO 串行排队）。
   */
  async start(input: RunRequest): Promise<StartedRun> {
    const { signal: _detachedSignal, onEvent, ...params } = input;
    void _detachedSignal;
    void onEvent;
    if (!input.idempotencyKey?.trim() || !input.inputText?.trim()) {
      throw new Error("执行需要幂等键和任务说明");
    }
    if (this.closed) throw new Error("运行器已关闭");
    const runId = await hashPayload(["run", input.idempotencyKey]);
    const hash = await hashPayload(params);
    const { taskRuns, workspace } = this.deps;

    const existingActive = this.active.get(runId);
    if (existingActive) {
      if (existingActive.hash !== hash) throw new Error("执行幂等键冲突");
      const current = await taskRuns.getRun(runId);
      if (current) {
        return {
          runId,
          taskId: current.taskId,
          status: current.status,
          queued: current.status === "queued" || existingActive.queued,
          run: current,
          done: existingActive.result,
        };
      }
    }

    const taskId = input.taskId ?? `task-${runId}`;
    const previous = await taskRuns.getRun(runId);
    if (previous) {
      if (
        (await taskRuns.intent(runId))?.requestHash !== hash ||
        previous.taskId !== taskId ||
        previous.projectId !== input.projectId ||
        previous.requestText !== input.inputText ||
        previous.roleId !== input.roleId
      ) {
        throw new Error("执行幂等键冲突");
      }
      return {
        runId,
        taskId: previous.taskId,
        status: previous.status,
        queued: previous.status === "queued",
        run: previous,
        done: Promise.resolve(previous),
      };
    }

    const { role, nodeId, workspaceDir, policyHash } = await this.authorize(input);
    const maxDurationMs = cap(input.maxDurationMs, role.policy.maxRunMinutes * 60_000);
    const maxCostUsd = cap(input.maxCostUsd, role.policy.maxCostUsd);

    if (input.taskId) {
      const existingTask = await workspace.getTask(taskId);
      if (
        existingTask?.projectId !== input.projectId ||
        ["done", "cancelled"].includes(existingTask.status)
      ) {
        throw new Error("任务不存在、已关闭或不属于指定项目");
      }
      if (existingTask.blockedCount) throw new Error("TASK_BLOCKED：前置任务尚未结束");
      const snap = existingTask.disconnectSnapshot;
      if (snap && !snap.reconciled && nodeId !== "any_online_node" && snap.nodeId !== nodeId) {
        throw new Error(
          `UNRECONCILED_DISCONNECT：任务在节点 ${snap.nodeId} 断连且尚未对账，禁止切换至节点 ${nodeId} 续写`,
        );
      }
    } else {
      await workspace.createTask({
        id: taskId,
        collectorId: input.collectorId,
        projectId: input.projectId,
        title: input.inputText.slice(0, 80),
        requestText: input.inputText,
        originMessageId: input.originMessageId ?? null,
        roleId: input.roleId,
        actor: "agent",
      });
    }

    const { runtimeId } = role;
    const busyBefore =
      Boolean(taskRuns.leases.getActiveForTask(taskId)) ||
      [...this.active.values()].some((a) => a.taskId === taskId);

    const queuedRun = await taskRuns.enqueueRun({
      id: runId,
      humanDispatch: input.humanDispatch,
      projectId: input.projectId,
      taskId,
      requestText: input.inputText,
      roleId: input.roleId,
      runtimeId,
      nodeId,
      ownerRunId: runId,
      intent: {
        requestHash: hash,
        policyHash,
        maxDurationMs,
        maxCostUsd,
        toolLimit: input.toolLimit,
        collectorId: input.collectorId,
        ...(runtimeId.startsWith("acp:")
          ? { workspaceDir, triggerHeader: input.triggerHeader }
          : {}),
      },
    });

    // 关键：不将外部 HTTP AbortSignal 绑定到后台执行器，确保断连不中断后台 Run；透传已创建的 taskId 防止重复建任务
    const detachedInput: RunRequest = { ...input, taskId, signal: undefined };
    const launched = this.launch(detachedInput, runId, hash, undefined, undefined, true);
    // 给微任务一个机会，若无竞争且可立刻开跑则保持最准确的初始状态返回值
    await Promise.resolve();
    const latestRun = (await taskRuns.getRun(runId)) ?? queuedRun;
    return {
      runId,
      taskId,
      status: latestRun.status,
      queued: latestRun.status === "queued" || busyBefore,
      run: latestRun,
      done: launched.result,
    };
  }

  /** 将已在库内预先落库的 queued TaskRun 绑定到本运行器后台队列（供 rerunTask 等上层复用） */
  launchPreQueued(input: RunRequest, runId: string, hash: string, taskId: string): Promise<TaskRun> {
    const existing = this.active.get(runId);
    if (existing) {
      if (existing.hash !== hash) throw new Error("执行幂等键冲突");
      return existing.result;
    }
    const detachedInput: RunRequest = { ...input, taskId, signal: undefined };
    return this.launch(detachedInput, runId, hash, undefined, undefined, true).result;
  }

  /** 检查某个任务当前是否已有活跃或排队中的 Run */
  isTaskBusy(taskId: string): boolean {
    if (this.deps.taskRuns.leases.getActiveForTask(taskId)) return true;
    for (const entry of this.active.values()) {
      if (entry.taskId === taskId) return true;
    }
    return false;
  }

  // Outbox 只引用旧账本，绝不接受客户端传入的“已经批准”参数。
  async retry(priorId: string, gateId?: string) {
    const { taskRuns, bridge } = this.deps;
    if (!(await taskRuns.canRetry(priorId))) return;
    const prior = await taskRuns.getRun(priorId);
    const intent = await taskRuns.intent(priorId);
    if (!prior?.roleId || !intent) return;
    const approval = gateId ? await bridge?.approved(gateId, prior.projectId) : undefined;
    if (gateId && !approval) return;
    if (approval && approval.gate.focusId !== `run:${priorId}` && intent.gateId !== gateId) return;
    await this.submit(
      {
        idempotencyKey: `runtime.retry:${priorId}`,
        taskId: prior.taskId,
        roleId: prior.roleId,
        projectId: prior.projectId,
        inputText: prior.requestText,
        toolLimit: intent.toolLimit,
        collectorId: intent.collectorId,
        triggerHeader: intent.triggerHeader,
        workspaceDir: intent.workspaceDir,
        maxDurationMs: intent.maxDurationMs,
        maxCostUsd: intent.maxCostUsd,
      },
      { priorId, policyHash: intent.policyHash, approval: approval?.gate },
    );
  }

  private async submit(input: RunRequest, retry?: Continuation): Promise<TaskRun> {
    const { signal, onEvent, ...params } = input;
    if (!input.idempotencyKey?.trim() || !input.inputText?.trim())
      throw new Error("执行需要幂等键和任务说明");
    const runId = await hashPayload([retry ? "continuation" : "run", input.idempotencyKey]);
    const hash = await hashPayload(params);
    if (this.closed) throw new Error("运行器已关闭");
    const existing = this.active.get(runId);
    if (existing) {
      if (existing.hash !== hash) throw new Error("执行幂等键冲突");
      return existing.result;
    }
    return this.launch(input, runId, hash, undefined, retry).result;
  }

  // 只有本运行器登记过的持久执行才可恢复。先等到适配器已挂载，避免刚开机的审批找不到会话。
  async recover(now: number): Promise<void> {
    const { taskRuns } = this.deps;
    for (const run of await taskRuns.listRuns({ status: "queued" })) {
      if (this.active.has(run.id)) continue;
      await this.finishInterrupted(run.id, "cancelled", "服务重启前尚未开始执行，已取消");
    }
    for (const run of await taskRuns.listRuns({ status: "running" })) {
      const intent = await taskRuns.intent(run.id);
      if (!intent || this.active.has(run.id)) continue;
      const remaining = run.startedAt + intent.maxDurationMs - now;
      if (
        !run.roleId ||
        !run.sessionId ||
        run.runtimeId !== "pi-durable" ||
        run.nodeId !== "server" ||
        remaining <= 0
      ) {
        await this.finishInterrupted(run.id, remaining <= 0 ? "cancelled" : "failed",
          remaining <= 0 ? "执行已超时" : "中断的执行缺少可恢复会话，未重发");
        continue;
      }
      const entry = this.launch(
        {
          taskId: run.taskId,
          projectId: run.projectId,
          roleId: run.roleId,
          inputText: run.requestText,
          idempotencyKey: run.id,
          resumeSessionId: run.sessionId,
          maxDurationMs: remaining,
          maxCostUsd: intent.maxCostUsd,
          toolLimit: intent.toolLimit,
          collectorId: intent.collectorId,
        },
        run.id,
        intent.requestHash,
        intent,
      );
      await Promise.race([entry.ready, entry.result]);
    }
    taskRuns.leases.reclaimStale(now);
  }

  // 无法恢复的执行不会再次打开适配器，仍需给历史与实时流补齐失败终态。
  private async finishInterrupted(runId: string, status: "failed" | "cancelled", summary: string) {
    const run = await this.deps.taskRuns.finishRun(runId, { status, summary });
    const trace = this.deps.traces?.recorder({ taskId: run.taskId, runId });
    trace?.record({ kind: "finished", status, text: summary });
    await trace?.flush();
    return run;
  }

  private launch(
    input: RunRequest,
    runId: string,
    hash: string,
    recovery?: RunIntent,
    retry?: Continuation,
    preQueued = false,
  ) {
    const abort = new AbortController();
    const ready = Promise.withResolvers<void>();
    const taskId = input.taskId ?? `task-${runId}`;
    const result = this.execute(input, runId, abort, hash, recovery, retry, preQueued)
      .catch(async err => {
        if (preQueued) {
          const cur = await this.deps.taskRuns.getRun(runId);
          if (cur?.status === "queued") {
            if (abort.signal.aborted) return this.finishInterrupted(runId, "cancelled", "排队已取消");
            return this.finishInterrupted(runId, "failed", err instanceof Error ? err.message : "排队后启动失败");
          }
          if (cur && cur.status !== "running") return cur;
        }
        if (!recovery || (await this.deps.taskRuns.getRun(runId))?.status !== "running") throw err;
        return this.finishInterrupted(runId, "failed", "恢复时配置已失效，未重发");
      })
      .finally(() => this.active.delete(runId));
    this.active.set(runId, { taskId, abort, result, hash, ready: ready.resolve, queued: preQueued });
    return { result, ready: ready.promise };
  }

  private async execute(
    input: RunRequest,
    runId: string,
    abort: AbortController,
    requestHash: string,
    recovery?: RunIntent,
    retry?: Continuation,
    preQueued = false,
  ): Promise<TaskRun> {
    const { taskRuns, workspace } = this.deps;
    const { projectId, roleId, inputText, triggerHeader, resumeSessionId } = input;
    const taskId = input.taskId ?? `task-${runId}`;
    const previous = await taskRuns.getRun(runId);
    if (previous && !recovery && !preQueued) {
      if (
        (await taskRuns.intent(runId))?.requestHash !== requestHash ||
        previous.taskId !== taskId ||
        previous.projectId !== projectId ||
        previous.requestText !== inputText ||
        previous.roleId !== roleId
      )
        throw new Error("执行幂等键冲突");
      return previous;
    }
    if (preQueued && previous && previous.status !== "queued") {
      return previous;
    }
    const { role, project, adapter, nodeId, workspaceDir, policyHash } = await this.authorize(input, !!recovery);
    const { policy, runtimeId, executionTarget, builtinTools } = role;
    if (recovery && recovery.policyHash !== policyHash) throw new Error("恢复时角色权限已变化");
    if (retry && retry.policyHash !== policyHash) throw new Error("补跑时角色权限已变化，请重新派发");
    const activeMeta = this.active.get(runId);
    if (activeMeta) activeMeta.adapter = adapter;
    const maxDurationMs = cap(input.maxDurationMs, role.policy.maxRunMinutes * 60_000);
    const maxCostUsd = cap(input.maxCostUsd, role.policy.maxCostUsd);

    const runWithLease = async (): Promise<TaskRun> => {
      if (resumeSessionId && !recovery) {
        const prior = (await taskRuns.listRuns({ taskId })).find(
          (r) =>
            r.projectId === projectId &&
            r.roleId === role.id &&
            r.runtimeId === role.runtimeId &&
            r.nodeId === nodeId &&
            r.sessionId === resumeSessionId &&
            r.status !== "running",
        );
        if (!prior) throw new Error("禁止跨任务、角色或节点复用会话");
      }
      let resolvedOriginMessageId = input.originMessageId;
      let existingTask = input.taskId ? await workspace.getTask(taskId) : null;
      if (input.taskId) {
        if (existingTask?.projectId !== projectId || ["done", "cancelled"].includes(existingTask.status)) {
          throw new Error("任务不存在、已关闭或不属于指定项目");
        }
        if (existingTask.blockedCount) throw new Error("TASK_BLOCKED：前置任务尚未结束");
        if (existingTask.checkPause) throw new Error("CHECK_PAUSED：请先由人确认检查前提");
        if (existingTask.effectiveAutonomyMode === "manual" && !input.humanDispatch && !recovery)
          throw new Error("FORBIDDEN_AUTONOMY：人工模式下须由人确认派发任务");
        // 未显式对账前严禁自动或手动切换到其他节点续写断连现场
        const snap = existingTask.disconnectSnapshot;
        if (
          snap &&
          !snap.reconciled &&
          nodeId !== "any_online_node" &&
          snap.nodeId !== nodeId
        ) {
          throw new Error(
            `UNRECONCILED_DISCONNECT：任务在节点 ${snap.nodeId} 断连且尚未对账，禁止切换至节点 ${nodeId} 续写`,
          );
        }
        if (input.originMessageId && existingTask.originMessageId && input.originMessageId !== existingTask.originMessageId) {
          throw new Error("FORBIDDEN_ORIGIN_MUTATION：禁止改写任务已绑定的原始意图消息");
        }
        resolvedOriginMessageId = existingTask.originMessageId ?? input.originMessageId ?? undefined;
        if (!existingTask.originMessageId && input.originMessageId) {
          existingTask = await workspace.updateTask(taskId, { originMessageId: input.originMessageId }, "agent");
        }
      } else {
        existingTask = await workspace.createTask({
          id: taskId,
          collectorId: input.collectorId,
          projectId,
          title: inputText.slice(0, 80),
          requestText: inputText,
          originMessageId: input.originMessageId ?? null,
          roleId,
          actor: "agent",
        });
      }

      // 队列等待期间可能已切换到只读或换库。禁止拿编译时的旧授权创建工作树。
      const revision = await workspaceRevision(project);
      const current = await workspace.getProject(projectId);
      if (!current || await workspaceRevision(current) !== revision)
        throw new Error("项目仓库或权限模式已变更，请重新派发");
      const local = adapter.kind === "pi-durable";
      const writable = policy.workspaceAccess === "worktree_write";
      const readOnlyWorkspace = local && policy.workspaceAccess === "read_only";
      // 只读重跑不继承写入路径。远端续写仍要保留已有工作树供断连对账，发给节点的只有目录别名。
      let repoRef = (writable && existingTask?.repoRef) || project.repoConfig?.repoRef || null;
      let worktreePath = writable ? existingTask?.worktreePath ?? null : null;
      let branch = writable ? existingTask?.branch ?? null : null;
      let baseSha = (writable && existingTask?.baseSha) || project.repoConfig?.defaultBaseSha || null;
      let repoRoot: string | null = null;
      const repoTools = local && builtinTools.some(t => t.startsWith("repo_"));
      if (
        !recovery &&
        project.repoConfig &&
        writable &&
        nodeId === "server" &&
        this.deps.worktrees
      ) {
        const prepared = await this.deps.worktrees.ensureTaskWorktree({
          projectId,
          taskId,
          repoConfig: project.repoConfig,
          repoTools,
          existing: { repoRef, worktreePath, branch, baseSha },
        });
        repoRef = prepared.repoRef;
        repoRoot = prepared.repoRoot;
        worktreePath = prepared.worktreePath;
        branch = prepared.branch;
        baseSha = prepared.baseSha;
      }
      if (local && (readOnlyWorkspace || writable) && project.repoConfig && !repoRoot && this.deps.worktrees) {
        repoRoot = await this.deps.worktrees.resolveLocalRepoRoot(project.repoConfig, abort.signal);
        if (recovery && writable && repoTools && repoRoot && worktreePath)
          await this.deps.worktrees.assertRepoToolWorktree(repoRoot, worktreePath, taskId, abort.signal);
      }
      if (local && writable && (!repoRoot || !worktreePath)) throw new Error("未能准备隔离工作树，请检查项目本地仓库绑定");
      if (readOnlyWorkspace && !repoRoot) throw new Error("本机项目仓库未就绪，请检查项目本地目录");

      const effectiveInputText = retry?.approval
        ? `${inputText}\n\n已批准的 verifiedPayload（仅限原参数）\n${retry.approval.payloadJson}`
        : inputText;
      const spec: CompiledRunSpec = {
        collectorId: input.collectorId,
        runId,
        taskId,
        projectId,
        originMessageId: resolvedOriginMessageId,
        role,
        inputText: effectiveInputText,
        triggerHeader,
        resumeSessionId,
        workspaceDir,
        workspaceRevision: local ? revision : undefined,
        repoRef: repoRef ?? undefined,
        repoRoot: repoRoot ?? undefined,
        worktreePath: worktreePath ?? undefined,
        branch: branch ?? undefined,
        baseSha: baseSha ?? undefined,
        idempotencyKey: input.idempotencyKey,
        maxDurationMs,
        maxCostUsd,
        recovering: !!recovery,
      };
      if (!recovery) {
        const intentPayload: RunIntent = {
          requestHash,
          policyHash,
          maxDurationMs,
          maxCostUsd,
          toolLimit: input.toolLimit,
          collectorId: input.collectorId,
          ...(runtimeId.startsWith("acp:")
            ? {
                workspaceDir,
                triggerHeader,
                gateId: retry?.approval?.id,
              }
            : {}),
        };
        if (preQueued) {
          await taskRuns.promoteQueuedRun(runId, {
            humanDispatch: input.humanDispatch,
            readOnlyWorkspace,
            roleId,
            runtimeId,
            nodeId,
            repoRef,
            worktreePath,
            branch,
            baseSha,
            requestText: inputText,
            intent: intentPayload,
          });
        } else {
          await taskRuns.startRun({
            id: runId,
            humanDispatch: input.humanDispatch,
            readOnlyWorkspace,
            retryOf: retry?.priorId,
            projectId,
            taskId,
            requestText: inputText,
            roleId,
            runtimeId,
            nodeId,
            repoRef,
            worktreePath,
            branch,
            baseSha,
            ownerRunId: runId,
            intent: intentPayload,
          });
        }
      }

      const active = this.active.get(runId)!;
      active.queued = false;
      const artifacts = new Set<string>(previous?.artifactUris);
      let usage: TaskRunUsage = {};
      let summary = "";
      let status: Exclude<TaskRun["status"], "running"> = "failed";
      let deferred: { target: string; gateId?: string; workdir?: string } | undefined;
      let disconnected = false;
      let lease: ReturnType<McpBridge["open"]> | undefined;
      const trace = this.deps.traces?.recorder({ taskId, runId });
      active.trace = trace;
      trace?.record({ kind: "state", state: "running" });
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
            new Promise<never>((_, reject) => {
              deadline = setTimeout(() => reject(new Error("取消超时")), 1000);
            }),
          ]);
        } catch {
          summary += "（运行时未确认取消）";
        } finally {
          clearTimeout(deadline);
        }
      };
      const consume = async () => {
        signal.throwIfAborted();
        if (adapter.kind !== "pi-durable" && this.deps.bridge) {
          lease = this.deps.bridge.open(
            spec,
            signal,
            (gateId) => {
              deferred = {
                target: nodeId !== "server" && nodeId !== "any_online_node" ? `node:${nodeId}` : executionTarget,
                gateId,
              };
              abort.abort("等待审批，批准后自动续跑");
            },
            retry?.approval,
            trace?.record,
          );
        }
        const handle = await adapter.startRun(spec, lease ? { signal, bridge: lease } : undefined);
        if (signal.aborted) return stop(handle);
        active.handle = handle;
        if (handle.runId !== runId || !handle.sessionId) throw new Error("运行时返回了错误的执行或会话标识");
        await taskRuns.bindSession(runId, handle.sessionId);
        active.ready();
        for await (const event of handle.events()) {
          signal.throwIfAborted();
          if (event.kind === "usage") {
            const u = event.usage;
            const counts = [u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens, u.costUsd];
            if (counts.some((v) => v !== undefined && (!Number.isFinite(v) || v < 0)))
              throw new Error("无效用量");
            usage = {
              inputTokens: Math.max(usage.inputTokens ?? 0, u.inputTokens ?? 0),
              outputTokens: Math.max(usage.outputTokens ?? 0, u.outputTokens ?? 0),
              ...(usage.cacheReadTokens !== undefined || u.cacheReadTokens !== undefined
                ? { cacheReadTokens: Math.max(usage.cacheReadTokens ?? 0, u.cacheReadTokens ?? 0) }
                : {}),
              ...(usage.cacheWriteTokens !== undefined || u.cacheWriteTokens !== undefined
                ? { cacheWriteTokens: Math.max(usage.cacheWriteTokens ?? 0, u.cacheWriteTokens ?? 0) }
                : {}),
              costUsd: Math.max(usage.costUsd ?? 0, u.costUsd ?? 0),
            };
            if (usage.costUsd! > maxCostUsd) abort.abort("超出执行费用上限");
            signal.throwIfAborted();
          } else if (event.kind === "artifact") {
            artifacts.add(event.uri);
            await taskRuns.recordArtifact(runId, event.uri);
          } else if (event.kind === "text_delta") summary += event.text;
          if (event.kind !== "finished") trace?.record(event);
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
        if (err instanceof NodeOffline && !signal.aborted) {
          disconnected = true;
          // 已绑定到具体节点时锁定原节点，禁止 any_online_node 未对账自动换机续写
          const pinnedTarget =
            nodeId !== "server" && nodeId !== "any_online_node" ? `node:${nodeId}` : executionTarget;
          deferred = { target: pinnedTarget, gateId: retry?.approval?.id };
        }
        status = deferred ? "retried" : signal.aborted ? "cancelled" : "failed";
        const reason = signal.aborted
          ? String(signal.reason)
          : err instanceof Error
            ? err.message
            : "运行时异常";
        summary = [summary, err instanceof NodeOffline ? `${reason}（${deferred?.target ?? executionTarget}）` : reason]
          .filter(Boolean)
          .join("\n");
        if (!signal.aborted) abort.abort(reason);
        if (active.handle) await stop(active.handle);
      } finally {
        active.handle = undefined;
        active.trace = undefined;
        lease?.close();
        clearTimeout(timer);
        input.signal?.removeEventListener("abort", cancel);
      }
      if (deferred) deferred.workdir = workspaceDir ?? policy.allowedWorkdirs[0];

      // 断连时保存原节点、原目录与未提交改动快照（未对账前禁止自动换机续写）
      let disconnectSnapshot: TaskDisconnectSnapshot | null = null;
      if (disconnected && nodeId !== "any_online_node") {
        const localState = worktreePath ? await inspectWorktreeState(worktreePath) : null;
        disconnectSnapshot = {
          nodeId,
          runId,
          repoRef,
          worktreePath: worktreePath ?? workspaceDir ?? policy.allowedWorkdirs[0] ?? null,
          branch: localState?.branch ?? branch,
          baseSha,
          dirtyFiles: localState?.dirtyFiles ?? [],
          dirty: localState ? localState.dirty : true,
          headSha: localState?.headSha ?? null,
          reason: summary || "执行器断连，现场未对账",
          capturedAt: (this.deps.now ?? Date.now)(),
          reconciled: false,
        };
      }

      const result = await taskRuns.finishRun(runId, {
        status,
        summary,
        usage,
        artifactUris: [...artifacts],
        retry: deferred,
        disconnectSnapshot,
      });
      trace?.record({ kind: "finished", status, text: summary });
      await trace?.flush();
      if (deferred) this.deps.onDeferred?.(result, deferred.target, deferred.gateId);
      try {
        await this.deps.onRunFinished?.(result);
      } catch {
        // 预算告警检查异常不影响已留档的任务执行结果
      }
      return result;
    };

    try {
      if (recovery) {
        return await runWithLease();
      }
      const queueSignal = preQueued ? abort.signal : input.signal;
      return await taskRuns.leases.withTaskQueue(taskId, runId, runWithLease, {
        signal: queueSignal,
        timeoutMs: maxDurationMs,
      });
    } catch (err) {
      if (preQueued && abort.signal.aborted) {
        const cur = await taskRuns.getRun(runId);
        if (cur?.status === "queued") {
          return await this.finishInterrupted(runId, "cancelled", "排队已取消");
        }
      }
      throw err;
    } finally {
      // 防御性释放：即使 startRun 之后出现未捕获异常也绝不泄漏写租约
      taskRuns.leases.release(runId);
    }
  }

  async cancelRun(runId: string, reason = "执行已取消"): Promise<TaskRunCancelResult> {
    const entry = this.active.get(runId);
    if (entry) {
      entry.abort.abort(reason);
      if (entry.queued) {
        const cancelled = await this.deps.taskRuns.cancelQueuedRun(runId, reason);
        if (cancelled && cancelled.status === "cancelled") {
          const trace = this.deps.traces?.recorder({ taskId: cancelled.taskId, runId });
          trace?.record({ kind: "finished", status: "cancelled", text: reason });
          await trace?.flush();
          return { runId, cancelled: true, status: "cancelled", message: reason };
        }
      }
      const cur = await this.deps.taskRuns.getRun(runId);
      return {
        runId,
        cancelled: true,
        status: cur?.status ?? "running",
        message: "已发送取消信号",
      };
    }

    const existing = await this.deps.taskRuns.getRun(runId);
    if (!existing) {
      return { runId, cancelled: false, status: "not_found", message: "未找到执行记录" };
    }
    if (existing.status === "queued") {
      const updated = await this.deps.taskRuns.cancelQueuedRun(runId, reason);
      if (updated) {
        const trace = this.deps.traces?.recorder({ taskId: existing.taskId, runId });
        trace?.record({ kind: "finished", status: "cancelled", text: reason });
        await trace?.flush();
      }
      return { runId, cancelled: true, status: "cancelled", message: reason };
    }
    return {
      runId,
      cancelled: false,
      status: existing.status,
      message: `当前状态（${existing.status}）不可取消`,
    };
  }

  /** 向运行中且具备 steer 能力的 Worker 会话注入中途纠偏指令，并在 ExecutionTrace 中落盘可回放记录 */
  async steerRun(runId: string, text: string): Promise<TaskRunSteerResult> {
    const normalizedRunId = runId?.trim();
    const normalizedText = text?.trim();
    if (!normalizedRunId) {
      throw new Error("INVALID_STEER：缺少目标执行 ID（runId）");
    }
    if (!normalizedText) {
      throw new Error("INVALID_STEER：中途纠偏内容不能为空");
    }

    const entry = this.active.get(normalizedRunId);
    if (!entry) {
      const existing = await this.deps.taskRuns.getRun(normalizedRunId);
      if (!existing) {
        throw new Error(`RUN_NOT_FOUND：未找到执行记录（${normalizedRunId}）`);
      }
      if (existing.status === "queued") {
        throw new Error(`RUN_QUEUED：执行 ${normalizedRunId} 仍在排队等待启动，暂不可中途纠偏`);
      }
      throw new Error(
        `RUN_NOT_RUNNING：执行 ${normalizedRunId} 已结束（当前状态：${existing.status}），无法中途纠偏`,
      );
    }

    if (entry.queued) {
      throw new Error(`RUN_QUEUED：执行 ${normalizedRunId} 仍在排队等待启动，暂不可中途纠偏`);
    }
    if (entry.abort.signal.aborted) {
      throw new Error(`RUN_NOT_RUNNING：执行 ${normalizedRunId} 正在中止，无法中途纠偏`);
    }

    const adapter = entry.adapter;
    if (adapter && !adapter.capabilities.supportsSteer) {
      throw new Error(
        `STEER_UNSUPPORTED：运行时 ${adapter.id} 不支持中途纠偏（仅支持具备 steer 能力的运行时，如 pi-durable）`,
      );
    }
    const handle = entry.handle;
    if (!handle) {
      throw new Error(`RUN_NOT_READY：执行 ${normalizedRunId} 正在初始化会话，请稍后重试中途纠偏`);
    }
    if (typeof handle.steer !== "function") {
      throw new Error(
        `STEER_UNSUPPORTED：运行时 ${adapter?.id ?? "unknown"} 未实现中途纠偏接口`,
      );
    }

    await handle.steer(normalizedText);
    if (entry.trace) {
      entry.trace.record({ kind: "steer", text: normalizedText, actor: "human" });
      await entry.trace.flush();
    }

    return {
      runId: normalizedRunId,
      taskId: entry.taskId,
      steered: true,
      status: "running",
      text: normalizedText,
      message: "已向运行中的 Worker 注入中途纠偏指令",
    };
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
    await Promise.all(runs.map((r) => r.result));
    await this.deps.registry.close();
  }
}
