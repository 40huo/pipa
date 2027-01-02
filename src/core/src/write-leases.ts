// SQLite 事务级持久化单写者租约（Single-Writer Lease）：
// - 物理保证同一任务（task:<id>）或同一工作树（worktree:<absPath>）任一时刻最多 1 个活跃写者
// - 释放采用状态流转（active -> released），绝不物理删除历史租约记录
import type { SqlStatement, UnifiedDB } from "@pipa/platform";
import type { BunSqliteDB } from "@pipa/platform/bun";
import type { WriteLease } from "@pipa/protocol";
import { resolve } from "node:path";
import { ulid } from "ulid";

interface WriteLeaseRow {
  id: string;
  resource_key: string;
  task_id: string;
  owner_run_id: string;
  node_id: string;
  worktree_path: string | null;
  branch: string | null;
  status: "active" | "released";
  acquired_at: number;
  updated_at: number;
  released_at: number | null;
}

function rowToLease(r: WriteLeaseRow): WriteLease {
  return {
    id: r.id,
    resourceKey: r.resource_key,
    taskId: r.task_id,
    ownerRunId: r.owner_run_id,
    nodeId: r.node_id,
    worktreePath: r.worktree_path,
    branch: r.branch,
    status: r.status,
    acquiredAt: r.acquired_at,
    updatedAt: r.updated_at,
    releasedAt: r.released_at,
  };
}

export function taskLeaseKey(taskId: string): string {
  return `task:${taskId}`;
}

export function worktreeLeaseKey(worktreePath: string): string {
  return `worktree:${resolve(worktreePath)}`;
}

export interface AcquireLeaseInput {
  taskId: string;
  ownerRunId: string;
  nodeId: string;
  worktreePath?: string | null;
  branch?: string | null;
  nowMs?: number;
}

/** 构造放入同步 IMMEDIATE 事务内的租约申请校验语句，供 TaskRunService.startRun 原子复用 */
export function buildLeaseResourceKeys(taskId: string, worktreePath?: string | null): string[] {
  const keys = [taskLeaseKey(taskId)];
  if (worktreePath?.trim()) {
    keys.push(worktreeLeaseKey(worktreePath.trim()));
  }
  return keys;
}

export function leaseAcquireStatements(input: AcquireLeaseInput, ts: number): SqlStatement[] {
  const keys = buildLeaseResourceKeys(input.taskId, input.worktreePath);
  return keys.map((resourceKey) => ({
    sql: `INSERT OR IGNORE INTO write_leases (
            id, resource_key, task_id, owner_run_id, node_id, worktree_path, branch,
            status, acquired_at, updated_at, released_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)`,
    params: [
      ulid(),
      resourceKey,
      input.taskId,
      input.ownerRunId,
      input.nodeId,
      input.worktreePath ?? null,
      input.branch ?? null,
      ts,
      ts,
    ],
  }));
}

export function leaseReleaseStatement(ownerRunId: string, ts: number): SqlStatement {
  return {
    sql: `UPDATE write_leases
          SET status = 'released', updated_at = ?, released_at = ?
          WHERE owner_run_id = ? AND status = 'active'`,
    params: [ts, ts, ownerRunId],
  };
}

type Waiter = { resolve: () => void };

export class WriteLeaseService {
  private readonly db: BunSqliteDB;
  private readonly now: () => number;
  private readonly waiters = new Map<string, Waiter[]>();
  private readonly onReleased?: (taskIds: string[]) => void;

  constructor(
    db: BunSqliteDB,
    now: () => number = () => Date.now(),
    opts?: { onReleased?: (taskIds: string[]) => void },
  ) {
    this.db = db;
    this.now = now;
    this.onReleased = opts?.onReleased;
  }

  /** 同步事务原子获取任务与工作树租约；同一 ownerRunId 幂等可重入 */
  acquire(input: AcquireLeaseInput): { ok: true; leases: WriteLease[] } | { ok: false; holder: WriteLease } {
    const ts = input.nowMs ?? this.now();
    const keys = buildLeaseResourceKeys(input.taskId, input.worktreePath);
    const tx = this.db.raw.transaction(() => {
      for (const key of keys) {
        const existing = this.db.raw
          .query(`SELECT * FROM write_leases WHERE resource_key = ? AND status = 'active' LIMIT 1`)
          .get(key) as WriteLeaseRow | null;
        if (existing && existing.owner_run_id !== input.ownerRunId) {
          return { ok: false as const, holder: rowToLease(existing) };
        }
      }
      for (const key of keys) {
        const existing = this.db.raw
          .query(`SELECT * FROM write_leases WHERE resource_key = ? AND status = 'active' LIMIT 1`)
          .get(key) as WriteLeaseRow | null;
        if (existing) {
          this.db.raw
            .query(`UPDATE write_leases SET updated_at = ?, node_id = ?, worktree_path = COALESCE(?, worktree_path), branch = COALESCE(?, branch) WHERE id = ?`)
            .run(ts, input.nodeId, input.worktreePath ?? null, input.branch ?? null, existing.id);
        } else {
          this.db.raw
            .query(
              `INSERT INTO write_leases (
                id, resource_key, task_id, owner_run_id, node_id, worktree_path, branch,
                status, acquired_at, updated_at, released_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)`,
            )
            .run(
              ulid(),
              key,
              input.taskId,
              input.ownerRunId,
              input.nodeId,
              input.worktreePath ?? null,
              input.branch ?? null,
              ts,
              ts,
            );
        }
      }
      const rows = keys.map(
        (key) =>
          this.db.raw
            .query(`SELECT * FROM write_leases WHERE resource_key = ? AND status = 'active' LIMIT 1`)
            .get(key) as WriteLeaseRow,
      );
      return { ok: true as const, leases: rows.map(rowToLease) };
    });
    return tx.immediate();
  }

