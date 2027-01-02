import { parseStoredJson } from "./stored-json.ts";
import { WorkflowStore } from "./workflow-store.ts";
import { assertNotRollingBack, commitRefs, pauseRepeatedCheck, requiredChecks, resetCheckFailures } from "./commit-delivery.ts";
import { readDeliveryHead } from "./worktree.ts";
import type { BunSqliteDB } from "@pipa/platform/bun";
// L1 强制不可变执行留档账本（task_runs）：记录全部执行，成果汇总按 task_id 去重且按实际发生日 outcome_at 归期
import type {
  ActorKind,
  EvidenceRef,
  TaskDisconnectSnapshot,
  TaskRun,
  TaskRunStatus,
  TaskRunUsage,
} from "@pipa/protocol";
import type { SqlStatement, UnifiedDB } from "@pipa/platform";
import { buildOutboxInsertStatement } from "./outbox.ts";
import {
  buildLeaseResourceKeys,
  leaseAcquireStatements,
  leaseReleaseStatement,
  WriteLeaseService,
} from "./write-leases.ts";
import { ulid } from "ulid";

// 启动事件只存幂等及权限指纹和资源上限，供控制面冷启动时核对，绝不复制 Prompt 或凭证。
export interface RunIntent {
  collectorId?: string;
  requestHash: string;
  policyHash: string;
  maxDurationMs: number;
  maxCostUsd: number;
  toolLimit?: string[];
  workspaceDir?: string;
  triggerHeader?: string;
  gateId?: string;
}

// 队列初筛和真正插入都检查同一条件，覆盖编译角色期间发生的人工取消、改派或新一轮执行。
const retryable = `SELECT 1 FROM task_runs r JOIN tasks t ON t.id=r.task_id
  WHERE r.id=? AND r.status='retried' AND t.status='waiting' AND t.role_id=r.role_id
  AND t.check_pause_json IS NULL AND NOT EXISTS (SELECT 1 FROM manual_tasks WHERE id=t.id)
  AND NOT EXISTS (SELECT 1 FROM task_runs n WHERE n.task_id=t.id AND n.rowid>r.rowid)`;

// 调用方可能先编译角色或等待租约，入队、真正取租约时都要按当前任务状态复核。
function assertRunAllowed(db: WorkflowStore, id: string, path?: string | null, humanDispatch = false) {
  assertNotRollingBack(db, id, path);
  if (db.get("SELECT 1 FROM tasks WHERE id=? AND check_pause_json IS NOT NULL", id))
    throw new Error("CHECK_PAUSED：重复检查失败，请先由人确认前提或补充指令重新派发");
  if (!humanDispatch && db.get("SELECT 1 FROM manual_tasks WHERE id=?", id))
    throw new Error("FORBIDDEN_AUTONOMY：人工模式下须由人确认派发任务");
}

// 人工撤单、改派或手动开启新一轮时，旧的续跑通知与待决审批一起收尾，避免随后重新打开任务误触发。
export function retireRetries(taskId: string, ts: number) {
  const runs = `SELECT id FROM task_runs WHERE task_id=? AND status='retried'`;
  return [
    {
      sql: `UPDATE action_gates SET status='expired', resolved_at=?
            WHERE status='pending' AND focus_id IN (SELECT 'run:'||id FROM (${runs}))`,
      params: [ts, taskId],
    },
    {
      sql: `UPDATE outbox SET status='delivered', delivered_at=?
            WHERE status='pending' AND event_type='runtime.retry'
            AND idempotency_key IN (SELECT 'runtime.retry:'||id FROM (${runs}))`,
      params: [ts, taskId],
    },
  ];
}

interface TaskRunRow {
  id: string;
  task_id: string;
  project_id: string;
  focus_id: string;
  role_id: string | null;
  runtime_id: string;
  node_id: string;
  session_id: string | null;
  repo_ref: string | null;
  worktree_path: string | null;
  branch: string | null;
  base_sha: string | null;
  head_sha: string | null;
  delivery_run_id: string | null;
  required_checks_json: string;
  pr_ref: string | null;
  owner_run_id: string | null;
  status: TaskRunStatus;
  request_text: string;
  artifact_uris_json: string;
  evidence_refs_json: string;
  summary: string;
  outcome_at: number;
  started_at: number;
  ended_at: number | null;
  usage_json: string;
}

