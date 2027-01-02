import { dlopen } from "bun:ffi";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, realpathSync, writeFileSync, type Stats } from "node:fs";
import { join } from "node:path";

export class RepoError extends Error {}

// Node 的递归 mkdir 与按绝对路径 rename 都会再次跟随父目录软链。沿用 daemon 的 libc
// 加载方式，所有产生副作用的调用都基于已打开的目录描述符，拒绝跟随任意一层软链。
function openLibc() {
  const symbols = {
    openat: { args: ["i32", "cstring", "i32", "i32"], returns: "i32" },
    mkdirat: { args: ["i32", "cstring", "i32"], returns: "i32" },
    renameat: { args: ["i32", "cstring", "i32", "cstring"], returns: "i32" },
    unlinkat: { args: ["i32", "cstring", "i32"], returns: "i32" },
  } as const;
  if (process.platform === "darwin") return dlopen("/usr/lib/libSystem.B.dylib", symbols);
  try {
    return dlopen("libc.so.6", symbols);
  } catch {
    // musl 系统没有 glibc 的版本后缀。
    return dlopen("libc.so", symbols);
  }
}

function sameFile(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino;
}

function verifyDirectory(path: string, fd: number) {
  if (fd < 0 || realpathSync.native(path) !== path || !sameFile(fstatSync(fd), lstatSync(path)))
    throw new RepoError("父目录已变化或含符号链接，禁止写入");
}

function verifyTarget(path: string, previous?: Stats) {
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (current?.isSymbolicLink()) throw new RepoError("禁止写入符号链接");
  if (current && (!current.isFile() || current.nlink !== 1)) throw new RepoError("只允许写入普通文件，禁止目录或硬链接");
  if (previous && (!current || !sameFile(previous, current) || previous.ctimeMs !== current.ctimeMs))
    throw new RepoError("文件已变化，请重新读取后再编辑");
  return current;
}

const cstr = (name: string) => Buffer.from(name + "\0");
const dirFlags = constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW;

/** 仅接受 repo-fs 已校验的相对路径分段。编辑模式下父目录或目标消失时必须失败。 */
export function commitRepoFile(root: string, parts: string[], content: string, previous?: Stats) {
  const libc = openLibc();
  const { openat, mkdirat, renameat, unlinkat } = libc.symbols;
  let parent = root;
  let dir = -1;
  try {
    dir = openSync(root, dirFlags);
    verifyDirectory(root, dir);
    for (const part of parts.slice(0, -1)) {
      const path = join(parent, part);
      const name = cstr(part);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat && (previous || mkdirat(dir, name, 0o755) !== 0)) throw new RepoError("无法创建父目录或文件已移动");
      if (stat?.isSymbolicLink() || (stat && !stat.isDirectory()))
        throw new RepoError("禁止通过符号链接或非目录路径写入");
      const child = openat(dir, name, dirFlags, 0);
      closeSync(dir);
      dir = child;
      parent = path;
      verifyDirectory(parent, dir);
    }
    const leaf = parts.at(-1)!;
    const target = join(parent, leaf);
    const old = verifyTarget(target, previous);
    const temp = cstr(".pipa-" + crypto.randomUUID());
    const fd = openat(dir, temp, constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY, 0o600);
    if (fd < 0) throw new RepoError("无法在工作树创建临时文件");
    let committed = false;
    try {
      try {
        fchmodSync(fd, old ? old.mode & 0o777 : 0o600);
        writeFileSync(fd, content);
      } finally {
        closeSync(fd);
      }
      verifyDirectory(parent, dir);
      if (verifyTarget(target, old) && !old) throw new RepoError("文件刚被创建，请重新读取");
      if (renameat(dir, temp, dir, cstr(leaf)) !== 0) throw new RepoError("无法原子替换工作树文件");
      committed = true;
    } finally {
      if (!committed && unlinkat(dir, temp, 0) !== 0) throw new RepoError("工作树写入失败，无法清理临时文件");
    }
    return !!old;
  } finally {
    if (dir >= 0) closeSync(dir);
    libc.close();
  }
}
