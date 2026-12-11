// @pipa/platform/cloudflare — Cloudflare D1 / R2 / Vectorize / DO Alarm 适配器
import type {
  D1Database,
  DurableObjectStorage,
  R2Bucket,
  VectorizeIndex,
} from "@cloudflare/workers-types";
import type {
  AlarmHost,
  BlobObject,
  BlobStore,
  SqlRunResult,
  SqlStatement,
  UnifiedDB,
  VectorIndex,
  VectorMatch,
  VectorRecord,
} from "../types.ts";

/** Cloudflare D1 -> UnifiedDB 适配器 */
export class D1UnifiedDB implements UnifiedDB {
  private readonly d1: D1Database;
  constructor(d1: D1Database) {
    this.d1 = d1;
  }

  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const res = await this.d1.prepare(sql).bind(...params).all<T>();
    return res.results;
  }

  async first<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
    const row = await this.d1.prepare(sql).bind(...params).first<T>();
    return row ?? null;
  }

  async run(sql: string, params: unknown[] = []): Promise<SqlRunResult> {
    const res = await this.d1.prepare(sql).bind(...params).run();
    return {
      changes: res.meta.changes ?? 0,
      lastRowId: res.meta.last_row_id,
    };
  }

  async batch(stmts: SqlStatement[]): Promise<Array<SqlRunResult & { results?: unknown[] }>> {
    const prepared = stmts.map((s) => this.d1.prepare(s.sql).bind(...(s.params ?? [])));
    const results = await this.d1.batch(prepared);
    return results.map((r) => ({
      changes: r.meta.changes ?? 0,
      lastRowId: r.meta.last_row_id,
      results: r.results,
    }));
  }

  async exec(sql: string): Promise<void> {
    // D1 exec 按单行或多语句执行 DDL
    const statements = sql
      .split(/;\s*(?:\r?\n|$)/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !s.startsWith("--"));
    if (statements.length === 0) return;
    await this.d1.batch(statements.map((s) => this.d1.prepare(s)));
  }
}

/** Cloudflare R2 -> BlobStore 适配器 */
export class R2BlobStore implements BlobStore {
  private readonly bucket: R2Bucket;
  constructor(bucket: R2Bucket) {
    this.bucket = bucket;
  }

  async put(key: string, data: Uint8Array | string, meta?: { contentType?: string }): Promise<void> {
    await this.bucket.put(key, data, {
      httpMetadata: meta?.contentType ? { contentType: meta.contentType } : undefined,
    });
  }

  async get(key: string): Promise<BlobObject | null> {
    const obj = await this.bucket.get(key);
    if (!obj) return null;
    return {
      data: new Uint8Array(await obj.arrayBuffer()),
      contentType: obj.httpMetadata?.contentType,
    };
  }

  async delete(key: string): Promise<void> {
    await this.bucket.delete(key);
  }
}

/** Cloudflare Vectorize -> VectorIndex 适配器 */
export class CloudflareVectorIndex implements VectorIndex {
  private readonly index: VectorizeIndex;
  constructor(index: VectorizeIndex) {
    this.index = index;
  }

  async upsert(items: VectorRecord[]): Promise<void> {
    await this.index.upsert(
      items.map((item) => ({
        id: item.id,
        values: item.values,
        metadata: item.metadata,
      })),
    );
  }

  async query(
    vector: number[],
    opts: { topK: number; filter?: Record<string, string> },
  ): Promise<VectorMatch[]> {
    const res = await this.index.query(vector, {
      topK: opts.topK,
      filter: opts.filter,
    });
    return res.matches.map((m) => ({ id: m.id, score: m.score }));
  }

  async deleteByIds(ids: string[]): Promise<void> {
    await this.index.deleteByIds(ids);
  }
}

export { CloudflareSandboxHost, type CloudflareSandboxHostOptions } from "./sandbox.ts";

/** Cloudflare Durable Object Alarm -> AlarmHost 适配器 */
export class DoAlarmHost implements AlarmHost {
  private readonly storage: DurableObjectStorage;
  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
  }

  async setAlarm(epochMs: number): Promise<void> {
    await this.storage.setAlarm(epochMs);
  }

  async deleteAlarm(): Promise<void> {
    await this.storage.deleteAlarm();
  }
}