function rowToTaskRun(r: TaskRunRow): TaskRun {
  return {
    id: r.id,
    taskId: r.task_id,
    projectId: r.project_id,
    focusId: r.focus_id,
    roleId: r.role_id,
    runtimeId: r.runtime_id,
    nodeId: r.node_id,
    sessionId: r.session_id,
    repoRef: r.repo_ref,
    worktreePath: r.worktree_path,
    branch: r.branch,
    baseSha: r.base_sha,
    headSha: r.head_sha,
    deliveryRunId: r.delivery_run_id ?? (r.head_sha ? r.id : null),
    requiredChecks: requiredChecks(JSON.parse(r.required_checks_json)),
    prRef: r.pr_ref,
    ...commitRefs(r.base_sha, r.head_sha),
    ownerRunId: r.owner_run_id ?? r.id,
    status: r.status,
    requestText: r.request_text,
    artifactUris: parseStoredJson<string[]>(r.artifact_uris_json, []),
    evidenceRefs: parseStoredJson<EvidenceRef[]>(r.evidence_refs_json, []),
    summary: r.summary,
    outcomeAt: r.outcome_at,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    usage: parseStoredJson<TaskRunUsage>(r.usage_json, {}),
  };
}

/**
 * 纯函数：成果汇总去重规则
 * - 同一任务取消重跑记 2 条执行记录（allRuns 全量保留用于审计对账）
 * - 业务成果严格按 task_id 去重仅计 1 次（取该 task 最新一条 status='done' 的执行记录）
 */
export function deduplicateTaskOutcomes(runs: readonly TaskRun[]): {
  allRuns: TaskRun[];
  uniqueOutcomes: TaskRun[];
  cancelledOrFailedRuns: TaskRun[];
} {
  const byTask = new Map<string, TaskRun>();
  const cancelledOrFailedRuns: TaskRun[] = [];

  for (const run of runs) {
    if (run.status === "failed" || run.status === "cancelled" || run.status === "retried") {
      cancelledOrFailedRuns.push(run);
      continue;
    }
    if (run.status === "done") {
      const prev = byTask.get(run.taskId);
      if (!prev || run.startedAt >= prev.startedAt) {
        byTask.set(run.taskId, run);
      }
    }
  }

  return {
    allRuns: [...runs],
    uniqueOutcomes: [...byTask.values()].sort((a, b) => a.outcomeAt - b.outcomeAt),
    cancelledOrFailedRuns,
  };
}

export class TaskRunService {
  private readonly db: UnifiedDB;
  private readonly now: () => number;
  private readonly workflow: WorkflowStore;
  readonly leases: WriteLeaseService;

  constructor(
    db: BunSqliteDB,
    now: () => number = () => Date.now(),
    workflow?: WorkflowStore,
    leases?: WriteLeaseService,
  ) {
    this.db = db;
    this.now = now;
    this.workflow = workflow ?? new WorkflowStore(db, this.now);
    this.leases = leases ?? new WriteLeaseService(db, this.now);
  }

