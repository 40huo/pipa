// 受限长程作业执行器（check / test / build / preview）：
// - 独立于 HTTP 请求生命周期运行，先落盘 task_runs + runner_jobs 再后台启动
// - 分段流式写入 runner_job_logs 并同步经 execution_traces / SSE 推送与断线补帧
// - 支持可配置超时（解除 120s 硬截断）、心跳保活、POSIX 进程组取消与隔离预览实例自动清理
import {
  checkCommandSafety,
  DEFAULT_JOB_TIMEOUT_MS,
  detectGitHeadSha,
  hashPayload,
  isValidRunnerJobKind,
  MAX_JOB_TIMEOUT_MS,
  prepareIsolatedInstance,
  resolveRestrictedJobCommand,
  type ExecutionTraceService,
  type PreparedIsolatedInstance,
  type RunnerJobService,
  type TaskRunService,
  type WorkspaceService,
} from "@pipa/core";
import type { SandboxExecResult, SandboxHost } from "@pipa/platform";
import type {
  RunnerJob,
  RunnerJobInput,
  RunnerJobLaunchResult,
  TaskRunCancelResult,
} from "@pipa/protocol";
import { resolve } from "node:path";

export interface JobExecutorDeps {
  jobs: RunnerJobService;
  taskRuns: TaskRunService;
  workspace: WorkspaceService;
  traces: ExecutionTraceService;
  sandbox: SandboxHost;
  sandboxRoot: string;
  controlDataDir?: string;
  dispatchRemoteJob?: (
    nodeId: string,
    payload: {
      runId: string;
      workdir: string;
      command: string;
      timeoutMs: number;
      onChunk: (stream: "stdout" | "stderr", text: string) => void;
      onHeartbeat: (elapsedMs: number) => void;
      signal: AbortSignal;
    },
  ) => Promise<SandboxExecResult>;
}

interface ActiveJobEntry {
  runId: string;
  taskId: string;
  abort: AbortController;
  done: Promise<RunnerJob>;
  isolated?: PreparedIsolatedInstance;
}

export class DaemonJobExecutor {
  private readonly deps: JobExecutorDeps;
  private readonly active = new Map<string, ActiveJobEntry>();
  private closed = false;

  constructor(deps: JobExecutorDeps) {
    this.deps = deps;
  }

  has(runId: string): boolean {
    return this.active.has(runId);
  }

