import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** 从模块路径或 file:// URL 向上查找最近的包根目录（同时兼容 src/ 与打包后的 dist/）。 */
export function findPackageRoot(fromFileOrUrl: string): string {
  const raw = fromFileOrUrl.startsWith("file://") ? fileURLToPath(fromFileOrUrl) : fromFileOrUrl;
  if (Bun.main.startsWith("/$bunfs/") && raw.startsWith("/$bunfs/")) return dirname(process.execPath);
  let start = raw;
  try {
    start = realpathSync(raw);
  } catch {
    start = resolve(raw);
  }
  let dir = dirname(start);
  while (true) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return dirname(start);
    dir = parent;
  }
}

export function containsPath(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

/** 从可信根起检查每一级，拒绝符号链接；允许尚未创建的目标。 */
export function scopedPath(root: string, target: string): string {
  if (!containsPath(root, target)) throw new Error("路径越界");
  let path = realpathSync(root);
  for (const part of relative(root, target).split(sep).filter(Boolean)) {
    path = resolve(path, part);
    try {
      if (lstatSync(path).isSymbolicLink()) throw new Error("不允许通过符号链接访问文件");
      path = realpathSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return path;
}

/** pi 会改写若干路径字面值；在工具边界拒绝歧义，不对不同的目标做校验。 */
export function toolPath(cwd: string, value: unknown): string {
  const path = value === undefined || value === "" ? "." : value;
  if (typeof path !== "string" || /^[@~]|^file:/i.test(path) || path.trim() !== path || /[\0\u00a0\u2000-\u200a\u202f\u205f\u3000]/u.test(path)) {
    throw new Error("请用明确的相对路径或绝对路径");
  }
  return resolve(cwd, path);
}