  /** 预先落库排队态 TaskRun（不占用写租约），用于异步返回 runId 与 UI 排队展示 */
  async enqueueRun(input: {
    id?: string;
    humanDispatch?: boolean;
    revisedInstruction?: boolean;
    delivery?: { runId: string; headSha: string };
    intent?: RunIntent;
    taskId: string;
    projectId: string;
    focusId?: string;
    roleId?: string;
    runtimeId?: string;
    nodeId?: string;
    repoRef?: string | null;
    worktreePath?: string | null;
    branch?: string | null;
    baseSha?: string | null;
    ownerRunId?: string | null;
    requestText: string;
    outcomeAt?: number;
    startedAt?: number;
  }): Promise<TaskRun> {
    const id = input.id ?? ulid();
    const ownerRunId = input.ownerRunId ?? id;
    const nodeId = input.nodeId ?? "server";
    const startedAt = input.startedAt ?? this.now();
    const outcomeAt = input.outcomeAt ?? startedAt;

    const task = await this.db.first<{ project_id: string }>("SELECT project_id FROM tasks WHERE id=?", [input.taskId]);
    if (task?.project_id !== input.projectId) throw new Error("任务不存在或不属于当前项目");

    this.workflow.write(() => {
      if (input.humanDispatch && input.revisedInstruction)
        resetCheckFailures(this.workflow, input.taskId, "rerun");
      assertRunAllowed(this.workflow, input.taskId, input.worktreePath, input.humanDispatch);
      if (input.delivery && !this.workflow.get(`SELECT 1 FROM tasks t JOIN task_runs d ON t.delivery_run_id=d.id
          WHERE t.id=? AND d.id=? AND d.head_sha=? AND t.worktree_path=? AND t.status NOT IN ('done','cancelled')`,
          input.taskId, input.delivery.runId, input.delivery.headSha, input.worktreePath ?? null))
        throw new Error("CHECK_REQUIRED：任务已关闭或交付已变更，请刷新后重新检查");
      this.workflow.execute({
        sql: `INSERT INTO task_runs (
          id, task_id, project_id, focus_id, role_id, runtime_id, node_id, session_id,
          repo_ref, worktree_path, branch, base_sha, owner_run_id,
          status, request_text, artifact_uris_json, evidence_refs_json, summary,
          outcome_at, started_at, ended_at, usage_json, required_checks_json, pr_ref, delivery_run_id, head_sha
        ) SELECT ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'queued', ?, '[]', '[]', '', ?, ?, NULL, '{}',
            required_checks_json, pr_ref, ?, ? FROM tasks WHERE id=?`,
        params: [
          id,
          input.taskId,
          input.projectId,
          input.focusId ?? "",
          input.roleId ?? null,
          input.runtimeId ?? "pi-durable",
          nodeId,
          input.repoRef ?? null,
          input.worktreePath ?? null,
          input.branch ?? null,
          input.baseSha ?? null,
          ownerRunId,
          input.requestText,
          outcomeAt,
          startedAt,
          input.delivery?.runId ?? null,
          input.delivery?.headSha ?? null,
          input.taskId,
        ],
      });
      if (input.intent) {
        this.workflow.execute({
          sql: `INSERT INTO events (id,type,target,idempotency_key,payload,created_at)
                VALUES (?, 'task_run.started', ?, ?, ?, ?)`,
          params: [ulid(), `project:${input.projectId}`, `run:${id}`, JSON.stringify(input.intent), startedAt],
        });
      }
      this.workflow.event(
        "task.updated",
        { taskId: input.taskId, projectId: input.projectId, parentTaskId: null },
        startedAt,
      );
    });
    return (await this.getRun(id))!;
  }

  /** 将排队态 TaskRun 原子提升为 running，并在同一事务内校验并获取单写者租约 */
  async promoteQueuedRun(
    runId: string,
    patch: {
      humanDispatch?: boolean;
      roleId?: string;
      runtimeId?: string;
      nodeId?: string;
      repoRef?: string | null;
      worktreePath?: string | null;
      branch?: string | null;
      baseSha?: string | null;
      requestText?: string;
      intent?: RunIntent;
    } = {},
  ): Promise<TaskRun> {
    const existing = await this.getRun(runId);
    if (!existing) throw new Error(`未找到排队中的执行记录：${runId}`);
    if (existing.status !== "queued") {
      throw new Error(`执行记录不在排队态（当前：${existing.status}）`);
    }
    const ts = this.now();
    const ownerRunId = existing.ownerRunId ?? runId;
    const nodeId = patch.nodeId ?? existing.nodeId ?? "server";
    const worktreePath = patch.worktreePath !== undefined ? patch.worktreePath : existing.worktreePath;
    const branch = patch.branch !== undefined ? patch.branch : existing.branch;
    const repoRef = patch.repoRef !== undefined ? patch.repoRef : existing.repoRef;
    const baseSha = patch.baseSha !== undefined ? patch.baseSha : existing.baseSha;
    const roleId = patch.roleId ?? existing.roleId;
    const runtimeId = patch.runtimeId ?? existing.runtimeId;
    const requestText = patch.requestText ?? existing.requestText;

    const updated = this.workflow.write(() => {
      assertRunAllowed(this.workflow, existing.taskId, worktreePath, patch.humanDispatch);
      const leaseKeys = buildLeaseResourceKeys(existing.taskId, worktreePath);
      for (const key of leaseKeys) {
        const holder = this.workflow.get<{ owner_run_id: string; node_id: string; resource_key: string }>(
          `SELECT owner_run_id, node_id, resource_key FROM write_leases
           WHERE resource_key = ? AND status = 'active' LIMIT 1`,
          key,
        );
        if (holder && holder.owner_run_id !== ownerRunId) {
          throw new Error(
            `LEASE_BUSY：资源 ${holder.resource_key} 正被运行 ${holder.owner_run_id}（节点 ${holder.node_id}）占用，禁止并发双写`,
          );
        }
      }

      const res = this.workflow.execute({
        sql: `UPDATE task_runs SET
                status = 'running',
                role_id = ?,
                runtime_id = ?,
                node_id = ?,
                repo_ref = ?,
                worktree_path = ?,
                branch = ?,
                base_sha = ?,
                request_text = ?,
                started_at = ?,
                outcome_at = ?
              WHERE id = ? AND status = 'queued'`,
        params: [
          roleId ?? null,
          runtimeId,
          nodeId,
          repoRef ?? null,
          worktreePath ?? null,
          branch ?? null,
          baseSha ?? null,
          requestText,
          ts,
          ts,
          runId,
        ],
      });
      if (!res.changes) return 0;

      for (const stmt of leaseAcquireStatements(
        {
          taskId: existing.taskId,
          ownerRunId,
          nodeId,
          worktreePath,
          branch,
        },
        ts,
      )) {
        this.workflow.execute(stmt);
      }

      this.workflow.execute({
        sql: `UPDATE tasks SET
                status = CASE WHEN status IN ('open','todo','running','waiting','in_review') THEN 'doing' ELSE status END,
                role_id = COALESCE(?, role_id),
                node_id = ?,
                repo_ref = COALESCE(?, repo_ref),
                worktree_path = COALESCE(?, worktree_path),
                branch = COALESCE(?, branch),
                base_sha = COALESCE(?, base_sha),
                delivery_run_id = NULL,
                owner_run_id = ?,
                updated_at = ?
              WHERE id = ?`,
        params: [
          roleId ?? null,
          nodeId,
          repoRef ?? null,
          worktreePath ?? null,
          branch ?? null,
          baseSha ?? null,
          ownerRunId,
          ts,
          existing.taskId,
        ],
      });

      if (patch.intent) {
        this.workflow.execute({
          sql: `INSERT OR REPLACE INTO events (id,type,target,idempotency_key,payload,created_at)
                VALUES (?, 'task_run.started', ?, ?, ?, ?)`,
          params: [ulid(), `project:${existing.projectId}`, `run:${runId}`, JSON.stringify(patch.intent), ts],
        });
      }
      for (const stmt of retireRetries(existing.taskId, ts)) {
        this.workflow.execute(stmt);
      }
      this.workflow.event(
        "task.updated",
        { taskId: existing.taskId, projectId: existing.projectId, parentTaskId: null },
        ts,
      );
      return res.changes;
    });

    if (!updated) throw new Error("排队任务已取消或状态已变更");
    return (await this.getRun(runId))!;
  }

