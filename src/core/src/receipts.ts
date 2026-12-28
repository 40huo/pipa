// 三段式外部回执服务（execution_receipts）：
// - 分离 会话受理 (session_status) / 模型完成 (model_status) / 外部送达 (delivery_status)
// - Executor 执行前二次核验 ActionGate（approved + payload_hash + goal_revision）并基于 UNIQUE(gate_id) 原子领权
// - 未知结果标 unknown_halt，自动重发严格 0 次；允许迟到权威回执或人工核实收敛终态
import type {
  ExecutionReceipt,
  ReceiptDeliveryStatus,
  ReceiptModelStatus,
  ReceiptSessionStatus,
} from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import { ulid } from "ulid";
import { hashPayload } from "./crypto.ts";

interface ReceiptRow {
  id: string;
  gate_id: string;
  idempotency_key: string;
  action: string;
  payload_hash: string;
  goal_revision: number;
  snapshot_hash: string | null;
  session_status: ReceiptSessionStatus;
  model_status: ReceiptModelStatus;
  delivery_status: ReceiptDeliveryStatus;
  external_ref: string | null;
  attempts: number;
  last_error: string | null;
  claimed_at: number;
  settled_at: number | null;
  updated_at: number;
}

function rowToReceipt(r: ReceiptRow): ExecutionReceipt {
  return {
    id: r.id,
    gateId: r.gate_id,
    idempotencyKey: r.idempotency_key,
    action: r.action,
    payloadHash: r.payload_hash,
    goalRevision: r.goal_revision,
    snapshotHash: r.snapshot_hash,
    sessionStatus: r.session_status,
    modelStatus: r.model_status,
    deliveryStatus: r.delivery_status,
    externalRef: r.external_ref,
    attempts: r.attempts,
    lastError: r.last_error,
    claimedAt: r.claimed_at,
    settledAt: r.settled_at,
    updatedAt: r.updated_at,
  };
}

export type ExternalDeliveryOutcome =
  | { kind: "delivered"; externalRef: string }
  | { kind: "failed"; error: string }
  | { kind: "unknown"; error: string };

export class ExecutionReceiptService {
  private readonly db: UnifiedDB;
  private readonly now: () => number;

  constructor(db: UnifiedDB, now: () => number = () => Date.now()) {
    this.db = db;
    this.now = now;
  }

  async get(id: string): Promise<ExecutionReceipt | null> {
    const row = await this.db.first<ReceiptRow>(
      `SELECT * FROM execution_receipts WHERE id = ?`,
      [id],
    );
    return row ? rowToReceipt(row) : null;
  }

  async getByGateId(gateId: string): Promise<ExecutionReceipt | null> {
    const row = await this.db.first<ReceiptRow>(
      `SELECT * FROM execution_receipts WHERE gate_id = ?`,
      [gateId],
    );
    return row ? rowToReceipt(row) : null;
  }

  async list(status?: ReceiptDeliveryStatus): Promise<ExecutionReceipt[]> {
    const rows = status
      ? await this.db.query<ReceiptRow>(
          `SELECT * FROM execution_receipts WHERE delivery_status = ? ORDER BY updated_at DESC`,
          [status],
        )
      : await this.db.query<ReceiptRow>(
          `SELECT * FROM execution_receipts ORDER BY updated_at DESC`,
        );
    return rows.map(rowToReceipt);
  }

