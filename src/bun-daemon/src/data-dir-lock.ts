import { dlopen } from "bun:ffi";
import {
  closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";

interface LockOwner {
  pid: number;
  port: number;
  startedAt: number;
}

// 锁目录本身，避免两个进程在回收旧 PID 文件时先后 unlink 对方的新锁。
// 内核在进程崩溃时也会释放文件描述符，容器重启复用 PID 不会误拦。
function tryLockDirectory(fd: number) {
  const symbols = { flock: { args: ["i32", "i32"], returns: "i32" } } as const;
  function openLibc() {
    if (process.platform === "darwin") return dlopen("/usr/lib/libSystem.B.dylib", symbols);
    try {
      return dlopen("libc.so.6", symbols);
    } catch {
      // musl 系统的 libc 不带 glibc 的版本后缀。
      return dlopen("libc.so", symbols);
    }
  }
  const libc = openLibc();
  try {
    const LOCK_EX = 2, LOCK_NB = 4;
    return libc.symbols.flock(fd, LOCK_EX | LOCK_NB) === 0;
  } finally {
    libc.close();
  }
}

function readOwner(path: string): LockOwner | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 1024) return null;
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (Number.isSafeInteger(value?.pid) && value.pid > 0 && Number.isInteger(value.port)) return value;
  } catch (err) {
    // 刚获得目录锁、进程意外退出或元数据损坏都不影响内核锁的排他性。
    if (!(err instanceof SyntaxError) && (err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return null;
}

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // 无权发送信号的进程仍可能存活。
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function acquireDataDirLock(dataDir: string, port: number) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("PIPA_PORT 必须是 0 至 65535 的整数");
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, ".pipa-daemon.lock");
  const fd = openSync(dataDir, "r");
  const owner: LockOwner = { pid: process.pid, port, startedAt: Date.now() };
  let released = false;
  const publish = () => {
    const temp = path + "." + crypto.randomUUID();
    const tempFd = openSync(temp, "wx", 0o600);
    try {
      try {
        writeFileSync(tempFd, JSON.stringify(owner));
      } finally {
        closeSync(tempFd);
      }
      renameSync(temp, path);
    } catch (err) {
      unlinkSync(temp);
      throw err;
    }
  };
  try {
    if (!tryLockDirectory(fd)) {
      const current = readOwner(path);
      if (current && isAlive(current.pid)) {
        throw new Error(`数据目录已由 PiPa 守护进程占用（PID ${current.pid}，端口 ${current.port}），请停止原进程或更换 PIPA_DATA_DIR`);
      }
      throw new Error("无法独占数据目录，请检查是否有其他守护进程正在启动或文件系统不支持目录锁");
    }
    publish();
  } catch (err) {
    closeSync(fd);
    throw err;
  }

  const release = () => {
    if (released) return;
    released = true;
    process.off("exit", release);
    try {
      const current = readOwner(path);
      if (current?.pid === owner.pid && current.startedAt === owner.startedAt) unlinkSync(path);
    } finally {
      closeSync(fd);
    }
  };
  // process.exit 不等待异步 I/O，须在退出回调内同步清理，排水期间一直持锁。
  process.once("exit", release);
  return {
    release,
    setPort(actualPort: number) {
      if (released || actualPort === owner.port) return;
      owner.port = actualPort;
      publish();
    },
  };
}