  /** 将受限检查/构建/预览作业的 queued TaskRun 标记为 running（不争用任务写租约，允许多作业并行观测） */
  async promoteQueuedRunForJob(runId: string): Promise<TaskRun | null> {
    const existing = await this.getRun(runId);
    if (!existing) return null;
    if (existing.status !== "queued") return existing;
    const ts = this.now();
    this.workflow.write(() => {
      assertRunAllowed(this.workflow, existing.taskId, existing.worktreePath, true);
      const res = this.workflow.execute({
        sql: `UPDATE task_runs SET status = 'running', started_at = ?, outcome_at = ?
              WHERE id = ? AND status = 'queued'`,
        params: [ts, ts, runId],
      });
      if (!res.changes) return;
      this.workflow.event(
        "task.updated",
        { taskId: existing.taskId, projectId: existing.projectId, parentTaskId: null },
        ts,
      );
    });
    return await this.getRun(runId);
  }

  /** 独立取消一条仍在排队中的 TaskRun，不影响同任务其他活跃运行及其写租约 */
  async cancelQueuedRun(runId: string, summary = "排队已取消"): Promise<TaskRun | null> {
    const existing = await this.getRun(runId);
    if (!existing) return null;
    if (existing.status !== "queued") return existing;
    const ts = this.now();
    this.workflow.write(() => {
      const res = this.workflow.execute({
        sql: `UPDATE task_runs
              SET status = 'cancelled', summary = ?, ended_at = ?
              WHERE id = ? AND status = 'queued'`,
        params: [summary, ts, runId],
      });
      if (!res.changes) return;
      this.workflow.execute({
        sql: `INSERT INTO events (id, type, target, payload, created_at)
              VALUES (?, 'task_run.recorded', ?, ?, ?)`,
        params: [
          ulid(),
          `project:${existing.projectId}`,
          JSON.stringify({
            runId,
            taskId: existing.taskId,
            projectId: existing.projectId,
            status: "cancelled",
            outcomeAt: existing.outcomeAt,
          }),
          ts,
        ],
      });
      this.workflow.event(
        "task.updated",
        { taskId: existing.taskId, projectId: existing.projectId, parentTaskId: null },
        ts,
      );
    });
    return await this.getRun(runId);
  }

