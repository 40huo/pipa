import { dlopen, FFIType } from "bun:ffi";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { expandHome, PIPA_HOME } from "./config.ts";

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

type FlockSymbol = (fd: number, op: number) => number;
type GetPeerEidSymbol = (fd: number, euidPtr: Uint32Array, egidPtr: Uint32Array) => number;

let cachedFlock: FlockSymbol | undefined;
let cachedGetPeerEid: GetPeerEidSymbol | undefined;

function libcName(): string {
  return process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
}

function getFlock(): FlockSymbol {
  if (!cachedFlock) {
    const lib = dlopen(libcName(), {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    cachedFlock = lib.symbols.flock as FlockSymbol;
  }
  return cachedFlock;
}

function getPeerEidFn(): GetPeerEidSymbol | undefined {
  if (process.platform !== "darwin") return undefined;
  if (!cachedGetPeerEid) {
    const lib = dlopen(libcName(), {
      getpeereid: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    });
    cachedGetPeerEid = lib.symbols.getpeereid as GetPeerEidSymbol;
  }
  return cachedGetPeerEid;
}

/** 校验 Unix domain socket 对端 UID 是否属于当前用户（非同用户立即拒绝）。 */
export function verifyPeerUid(fd: number): boolean {
  const fn = getPeerEidFn();
  if (!fn || !process.getuid) return true;
  const euid = new Uint32Array(1);
  const egid = new Uint32Array(1);
  const rc = fn(fd, euid, egid);
  if (rc !== 0) return false;
  return euid[0] === process.getuid();
}

/** 将可能不存在或含符号链接的 vault 路径归一到唯一真实路径。 */
export function canonicalVaultPath(vault: string): string {
  const abs = resolve(expandHome(vault));
  if (existsSync(abs)) return realpathSync(abs);
  const missing: string[] = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missing.unshift(basename(cursor));
    cursor = parent;
  }
  const base = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return missing.length ? join(base, ...missing) : base;
}

export function vaultIdOf(canonicalVault: string): string {
  return createHash("sha256").update(canonicalVault).digest("hex").slice(0, 16);
}

/**
 * 解析并校验本机用户私有运行目录（0700、非符号链接、归属当前 UID）。
 */
export function ensurePrivateRunDir(globalHome?: string): string {
  const dir = globalHome
    ? join(resolve(expandHome(globalHome)), "run")
    : process.platform === "darwin"
      ? join(homedir(), "Library", "Caches", "pipa", "run")
      : join(PIPA_HOME, "run");

  if (existsSync(dir)) {
    const lst = lstatSync(dir);
    if (lst.isSymbolicLink()) throw new Error(`运行目录不能是符号链接：${dir}`);
    if (!lst.isDirectory()) throw new Error(`运行路径不是目录：${dir}`);
  } else {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`运行目录不合法：${dir}`);
  if (process.getuid && stat.uid !== process.getuid()) {
    throw new Error(`运行目录不属于当前用户：${dir}`);
  }
  if ((stat.mode & 0o077) !== 0) {
    chmodSync(dir, 0o700);
    if ((lstatSync(dir).mode & 0o077) !== 0) {
      throw new Error(`无法收紧运行目录权限至 0700：${dir}`);
    }
  }
  return realpathSync(dir);
}

/** 为 Unix socket 生成满足 104 字节 sun_path 限制的私有路径。 */
export function resolveSocketPath(name: string, globalHome?: string, explicitSocketPath?: string): string {
  if (explicitSocketPath) return explicitSocketPath;
  const runDir = ensurePrivateRunDir(globalHome);
  const candidate = join(runDir, `${name}.sock`);
  if (Buffer.byteLength(candidate) <= 96) return candidate;
  const uid = process.getuid ? process.getuid() : 0;
  const fallbackDir = `/tmp/pipa-run-${uid}`;
  if (existsSync(fallbackDir)) {
    const lst = lstatSync(fallbackDir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) throw new Error(`回退运行目录不合法：${fallbackDir}`);
    if (process.getuid && lst.uid !== process.getuid()) throw new Error(`回退运行目录不属于当前用户：${fallbackDir}`);
  } else {
    mkdirSync(fallbackDir, { recursive: true, mode: 0o700 });
  }
  if ((lstatSync(fallbackDir).mode & 0o077) !== 0) chmodSync(fallbackDir, 0o700);
  const scope = globalHome ? `-${createHash("sha256").update(resolve(expandHome(globalHome))).digest("hex").slice(0, 8)}` : "";
  return join(fallbackDir, `${name}${scope}.sock`);
}

export class DaemonAlreadyRunningError extends Error {
  constructor() {
    super("本机后台服务已在运行或正在启动");
  }
}

/** 即使尚未选择 Vault，也只允许一个进程发布本用户的 socket 和 daemon.json。 */
export function acquireDaemonLock(runDir: string): () => void {
  const fd = openSync(join(runDir, "daemon.lock"), constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  if (getFlock()(fd, LOCK_EX | LOCK_NB) !== 0) {
    closeSync(fd);
    throw new DaemonAlreadyRunningError();
  }
  return () => closeSync(fd);
}

export class VaultLockError extends Error {
  readonly code = "VAULT_LOCKED";
  readonly vault: string;
  readonly lockFile: string;
  readonly holder?: { pid?: number; mode?: string; startedAt?: string; socketPath?: string };

  constructor(message: string, info: { vault: string; lockFile: string; holder?: VaultLockError["holder"] }) {
    super(message);
    this.name = "VaultLockError";
    this.vault = info.vault;
    this.lockFile = info.lockFile;
    this.holder = info.holder;
  }
}

export interface VaultLock {
  readonly vault: string;
  readonly vaultId: string;
  readonly lockFile: string;
  readonly released: boolean;
  release(): void;
}

export interface AcquireVaultLockOptions {
  globalHome?: string;
  mode?: string;
  socketPath?: string;
  instanceId?: string;
}

/**
 * 获取目标 Vault 的 OS 级文件排他锁（非阻塞 flock）。
 * 由操作系统保持到显式 release() 或进程退出，即使被 SIGKILL 强杀也会自动释放。
 */
export function acquireVaultLock(vault: string, opts: AcquireVaultLockOptions = {}): VaultLock {
  const canonical = canonicalVaultPath(vault);
  const vaultId = vaultIdOf(canonical);
  const runDir = ensurePrivateRunDir(opts.globalHome);
  const lockFile = join(runDir, `${vaultId}.lock`);
  const flock = getFlock();

  const fd = openSync(lockFile, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  const rc = flock(fd, LOCK_EX | LOCK_NB);
  if (rc !== 0) {
    let holder: VaultLockError["holder"];
    try {
      const raw = readFileSync(lockFile, "utf8").trim();
      if (raw) holder = JSON.parse(raw) as VaultLockError["holder"];
    } catch {
      // 仅用于补充报错诊断，读不到也不影响拒绝。
    } finally {
      try {
        closeSync(fd);
      } catch {
        // 忽略关闭失败
      }
    }
    const who = holder?.pid ? `（PID ${holder.pid}${holder.mode ? ` · ${holder.mode}` : ""}）` : "";
    throw new VaultLockError(`Vault 已被另一个 pipa 进程占用${who}：${canonical}`, { vault: canonical, lockFile, holder });
  }

  try {
    chmodSync(lockFile, 0o600);
    const meta = JSON.stringify({
      pid: process.pid,
      mode: opts.mode ?? "runtime",
      startedAt: new Date().toISOString(),
      vault: canonical,
      vaultId,
      ...(opts.instanceId ? { instanceId: opts.instanceId } : {}),
      ...(opts.socketPath ? { socketPath: opts.socketPath } : {}),
    });
    writeFileSync(lockFile, `${meta}\n`, { mode: 0o600 });
  } catch {
    // 元信息写入失败不影响已获得的 OS 级锁本身。
  }

  let released = false;
  return {
    vault: canonical,
    vaultId,
    lockFile,
    get released() {
      return released;
    },
    release() {
      if (released) return;
      released = true;
      try {
        flock(fd, LOCK_UN);
      } catch {
        // 忽略解锁失败，随后 closeSync 仍会释放内核锁。
      }
      try {
        closeSync(fd);
      } catch {
        // 忽略重复关闭。
      }
    },
  };
}
