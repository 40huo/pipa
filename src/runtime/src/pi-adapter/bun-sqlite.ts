// Bun SQLite -> @earendil-works/chord/sqlite SqliteDatabase 适配器（供 pi-durable SqliteStorage 在 Bun 单机与持久化崩溃测试中运行）
import { Database, type SQLQueryBindings } from "bun:sqlite";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/chord/sqlite";
import { SqliteStorage, type SqliteStorageOptions } from "@earendil-works/pi-durable/storage/sqlite";

class BunSqliteExecutor implements SqliteExecutor {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  async exec(sql: string): Promise<void> {
    this.db.exec(sql);
  }

  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    this.db.query(sql).run(...(params as SQLQueryBindings[]));
  }

  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    const res = this.db.query(sql).run(...(params as SQLQueryBindings[]));
    return res.changes;
  }

  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    const row = this.db.query(sql).get(...(params as SQLQueryBindings[])) as T | null;
    return row ?? undefined;
  }

  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.db.query(sql).all(...(params as SQLQueryBindings[])) as T[];
  }
}

export class BunPiSqliteDatabase implements SqliteDatabase {
  private readonly db: Database;
  private readonly executor: BunSqliteExecutor;
  private readonly ownsDb: boolean;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(pathOrDb: string | Database) {
    if (typeof pathOrDb === "string") {
      this.db = new Database(pathOrDb, { create: true });
      if (pathOrDb !== ":memory:") {
        this.db.exec("PRAGMA journal_mode = WAL;");
      }
      this.db.exec("PRAGMA foreign_keys = ON;");
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.ownsDb = true;
    } else {
      this.db = pathOrDb;
      this.ownsDb = false;
    }
    this.executor = new BunSqliteExecutor(this.db);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  exec(sql: string): Promise<void> {
    return this.enqueue(() => this.executor.exec(sql));
  }

  run(sql: string, ...params: SqliteValue[]): Promise<void> {
    return this.enqueue(() => this.executor.run(sql, ...params));
  }

  runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.enqueue(() => this.executor.runCounted(sql, ...params));
  }

  get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.enqueue(() => this.executor.get<T>(sql, ...params));
  }

  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.enqueue(() => this.executor.all<T>(sql, ...params));
  }

  transaction<T>(callback: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const result = await callback(this.executor);
        this.db.exec("COMMIT");
        return result;
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch (rollbackErr) {
          throw new AggregateError([err, rollbackErr], "SQLite 事务回滚失败");
        }
        throw err;
      }
    });
  }

  close(): Promise<void> {
    return this.enqueue(async () => {
      if (this.ownsDb) this.db.close();
    });
  }
}

export async function openBunPiStorage(
  pathOrDb: string | Database,
  options: SqliteStorageOptions = { prefix: "pi_" },
): Promise<SqliteStorage> {
  const facade = new BunPiSqliteDatabase(pathOrDb);
  return SqliteStorage.open(facade, options);
}
