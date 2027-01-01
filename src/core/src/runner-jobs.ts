// 受限长程作业账本（runner_jobs / runner_job_logs）与自举隔离实例辅助原语
import type { UnifiedDB } from "@pipa/platform";
import type {
  RunnerJob,
  RunnerJobKind,
  RunnerJobLogChunk,
  RunnerJobPreviewInfo,
  RunnerJobStatus,
} from "@pipa/protocol";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseStoredJson } from "./stored-json.ts";

interface RunnerJobRow {
  id: string;
  run_id: string;
  task_id: string;
  project_id: string;
  node_id: string;
  kind: RunnerJobKind;
  command_summary: string;
  cwd: string;
  head_sha: string | null;
  delivery_run_id: string | null;
  timeout_ms: number;
  status: RunnerJobStatus;
  exit_code: number | null;
  stdout_bytes: number;
  stderr_bytes: number;
  log_chunks: number;
  artifacts_json: string;
  preview_json: string | null;
  error_text: string | null;
  heartbeat_at: number | null;
  started_at: number;
  ended_at: number | null;
}

interface RunnerJobLogRow {
  run_id: string;
  chunk_index: number;
  stream: "stdout" | "stderr" | "system";
  text: string;
  created_at: number;
}

function rowToJob(r: RunnerJobRow): RunnerJob {
  return {
    id: r.id,
    runId: r.run_id,
    taskId: r.task_id,
    projectId: r.project_id,
    nodeId: r.node_id,
    kind: r.kind,
    commandSummary: r.command_summary,
    cwd: r.cwd,
    headSha: r.head_sha,
    checkedSha: r.delivery_run_id ? r.head_sha : null,
    deliveryRunId: r.delivery_run_id,
    timeoutMs: r.timeout_ms,
    status: r.status,
    exitCode: r.exit_code,
    stdoutBytes: r.stdout_bytes,
    stderrBytes: r.stderr_bytes,
    logChunks: r.log_chunks,
    artifacts: parseStoredJson<string[]>(r.artifacts_json, []),
    preview: r.preview_json ? parseStoredJson<RunnerJobPreviewInfo | null>(r.preview_json, null) : null,
    errorText: r.error_text,
    heartbeatAt: r.heartbeat_at,
    startedAt: r.started_at,
    endedAt: r.ended_at,
  };
}

export const DEFAULT_JOB_TIMEOUT_MS: Record<RunnerJobKind, number> = {
  check: 15 * 60_000,
  test: 30 * 60_000,
  build: 30 * 60_000,
  preview: 60 * 60_000,
};

export const MAX_JOB_TIMEOUT_MS = 2 * 60 * 60_000;

export function isValidRunnerJobKind(value: unknown): value is RunnerJobKind {
  return value === "check" || value === "test" || value === "build" || value === "preview";
}

export function resolveRestrictedJobCommand(
  kind: RunnerJobKind,
  overrideCommand?: string,
): { command: string; summary: string } {
  const custom = overrideCommand?.trim();
  if (custom) {
    return {
      command: custom,
      summary: `[${kind}] ${custom.length > 160 ? `${custom.slice(0, 157)}...` : custom}`,
    };
  }
  switch (kind) {
    case "check":
      return { command: "bun run check", summary: "[check] bun run check" };
    case "test":
      return { command: "bun test --timeout 15000", summary: "[test] bun test --timeout 15000" };
    case "build":
      return { command: "bun run build:web", summary: "[build] bun run build:web" };
    case "preview":
      return {
        command: "bun src/bun-daemon/src/index.ts",
        summary: "[preview] isolated bun-daemon",
      };
  }
}

/** 探测工作目录所在 Git 仓库的当前 HEAD SHA（非 git 目录返回 null） */
export async function detectGitHeadSha(cwd: string): Promise<string | null> {
  try {
    const proc = Bun.spawn(["git", "-C", cwd, "rev-parse", "HEAD"], {
      stdout: "pipe",
      stderr: "ignore",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_TERMINAL_PROMPT: "0" },
    });
    const out = (await new Response(proc.stdout).text()).trim();
    const code = await proc.exited;
    return code === 0 && /^[a-f0-9]{7,64}$/i.test(out) ? out : null;
  } catch {
    return null;
  }
}

