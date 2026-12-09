import { chmodSync, existsSync, lstatSync, readFileSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { bootRuntime, type PipaRuntime } from "../boot.ts";
import { Bus, type OutEvent } from "../bus.ts";
import { createLocalClientApi, type PipaFullClientApi } from "../client-api.ts";
import { Clock } from "../clock.ts";
import { defaultConfig, discoverVault, expandHome, PIPA_HOME } from "../config.ts";
import type { DaemonStatusInfo, StateSnapshot } from "../contract.ts";
import type { HostApi } from "../kernel.ts";
import {
  acquireDaemonLock,
  acquireVaultLock,
  canonicalVaultPath,
  ensurePrivateRunDir,
  resolveSocketPath,
  VaultLockError,
  vaultIdOf,
  verifyPeerUid,
  type VaultLock,
} from "./lock.ts";
import { findPackageRoot } from "../paths.ts";
import {
  encodeFrame,
  formatProtocolMismatchMessage,
  FrameParseError,
  parseClientFrame,
  PROTOCOL_VERSION,
  WRITE_METHODS,
  type ClientReqFrame,
  type ProtocolError,
  type ProtocolMethod,
  type ServerEventFrame,
  type ServerFrame,
} from "./protocol.ts";
import { buildStateSnapshot } from "../snapshot.ts";
import { isMetaTarget, readReview, saveReviewedMeta, resolveReviewedProposal, ReviewConflictError } from "../proposals.ts";
import type { MetaSaveInput, ProposalResolveInput } from "../contract.ts";
import { Store } from "../state.ts";
import { readManagement, changeManagement } from "./management.ts";
import { createNotifySettings } from "./notify-settings.ts";
import type { ManagementChange } from "../contract.ts";
import { atomicWrite } from "../vault.ts";

const MAX_LINE_BYTES = 32 * 1024 * 1024;
const MAX_JOURNAL_ENTRIES = 500;

interface RequestJournalEntry {
  requestId: string;
  method: ProtocolMethod;
  ok: boolean;
  result?: unknown;
  error?: ProtocolError;
  recordedAt: string;
}

type RequestOutcome = { ok: true; result: unknown } | { ok: false; error: ProtocolError };

class RequestJournal {
  private entries: RequestJournalEntry[] = [];
  readonly inFlight = new Map<string, { method: ProtocolMethod; outcome: Promise<RequestOutcome> }>();

  private readonly file?: string;

  constructor(file?: string) {
    this.file = file;
    if (!file) return;
    try {
      if (existsSync(file)) {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as RequestJournalEntry[];
        if (Array.isArray(parsed)) this.entries = parsed.slice(-MAX_JOURNAL_ENTRIES);
      }
    } catch {
      this.entries = [];
    }
  }

  get(requestId: string): RequestJournalEntry | undefined {
    return this.entries.find((e) => e.requestId === requestId);
  }

  record(entry: RequestJournalEntry): void {
    const idx = this.entries.findIndex((e) => e.requestId === entry.requestId);
    if (idx >= 0) this.entries[idx] = entry;
    else this.entries.push(entry);
    if (this.entries.length > MAX_JOURNAL_ENTRIES) {
      this.entries = this.entries.slice(-MAX_JOURNAL_ENTRIES);
    }
    if (this.file) {
      atomicWrite(this.file, JSON.stringify(this.entries, null, 1));
      chmodSync(this.file, 0o600);
    }
  }
}

class DaemonRpcError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = "DaemonRpcError";
    this.code = code;
    this.details = details;
  }
}

function toProtocolError(error: unknown): ProtocolError {
  if (error instanceof DaemonRpcError) {
    return { code: error.code, message: error.message, ...(error.details !== undefined ? { details: error.details } : {}) };
  }
  if (error instanceof ReviewConflictError) return { code: "REVIEW_CONFLICT", message: error.message };
  if (error instanceof VaultLockError) {
    return { code: error.code, message: error.message, ...(error.holder ? { details: { holder: error.holder } } : {}) };
  }
  return { code: "INTERNAL_ERROR", message: error instanceof Error ? error.message : String(error) };
}

function readPackageVersion(): string {
  try {
    const pkgPath = join(findPackageRoot(import.meta.url), "package.json");
    return String(JSON.parse(readFileSync(pkgPath, "utf8")).version ?? "0.0.0");
  } catch {
    return "0.0.0";
  }
}

