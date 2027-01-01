// @pipa/platform — 单机 VPS Bun 平台最小原语接口（已收敛去除 Cloudflare / Edge 双栖抽象）
import type { DomainEvent, PushNotification } from "@pipa/protocol";

export interface SqlStatement {
  sql: string;
  params?: unknown[];
}

export interface SqlRunResult {
  changes: number;
  lastRowId?: number;
}

export interface UnifiedDB {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  first<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
  run(sql: string, params?: unknown[]): Promise<SqlRunResult>;
  /** 原子事务批处理（IMMEDIATE transaction） */
  batch(stmts: SqlStatement[]): Promise<Array<SqlRunResult & { results?: unknown[] }>>;
  /** 执行无参数 DDL/迁移脚本 */
  exec(sql: string): Promise<void>;
}

export interface BlobObject {
  data: Uint8Array;
  contentType?: string;
}

export interface BlobStore {
  put(key: string, data: Uint8Array | string, meta?: { contentType?: string }): Promise<void>;
  get(key: string): Promise<BlobObject | null>;
  delete(key: string): Promise<void>;
}

export interface VectorRecord {
  id: string;
  values: number[];
  metadata?: Record<string, string>;
}

export interface VectorMatch {
  id: string;
  score: number;
}

export interface VectorIndex {
  upsert(items: VectorRecord[]): Promise<void>;
  query(vector: number[], opts: { topK: number; filter?: Record<string, string> }): Promise<VectorMatch[]>;
  deleteByIds(ids: string[]): Promise<void>;
}

export interface AlarmHost {
  setAlarm(epochMs: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface PrecheckResult {
  wakeLlm: boolean;
  summary?: string;
}

export interface SandboxHost {
  /** 跑 0-Token 短脚本（隔离执行） */
  runScript(
    code: string,
    input: unknown,
    opts?: { timeoutMs?: number },
  ): Promise<{ ok: boolean; output: unknown; logs?: string }>;
  /** 执行本地隔离命令 */
  execContainer(
    projectId: string,
    cmd: string,
    opts?: { cwd?: string; timeoutMs?: number; authorizedRoot?: string },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

export interface SecretProxy {
  /** 凭证注入代理：密钥永不进入 Prompt 或沙箱，仅按域名白名单返回请求头 */
  resolveHeaders(domain: string, alias: string): Promise<Record<string, string> | null>;
}

export interface MessagingHost {
  dispatchToTarget(target: string, event: DomainEvent): Promise<void>;
  pushNotify(msg: PushNotification): Promise<void>;
}

export interface PlatformEnv {
  mode: "bun";
  db: UnifiedDB;
  blobs: BlobStore;
  vectors?: VectorIndex;
  sandbox: SandboxHost;
  secrets: SecretProxy;
  messaging: MessagingHost;
  now: () => number;
}
