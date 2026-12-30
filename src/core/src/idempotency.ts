// 写操作持久化幂等去重服务（clientMutationId）：同键重放返回同一结果，同键改参报 IDEMPOTENCY_CONFLICT
import type { SqlStatement, UnifiedDB } from "@pipa/platform";
import { hashPayload } from "./crypto.ts";

export type MutationReceipt = (value: unknown) => SqlStatement;

interface MutationRow {
  mutation_id: string;
  method: string;
  params_hash: string;
  result_json: string;
  created_at: number;
}

export class IdempotencyConflictError extends Error {
  readonly code = "IDEMPOTENCY_CONFLICT";
  readonly status = 409;

  constructor(mutationId: string, method: string) {
    super(
      `IDEMPOTENCY_CONFLICT：幂等键 "${mutationId}"（${method}）已存在但请求参数不一致，拒绝重放以防误覆盖`,
    );
    this.name = "IdempotencyConflictError";
  }
}

export class MutationIdempotencyService {
  private readonly db: UnifiedDB;
  private readonly now: () => number;
  private readonly inflight = new Map<
    string,
    { paramsHash: string; promise: Promise<unknown> }
  >();

  constructor(db: UnifiedDB, now: () => number = () => Date.now()) {
    this.db = db;
    this.now = now;
  }

  /**
   * 对任意写操作按 clientMutationId 执行持久化幂等去重：
   * - 未提供 mutationId：直接执行（不留记录）
   * - 同键同参：直接返回首次落盘的结果（并发与串行重放均只执行 1 次）
   * - 同键不同参：抛出 IdempotencyConflictError
   */
  async run<T>(
    mutationId: string | undefined,
    method: string,
    params: unknown,
    execute: (receipt?: MutationReceipt) => Promise<T>,
  ): Promise<{ result: T; replayed: boolean }> {
    const cleanId = mutationId?.trim();
    if (!cleanId) {
      return { result: await execute(), replayed: false };
    }

    const paramsHash = await hashPayload({ method, params: params ?? {} });

    // 1. 先查持久化表
    const existing = await this.db.first<MutationRow>(
      `SELECT * FROM client_mutations WHERE mutation_id = ?`,
      [cleanId],
    );
    if (existing) {
      if (existing.params_hash !== paramsHash) {
        throw new IdempotencyConflictError(cleanId, method);
      }
      return { result: JSON.parse(existing.result_json) as T, replayed: true };
    }

    // 2. 再查同进程在途并发重放，避免同毫秒 10 并发重复执行副作用
    const active = this.inflight.get(cleanId);
    if (active) {
      if (active.paramsHash !== paramsHash) {
        throw new IdempotencyConflictError(cleanId, method);
      }
      const res = (await active.promise) as T;
      return { result: res, replayed: true };
    }

    const work = (async () => {
      // 会唤醒外部执行的写单可把回执放进业务事务，避免提交后、回包前崩溃导致重派。
      const receipt: MutationReceipt = value => ({
        sql: `INSERT INTO client_mutations (mutation_id, method, params_hash, result_json, created_at)
              VALUES (?, ?, ?, ?, ?)`,
        params: [cleanId, method, paramsHash, JSON.stringify(value ?? null), this.now()],
      });
      const value = await execute(receipt);
      const statement = receipt(value);
      const insertRes = await this.db.run(
        statement.sql + " ON CONFLICT(mutation_id) DO NOTHING", statement.params,
      );
      if (insertRes.changes === 0) {
        const stored = await this.db.first<MutationRow>(
          `SELECT * FROM client_mutations WHERE mutation_id = ?`,
          [cleanId],
        );
        if (stored) {
          if (stored.params_hash !== paramsHash) {
            throw new IdempotencyConflictError(cleanId, method);
          }
          return JSON.parse(stored.result_json) as T;
        }
      }
      return value;
    })();

    this.inflight.set(cleanId, { paramsHash, promise: work });
    try {
      const result = await work;
      return { result, replayed: false };
    } finally {
      this.inflight.delete(cleanId);
    }
  }
}
