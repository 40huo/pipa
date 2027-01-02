// 事务级持久化 Outbox 服务：业务提交与待投递事实同事务落盘，崩重启后自动补送不丢唤醒
import type { OutboxRecord, OutboxStatus } from "@pipa/protocol";
import type { SqlStatement, UnifiedDB } from "@pipa/platform";
import { ulid } from "ulid";

type OutboxFilter = string | { except: string | string[] };

interface OutboxRow {
  id: string;
  idempotency_key: string;
  event_type: string;
  target: string;
  payload_json: string;
  status: OutboxStatus;
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
  created_at: number;
  delivered_at: number | null;
}

function rowToOutbox(r: OutboxRow): OutboxRecord {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(r.payload_json);
    if (parsed && typeof parsed === "object") {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    payload = {};
  }
  return {
    id: r.id,
    idempotencyKey: r.idempotency_key,
    eventType: r.event_type,
    target: r.target,
    payload,
    status: r.status,
    attempts: r.attempts,
    nextAttemptAt: r.next_attempt_at,
    lastError: r.last_error,
    createdAt: r.created_at,
    deliveredAt: r.delivered_at,
  };
}

/** 构造可放入任意业务 db.batch() 的同事务 Outbox 插入语句 */
export function buildOutboxInsertStatement(input: {
  id?: string;
  idempotencyKey: string;
  eventType: string;
  target: string;
  payload: Record<string, unknown>;
  createdAt: number;
  /** 可选 SQL WHERE 条件（如 CAS EXISTS 守卫） */
  whereClause?: string;
  whereParams?: unknown[];
}): SqlStatement {
  const id = input.id ?? ulid();
  if (input.whereClause) {
    return {
      sql: `INSERT OR IGNORE INTO outbox (
        id, idempotency_key, event_type, target, payload_json,
        status, attempts, next_attempt_at, last_error, created_at, delivered_at
      ) SELECT ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, ?, NULL WHERE ${input.whereClause}`,
      params: [
        id,
        input.idempotencyKey,
        input.eventType,
        input.target,
        JSON.stringify(input.payload),
        input.createdAt,
        input.createdAt,
        ...(input.whereParams ?? []),
      ],
    };
  }
  return {
    sql: `INSERT OR IGNORE INTO outbox (
      id, idempotency_key, event_type, target, payload_json,
      status, attempts, next_attempt_at, last_error, created_at, delivered_at
    ) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, NULL, ?, NULL)`,
    params: [
      id,
      input.idempotencyKey,
      input.eventType,
      input.target,
      JSON.stringify(input.payload),
      input.createdAt,
      input.createdAt,
    ],
  };
}

export class OutboxService {
  private readonly db: UnifiedDB;
  private readonly now: () => number;
  private readonly inFlight = new Set<string>();
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;

  constructor(
    db: UnifiedDB,
    opts: { now?: () => number; maxAttempts?: number; baseBackoffMs?: number } = {},
  ) {
    this.db = db;
    this.now = opts.now ?? (() => Date.now());
    this.maxAttempts = opts.maxAttempts ?? 8;
    this.baseBackoffMs = opts.baseBackoffMs ?? 1_000;
  }

  async enqueue(input: {
    idempotencyKey: string;
    eventType: string;
    target: string;
    payload: Record<string, unknown>;
  }): Promise<OutboxRecord | null> {
    const ts = this.now();
    const stmt = buildOutboxInsertStatement({ ...input, createdAt: ts });
    await this.db.run(stmt.sql, stmt.params);
    const row = await this.db.first<OutboxRow>(
      `SELECT * FROM outbox WHERE idempotency_key = ?`,
      [input.idempotencyKey],
    );
    return row ? rowToOutbox(row) : null;
  }

  async listPending(currentMs = this.now(), limit = 50, eventType?: OutboxFilter): Promise<OutboxRecord[]> {
    const include = typeof eventType === "string" ? eventType : null;
    const exclude = typeof eventType === "object" ? [eventType.except].flat() : [];
    const rows = await this.db.query<OutboxRow>(
      `SELECT * FROM outbox
       WHERE status = 'pending' AND next_attempt_at <= ?
       AND (? IS NULL OR event_type=?)
       AND event_type NOT IN (SELECT value FROM json_each(?))
       AND (event_type<>'task.dispatch' OR (
         NOT EXISTS (SELECT 1 FROM task_blockers WHERE task_id=json_extract(outbox.payload_json,'$.taskId'))
         AND NOT EXISTS (SELECT 1 FROM manual_tasks m JOIN tasks t ON m.id=t.id
           WHERE m.id=json_extract(outbox.payload_json,'$.taskId') AND t.status='todo' AND t.dispatch_key=outbox.idempotency_key)
         AND NOT EXISTS (SELECT 1 FROM write_leases WHERE resource_key='task:'||json_extract(outbox.payload_json,'$.taskId') AND status='active')
       ))
       -- 离线、待审批与未对账断连都是正常等待，不能耗尽退避次数、占住队首或自动换机续写。
       AND (event_type <> 'runtime.retry' OR (
         NOT EXISTS (SELECT 1 FROM action_gates WHERE id=json_extract(outbox.payload_json,'$.gateId')
                     AND status='pending')
         AND NOT EXISTS (
           SELECT 1 FROM task_runs r
           JOIN write_leases w ON w.resource_key='task:'||r.task_id AND w.status='active'
           WHERE r.id=json_extract(outbox.payload_json,'$.runId')
         )
         AND (target='server' OR EXISTS (
           SELECT 1 FROM runner_nodes n, json_each(n.capabilities_json,'$.runtimes') c
           WHERE n.status='online' AND (target='any_online_node' OR target='node:'||n.id)
             AND c.value=json_extract(outbox.payload_json,'$.runtimeId')
             AND (target<>'any_online_node' OR EXISTS (
               SELECT 1 FROM json_each(n.capabilities_json,'$.workdirs') w
               WHERE w.value=json_extract(outbox.payload_json,'$.workdir')
             ))
             AND NOT EXISTS (
               SELECT 1 FROM task_runs r
               JOIN tasks t ON t.id=r.task_id
               WHERE r.id=json_extract(outbox.payload_json,'$.runId')
                 AND t.disconnect_snapshot_json IS NOT NULL
                 AND coalesce(json_extract(t.disconnect_snapshot_json,'$.reconciled'),0)=0
                 AND json_extract(t.disconnect_snapshot_json,'$.nodeId')<>n.id
             )
         ) OR EXISTS (SELECT 1 FROM action_gates WHERE id=json_extract(outbox.payload_json,'$.gateId')
                     AND status IN ('expired','rejected'))
         )
       ))
       ORDER BY created_at ASC
       LIMIT ?`,
      [currentMs, include, include, JSON.stringify(exclude), limit],
    );
    return rows.map(rowToOutbox);
  }