  /** 开始一次任务执行：强制校验单写者租约、落盘 running 记录并同步任务归属字段 */
  async startRun(input: {
    id?: string;
    intent?: RunIntent;
    retryOf?: string;
    taskId: string;
    projectId: string;
    focusId?: string;
    roleId?: string;
    runtimeId?: string;
    nodeId?: string;
    sessionId?: string;
    repoRef?: string | null;
    worktreePath?: string | null;
    branch?: string | null;
    baseSha?: string | null;
    ownerRunId?: string | null;
    requestText: string;
    outcomeAt?: number;
    startedAt?: number;
  }): Promise<TaskRun> {
    const id = input.id ?? ulid();
    const ownerRunId = input.ownerRunId ?? id;
    const nodeId = input.nodeId ?? "server";
    const startedAt = input.startedAt ?? this.now();
    const outcomeAt = input.outcomeAt ?? startedAt;

    const task = await this.db.first<{ project_id: string }>("SELECT project_id FROM tasks WHERE id=?", [input.taskId]);
    if (task?.project_id !== input.projectId) throw new Error("任务不存在或不属于当前项目");

    const inserted = this.workflow.write(() => {
      assertRunAllowed(this.workflow, input.taskId, input.worktreePath);
      // 在同一 IMMEDIATE 事务内检查任务与工作树的活跃写租约，物理杜绝并发双写
      const leaseKeys = buildLeaseResourceKeys(input.taskId, input.worktreePath);
      for (const key of leaseKeys) {
        const holder = this.workflow.get<{ owner_run_id: string; node_id: string; resource_key: string }>(
          `SELECT owner_run_id, node_id, resource_key FROM write_leases
           WHERE resource_key = ? AND status = 'active' LIMIT 1`,
          key,
        );
        if (holder && holder.owner_run_id !== ownerRunId) {
          throw new Error(
            `LEASE_BUSY：资源 ${holder.resource_key} 正被运行 ${holder.owner_run_id}（节点 ${holder.node_id}）占用，禁止并发双写`,
          );
        }
      }

      const runRes = this.workflow.execute({
        sql: `INSERT INTO task_runs (
          id, task_id, project_id, focus_id, role_id, runtime_id, node_id, session_id,
          repo_ref, worktree_path, branch, base_sha, owner_run_id,
          status, request_text, artifact_uris_json, evidence_refs_json, summary,
          outcome_at, started_at, ended_at, usage_json, required_checks_json, pr_ref
        ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, '[]', '[]', '', ?, ?, NULL, '{}',
            required_checks_json, pr_ref FROM tasks
          WHERE id=? AND (? IS NULL OR EXISTS (${retryable} AND r.task_id=? AND r.role_id=?))`,
        params: [
          id,
          input.taskId,
          input.projectId,
          input.focusId ?? "",
          input.roleId ?? null,
          input.runtimeId ?? "pi-durable",
          nodeId,
          input.sessionId ?? null,
          input.repoRef ?? null,
          input.worktreePath ?? null,
          input.branch ?? null,
          input.baseSha ?? null,
          ownerRunId,
          input.requestText,
          outcomeAt,
          startedAt,
          input.taskId,
          input.retryOf ?? null, input.retryOf ?? null, input.taskId, input.roleId ?? null,
        ],
      });
      if (!runRes.changes) return 0;

      for (const stmt of leaseAcquireStatements(
        {
          taskId: input.taskId,
          ownerRunId,
          nodeId,
          worktreePath: input.worktreePath,
          branch: input.branch,
        },
        startedAt,
      )) {
        this.workflow.execute(stmt);
      }

      this.workflow.execute({
        sql: `UPDATE tasks SET
                status = CASE WHEN status IN ('open','todo','running','waiting','in_review') THEN 'doing' ELSE status END,
                role_id = COALESCE(?, role_id),
                node_id = ?,
                repo_ref = COALESCE(?, repo_ref),
                worktree_path = COALESCE(?, worktree_path),
                branch = COALESCE(?, branch),
                base_sha = COALESCE(?, base_sha),
                delivery_run_id = NULL,
                owner_run_id = ?,
                updated_at = ?
              WHERE id = ?`,
        params: [
          input.roleId ?? null,
          nodeId,
          input.repoRef ?? null,
          input.worktreePath ?? null,
          input.branch ?? null,
          input.baseSha ?? null,
          ownerRunId,
          startedAt,
          input.taskId,
        ],
      });

      if (input.intent) {
        this.workflow.execute({
          sql: `INSERT INTO events (id,type,target,idempotency_key,payload,created_at)
                VALUES (?, 'task_run.started', ?, ?, ?, ?)`,
          params: [ulid(), `project:${input.projectId}`, `run:${id}`, JSON.stringify(input.intent), startedAt],
        });
      }
      if (!input.retryOf) {
        for (const stmt of retireRetries(input.taskId, startedAt)) {
          this.workflow.execute(stmt);
        }
      }
      return runRes.changes;
    });

    if (!inserted) throw new Error("任务已取消、改派或重新执行");
    return (await this.getRun(id))!;
  }

