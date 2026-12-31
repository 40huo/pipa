import { WorkflowStore } from "./workflow-store.ts";
import type { BunSqliteDB } from "@pipa/platform/bun";
// 不可绕过的安全门控引擎（PiPa v3）：
// - 锁定 goal_revision + payload_hash + snapshot_hash
// - 并发审批使用单事务条件写事件（INSERT ... SELECT ... WHERE EXISTS + UPDATE），确保仅产生 1 条 gate.resolved 且仅执行 1 次
import type {
  ActionGate,
  ActionGateKind,
  ActionGateStatus,
  DomainEvent,
  PushNotification,
} from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import { ulid } from "ulid";
import { canonicalJson, hashPayload } from "./crypto.ts";

interface GateRow {
  id: string;
  project_id: string;
  focus_id: string;
  task_id: string | null;
  kind: ActionGateKind;
  title: string;
  preview: string;
  payload_json: string;
  payload_hash: string;
  goal_revision: number;
  snapshot_hash: string | null;
  status: ActionGateStatus;
  resolution: string | null;
  created_at: number;
  resolved_at: number | null;
}

function rowToGate(r: GateRow): ActionGate {
  return {
    id: r.id,
    projectId: r.project_id,
    focusId: r.focus_id,
    taskId: r.task_id ?? undefined,
    kind: r.kind,
    title: r.title,
    preview: r.preview,
    payloadJson: r.payload_json,
    payloadHash: r.payload_hash,
    goalRevision: r.goal_revision ?? 1,
    snapshotHash: r.snapshot_hash ?? null,
    status: r.status,
    resolution: r.resolution,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
  };
}

export interface ActionGateServiceOptions {
  now?: () => number;
  onPush?: (msg: PushNotification) => Promise<void> | void;
  onCreated?: (gate: ActionGate) => Promise<void> | void;
  onResolved?: (gate: ActionGate, payload: unknown, event: DomainEvent) => Promise<void> | void;
}

export class ActionGateService {
  private readonly db: UnifiedDB;
  private readonly opts: ActionGateServiceOptions;
  private readonly now: () => number;

  private readonly workflow: WorkflowStore;
  constructor(db: BunSqliteDB, opts: ActionGateServiceOptions = {}, workflow?: WorkflowStore) {
    this.db = db;
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
    this.workflow = workflow ?? new WorkflowStore(db, this.now);
  }