function asObj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new DaemonRpcError("INVALID_PARAMS", "请求参数必须是 JSON 对象");
  }
  return value as Record<string, unknown>;
}

function asStr(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new DaemonRpcError("INVALID_PARAMS", `缺少有效字符串参数：${field}`);
  }
  return value.trim();
}

function metaInput(value: unknown): MetaSaveInput {
  const p = asObj(value);
  const target = asStr(p.target, "target");
  if (!isMetaTarget(target) || typeof p.content !== "string") throw new DaemonRpcError("INVALID_PARAMS", "请指定规则或记忆文档及完整正文");
  return { target, content: p.content, revision: asStr(p.revision, "revision") };
}

function entityKeyFor(method: ProtocolMethod, params: unknown): string {
  const obj = params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
  if (method === "vault.select" || method === "daemon.shutdown" || method.startsWith("review.") || method.startsWith("management.") || method.startsWith("notify.") || method === "tasks.archive") return "vault";
  if (method.startsWith("router.")) return "router";
  if (method.startsWith("schedules.")) return "schedules";
  if (method === "decisions.answer" && typeof obj.id === "string") return `decision:${obj.id}`;
  if ((method === "tasks.setStatus" || method === "tasks.setOptions" || method === "tasks.dispatch" || method === "tasks.abort" || method === "tasks.message") && typeof obj.id === "string") {
    return `task:${obj.id}`;
  }
  if (method === "tasks.create") return "tasks";
  return "global";
}

export interface DaemonOptions {
  vault?: string;
  socketPath?: string;
  globalHome?: string;
  host?: HostApi;
  startScheduler?: boolean;
  /** 测试可关闭自动发现 last-vault，显式测试未选 vault（setup）态。 */
  discoverLastVault?: boolean;
  onShutdown?: () => void;
  /** 为测试发送注入替身，不影响后台通知订阅。 */
  notifyTestFetch?: typeof fetch;
}

export interface PipaDaemon {
  readonly instanceId: string;
  readonly socketPath: string;
  readonly runDir: string;
  readonly startedAt: string;
  status(): DaemonStatusInfo;
  runtime(): PipaRuntime | undefined;
  stop(): Promise<void>;
}

interface Subscriber {
  send: (frame: ServerFrame) => void;
  buffering: boolean;
  buffer: OutEvent[];
}

export async function startDaemon(opts: DaemonOptions = {}): Promise<PipaDaemon> {
  const globalHome = opts.globalHome ?? PIPA_HOME;
  const runDir = ensurePrivateRunDir(globalHome);
  const release = acquireDaemonLock(runDir);
  try {
    return await startLockedDaemon(opts, globalHome, runDir, release);
  } catch (error) {
    release();
    throw error;
  }
}