  async intent(runId: string): Promise<RunIntent | null> {
    const row = await this.db.first<{ payload: string }>(
      "SELECT payload FROM events WHERE type='task_run.started' AND idempotency_key=?", [`run:${runId}`],
    );
    return row ? JSON.parse(row.payload) : null;
  }

  // 仅最近一次暂停的任务能补跑。人的取消、改派与新一轮手动执行优先。
  async canRetry(id: string) {
    return !!(await this.db.first(retryable, [id]));
  }

  async recordArtifact(id: string, uri: string) {
    await this.db.run(
      `UPDATE task_runs SET artifact_uris_json=json_insert(artifact_uris_json,'$[#]',?)
       WHERE id=? AND status='running' AND NOT EXISTS (SELECT 1 FROM json_each(artifact_uris_json) WHERE value=?)`,
      [uri, id, uri],
    );
  }

  async bindSession(id: string, sessionId: string) {
    const bound = await this.db.run(
      "UPDATE task_runs SET session_id=? WHERE id=? AND status='running' AND (session_id IS NULL OR session_id=?)",
      [sessionId, id, sessionId],
    );
    if (!bound.changes) throw new Error("执行已结束或会话标识不匹配");
  }

  /** 完结一次任务执行：强制留档 done / failed / cancelled / retried；绝不将 task 自动标为 done */
  async finishRun(
    runId: string,
    input: {
      status: Exclude<TaskRunStatus, "running" | "queued">;
      summary?: string;
      artifactUris?: string[];
      evidenceRefs?: EvidenceRef[];
      outcomeAt?: number;
      endedAt?: number;
      usage?: TaskRunUsage;
      retry?: { target: string; gateId?: string; workdir?: string };
      disconnectSnapshot?: TaskDisconnectSnapshot | null;
      /** 当同一任务存在并发独立作业（如受限检查/构建）时，跳过改写任务状态避免串扰 */
      skipTaskStatusUpdate?: boolean;
    },
  ): Promise<TaskRun> {
    const existing = await this.getRun(runId);
    if (!existing) {
      throw new Error(`未找到任务执行记录：${runId}`);
    }
    if (existing.status !== "running" && existing.status !== "queued") return existing;
    if (!["done", "failed", "cancelled", "retried"].includes(input.status)) throw new Error("无效执行终态");
    const endedAt = input.endedAt ?? this.now();
    const outcomeAt = input.outcomeAt ?? existing.outcomeAt ?? endedAt;
    const artifacts = [...new Set([...existing.artifactUris, ...(input.artifactUris ?? [])])];
    const evidenceRefs = input.evidenceRefs ?? existing.evidenceRefs;
    let summary = input.summary ?? existing.summary;
    let headSha: string | null = null;
    if (!input.skipTaskStatusUpdate && input.status === "done" && existing.nodeId === "server" &&
        existing.repoRef && existing.worktreePath && existing.branch && existing.baseSha) {
      try {
        headSha = await readDeliveryHead(existing.worktreePath, existing.branch);
      } catch (error) {
        // 保留未提交现场与 Worker 终态，不能把无法核实的 HEAD 当作候选。
        if (existing.requiredChecks?.length)
          summary += `\n未登记交付：${error instanceof Error ? error.message : "无法核实工作树"}`;
      }
    }
    const usage = input.usage ?? existing.usage;
    const eventId = ulid();
    const retry = input.status === "retried" ? input.retry : undefined;

    const statements: SqlStatement[] = [
      {
        sql: `UPDATE task_runs
              SET status = ?, summary = ?, artifact_uris_json = ?, evidence_refs_json = ?,
                  outcome_at = ?, ended_at = ?, usage_json = ?, head_sha = COALESCE(?, head_sha)
              WHERE id = ? AND status IN ('running', 'queued')`,
        params: [
          input.status,
          summary,
          JSON.stringify(artifacts),
          JSON.stringify(evidenceRefs),
          outcomeAt,
          endedAt,
          JSON.stringify(usage),
          headSha,
          runId,
        ],
      },
      {
        sql: `INSERT INTO events (id, type, target, payload, created_at)
              SELECT ?, 'task_run.recorded', ?, ?, ? WHERE changes()=1`,
        params: [
          eventId,
          `project:${existing.projectId}`,
          JSON.stringify({
            runId,
            taskId: existing.taskId,
            projectId: existing.projectId,
            status: input.status,
            outcomeAt,
          }),
          endedAt,
        ],
      },
      ...(input.skipTaskStatusUpdate
        ? []
        : [{
        // 仅首次终态转换会插入事件。若本轮刚挂起活跃 watch_url，保持 waiting(watch_url) 静默等待外部事件，不误推 in_review。
        sql: `UPDATE tasks SET status=CASE
                      WHEN ?='done' AND wait_reason='watch_url' AND EXISTS (SELECT 1 FROM url_watches WHERE task_id=tasks.id AND status='active')
                        THEN 'waiting'
                      WHEN ?='done' THEN 'in_review'
                      ELSE 'waiting'
                    END,
                    wait_reason=CASE
                      WHEN ?='done' AND wait_reason='watch_url' AND EXISTS (SELECT 1 FROM url_watches WHERE task_id=tasks.id AND status='active')
                        THEN 'watch_url'
                      WHEN ?='done' THEN NULL
                      WHEN ?='failed' THEN 'failed'
                      WHEN ?='retried' THEN CASE
                        WHEN ? IS NOT NULL THEN 'action_gate'
                        WHEN ? IS NOT NULL AND ? <> 'server' THEN 'runner_offline'
                        ELSE 'needs_human'
                      END
                      ELSE 'needs_human'
                    END,
                    wait_summary=CASE
                      WHEN ?='done' AND wait_reason='watch_url' AND EXISTS (SELECT 1 FROM url_watches WHERE task_id=tasks.id AND status='active')
                        THEN wait_summary
                      WHEN ?='done' THEN NULL
                      ELSE substr(?, 1, 300)
                    END,
                    last_failure_summary=CASE
                      WHEN ?='failed' THEN substr(?, 1, 500)
                      ELSE last_failure_summary
                    END,
                    outcome_at=CASE WHEN ?='done' THEN ? ELSE outcome_at END, updated_at=?
              WHERE id=? AND changes()=1 AND status IN ('todo','doing','waiting')
              AND (? IS NULL OR role_id=?)
              AND NOT EXISTS (SELECT 1 FROM task_runs WHERE task_id=tasks.id AND status='running' AND focus_id NOT LIKE 'job:%')
              AND NOT EXISTS (SELECT 1 FROM task_runs WHERE task_id=tasks.id
                AND focus_id NOT LIKE 'job:%' AND rowid > (SELECT rowid FROM task_runs WHERE id=?))`,
        params: [
          input.status,
          input.status,
          input.status,
          input.status,
          input.status,
          input.status,
          retry?.gateId ?? null,
          retry?.target ?? null,
          retry?.target ?? null,
          input.status,
          input.status,
          summary,
          input.status,
          summary,
          input.status,
          outcomeAt,
          endedAt,
          existing.taskId,
          existing.roleId,
          existing.roleId,
          runId,
        ],
      }]),
      ...(retry ? [buildOutboxInsertStatement({
        idempotencyKey: `runtime.retry:${runId}`,
        eventType: "runtime.retry",
        target: retry.target,
        payload: { runId, gateId: retry.gateId, runtimeId: existing.runtimeId, workdir: retry.workdir },
        createdAt: endedAt,
        whereClause: "changes()=1",
      })] : []),
      ...(headSha ? [{
        sql: `UPDATE tasks SET delivery_run_id=?,updated_at=? WHERE id=? AND owner_run_id=?
          AND status NOT IN ('done','cancelled') AND EXISTS (SELECT 1 FROM events WHERE id=?)`,
        params: [runId, endedAt, existing.taskId, runId, eventId],
      }] : []),
      {
        sql: `UPDATE action_gates SET status='expired', resolved_at=?
              WHERE focus_id=? AND status='pending'
              AND NOT (id=? AND EXISTS (SELECT 1 FROM outbox WHERE idempotency_key=? AND status='pending'))`,
        params: [endedAt, `run:${runId}`, retry?.gateId ?? "", `runtime.retry:${runId}`],
      },
      ...(input.disconnectSnapshot
        ? [{
            sql: `UPDATE tasks SET disconnect_snapshot_json = ?, updated_at = ? WHERE id = ?`,
            params: [JSON.stringify(input.disconnectSnapshot), endedAt, existing.taskId],
          }]
        : []),
      leaseReleaseStatement(existing.ownerRunId ?? runId, endedAt),
    ];
    this.workflow.write(() => {
      for (const stmt of statements) this.workflow.execute(stmt);
      if (input.status === "failed" && existing.deliveryRunId &&
          this.workflow.get("SELECT 1 FROM events WHERE id=?", eventId))
        pauseRepeatedCheck(this.workflow, existing.taskId, runId);
    });

    this.leases.notifyTaskReleased([existing.taskId]);
    return (await this.getRun(runId))!;
  }