  async create(input: {
    id?: string;
    projectId: string;
    focusId: string;
    taskId?: string;
    kind: ActionGateKind;
    title: string;
    preview: string;
    payload: unknown;
    goalRevision?: number;
    snapshotHash?: string | null;
  }): Promise<ActionGate> {
    const id = input.id ?? ulid();
    const ts = this.now();
    const payloadJson = canonicalJson(input.payload);
    const payloadHash = await hashPayload(input.payload);
    const eventId = ulid();

    let goalRevision = input.goalRevision;
    if (goalRevision === undefined) {
      const proj = await this.db.first<{ goal_revision: number }>(
        `SELECT goal_revision FROM projects WHERE id = ?`,
        [input.projectId],
      );
      goalRevision = proj?.goal_revision ?? 1;
    }

    this.workflow.batch([
      {
        sql: `INSERT INTO action_gates (
          id, project_id, focus_id, task_id, kind, title, preview,
          payload_json, payload_hash, goal_revision, snapshot_hash,
          status, resolution, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
        params: [
          id,
          input.projectId,
          input.focusId,
          input.taskId ?? null,
          input.kind,
          input.title,
          input.preview,
          payloadJson,
          payloadHash,
          goalRevision,
          input.snapshotHash ?? null,
          ts,
        ],
      },
      {
        sql: `INSERT INTO events (id, type, target, payload, created_at)
              VALUES (?, 'gate.created', ?, ?, ?)`,
        params: [
          eventId,
          `project:${input.projectId}`,
          JSON.stringify({
            gateId: id,
            title: input.title,
            kind: input.kind,
            payloadHash,
            goalRevision,
            snapshotHash: input.snapshotHash ?? null,
          }),
          ts,
        ],
      },
      {
        sql: `UPDATE tasks SET status='waiting', updated_at=?
              WHERE status='doing' AND id IN
              (SELECT task_id FROM task_runs WHERE id=? AND status='running')`,
        params: [ts, input.focusId.startsWith("run:") ? input.focusId.slice(4) : null],
      },
    ]);

    const gate = (await this.get(id))!;
    await this.opts.onCreated?.(gate);
    await this.opts.onPush?.({
      title: `需要确认：${gate.title}`,
      body: gate.preview.slice(0, 140),
      urgency: "normal",
      projectId: gate.projectId,
      gateId: gate.id,
      payloadHash: gate.payloadHash,
    });
    return gate;
  }

  async get(id: string): Promise<ActionGate | null> {
    const row = await this.db.first<GateRow>(`SELECT * FROM action_gates WHERE id = ?`, [id]);
    return row ? rowToGate(row) : null;
  }

  async resolvedForRun(runId: string): Promise<ActionGate[]> {
    const rows = await this.db.query<GateRow>(
      "SELECT * FROM action_gates WHERE focus_id=? AND status IN ('approved','rejected')",
      [`run:${runId}`],
    );
    return rows.map(rowToGate);
  }

  async listPending(): Promise<ActionGate[]> {
    const rows = await this.db.query<GateRow>(
      `SELECT * FROM action_gates WHERE status = 'pending' ORDER BY created_at DESC`,
    );
    return rows.map(rowToGate);
  }

  /**
   * 强校验 payloadHash + goal_revision 防篡改（TOCTOU 防护）与并发单胜者互斥：
   * 在同一 IMMEDIATE 事务内，先以 WHERE EXISTS(id, status='pending', payload_hash) 条件写 gate.resolved 事件，
   * 再执行条件 UPDATE action_gates；所有并发败者写 0 条事件且抛出并发冲突，绝不产生重复事件或重复执行。
   */
  async resolve(input: {
    gateId: string;
    payloadHash: string;
    decision: "approved" | "rejected";
    resolution?: string;
    expectedGoalRevision?: number;
  }): Promise<{ gate: ActionGate; verifiedPayload: unknown }> {
    const existing = await this.get(input.gateId);
    if (!existing) {
      throw new Error(`未找到审批项：${input.gateId}`);
    }
    if (existing.status !== "pending") {
      throw new Error(`审批项已处理（当前状态：${existing.status}）`);
    }
    if (existing.payloadHash !== input.payloadHash) {
      throw new Error("GATE_HASH_MISMATCH：审批参数哈希不匹配，拒绝执行以防参数被篡改");
    }

    // 批准前校验项目目标版本是否已漂移（拒绝执行过期目标下的动作）
    if (input.decision === "approved") {
      const proj = await this.db.first<{ goal_revision: number }>(
        `SELECT goal_revision FROM projects WHERE id = ?`,
        [existing.projectId],
      );
      if (proj && proj.goal_revision !== existing.goalRevision) {
        await this.db.run(
          `UPDATE action_gates SET status = 'expired', resolution = ?, resolved_at = ?
           WHERE id = ? AND status = 'pending'`,
          [
            `项目目标已更新（v${existing.goalRevision} -> v${proj.goal_revision}），原审批自动失效`,
            this.now(),
            existing.id,
          ],
        );
        throw new Error(
          `GATE_GOAL_REVISION_STALE：项目目标已变更（门控锁定 v${existing.goalRevision}，当前 v${proj.goal_revision}），拒绝执行`,
        );
      }
      if (
        input.expectedGoalRevision !== undefined &&
        input.expectedGoalRevision !== existing.goalRevision
      ) {
        throw new Error(
          `GATE_GOAL_REVISION_MISMATCH：期望 goal_revision=${input.expectedGoalRevision}，门控锁定为 ${existing.goalRevision}`,
        );
      }
    }

    const ts = this.now();
    const eventId = ulid();
    const eventPayload = {
      gateId: existing.id,
      focusId: existing.focusId,
      taskId: existing.taskId,
      decision: input.decision,
      resolution: input.resolution ?? null,
      goalRevision: existing.goalRevision,
      snapshotHash: existing.snapshotHash,
    };

    const res = this.workflow.batch([
      {
        sql: `INSERT OR IGNORE INTO events (id, type, target, idempotency_key, payload, created_at)
              SELECT ?, 'gate.resolved', ?, ?, ?, ?
              WHERE EXISTS (
                SELECT 1 FROM action_gates
                WHERE id = ? AND status = 'pending' AND payload_hash = ?
              )`,
        params: [
          eventId,
          `project:${existing.projectId}`,
          `gate.resolved:${existing.id}`,
          JSON.stringify(eventPayload),
          ts,
          input.gateId,
          input.payloadHash,
        ],
      },
      {
        sql: `UPDATE action_gates
              SET status = ?, resolution = ?, resolved_at = ?
              WHERE id = ? AND status = 'pending' AND payload_hash = ?`,
        params: [input.decision, input.resolution ?? null, ts, input.gateId, input.payloadHash],
      },
      {
        // 一轮可能并发请求多项审批，最后一项决议提交后才解除等待。
        sql: `UPDATE tasks SET status='doing', updated_at=?
              WHERE changes()=1 AND status='waiting' AND id IN
              (SELECT task_id FROM task_runs WHERE id=? AND status='running')
              AND NOT EXISTS (SELECT 1 FROM action_gates WHERE focus_id=? AND status='pending')`,
        params: [ts, existing.focusId.startsWith("run:") ? existing.focusId.slice(4) : null, existing.focusId],
      },
    ]);

    if ((res[1]?.changes ?? 0) === 0) {
      throw new Error(`审批项已被并发处理：${input.gateId}`);
    }

    const gate = (await this.get(input.gateId))!;
    const verifiedPayload = JSON.parse(gate.payloadJson);
    const event: DomainEvent = {
      id: eventId,
      type: "gate.resolved",
      target: `project:${gate.projectId}`,
      idempotencyKey: `gate.resolved:${existing.id}`,
      payload: eventPayload,
      createdAt: ts,
    };
    await this.opts.onResolved?.(gate, verifiedPayload, event);
    return { gate, verifiedPayload };
  }
}
