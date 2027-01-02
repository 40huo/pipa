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

export type SandboxMode = "auto" | "os" | "process";
export type SandboxBackendKind = "sandbox-exec" | "bwrap" | "process";

export interface SandboxExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  cancelled?: boolean;
  durationMs?: number;
  stdoutBytes?: number;
  stderrBytes?: number;
  /** 实际使用的沙箱后端（macOS sandbox-exec / Linux bwrap / 受控子进程） */
  sandboxBackend?: SandboxBackendKind;
  /** 当 auto 模式下 OS 沙箱不可用并降级为受控子进程时为 true */
  sandboxDegraded?: boolean;
  /** 降级原因说明 */
  sandboxDegradeReason?: string;
}

export interface SandboxExecOptions {
  cwd?: string;
  timeoutMs?: number;
  authorizedRoot?: string;
  /** 本机仓库仅作归属凭据，写权限的唯一根是已核实的工作树。 */
  repoRoot?: string;
  readOnly?: boolean;
  allowNetwork?: boolean;
  allowGitWrite?: boolean;
  /** 可选单次调用覆盖沙箱模式（auto / os / process） */
  sandboxMode?: SandboxMode;
  signal?: AbortSignal;
}

export interface SandboxExecStreamOptions extends SandboxExecOptions {
  /** 允许的超时上限（默认：execContainer 为 120s 或宿主配置，execStreaming 为 1h） */
  maxTimeoutMs?: number;
  /** 可选隔离 HOME 目录（仅受控作业如 preview 使用，防止缓存写入代码仓库） */
  homeDir?: string;
  /** 仅用于受控作业传递非密钥运行参数（如隔离端口、临时数据目录） */
  env?: Record<string, string>;
  /** 仅由受控宿主显式声明允许透传的环境变量名（默认拦截所有密钥类变量） */
  allowEnvKeys?: string[];
  onChunk?: (stream: "stdout" | "stderr", text: string) => void | Promise<void>;
  onHeartbeat?: (elapsedMs: number) => void | Promise<void>;
  heartbeatMs?: number;
  /** 内存聚合输出上限（字节），超出部分仅保留尾部，不影响流式 onChunk */
  maxOutputBytes?: number;
  onSpawn?: (pid: number) => void;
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
    opts?: SandboxExecOptions,
  ): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    sandboxBackend?: SandboxBackendKind;
    sandboxDegraded?: boolean;
    sandboxDegradeReason?: string;
  }>;
  /** 长程流式隔离命令（进程组回收 + 分段输出 + 心跳 + 可配置超时） */
  execStreaming?(
    projectId: string,
    cmd: string,
    opts?: SandboxExecStreamOptions,
  ): Promise<SandboxExecResult>;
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