  /** 一次性写入完整已结束的 TaskRun（便于脚本、导入与测试留档） */
  async recordRun(input: {
    id?: string;
    taskId: string;
    projectId: string;
    focusId?: string;
    roleId?: string;
    runtimeId?: string;
    nodeId?: string;
    sessionId?: string;
    status: TaskRunStatus;
    requestText: string;
    artifactUris?: string[];
    evidenceRefs?: EvidenceRef[];
    summary?: string;
    outcomeAt?: number;
    startedAt?: number;
    endedAt?: number | null;
    usage?: TaskRunUsage;
  }): Promise<TaskRun> {
    const run = await this.startRun({
      id: input.id,
      taskId: input.taskId,
      projectId: input.projectId,
      focusId: input.focusId,
      roleId: input.roleId, runtimeId: input.runtimeId, nodeId: input.nodeId, sessionId: input.sessionId,
      requestText: input.requestText,
      outcomeAt: input.outcomeAt,
      startedAt: input.startedAt,
    });
    if (input.status === "running" || input.status === "queued") return run;
    return this.finishRun(run.id, {
      status: input.status,
      summary: input.summary,
      artifactUris: input.artifactUris,
      evidenceRefs: input.evidenceRefs,
      outcomeAt: input.outcomeAt ?? run.outcomeAt,
      endedAt: input.endedAt ?? this.now(),
      usage: input.usage,
    });
  }