  /** 释放指定 ownerRunId 持有的全部活跃租约，并唤醒 FIFO 排队等待者 */
  release(ownerRunId: string, nowMs?: number): number {
    const ts = nowMs ?? this.now();
    const released = this.db.raw
      .transaction(() => {
        const rows = this.db.raw
          .query(`SELECT resource_key, task_id FROM write_leases WHERE owner_run_id = ? AND status = 'active'`)
          .all(ownerRunId) as Array<{ resource_key: string; task_id: string }>;
        if (!rows.length) return { count: 0, keys: [] as string[], taskIds: [] as string[] };
        const res = this.db.raw
          .query(`UPDATE write_leases SET status = 'released', updated_at = ?, released_at = ? WHERE owner_run_id = ? AND status = 'active'`)
          .run(ts, ts, ownerRunId);
        return {
          count: res.changes,
          keys: rows.map((r) => r.resource_key),
          taskIds: [...new Set(rows.map((r) => r.task_id))],
        };
      })
      .immediate();
    if (released.count > 0) {
      this.notifyKeys(released.keys);
      this.onReleased?.(released.taskIds);
    }
    return released.count;
  }

  /** 启动恢复时回收不再处于 running 状态的孤儿活跃租约 */
  reclaimStale(nowMs?: number): number {
    const ts = nowMs ?? this.now();
    const reclaimed = this.db.raw
      .transaction(() => {
        const stale = this.db.raw
          .query(
            `SELECT w.id, w.resource_key, w.task_id FROM write_leases w
             LEFT JOIN task_runs r ON r.id = w.owner_run_id
             WHERE w.status = 'active' AND (r.id IS NULL OR r.status <> 'running')`,
          )
          .all() as Array<{ id: string; resource_key: string; task_id: string }>;
        if (!stale.length) return { count: 0, keys: [] as string[], taskIds: [] as string[] };
        for (const row of stale) {
          this.db.raw
            .query(`UPDATE write_leases SET status = 'released', updated_at = ?, released_at = ? WHERE id = ?`)
            .run(ts, ts, row.id);
        }
        return {
          count: stale.length,
          keys: [...new Set(stale.map((r) => r.resource_key))],
          taskIds: [...new Set(stale.map((r) => r.task_id))],
        };
      })
      .immediate();
    if (reclaimed.count > 0) {
      this.notifyKeys(reclaimed.keys);
      this.onReleased?.(reclaimed.taskIds);
    }
    return reclaimed.count;
  }

  private notifyKeys(keys: readonly string[]): void {
    for (const key of keys) {
      const queue = this.waiters.get(key);
      if (!queue?.length) continue;
      // 仅唤醒队首，避免惊群抢锁导致饥饿
      const head = queue.shift()!;
      if (queue.length === 0) this.waiters.delete(key);
      head.resolve();
    }
  }