  async listAll(status?: OutboxStatus, limit = 100): Promise<OutboxRecord[]> {
    const rows = status
      ? await this.db.query<OutboxRow>(
          `SELECT * FROM outbox WHERE status = ? ORDER BY created_at DESC LIMIT ?`,
          [status, limit],
        )
      : await this.db.query<OutboxRow>(
          `SELECT * FROM outbox ORDER BY created_at DESC LIMIT ?`,
          [limit],
        );
    return rows.map(rowToOutbox);
  }

  async markDeliveredByKey(idempotencyKey: string, ts = this.now()): Promise<boolean> {
    const res = await this.db.run(
      `UPDATE outbox
       SET status = 'delivered', attempts = attempts + 1, delivered_at = ?, last_error = NULL
       WHERE idempotency_key = ? AND status != 'delivered'`,
      [ts, idempotencyKey],
    );
    return res.changes > 0;
  }

  async markDelivered(id: string, ts = this.now()): Promise<boolean> {
    const res = await this.db.run(
      `UPDATE outbox
       SET status = 'delivered', attempts = attempts + 1, delivered_at = ?, last_error = NULL
       WHERE id = ? AND status != 'delivered'`,
      [ts, id],
    );
    return res.changes > 0;
  }

  async markAttemptFailed(id: string, errorMessage: string, ts = this.now()): Promise<OutboxRecord | null> {
    const row = await this.db.first<OutboxRow>(`SELECT * FROM outbox WHERE id = ?`, [id]);
    if (!row) return null;
    const nextAttempts = row.attempts + 1;
    const exhausted = nextAttempts >= this.maxAttempts;
    const backoff = this.baseBackoffMs * Math.min(64, 2 ** Math.max(0, nextAttempts - 1));
    await this.db.run(
      `UPDATE outbox
       SET status = ?, attempts = ?, next_attempt_at = ?, last_error = ?
       WHERE id = ?`,
      [exhausted ? "failed" : "pending", nextAttempts, ts + backoff, errorMessage, id],
    );
    const updated = await this.db.first<OutboxRow>(`SELECT * FROM outbox WHERE id = ?`, [id]);
    return updated ? rowToOutbox(updated) : null;
  }

  /** 按 FIFO 顺序补送所有到期未投递的 Outbox 记录，投递成功才标 delivered */
  async drain(
    deliver: (item: OutboxRecord) => Promise<void | "defer">,
    currentMs = this.now(),
    limit = 50,
    eventType?: OutboxFilter,
  ): Promise<{ delivered: number; failed: number }> {
    const items = await this.listPending(currentMs, limit, eventType);
    let delivered = 0;
    let failed = 0;
    const send = async (item: OutboxRecord) => {
      // 即时投递、定时补送与人工 drain 可能并发，过期的查询快照也须重验。
      if (this.inFlight.has(item.id)) return;
      this.inFlight.add(item.id);
      try {
        const current = await this.db.first("SELECT 1 FROM outbox WHERE id=? AND status='pending' AND next_attempt_at<=?", [item.id, currentMs]);
        if (!current || await deliver(item) === "defer") return;
        await this.markDelivered(item.id, this.now());
        delivered++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.markAttemptFailed(item.id, msg, this.now());
        failed++;
      } finally {
        this.inFlight.delete(item.id);
      }
    };
    // 同一阶段的独立派工可以并行，即使首个 Worker 在审批处挂起。其他事件保持原来的顺序。
    const workers = new Set<Promise<void>>();
    for (const item of items) {
      if (item.eventType !== "task.dispatch") {
        await send(item);
        continue;
      }
      if (workers.size >= 8) await Promise.race(workers);
      const work = send(item).finally(() => workers.delete(work));
      workers.add(work);
    }
    await Promise.all(workers);
    return { delivered, failed };
  }
}