  async getRun(runId: string): Promise<TaskRun | null> {
    const row = await this.db.first<TaskRunRow>(`SELECT * FROM task_runs WHERE id = ?`, [runId]);
    return row ? rowToTaskRun(row) : null;
  }

  async listRuns(filter: {
    projectId?: string;
    projectIds?: string[];
    taskId?: string;
    status?: TaskRunStatus;
    fromOutcomeAt?: number;
    toOutcomeAt?: number;
    limit?: number;
  } = {}): Promise<TaskRun[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter.projectId) {
      clauses.push(`project_id = ?`);
      params.push(filter.projectId);
    }
    if (filter.projectIds && filter.projectIds.length > 0) {
      clauses.push(`project_id IN (${filter.projectIds.map(() => "?").join(",")})`);
      params.push(...filter.projectIds);
    }
    if (filter.taskId) {
      clauses.push(`task_id = ?`);
      params.push(filter.taskId);
    }
    if (filter.status) {
      clauses.push(`status = ?`);
      params.push(filter.status);
    }
    if (filter.fromOutcomeAt !== undefined) {
      clauses.push(`outcome_at >= ?`);
      params.push(filter.fromOutcomeAt);
    }
    if (filter.toOutcomeAt !== undefined) {
      clauses.push(`outcome_at < ?`);
      params.push(filter.toOutcomeAt);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limitSql = filter.limit ? `LIMIT ${Math.max(1, Math.min(5000, filter.limit))}` : "";
    const rows = await this.db.query<TaskRunRow>(
      `SELECT * FROM task_runs ${where} ORDER BY outcome_at ASC, started_at ASC ${limitSql}`,
      params,
    );
    return rows.map(rowToTaskRun);
  }

  /** L1 不可变留档硬红线：API 层物理禁止 Agent（及常规流程）删除执行记录 */
  async deleteRun(runId: string, actor: ActorKind): Promise<never> {
    if (actor !== "human") {
      throw new Error(
        `FORBIDDEN_AGENT_DELETE：物理安全边界禁止 Agent 删除任务执行留档（runId=${runId}）`,
      );
    }
    throw new Error(
      `IMMUTABLE_LEDGER：task_runs 为不可变审计账本，禁止删除（runId=${runId}），请改用 cancelled/retried 状态标记`,
    );
  }
}