async function startLockedDaemon(opts: DaemonOptions, globalHome: string, runDir: string, release: () => void): Promise<PipaDaemon> {
  const socketPath = resolveSocketPath("pipa", globalHome, opts.socketPath);
  const daemonMetaFile = join(runDir, "daemon.json");
  const instanceId = crypto.randomUUID();
  const notifySettings = createNotifySettings(crypto.randomUUID(), opts.notifyTestFetch);
  const serviceClock = new Clock(defaultConfig().timezone);
  const startedAt = serviceClock.stamp();
  const serverVersion = readPackageVersion();

  // 只清理残留的 Unix socket 文件，绝不删除符号链接或普通文件。
  if (existsSync(socketPath)) {
    const st = lstatSync(socketPath);
    if (!st.isSocket()) throw new Error(`拒绝覆盖非 socket 文件：${socketPath}`);
    const active = await new Promise<boolean>((resolve, reject) => {
      const probe = createConnection(socketPath);
      probe.once("connect", () => { probe.destroy(); resolve(true); });
      probe.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve(false);
        else reject(error);
      });
    });
    if (active) throw new Error("已有服务正在使用此 socket");
    unlinkSync(socketPath);
  }

  const bus = new Bus();
  let runtime: PipaRuntime | undefined;
  let journal = new RequestJournal();

  const makeRuntimeBus = () => {
    const runtimeBus = new Bus();
    // 新 Vault 初始化、旧 Vault 停机期间的输出都不能进入当前桌面事件流。
    runtimeBus.on((event) => {
      if (runtime?.bus === runtimeBus) bus.emit(event.type, event.data);
    });
    return runtimeBus;
  };

  const attachRuntime = (rt: PipaRuntime) => {
    runtime = rt;
    journal = new RequestJournal(join(rt.runtimeDir, "requests.json"));
  };

  // 启动前先处理 initial vault：必须先于迁移/建骨架构取 OS 级独占锁。
  let initialVault = opts.vault?.trim();
  if (!initialVault && opts.discoverLastVault !== false) {
    const discovered = discoverVault({ globalHome });
    if (discovered?.vault && existsSync(discovered.vault)) {
      initialVault = discovered.vault;
    }
  }

  if (initialVault) {
    const rt = await bootRuntime({
      vault: initialVault,
      globalHome,
      bus: makeRuntimeBus(),
      host: opts.host,
      startScheduler: opts.startScheduler,
      mode: "daemon",
    });
    attachRuntime(rt);
  }

  const localApi: PipaFullClientApi = createLocalClientApi({ bus, getRuntime: () => runtime });

  const buildSnapshot = async (): Promise<StateSnapshot> => {
    if (runtime) return localApi.snapshot();
    const cfg = defaultConfig();
    const clock = new Clock(cfg.timezone);
    const store = new Store(join(runDir, "setup-empty.json"), bus);
    return buildStateSnapshot({
      config: cfg,
      clock,
      store,
    });
  };

  const statusInfo = (): DaemonStatusInfo => ({
    instanceId,
    setup: !runtime,
    ...(runtime ? { vault: runtime.vault, vaultId: vaultIdOf(runtime.vault) } : {}),
    pid: process.pid,
    startedAt,
    socketPath,
  });

  const writeDaemonMeta = () => {
    atomicWrite(
      daemonMetaFile,
      JSON.stringify({ ...statusInfo(), protocolVersion: PROTOCOL_VERSION }, null, 2),
    );
    chmodSync(daemonMetaFile, 0o600);
  };

  const subscribers = new Set<Subscriber>();
  const offBus = bus.on((event) => {
    const frame: ServerEventFrame = {
      type: "event",
      instanceId,
      seq: event.seq,
      event: event.type,
      data: event.data,
      t: event.t,
    };
    for (const sub of subscribers) {
      if (sub.buffering) {
        sub.buffer.push(event);
      } else {
        sub.send(frame);
      }
    }
  });

  // 实体串行裁决队列与在途幂等表
  const entityQueues = new Map<string, Promise<unknown>>();

  const serializeEntity = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = entityQueues.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.then(
      () => {
        if (entityQueues.get(key) === settled) entityQueues.delete(key);
      },
      () => {
        if (entityQueues.get(key) === settled) entityQueues.delete(key);
      },
    );
    entityQueues.set(key, settled);
    return next;
  };

  const requireRuntime = (): PipaRuntime => {
    if (!runtime) throw new DaemonRpcError("SETUP_REQUIRED", "尚未选择 Vault 目录");
    return runtime;
  };

  const executeMethod = async (method: ProtocolMethod, params: unknown): Promise<unknown> => {
    switch (method) {
      case "system.status":
        return statusInfo();
      case "state.snapshot":
        return buildSnapshot();
      case "requests.get": {
        const p = asObj(params);
        const requestId = asStr(p.requestId, "requestId");
        return journal.get(requestId) ?? null;
      }
      case "vault.select": {
        const p = asObj(params);
        const target = expandHome(asStr(p.vault, "vault"));
        if (!existsSync(target)) throw new DaemonRpcError("NOT_FOUND", `目录不存在：${target}`);
        const canonical = canonicalVaultPath(target);
        if (runtime && runtime.vault === canonical) {
          return statusInfo();
        }
        // 先抢占新 vault 的 OS 锁，避免切换失败时把原有运行态也停掉。
        const newLock: VaultLock = acquireVaultLock(canonical, { globalHome, mode: "daemon", socketPath, instanceId });
        const prev = runtime;
        try {
          const nextRt = await bootRuntime({
            vault: canonical,
            globalHome,
            bus: makeRuntimeBus(),
            host: opts.host,
            startScheduler: opts.startScheduler,
            lock: newLock,
            mode: "daemon",
          });
          attachRuntime(nextRt);
          writeDaemonMeta();
          bus.emit("state", { vaultChanged: true, vault: nextRt.vault, vaultId: vaultIdOf(nextRt.vault) });
          if (prev) {
            await prev.stop();
            prev.lock.release();
          }
          return statusInfo();
        } catch (error) {
          newLock.release();
          throw error;
        }
      }
      case "daemon.shutdown": {
        setTimeout(() => {
          void stop().finally(() => opts.onShutdown?.());
        }, 20);
        return { ok: true };
      }
      case "tasks.archivePreview":
      case "tasks.archive": {
        const rt = requireRuntime();
        const days = 30;
        const revision = (ids: string[]) => createHash("sha256").update(JSON.stringify(ids)).digest("hex");
        if (method === "tasks.archivePreview") {
          const ids = rt.kernel.previewTaskArchive(days);
          return { ids, revision: revision(ids) };
        }
        const expected = asStr(asObj(params).revision, "revision");
        const archived = rt.kernel.archiveTasks(days, "human", ids => {
          if (expected !== revision(ids)) throw new DaemonRpcError("REVIEW_CONFLICT", "可归档任务已变更，请重新预览");
        });
        return { archived, count: archived.length };
      }
      case "notify.get":
        return notifySettings.get(requireRuntime());
      case "notify.save":
        return notifySettings.save(requireRuntime(), asObj(params));
      case "notify.test":
        await notifySettings.test(requireRuntime(), asObj(params).revision);
        return { ok: true };
      case "management.get":
        return readManagement(requireRuntime());
      case "management.change": {
        const p = asObj(params);
        if (typeof p.kind !== "string") throw new DaemonRpcError("INVALID_PARAMS", "缺少配置操作类型");
        changeManagement(requireRuntime(), p as unknown as ManagementChange);
        return { ok: true };
      }
      case "review.get": {
        const rt = requireRuntime();
        return readReview(rt.vault, rt.clock);
      }
      case "review.save": {
        const rt = requireRuntime();
        const input = metaInput(params);
        const path = saveReviewedMeta(rt.vault, input);
        rt.audit.noteSelfWrite(path);
        rt.audit.add("human", "meta.save", { target: input.target, chars: input.content.length });
        bus.emit("state", undefined);
        return { ok: true };
      }
      case "review.resolve": {
        const rt = requireRuntime();
        const p = asObj(params);
        const base = { name: asStr(p.name, "name"), revision: asStr(p.revision, "revision") };
        let input: ProposalResolveInput;
        if (p.action === "apply") input = { ...base, action: "apply", document: metaInput(p.document) };
        else if (p.action === "dismiss") input = { ...base, action: "dismiss" };
        else throw new DaemonRpcError("INVALID_PARAMS", "请明确应用或归档提案");
        const result = resolveReviewedProposal(rt.vault, input);
        if (result.targetPath) rt.audit.noteSelfWrite(result.targetPath);
        rt.audit.add("human", input.action === "apply" ? "proposal.apply" : "proposal.dismiss", { name: input.name, ...(input.action === "apply" ? { target: input.document.target } : {}) });
        bus.emit("state", undefined);
        return { ok: true };
      }
      case "audit.tail": {
        const rt = requireRuntime();
        const p = params === undefined ? {} : asObj(params);
        const limit = p.limit ?? 100;
        if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 500) throw new DaemonRpcError("INVALID_PARAMS", "审计条数必须是 1–500 的整数");
        return rt.audit.tail(limit);
      }
      case "router.info":
        requireRuntime();
        return localApi.router.info();
      case "router.message": {
        requireRuntime();
        const p = asObj(params);
        const text = asStr(p.text, "text");
        const mode = p.mode === "steer" ? "steer" : "auto";
        await localApi.router.message(text, mode);
        return { ok: true };
      }
      case "router.abort":
        requireRuntime();
        await localApi.router.abort();
        return { ok: true };
      case "router.rotate":
        requireRuntime();
        await localApi.router.rotate();
        return { ok: true };
      case "router.models":
        requireRuntime();
        return localApi.router.models();
      case "router.setModel": {
        requireRuntime();
        const p = asObj(params);
        await localApi.router.setModel(asStr(p.ref, "ref"));
        return { ok: true };
      }
      case "decisions.list":
        requireRuntime();
        return localApi.decisions.listPending();
      case "decisions.get": {
        requireRuntime();
        const p = asObj(params);
        return localApi.decisions.get(asStr(p.id, "id"));
      }
      case "decisions.answer": {
        const rt = requireRuntime();
        const p = asObj(params);
        const id = asStr(p.id, "id");
        try {
          return await localApi.decisions.answer(id, p.answer);
        } catch (error) {
          const current = rt.store.get().decisions.find((d) => d.id === id);
          if (current && current.status !== "pending") {
            throw new DaemonRpcError("DECISION_ALREADY_RESOLVED", (error as Error).message, { decision: current });
          }
          throw error;
        }
      }
      case "tasks.get": {
        requireRuntime();
        const p = asObj(params);
        return localApi.tasks.get(asStr(p.id, "id"));
      }
      case "tasks.transcript": {
        requireRuntime();
        const p = asObj(params);
        return localApi.tasks.transcript(asStr(p.id, "id"));
      }
      case "tasks.artifactPreview": {
        requireRuntime();
        const p = asObj(params);
        return localApi.tasks.artifact(asStr(p.id, "id"), asStr(p.path, "path"));
      }
      case "tasks.artifactExport": {
        requireRuntime();
        const p = asObj(params);
        return localApi.tasks.artifactExport(asStr(p.id, "id"), asStr(p.path, "path"));
      }
      case "tasks.create": {
        requireRuntime();
        const p = asObj(params);
        return localApi.tasks.create({
          title: asStr(p.title, "title"),
          ...(typeof p.instructions === "string" ? { instructions: p.instructions } : {}),
          ...(typeof p.priority === "string" ? { priority: p.priority } : {}),
          ...(typeof p.role === "string" && p.role.trim() ? { role: p.role.trim() } : {}),
          ...(typeof p.parent === "string" && p.parent.trim() ? { parent: p.parent.trim() } : {}),
          ...(typeof p.body === "string" ? { body: p.body } : {}),
          ...(p.dispatch === true ? { dispatch: true } : {}),
          ...(p.allowWorkerDone === true ? { allowWorkerDone: true } : {}),
        });
      }
      case "tasks.setStatus": {
        requireRuntime();
        const p = asObj(params);
        await localApi.tasks.setStatus(asStr(p.id, "id"), asStr(p.status, "status"));
        return { ok: true };
      }
      case "tasks.setOptions": {
        requireRuntime();
        const p = asObj(params);
        if (typeof p.allowWorkerDone !== "boolean") throw new DaemonRpcError("INVALID_PARAMS", "allowWorkerDone 必须是布尔值");
        await localApi.tasks.setOptions(asStr(p.id, "id"), p.allowWorkerDone);
        return { ok: true };
      }
      case "tasks.dispatch": {
        requireRuntime();
        const p = asObj(params);
        return localApi.tasks.dispatch(asStr(p.id, "id"), {
          ...(typeof p.instructions === "string" ? { instructions: p.instructions } : {}),
          ...(typeof p.role === "string" ? { role: p.role } : {}),
          ...(p.fresh === true ? { fresh: true } : {}),
        });
      }
      case "tasks.abort": {
        requireRuntime();
        const p = asObj(params);
        await localApi.tasks.abort(asStr(p.id, "id"));
        return { ok: true };
      }
      case "tasks.message": {
        requireRuntime();
        const p = asObj(params);
        await localApi.tasks.message(asStr(p.id, "id"), asStr(p.text, "text"));
        return { ok: true };
      }
      case "schedules.list":
        requireRuntime();
        return localApi.schedules.list();
      case "schedules.preview": {
        requireRuntime();
        const p = asObj(params);
        return localApi.schedules.preview(p as unknown as Parameters<typeof localApi.schedules.preview>[0]);
      }
      case "schedules.upsert": {
        requireRuntime();
        const p = asObj(params);
        return localApi.schedules.upsert(p as unknown as Parameters<typeof localApi.schedules.upsert>[0]);
      }
      case "schedules.remove": {
        requireRuntime();
        const p = asObj(params);
        return localApi.schedules.remove(asStr(p.id, "id"));
      }
      case "schedules.toggle": {
        requireRuntime();
        const p = asObj(params);
        await localApi.schedules.toggle(asStr(p.id, "id"), p.disabled === true);
        return { ok: true };
      }
      case "schedules.runNow": {
        requireRuntime();
        const p = asObj(params);
        await localApi.schedules.runNow(asStr(p.id, "id"));
        return { ok: true };
      }
    }
  };

  const handleReq = async (frame: ClientReqFrame): Promise<RequestOutcome> => {
    const isWrite = WRITE_METHODS.has(frame.method);
    const reqId = isWrite ? frame.requestId : undefined;
    // 已排队或在途的写入不应切换到账本的新 Vault。
    const requestJournal = journal;
    const wrongVault = (): RequestOutcome => ({ ok: false, error: {
      code: "VAULT_CHANGED", message: "当前 Vault 已切换，请回到原 Vault 检查操作结果。",
    } });
    const scopedMethod = frame.method.startsWith("review.") || frame.method.startsWith("management.") || frame.method.startsWith("notify.") || frame.method === "audit.tail" || frame.method === "tasks.archive" || frame.method === "tasks.archivePreview";
    if (scopedMethod && (!frame.vaultId || (isWrite && !reqId))) return { ok: false, error: { code: "INVALID_PARAMS", message: "操作必须绑定 Vault，写入必须携带请求编号" } };
    if (frame.vaultId && frame.vaultId !== statusInfo().vaultId) return wrongVault();
    if (reqId) {
      const existing = requestJournal.get(reqId);
      const running = requestJournal.inFlight.get(reqId);
      const previous = existing ?? running;
      if (previous && previous.method !== frame.method) {
        return { ok: false, error: { code: "REQUEST_ID_CONFLICT", message: "请求编号已用于其他操作" } };
      }
      if (existing) {
        return existing.ok ? { ok: true, result: existing.result } : { ok: false, error: existing.error! };
      }
      if (running) return running.outcome;
    }

    const run = async (): Promise<RequestOutcome> => {
      if (frame.vaultId && (requestJournal !== journal || frame.vaultId !== statusInfo().vaultId)) return wrongVault();
      let outcome: RequestOutcome;
      try {
        outcome = { ok: true, result: await executeMethod(frame.method, frame.params) };
      } catch (error) {
        outcome = { ok: false, error: toProtocolError(error) };
      }
      if (reqId) {
        try {
          // Vault 选择改变了运行态；其回执仍记到选中的 Vault，兼容首启。
          const receiptJournal = frame.method === "vault.select" && outcome.ok ? journal : requestJournal;
          receiptJournal.record({ requestId: reqId, method: frame.method, ...outcome, recordedAt: serviceClock.stamp() });
        } catch {
          // 副作用可能已完成；不能把落盘失败伪装成操作失败并鼓励重试。
          console.error("[daemon] 无法保存请求回执");
        }
      }
      return outcome;
    };

    const task = isWrite ? serializeEntity(entityKeyFor(frame.method, frame.params), run) : run();
    if (!reqId) return task;
    requestJournal.inFlight.set(reqId, { method: frame.method, outcome: task });
    try {
      return await task;
    } finally {
      requestJournal.inFlight.delete(reqId);
    }
  };

  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    const fd = (socket as unknown as { _handle?: { fd?: number } })._handle?.fd;
    // macOS 必须校验对端 UID；Linux 依赖绑定前校验的私有目录与 socket 权限。
    if (process.platform === "darwin" && !verifyPeerUid(fd)) {
      socket.destroy();
      return;
    }

    sockets.add(socket);
    let greeted = false;
    let buf = "";
    let subscriber: Subscriber | undefined;

    const send = (frame: ServerFrame) => {
      if (socket.destroyed || !socket.writable) return;
      try {
        socket.write(encodeFrame(frame));
      } catch {
        // 忽略对端已关闭时的写入错误。
      }
    };

    const onLine = async (line: string) => {
      // 让出当前 data 事件回调栈，避免同步抛错在 EventEmitter 栈上触发未捕获异常检测，并保证同 chunk 多行按序进入微任务队列。
      await Promise.resolve();
      let frame;
      try {
        frame = parseClientFrame(line);
      } catch (error) {
        const parseErr = error instanceof FrameParseError ? error : undefined;
        send({
          type: "res",
          id: parseErr?.frameId ?? "0",
          ok: false,
          error: { code: parseErr?.code ?? "BAD_FRAME", message: (error as Error).message },
          watermark: bus.currentSeq(),
        });
        return;
      }

      if (frame.type === "ping") {
        send({ type: "pong", id: frame.id, now: serviceClock.stamp() });
        return;
      }

      if (frame.type === "hello") {
        if (frame.protocolVersion !== PROTOCOL_VERSION) {
          send({
            type: "res",
            id: frame.id,
            ok: false,
            error: {
              code: "UNSUPPORTED_VERSION",
              message: formatProtocolMismatchMessage({
                serverProtocolVersion: PROTOCOL_VERSION,
                clientProtocolVersion: frame.protocolVersion,
                serverVersion,
                daemonPid: process.pid,
              }),
              details: {
                serverProtocolVersion: PROTOCOL_VERSION,
                clientProtocolVersion: frame.protocolVersion,
                serverVersion,
                pid: process.pid,
              },
            },
            watermark: bus.currentSeq(),
          });
          socket.end();
          return;
        }
        greeted = true;
        send({
          type: "hello_ok",
          id: frame.id,
          protocolVersion: PROTOCOL_VERSION,
          instanceId,
          ...(runtime ? { vault: runtime.vault, vaultId: vaultIdOf(runtime.vault) } : {}),
          setup: !runtime,
          serverVersion,
          watermark: bus.currentSeq(),
        });
        return;
      }

      if (!greeted) {
        send({
          type: "res",
          id: frame.id,
          ok: false,
          error: { code: "NOT_HELLO", message: "请先发送 hello 完成协议握手" },
          watermark: bus.currentSeq(),
        });
        return;
      }

      if (frame.type === "subscribe") {
        if (subscriber) subscribers.delete(subscriber);
        const watermark = bus.currentSeq();
        const sub: Subscriber = { send, buffering: true, buffer: [] };
        subscriber = sub;
        subscribers.add(sub);
        const status = statusInfo();
        let snapshot: StateSnapshot | undefined;
        try {
          if (frame.includeSnapshot !== false) snapshot = await buildSnapshot();
        } catch (error) {
          subscribers.delete(sub);
          send({
            type: "res",
            id: frame.id,
            ok: false,
            error: toProtocolError(error),
            watermark: bus.currentSeq(),
          });
          return;
        }
        if (socket.destroyed) {
          subscribers.delete(sub);
          return;
        }
        send({
          type: "subscribed",
          id: frame.id,
          instanceId,
          watermark,
          ...(snapshot ? { snapshot, status } : {}),
        });
        for (const ev of sub.buffer) {
          if (ev.seq > watermark) {
            send({ type: "event", instanceId, seq: ev.seq, event: ev.type, data: ev.data, t: ev.t });
          }
        }
        sub.buffer = [];
        sub.buffering = false;
        return;
      }

      const outcome = await handleReq(frame);
      if (outcome.ok) {
        send({ type: "res", id: frame.id, ok: true, result: outcome.result, watermark: bus.currentSeq() });
      } else {
        send({ type: "res", id: frame.id, ok: false, error: outcome.error, watermark: bus.currentSeq() });
      }
    };

    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buf += chunk;
      if (Buffer.byteLength(buf) > MAX_LINE_BYTES) {
        send({
          type: "res",
          id: "0",
          ok: false,
          error: { code: "BAD_FRAME", message: "协议帧超出 32 MiB 上限" },
          watermark: bus.currentSeq(),
        });
        socket.destroy();
        return;
      }
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (line.trim()) void onLine(line);
      }
    });

    const cleanup = () => {
      sockets.delete(socket);
      if (subscriber) {
        subscribers.delete(subscriber);
        subscriber = undefined;
      }
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    chmodSync(socketPath, 0o600);
    writeDaemonMeta();
  } catch (error) {
    offBus();
    if (runtime) {
      await runtime.stop().catch(() => {});
      runtime.lock.release();
      runtime = undefined;
    }
    throw error;
  }

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    offBus();
    for (const s of sockets) {
      try {
        s.destroy();
      } catch {
        // 忽略关闭错误
      }
    }
    sockets.clear();
    subscribers.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      if (existsSync(socketPath) && lstatSync(socketPath).isSocket()) unlinkSync(socketPath);
    } catch {
      // 忽略清理失败
    }
    try {
      if (existsSync(daemonMetaFile)) {
        const raw = JSON.parse(readFileSync(daemonMetaFile, "utf8")) as { instanceId?: string };
        if (raw.instanceId === instanceId) unlinkSync(daemonMetaFile);
      }
    } catch {
      // 忽略清理失败
    }
    if (runtime) {
      const rt = runtime;
      runtime = undefined;
      try {
        await rt.stop();
      } finally {
        rt.lock.release();
        release();
      }
    } else {
      release();
    }
  };

  return {
    instanceId,
    socketPath,
    runDir,
    startedAt,
    status: statusInfo,
    runtime: () => runtime,
    stop,
  };
}