  async start(
    input: RunnerJobInput,
    opts?: { idempotencyKey?: string },
  ): Promise<{ launch: RunnerJobLaunchResult; done: Promise<RunnerJob> }> {
    if (this.closed) throw new Error("作业执行器已关闭");
    if (!isValidRunnerJobKind(input.kind)) {
      throw new Error(`不支持的作业类型：${String(input.kind)}（仅允许 check / test / build / preview）`);
    }
    const projectId = input.projectId ?? "personal-ops";
    const project = await this.deps.workspace.getProject(projectId);
    if (!project) throw new Error(`项目不存在：${projectId}`);

    const rawKey = input.idempotencyKey?.trim() || opts?.idempotencyKey?.trim() || crypto.randomUUID();
    const runId = await hashPayload(["job", rawKey]);
    const existingJob = await this.deps.jobs.get(runId);
    if (existingJob) {
      const existingRun = (await this.deps.taskRuns.getRun(runId))!;
      const activeEntry = this.active.get(runId);
      return {
        launch: {
          runId,
          taskId: existingJob.taskId,
          status: existingJob.status,
          job: existingJob,
          run: existingRun,
        },
        done: activeEntry?.done ?? Promise.resolve(existingJob),
      };
    }

    const { command, summary } = resolveRestrictedJobCommand(input.kind, input.command);
    const safety = checkCommandSafety(command);
    if (!safety.ok) {
      throw new Error(`作业命令被安全基线拦截：${safety.reason}`);
    }

    const defaultTimeout = DEFAULT_JOB_TIMEOUT_MS[input.kind];
    const requestedTimeout = input.timeoutMs ?? defaultTimeout;
    if (!Number.isFinite(requestedTimeout) || requestedTimeout <= 0) {
      throw new Error("作业超时必须为正数毫秒");
    }
    const timeoutMs = Math.min(Math.floor(requestedTimeout), MAX_JOB_TIMEOUT_MS);

    let taskId = input.taskId;
    let taskWorktree: string | null = null;
    if (taskId) {
      const task = await this.deps.workspace.getTask(taskId);
      if (!task || task.projectId !== projectId) {
        throw new Error("任务不存在或不属于指定项目");
      }
      taskWorktree = task.worktreePath ?? null;
    } else {
      taskId = `task-${runId}`;
      await this.deps.workspace.createTask({
        id: taskId,
        projectId,
        title: summary,
        requestText: summary,
        dispatchMode: "backlog_only",
        actor: "human",
      });
    }

    const nodeId = input.nodeId?.trim() || "server";
    const isRemote = nodeId !== "server";
    const useIsolated = input.isolated ?? input.kind === "preview";
    let isolated: PreparedIsolatedInstance | undefined;
    if (!isRemote && useIsolated) {
      isolated = await prepareIsolatedInstance({
        kind: input.kind,
        runId,
        controlDataDir: this.deps.controlDataDir,
        outDir: input.outDir,
      });
    }

    const effectiveCwd = isRemote
      ? (input.cwd?.trim() || "default")
      : resolve(input.cwd?.trim() || input.authorizedRoot?.trim() || taskWorktree || this.deps.sandboxRoot);
    const authorizedRoot = !isRemote
      ? resolve(input.authorizedRoot?.trim() || taskWorktree || effectiveCwd)
      : undefined;
    const headSha = !isRemote ? await detectGitHeadSha(effectiveCwd) : null;

    const initialArtifacts = [`job-log://${runId}`];
    if (isolated?.info.outDir) initialArtifacts.push(`file://${isolated.info.outDir}`);
    if (isolated?.info.url && input.kind === "preview") initialArtifacts.push(isolated.info.url);

    // 受限作业允许与同任务其他独立作业或主 Run 并行观测，不争用任务写租约：
    // 先直接落库独立的 task_runs + runner_jobs 记录，并立即返回 runId。
    const run = await this.deps.taskRuns.enqueueRun({
      id: runId,
      taskId,
      projectId,
      focusId: `job:${input.kind}`,
      runtimeId: isRemote ? `remote:${nodeId}` : `runner-job:${input.kind}`,
      nodeId,
      worktreePath: isRemote ? null : effectiveCwd,
      baseSha: headSha,
      requestText: summary,
    });
    const job = await this.deps.jobs.create({
      runId,
      taskId,
      projectId,
      nodeId,
      kind: input.kind,
      commandSummary: summary,
      cwd: effectiveCwd,
      headSha,
      timeoutMs,
      status: "running",
      artifacts: initialArtifacts,
      preview: isolated?.info ?? null,
    });

    const abort = new AbortController();
    const trace = this.deps.traces.recorder({ taskId, runId });
    let chunkIndex = 0;
    let logChain = Promise.resolve();

    const appendChunk = (stream: "stdout" | "stderr" | "system", text: string) => {
      if (!text) return;
      const idx = chunkIndex++;
      logChain = logChain
        .then(async () => {
          await this.deps.jobs.appendLog(runId, idx, stream, text);
          const prefix = stream === "stderr" ? "[stderr] " : "";
          trace.record({ kind: "text_delta", text: `${prefix}${text}` });
          await trace.flush();
        })
        .catch(() => {
          // 单条日志写入异常不中断主作业
        });
    };

    const done = (async (): Promise<RunnerJob> => {
      // 直接将本条独立作业记录标记为 running（不占用任务写租约，允许多条独立作业并发观测）
      await this.deps.taskRuns.promoteQueuedRunForJob(runId);
      trace.record({ kind: "state", state: "running" });
      await trace.flush();

      let result: SandboxExecResult;
      try {
        if (isRemote) {
          if (!this.deps.dispatchRemoteJob) {
            throw new Error(`未配置远端节点作业通道：${nodeId}`);
          }
          result = await this.deps.dispatchRemoteJob(nodeId, {
            runId,
            workdir: effectiveCwd,
            command,
            timeoutMs,
            signal: abort.signal,
            onChunk: (stream, text) => appendChunk(stream, text),
            onHeartbeat: () => {
              void this.deps.jobs.touchHeartbeat(runId).catch(() => {});
            },
          });
        } else {
          if (!this.deps.sandbox.execStreaming) {
            const fallback = await this.deps.sandbox.execContainer(projectId, command, {
              cwd: effectiveCwd,
              authorizedRoot,
              timeoutMs,
            });
            if (fallback.stdout) appendChunk("stdout", fallback.stdout);
            if (fallback.stderr) appendChunk("stderr", fallback.stderr);
            result = fallback;
          } else {
            result = await this.deps.sandbox.execStreaming(projectId, command, {
              cwd: effectiveCwd,
              authorizedRoot,
              homeDir: isolated?.root,
              timeoutMs,
              maxTimeoutMs: MAX_JOB_TIMEOUT_MS,
              signal: abort.signal,
              heartbeatMs: input.heartbeatMs ?? 10_000,
              env: {
                ...(input.env ?? {}),
                ...(isolated?.env ?? {}),
              },
              allowEnvKeys: isolated ? Object.keys(isolated.env) : undefined,
              onChunk: (stream, text) => appendChunk(stream, text),
              onHeartbeat: () => {
                void this.deps.jobs.touchHeartbeat(runId).catch(() => {});
              },
            });
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        appendChunk("system", `${msg}\n`);
        result = {
          exitCode: abort.signal.aborted ? 130 : 1,
          stdout: "",
          stderr: msg,
          cancelled: abort.signal.aborted,
        };
      } finally {
        await logChain;
        if (isolated) {
          await isolated.cleanup().catch(() => {
            // 清理临时预览目录失败不掩盖作业真实退出状态
          });
        }
      }

      const finalStatus: "done" | "failed" | "cancelled" =
        result.cancelled || abort.signal.aborted
          ? "cancelled"
          : result.exitCode === 0
            ? "done"
            : "failed";
      const summaryText =
        finalStatus === "cancelled"
          ? `作业已取消（${summary}）`
          : finalStatus === "done"
            ? `作业通过（exit=${result.exitCode}，${summary}）`
            : `作业失败（exit=${result.exitCode}${result.timedOut ? "，超时" : ""}，${summary}）`;

      const finishedJob = await this.deps.jobs.finish(runId, {
        status: finalStatus,
        exitCode: result.exitCode,
        artifacts: initialArtifacts,
        errorText: finalStatus === "done" ? null : (result.stderr.trim().slice(-1000) || summaryText),
      });
      await this.deps.taskRuns.finishRun(runId, {
        status: finalStatus,
        summary: summaryText,
        artifactUris: initialArtifacts,
        skipTaskStatusUpdate: true,
      });
      trace.record({ kind: "finished", status: finalStatus, text: summaryText });
      await trace.flush();
      this.active.delete(runId);
      return finishedJob ?? (await this.deps.jobs.get(runId))!;
    })();

    this.active.set(runId, { runId, taskId, abort, done, isolated });
    await Promise.resolve();
    const currentRun = (await this.deps.taskRuns.getRun(runId)) ?? run;
    const currentJob = (await this.deps.jobs.get(runId)) ?? job;
    return {
      launch: {
        runId,
        taskId,
        status: currentJob.status,
        job: currentJob,
        run: currentRun,
      },
      done,
    };
  }

  async cancel(runId: string, reason = "作业已取消"): Promise<TaskRunCancelResult> {
    const entry = this.active.get(runId);
    if (!entry) {
      const job = await this.deps.jobs.get(runId);
      if (!job) {
        return { runId, cancelled: false, status: "not_found", message: "未找到作业记录" };
      }
      if (job.status === "queued") {
        await this.deps.jobs.finish(runId, { status: "cancelled", exitCode: 130, errorText: reason });
        await this.deps.taskRuns.cancelQueuedRun(runId, reason);
        return { runId, cancelled: true, status: "cancelled", message: reason };
      }
      return {
        runId,
        cancelled: false,
        status: job.status,
        message: `当前作业状态（${job.status}）不可取消`,
      };
    }

    entry.abort.abort(reason);
    await entry.done;
    const cur = await this.deps.jobs.get(runId);
    return {
      runId,
      cancelled: true,
      status: cur?.status ?? "cancelled",
      message: reason,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    const entries = [...this.active.values()];
    for (const entry of entries) entry.abort.abort("服务关闭");
    await Promise.allSettled(entries.map((e) => e.done));
  }
}