/** 在回环网卡 127.0.0.1 上申请一个当前空闲的动态隔离端口（避免争用 7421） */
export function allocateLoopbackPort(): number {
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(""),
  });
  const port = probe.port ?? 0;
  probe.stop(true);
  if (!port || port === 7421) {
    throw new Error("无法分配独立回环测试端口");
  }
  return port;
}

export interface PreparedIsolatedInstance {
  root: string;
  info: RunnerJobPreviewInfo;
  env: Record<string, string>;
  cleanup: () => Promise<void>;
}

/** 为 preview / 隔离 build / 隔离 test 作业创建临时数据目录与动态隔离端口，并在结束时自动清理 */
export async function prepareIsolatedInstance(opts: {
  kind: RunnerJobKind;
  runId: string;
  controlDataDir?: string;
  outDir?: string;
}): Promise<PreparedIsolatedInstance> {
  const root = await mkdtemp(join(tmpdir(), `pipa-${opts.kind}-${opts.runId.slice(0, 8)}-`));
  if (opts.controlDataDir) {
    const realCtrl = resolve(opts.controlDataDir);
    const realRoot = resolve(root);
    if (realRoot === realCtrl || realRoot.startsWith(`${realCtrl}/`)) {
      await rm(root, { recursive: true, force: true });
      throw new Error("FORBIDDEN_ISOLATION：隔离实例临时目录不得位于控制面数据目录内");
    }
  }
  const dataDir = join(root, "data");
  const outDir = opts.kind === "build" ? (opts.outDir ? resolve(opts.outDir) : join(root, "web-dist")) : null;
  const port = allocateLoopbackPort();
  const host = "127.0.0.1";
  const url = `http://${host}:${port}`;
  const secret = randomBytes(24).toString("hex");
  const env: Record<string, string> = {
    PIPA_DATA_DIR: dataDir,
    PIPA_HOST: host,
    PIPA_PORT: String(port),
    PIPA_MASTER_SECRET: secret,
    PIPA_PROXY_TARGET: url,
    ...(outDir ? { PIPA_WEB_OUT_DIR: outDir } : {}),
  };
  return {
    root,
    info: {
      host,
      port,
      url,
      dataDir,
      proxyTarget: url,
      outDir,
    },
    env,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
}

export class RunnerJobService {
  private readonly db: UnifiedDB;
  private readonly now: () => number;

  constructor(db: UnifiedDB, now: () => number = () => Date.now()) {
    this.db = db;
    this.now = now;
  }

  async create(input: {
    runId: string;
    taskId: string;
    projectId: string;
    nodeId: string;
    kind: RunnerJobKind;
    commandSummary: string;
    cwd: string;
    headSha: string | null;
    timeoutMs: number;
    status?: RunnerJobStatus;
    artifacts?: string[];
    preview?: RunnerJobPreviewInfo | null;
    startedAt?: number;
  }): Promise<RunnerJob> {
    const startedAt = input.startedAt ?? this.now();
    await this.db.run(
      `INSERT INTO runner_jobs (
        id, run_id, task_id, project_id, node_id, kind, command_summary, cwd, head_sha,
        timeout_ms, status, exit_code, stdout_bytes, stderr_bytes, log_chunks,
        artifacts_json, preview_json, error_text, heartbeat_at, started_at, ended_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, 0, ?, ?, NULL, ?, ?, NULL)`,
      [
        input.runId,
        input.runId,
        input.taskId,
        input.projectId,
        input.nodeId,
        input.kind,
        input.commandSummary,
        input.cwd,
        input.headSha,
        input.timeoutMs,
        input.status ?? "running",
        JSON.stringify(input.artifacts ?? [`job-log://${input.runId}`]),
        input.preview ? JSON.stringify(input.preview) : null,
        startedAt,
        startedAt,
      ],
    );
    return (await this.get(input.runId))!;
  }

  async markRunning(runId: string): Promise<void> {
    const ts = this.now();
    await this.db.run(
      `UPDATE runner_jobs SET status = 'running', heartbeat_at = ? WHERE run_id = ? AND status = 'queued'`,
      [ts, runId],
    );
  }

  async appendLog(
    runId: string,
    chunkIndex: number,
    stream: "stdout" | "stderr" | "system",
    text: string,
  ): Promise<RunnerJobLogChunk> {
    const ts = this.now();
    const byteLen = Buffer.byteLength(text, "utf8");
    await this.db.batch([
      {
        sql: `INSERT OR IGNORE INTO runner_job_logs (run_id, chunk_index, stream, text, created_at)
              VALUES (?, ?, ?, ?, ?)`,
        params: [runId, chunkIndex, stream, text, ts],
      },
      {
        sql: `UPDATE runner_jobs
              SET stdout_bytes = stdout_bytes + CASE WHEN ? = 'stdout' THEN ? ELSE 0 END,
                  stderr_bytes = stderr_bytes + CASE WHEN ? = 'stderr' THEN ? ELSE 0 END,
                  log_chunks = log_chunks + 1,
                  heartbeat_at = ?
              WHERE run_id = ?`,
        params: [stream, byteLen, stream, byteLen, ts, runId],
      },
    ]);
    return { runId, chunkIndex, stream, text, createdAt: ts };
  }

  async touchHeartbeat(runId: string): Promise<void> {
    await this.db.run(`UPDATE runner_jobs SET heartbeat_at = ? WHERE run_id = ? AND status = 'running'`, [
      this.now(),
      runId,
    ]);
  }

  async finish(
    runId: string,
    input: {
      status: Exclude<RunnerJobStatus, "queued" | "running">;
      exitCode: number | null;
      artifacts?: string[];
      errorText?: string | null;
      signal?: AbortSignal;
    },
  ): Promise<RunnerJob | null> {
    const existing = await this.get(runId);
    if (!existing) return null;
    if (existing.status !== "running" && existing.status !== "queued") return existing;
    const endedAt = this.now();
    const artifacts = [...new Set([...existing.artifacts, ...(input.artifacts ?? [])])];
    // 命令已退出到回执落盘之间仍可取消。保留真实退出码，只有终态和退出码都成功才可采信。
    const cancelled = input.signal?.aborted;
    await this.db.run(
      `UPDATE runner_jobs
       SET status = ?, exit_code = ?, artifacts_json = ?, error_text = ?, heartbeat_at = ?, ended_at = ?
       WHERE run_id = ? AND status IN ('running', 'queued')`,
      [
        cancelled ? "cancelled" : input.status,
        input.exitCode,
        JSON.stringify(artifacts),
        cancelled ? "作业已取消" : input.errorText ?? null,
        endedAt,
        endedAt,
        runId,
      ],
    );
    return await this.get(runId);
  }

  async get(runId: string): Promise<RunnerJob | null> {
    const row = await this.db.first<RunnerJobRow>(
      `SELECT *, (SELECT delivery_run_id FROM task_runs WHERE id=runner_jobs.run_id) delivery_run_id
       FROM runner_jobs WHERE run_id = ? OR id = ? LIMIT 1`,
      [runId, runId],
    );
    return row ? rowToJob(row) : null;
  }

  async list(filter: {
    taskId?: string;
    projectId?: string;
    kind?: RunnerJobKind;
    status?: RunnerJobStatus;
    limit?: number;
  } = {}): Promise<RunnerJob[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.taskId) {
      clauses.push("task_id = ?");
      params.push(filter.taskId);
    }
    if (filter.projectId) {
      clauses.push("project_id = ?");
      params.push(filter.projectId);
    }
    if (filter.kind) {
      clauses.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(500, filter.limit ?? 100));
    const rows = await this.db.query<RunnerJobRow>(
      `SELECT *, (SELECT delivery_run_id FROM task_runs WHERE id=runner_jobs.run_id) delivery_run_id
       FROM runner_jobs ${where} ORDER BY started_at DESC LIMIT ?`,
      [...params, limit],
    );
    return rows.map(rowToJob);
  }

  async logs(runId: string, opts: { afterChunk?: number; limit?: number } = {}): Promise<RunnerJobLogChunk[]> {
    const afterChunk = typeof opts.afterChunk === "number" && Number.isFinite(opts.afterChunk)
      ? Math.floor(opts.afterChunk)
      : -1;
    const limit = Math.max(1, Math.min(2000, opts.limit ?? 500));
    const rows = await this.db.query<RunnerJobLogRow>(
      `SELECT run_id, chunk_index, stream, text, created_at
       FROM runner_job_logs
       WHERE run_id = ? AND chunk_index > ?
       ORDER BY chunk_index ASC
       LIMIT ?`,
      [runId, afterChunk, limit],
    );
    return rows.map((r) => ({
      runId: r.run_id,
      chunkIndex: r.chunk_index,
      stream: r.stream,
      text: r.text,
      createdAt: r.created_at,
    }));
  }
}
