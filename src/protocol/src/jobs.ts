// 受限长程作业（check / test / build / preview）、异步 Run 回执与隔离实例契约
import type { Task, TaskRun, TaskRunStatus } from "./index.ts";

export type RunnerJobKind = "check" | "test" | "build" | "preview";
export type RunnerJobStatus = "queued" | "running" | "done" | "failed" | "cancelled";
export type RequiredCheck = Exclude<RunnerJobKind, "preview">;

export interface TaskRollbackReceipt {
  taskId: string;
  projectId: string;
  actor: "human";
  branch: string;
  fromSha: string;
  rollbackRef: string;
  backupRef: string;
  deliveryRunId: string | null;
  rolledBackAt: number;
}

export interface FailedCheckAttempt {
  runId: string;
  headSha: string;
  logRef: string;
  summary: string;
}

export interface CheckPause {
  baseSha: string;
  kind: RequiredCheck;
  exitCode: number;
  attempts: [FailedCheckAttempt, FailedCheckAttempt];
}

export interface CommitDelivery {
  requiredChecks?: RequiredCheck[];
  /** 产出候选提交的 Run。每次重新交付都独立验收。 */
  deliveryRunId?: string | null;
  headSha?: string | null;
  diffRef?: string | null;
  prRef?: string | null;
  rollbackRef?: string | null;
}

export interface CheckEvidence {
  kind: RequiredCheck;
  checkedSha: string | null;
  deliveryRunId: string;
  runId: string;
  logRef: string;
  exitCode: number | null;
  status: RunnerJobStatus;
}

export interface RunnerJobPreviewInfo {
  host: string;
  port: number;
  url: string;
  dataDir: string;
  proxyTarget: string;
  outDir?: string | null;
}

export interface RunnerJob {
  id: string;
  runId: string;
  taskId: string;
  projectId: string;
  nodeId: string;
  kind: RunnerJobKind;
  commandSummary: string;
  cwd: string;
  headSha: string | null;
  /** 只有绑定候选提交的预设作业可产生验收证据。 */
  checkedSha?: string | null;
  deliveryRunId?: string | null;
  timeoutMs: number;
  status: RunnerJobStatus;
  exitCode: number | null;
  stdoutBytes: number;
  stderrBytes: number;
  logChunks: number;
  artifacts: string[];
  preview: RunnerJobPreviewInfo | null;
  errorText: string | null;
  heartbeatAt: number | null;
  startedAt: number;
  endedAt: number | null;
}

export interface RunnerJobLogChunk {
  runId: string;
  chunkIndex: number;
  stream: "stdout" | "stderr" | "system";
  text: string;
  createdAt: number;
}

export interface RunnerJobInput {
  kind: RunnerJobKind;
  projectId?: string;
  taskId?: string;
  /** 可选目标节点（"server" 或已在线节点 ID） */
  nodeId?: string;
  /** 可选工作目录（留空则优先使用任务隔离 worktree，否则使用项目沙箱根） */
  cwd?: string;
  /** 可选授权根目录（用于临时仓库或已授权 worktree） */
  authorizedRoot?: string;
  /** 可选受控命令（仅已鉴权控制面可覆盖默认 check/test/build/preview 命令） */
  command?: string;
  /** 可选作业超时毫秒（默认 10min–30min，解除 120s 硬截断） */
  timeoutMs?: number;
  /** 可选心跳间隔毫秒 */
  heartbeatMs?: number;
  /** build/preview 是否启用隔离临时数据目录、动态端口与输出目录 */
  isolated?: boolean;
  /** 可选隔离构建输出目录（仅 build + isolated 生效） */
  outDir?: string;
  /** 仅允许安全非密钥附加变量（例如测试夹具或端口配置） */
  env?: Record<string, string>;
  /** 仅测试/内部显式等待结果时使用（不绑定 HTTP 请求 AbortSignal） */
  wait?: boolean;
  /** 幂等键（留空则取 clientMutationId / req.id） */
  idempotencyKey?: string;
}

export interface RunnerJobLaunchResult {
  runId: string;
  taskId: string;
  status: RunnerJobStatus;
  job: RunnerJob;
  run: TaskRun;
}

export interface TaskRunLaunchResult {
  runId: string;
  taskId: string;
  status: TaskRunStatus;
  queued: boolean;
  run: TaskRun;
}

export interface TaskRerunLaunchResult extends TaskRunLaunchResult {
  task: Task;
  runs: TaskRun[];
}

export interface TaskRunCancelResult {
  runId: string;
  cancelled: boolean;
  status: TaskRunStatus | "not_found";
  message?: string;
}

export interface TaskRunSteerResult {
  runId: string;
  taskId: string;
  steered: boolean;
  status: TaskRunStatus;
  text: string;
  message?: string;
}
