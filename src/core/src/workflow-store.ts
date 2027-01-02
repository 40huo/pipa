import type { BunSqliteDB } from "@pipa/platform/bun";
import type { SqlStatement } from "@pipa/platform";
import type { SQLQueryBindings } from "bun:sqlite";
import type { WorkflowFrame } from "@pipa/protocol";
import { ulid } from "ulid";
import type { MutationReceipt } from "./idempotency.ts";
import { buildOutboxInsertStatement } from "./outbox.ts";
import { evaluateWakeups } from "./wakeups.ts";

export type DeliveryType = "task.dispatch" | "inbox.collect" | "inbox.plan" | "wakeup.fired" | "memory.distill";
type AfterCommit = (frames: WorkflowFrame[], deliveries: DeliveryType[]) => void;

// Bun 的 SQLite 事务回调必须同步。读、校验、写、派发和回执在同一 IMMEDIATE 事务内，
// 不跨 await 持有锁。模型、网络和事件推送 均在提交之后才接触这些结果。
export class WorkflowStore {
  private readonly db: BunSqliteDB;
  private readonly afterCommit?: AfterCommit;
  readonly now: () => number;

  constructor(db: BunSqliteDB, now: () => number, afterCommit?: AfterCommit) {
    this.db = db;
    this.now = now;
    this.afterCommit = afterCommit;
  }

  get<T>(sql: string, ...params: SQLQueryBindings[]) {
    return this.db.raw.query(sql).get(...params) as T | null;
  }
  all<T>(sql: string, ...params: SQLQueryBindings[]) {
    return this.db.raw.query(sql).all(...params) as T[];
  }
  run(sql: string, ...params: SQLQueryBindings[]) {
    return this.db.raw.query(sql).run(...params);
  }
  execute({ sql, params = [] }: SqlStatement) {
    return this.run(sql, ...params as SQLQueryBindings[]);
  }
  enqueue(type: DeliveryType, key: string, target: string, payload: Record<string, unknown>, ts: number) {
    this.execute(buildOutboxInsertStatement({ eventType: type, idempotencyKey: key, target, payload, createdAt: ts }));
  }
  event(type: WorkflowFrame["type"], payload: Record<string, unknown>, ts: number) {
    this.run("INSERT INTO events(id,type,target,payload,created_at) VALUES(?,?,'hub',?,?)",
      ulid(), type, JSON.stringify(payload), ts);
  }

  batch(statements: SqlStatement[]) {
    return this.write(() => statements.map(stmt => this.execute(stmt)));
  }

  write<T>(fn: () => T, receipt?: MutationReceipt, ts = this.now()): T {
    const result = this.db.raw.transaction(() => {
      const { seq, cursor } = this.get<{ seq: number; cursor: number }>(
        "SELECT coalesce(max(seq),0) seq,(SELECT coalesce(max(rowid),0) FROM outbox) cursor FROM events")!;
      const value = fn();
      if (value instanceof Promise) throw new Error("工作流事务内禁止异步操作");
      if (this.get("SELECT 1 FROM events WHERE seq>? AND type='task.updated' LIMIT 1", seq)) {
        this.unlock(ts);
        evaluateWakeups(this, ts, false);
      }
      if (receipt) this.execute(receipt(value));
      const frames = this.all<{ seq: number; type: WorkflowFrame["type"]; payload: string }>(
        `SELECT seq,type,payload FROM events WHERE seq>? AND type IN ('task.updated','inbox.updated','wakeup.fired')
         ORDER BY seq`, seq).map(row => ({ ...JSON.parse(row.payload), type: row.type, seq: row.seq } as WorkflowFrame));
      const deliveries = this.all<{ type: DeliveryType }>(
        `SELECT DISTINCT event_type AS type FROM outbox WHERE rowid>?
         AND event_type IN ('task.dispatch','inbox.collect','inbox.plan','wakeup.fired','memory.distill')`, cursor);
      // 已排队的任务也可能在实际投递前被追加依赖。解除屏障时唤醒原记录，沿用同一个键。
      if (frames.some(f => f.type === "task.updated") && !deliveries.some(d => d.type === "task.dispatch") &&
        this.get(`SELECT 1 FROM outbox o JOIN tasks t ON t.dispatch_key=o.idempotency_key
          WHERE o.status='pending' AND o.event_type='task.dispatch' AND o.next_attempt_at<=? AND t.status='todo'
          AND NOT EXISTS (SELECT 1 FROM manual_tasks m WHERE m.id=t.id)
          AND NOT EXISTS (SELECT 1 FROM task_blockers WHERE task_id=t.id) LIMIT 1`, ts))
        deliveries.push({ type: "task.dispatch" });
      return { value, frames, deliveries };
    }).immediate();
    this.afterCommit?.(result.frames, result.deliveries.map(d => d.type));
    return result.value;
  }

  private unlock(ts: number) {
    // 先写完一批任务的全部边再求值，避免先插入后续阶段时产生幽灵派活。
    this.run(`INSERT INTO outbox(id,idempotency_key,event_type,target,payload_json,next_attempt_at,created_at)
      SELECT lower(hex(randomblob(16))),dispatch_key,'task.dispatch',
        CASE WHEN dispatch_mode='direct_worker' THEN 'worker:'||role_id ELSE dispatch_thread_id END,
        json_object('taskId',id,'mode',dispatch_mode,'threadId',dispatch_thread_id,'roleId',role_id),?,?
      FROM tasks t WHERE t.status='todo' AND t.dispatch_key IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM manual_tasks m WHERE m.id=t.id)
        AND NOT EXISTS (SELECT 1 FROM outbox WHERE idempotency_key=t.dispatch_key)
        AND NOT EXISTS (SELECT 1 FROM task_blockers WHERE task_id=t.id)`, ts, ts);
  }
}