  private waitForKeys(keys: readonly string[], signal?: AbortSignal, timeoutMs?: number): Promise<void> {
    return new Promise<void>((resolveWait, rejectWait) => {
      if (signal?.aborted) {
        rejectWait(new Error("LEASE_WAIT_ABORTED：等待写租约期间已中止"));
        return;
      }
      let settled = false;
      const cleanups: Array<() => void> = [];
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        for (const fn of cleanups) fn();
        if (err) rejectWait(err);
        else resolveWait();
      };
      const waiter: Waiter = { resolve: () => finish() };
      for (const key of keys) {
        let q = this.waiters.get(key);
        if (!q) {
          q = [];
          this.waiters.set(key, q);
        }
        q.push(waiter);
        cleanups.push(() => {
          const cur = this.waiters.get(key);
          if (!cur) return;
          const idx = cur.indexOf(waiter);
          if (idx >= 0) cur.splice(idx, 1);
          if (cur.length === 0) this.waiters.delete(key);
        });
      }
      if (signal) {
        const onAbort = () => finish(new Error("LEASE_WAIT_ABORTED：等待写租约期间已中止"));
        signal.addEventListener("abort", onAbort, { once: true });
        cleanups.push(() => signal.removeEventListener("abort", onAbort));
      }
      if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        const timer = setTimeout(
          () => finish(new Error("LEASE_TIMEOUT：等待写租约超时")),
          timeoutMs,
        );
        cleanups.push(() => clearTimeout(timer));
      }
    });
  }

  /**
   * 进程内 FIFO 队列互斥：保证并发到达的 tasks.rerun 等请求严格串行执行，
   * 在不修改任务状态、不创建新 task_run 前即完成排队等待。
   */
  async withTaskQueue<T>(
    taskId: string,
    ownerRunId: string,
    fn: () => Promise<T>,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<T> {
    const key = taskLeaseKey(taskId);
    // 同一个 runId 经 rerunTask -> runner.run 重入时直接放行，避免自锁
    if (this.activeQueueOwner.get(key) === ownerRunId) {
      return await fn();
    }
    const deadline = opts?.timeoutMs !== undefined ? Date.now() + opts.timeoutMs : undefined;
    // 先占住队列门闩（按 resourceKey 串行），再结合 SQLite 活跃租约确认跨入口无冲突
    const prev = this.queueLocks.get(key);
    let releaseQueue!: () => void;
    const mine = new Promise<void>((r) => {
      releaseQueue = r;
    });
    const tail = (prev ?? Promise.resolve()).then(() => mine);
    this.queueLocks.set(key, tail);
    try {
      if (prev) {
        await this.raceAbort(prev, opts?.signal, deadline ? Math.max(1, deadline - Date.now()) : undefined);
      }
      // 再次等待可能由其他入口（如 direct_worker / roles.run）持有的 SQLite 活跃写租约
      while (true) {
        const active = this.getActiveByKey(key);
        if (!active || active.ownerRunId === ownerRunId) break;
        if (active.ownerRunId.startsWith("rollback:"))
          throw new Error("LEASE_BUSY：回退期间不接受新的派发，请核实现场后再试");
        const remaining = deadline !== undefined ? deadline - Date.now() : undefined;
        if (remaining !== undefined && remaining <= 0) {
          throw new Error("LEASE_TIMEOUT：等待写租约超时");
        }
        await this.waitForKeys([key], opts?.signal, remaining);
      }
      this.activeQueueOwner.set(key, ownerRunId);
      try {
        return await fn();
      } finally {
        if (this.activeQueueOwner.get(key) === ownerRunId) {
          this.activeQueueOwner.delete(key);
        }
      }
    } finally {
      releaseQueue();
      if (this.queueLocks.get(key) === tail) {
        this.queueLocks.delete(key);
      }
    }
  }

  private readonly queueLocks = new Map<string, Promise<void>>();
  private readonly activeQueueOwner = new Map<string, string>();

  private raceAbort(promise: Promise<void>, signal?: AbortSignal, timeoutMs?: number): Promise<void> {
    if (!signal && timeoutMs === undefined) return promise;
    return new Promise<void>((resolveWait, rejectWait) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        rejectWait(new Error("LEASE_WAIT_ABORTED：等待写租约期间已中止"));
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs !== undefined && Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          rejectWait(new Error("LEASE_TIMEOUT：等待写租约超时"));
        }, Math.max(1, timeoutMs));
      }
      promise.then(
        () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolveWait();
        },
        (err) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          rejectWait(err);
        },
      );
    });
  }

  getActiveByKey(resourceKey: string): WriteLease | null {
    const row = this.db.raw
      .query(`SELECT * FROM write_leases WHERE resource_key = ? AND status = 'active' LIMIT 1`)
      .get(resourceKey) as WriteLeaseRow | null;
    return row ? rowToLease(row) : null;
  }

  getActiveForTask(taskId: string): WriteLease | null {
    return this.getActiveByKey(taskLeaseKey(taskId));
  }

  getActiveForWorktree(worktreePath: string): WriteLease | null {
    return this.getActiveByKey(worktreeLeaseKey(worktreePath));
  }

  async list(opts: { taskId?: string; status?: "active" | "released"; limit?: number } = {}): Promise<WriteLease[]> {
    const db: UnifiedDB = this.db;
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (opts.taskId) {
      clauses.push("task_id = ?");
      params.push(opts.taskId);
    }
    if (opts.status) {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(500, opts.limit ?? 100));
    const rows = await db.query<WriteLeaseRow>(
      `SELECT * FROM write_leases ${where} ORDER BY acquired_at DESC LIMIT ?`,
      [...params, limit],
    );
    return rows.map(rowToLease);
  }

  notifyTaskReleased(taskIds: string[]): void {
    this.notifyKeys(taskIds.map(taskLeaseKey));
    this.onReleased?.(taskIds);
  }
}