  /**
   * 带二次核验与原子领权的三段式外部动作执行：
   * 1. 重读数据库校验 gate.status === 'approved'、payload_hash 及当前项目 goal_revision；
   * 2. 基于 UNIQUE(gate_id) 原子领权：若已有回执（delivered / unknown_halt / claimed / failed）直接返回且自动重发 0 次；
   * 3. 捕获网络超时或未明确结果 -> 标为 unknown_halt（自动重发 0 次，等迟到回执或人工核实）。
   */
  async executeApprovedGate(input: {
    gateId: string;
    expectedPayloadHash: string;
    action: string;
    executor: (verifiedPayload: unknown) => Promise<ExternalDeliveryOutcome>;
  }): Promise<{ receipt: ExecutionReceipt; executedNow: boolean }> {
    const gate = await this.db.first<{
      id: string;
      project_id: string;
      status: string;
      payload_json: string;
      payload_hash: string;
      goal_revision: number;
      snapshot_hash: string | null;
    }>(`SELECT * FROM action_gates WHERE id = ?`, [input.gateId]);

    if (!gate) throw new Error(`RECEIPT_GATE_NOT_FOUND：未找到门控 ${input.gateId}`);
    if (gate.status !== "approved") {
      throw new Error(`RECEIPT_GATE_NOT_APPROVED：门控 ${input.gateId} 当前状态为 ${gate.status}，拒绝执行`);
    }
    const verifiedPayload = JSON.parse(gate.payload_json);
    if (gate.payload_hash !== input.expectedPayloadHash || await hashPayload(verifiedPayload) !== gate.payload_hash) {
      throw new Error("RECEIPT_HASH_MISMATCH：执行器二次核验 payload_hash 不匹配，拒绝执行");
    }

    const proj = await this.db.first<{ goal_revision: number }>(
      `SELECT goal_revision FROM projects WHERE id = ?`,
      [gate.project_id],
    );
    if (proj && proj.goal_revision !== gate.goal_revision) {
      throw new Error(
        `RECEIPT_GOAL_DRIFT：项目目标已变更（门控 v${gate.goal_revision} != 当前 v${proj.goal_revision}），拒绝执行`,
      );
    }

    // 原子领权（UNIQUE(gate_id) 杜绝重复派发，且对 unknown_halt 自动重发严格为 0 次）
    const existing = await this.getByGateId(gate.id);
    if (existing) {
      return { receipt: existing, executedNow: false };
    }

    const id = ulid();
    const ts = this.now();
    const idemKey = `exec:${gate.id}:${gate.payload_hash}`;
    const claim = await this.db.run(
      `INSERT OR IGNORE INTO execution_receipts (
        id, gate_id, idempotency_key, action, payload_hash, goal_revision, snapshot_hash,
        session_status, model_status, delivery_status, external_ref,
        attempts, last_error, claimed_at, settled_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'accepted', 'completed', 'claimed', NULL, 1, NULL, ?, NULL, ?)`,
      [
        id,
        gate.id,
        idemKey,
        input.action,
        gate.payload_hash,
        gate.goal_revision,
        gate.snapshot_hash,
        ts,
        ts,
      ],
    );

    if (claim.changes === 0) {
      const winner = (await this.getByGateId(gate.id))!;
      return { receipt: winner, executedNow: false };
    }

    let outcome: ExternalDeliveryOutcome;
    try {
      outcome = await input.executor(verifiedPayload);
    } catch (err) {
      // 超时、断连或未知异常：严禁自动重试，直接进入 unknown_halt 待核实！
      outcome = {
        kind: "unknown",
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const endTs = this.now();
    if (outcome.kind === "delivered") {
      await this.db.batch([
        {
          sql: `UPDATE execution_receipts
                SET delivery_status = 'delivered', external_ref = ?, last_error = NULL,
                    settled_at = ?, updated_at = ?
                WHERE id = ?`,
          params: [outcome.externalRef, endTs, endTs, id],
        },
        {
          sql: `INSERT INTO events (id, type, target, payload, created_at)
                VALUES (?, 'receipt.updated', ?, ?, ?)`,
          params: [
            ulid(),
            `project:${gate.project_id}`,
            JSON.stringify({
              receiptId: id,
              gateId: gate.id,
              deliveryStatus: "delivered",
              externalRef: outcome.externalRef,
            }),
            endTs,
          ],
        },
      ]);
    } else if (outcome.kind === "failed") {
      await this.db.batch([
        {
          sql: `UPDATE execution_receipts
                SET delivery_status = 'failed', last_error = ?, settled_at = ?, updated_at = ?
                WHERE id = ?`,
          params: [outcome.error, endTs, endTs, id],
        },
        {
          sql: `INSERT INTO events (id, type, target, payload, created_at)
                VALUES (?, 'receipt.updated', ?, ?, ?)`,
          params: [
            ulid(),
            `project:${gate.project_id}`,
            JSON.stringify({
              receiptId: id,
              gateId: gate.id,
              deliveryStatus: "failed",
              error: outcome.error,
            }),
            endTs,
          ],
        },
      ]);
    } else {
      await this.db.batch([
        {
          sql: `UPDATE execution_receipts
                SET delivery_status = 'unknown_halt', last_error = ?, updated_at = ?
                WHERE id = ?`,
          params: [outcome.error, endTs, id],
        },
        {
          sql: `INSERT INTO events (id, type, target, payload, created_at)
                VALUES (?, 'receipt.updated', ?, ?, ?)`,
          params: [
            ulid(),
            `project:${gate.project_id}`,
            JSON.stringify({
              receiptId: id,
              gateId: gate.id,
              deliveryStatus: "unknown_halt",
              error: outcome.error,
            }),
            endTs,
          ],
        },
      ]);
    }

    return { receipt: (await this.get(id))!, executedNow: true };
  }

  /**
   * 迟到权威回执收敛（支持 Webhook 异步回调或人工在 Now 页核实确认）：
   * 将 unknown_halt / claimed 收敛为 delivered 或 failed。
   */
  async reconcileLateReceipt(
    receiptIdOrGateId: string,
    input: {
      deliveryStatus: "delivered" | "failed";
      externalRef?: string;
      note?: string;
    },
  ): Promise<ExecutionReceipt> {
    const existing =
      (await this.get(receiptIdOrGateId)) ?? (await this.getByGateId(receiptIdOrGateId));
    if (!existing) {
      throw new Error(`未找到待收敛的外部回执：${receiptIdOrGateId}`);
    }
    const ts = this.now();
    await this.db.batch([
      {
        sql: `UPDATE execution_receipts
              SET delivery_status = ?,
                  external_ref = COALESCE(?, external_ref),
                  last_error = CASE WHEN ? = 'delivered' THEN NULL ELSE COALESCE(?, last_error) END,
                  settled_at = ?,
                  updated_at = ?
              WHERE id = ?`,
        params: [
          input.deliveryStatus,
          input.externalRef ?? null,
          input.deliveryStatus,
          input.note ?? null,
          ts,
          ts,
          existing.id,
        ],
      },
      {
        sql: `INSERT INTO events (id, type, target, payload, created_at)
              VALUES (?, 'receipt.updated', 'hub', ?, ?)`,
        params: [
          ulid(),
          JSON.stringify({
            receiptId: existing.id,
            gateId: existing.gateId,
            deliveryStatus: input.deliveryStatus,
            externalRef: input.externalRef ?? existing.externalRef,
            reconciledLate: true,
          }),
          ts,
        ],
      },
    ]);
    return (await this.get(existing.id))!;
  }
}
