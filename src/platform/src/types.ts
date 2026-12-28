// @pipa/platform — 六原语双栖平台接口（屏蔽 Cloudflare Serverless 与单机 Bun 差异）
import type { DomainEvent, EdgeRpcMethod, PushNotification } from "@pipa/protocol";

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
  /** 原子事务批处理：Cloudflare 映射 D1.batch()，Bun 映射 IMMEDIATE transaction */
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
  /** 跑 0-Token 短脚本（Cloudflare Dynamic Workers / 本地隔离执行） */
  runScript(
    code: string,
    input: unknown,
    opts?: { timeoutMs?: number },
  ): Promise<{ ok: boolean; output: unknown; logs?: string }>;
  /** 执行容器命令（Cloudflare ctx.container / 本地 Docker） */
  execContainer(
    projectId: string,
    cmd: string,
    opts?: { cwd?: string; timeoutMs?: number },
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

export interface EdgeInvokeResult {
  ok: boolean;
  offline?: boolean;
  output?: string;
  error?: string;
}

export interface EdgeHost {
  invoke(
    nodeId: string,
    projectId: string,
    method: EdgeRpcMethod,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<EdgeInvokeResult>;
  listOnlineNodes(): Promise<string[]>;
}

export interface PlatformEnv {
  mode: "cloudflare" | "bun";
  db: UnifiedDB;
  blobs: BlobStore;
  vectors?: VectorIndex;
  sandbox: SandboxHost;
  edge?: EdgeHost;
  secrets: SecretProxy;
  messaging: MessagingHost;
  now: () => number;
}
