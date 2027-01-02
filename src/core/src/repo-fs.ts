import {
  closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, type Stats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import type { WorkspaceAccess } from "@pipa/protocol";
import { canonicalRepoPath, isGitMetadata } from "./worktree.ts";
import { commitRepoFile, RepoError } from "./repo-write.ts";

export { RepoError };

export interface RepoAccess {
  effectiveWorkspaceAccess: WorkspaceAccess;
  repoRoot?: string | null;
  worktreePath?: string | null;
  controlDataDir?: string;
}

export interface RepoSearchOptions {
  query: string;
  regex?: boolean;
  path?: string;
  glob?: string;
  limit?: number;
}

const MAX_FILE = 1024 * 1024;
const MAX_ENTRIES = 20_000;
const MAX_SEARCH_BYTES = 64 * MAX_FILE;
const noise = new Set(["node_modules", ".DS_Store", ".cache", ".next", ".turbo", "coverage", "__pycache__"]);

function validatePath(path: string, directory = false): string[] {
  if (typeof path !== "string" || path.length > 4096 || isAbsolute(path) || win32.isAbsolute(path) ||
      /[\\\x00-\x1f]|^[a-z]:/i.test(path))
    throw new RepoError("请使用仓库内的相对路径，禁止绝对路径、反斜杠和控制字符");
  const parts = path.split("/").filter(p => p && p !== ".");
  if (parts.includes("..")) throw new RepoError("路径不允许包含 ..");
  if (parts.some(isGitMetadata)) throw new RepoError("禁止访问 .git 元数据");
  if (parts.length > 128 || (!directory && (!parts.length || path.endsWith("/"))))
    throw new RepoError("请指定有效的仓库相对文件路径");
  return parts;
}

function overlaps(a: string, b: string) {
  const inside = (base: string, child: string) => {
    const rel = relative(base, child);
    return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
  };
  return inside(a, b) || inside(b, a);
}

function canonical(path: string): string {
  if (!isAbsolute(path)) throw new RepoError("宿主授权根目录必须是绝对路径");
  return canonicalRepoPath(path);
}

function rootFor(access: RepoAccess, write = false) {
  const level = access.effectiveWorkspaceAccess;
  if (level !== "read_only" && level !== "worktree_write") throw new RepoError("角色没有项目代码访问权限");
  if (write && level !== "worktree_write") throw new RepoError("项目代码只读，禁止写入");
  if (write && !access.worktreePath) throw new RepoError("缺少隔离工作树，禁止直接写入主仓库");
  const worktree = level === "worktree_write" && access.worktreePath;
  const path = worktree || access.repoRoot;
  if (!path) throw new RepoError("没有可读的仓库根目录");
  const root = canonical(path);
  // 宿主注入的是已解析的真实根。运行期间祖先被替换为软链时不能重新授权新目标。
  if (root !== resolve(path) || !lstatSync(root).isDirectory() || root === dirname(root))
    throw new RepoError("授权根目录无效或为符号链接");
  if (root.split(sep).some(isGitMetadata)) throw new RepoError("授权根不能位于 .git 元数据内");
  if (access.controlDataDir && overlaps(root, canonical(access.controlDataDir)))
    throw new RepoError("仓库或工作树不能与控制面数据目录重叠");
  if (worktree && access.repoRoot && overlaps(root, canonical(access.repoRoot)))
    throw new RepoError("隔离工作树与主仓库路径重叠");
  if (write && !lstatSync(join(root, ".git"), { throwIfNoEntry: false })?.isFile())
    throw new RepoError("未找到隔离工作树标记，禁止直接写入主仓库");
  return root;
}

function numberOption(value: number, max: number, name: string, min = 1) {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new RepoError(`${name} 必须是 ${min} 至 ${max} 的整数`);
}

interface Entry { name: string; path: string; stat: Stats }

function entry(root: string, name: string): Entry {
  let path = root;
  for (const part of validatePath(name, true)) {
    path = join(path, part);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) throw new RepoError("仓库内路径不存在");
    if (stat.isSymbolicLink()) throw new RepoError("禁止访问符号链接");
  }
  const stat = lstatSync(path);
  if (realpathSync.native(path) !== path || stat.isSymbolicLink()) throw new RepoError("路径已变化或包含符号链接");
  return { name: relative(root, path), path, stat };
}

function* walk(root: string, path: string, maxDepth: number): Generator<Entry> {
  const first = entry(root, path);
  if (!first.stat.isDirectory()) {
    yield first;
    return;
  }
  const pending = [{ dir: first, depth: 1 }];
  let seen = 0;
  for (const { dir, depth } of pending) {
    const files = readdirSync(dir.path, { withFileTypes: true });
    const now = entry(root, dir.name).stat;
    if (now.ino !== dir.stat.ino || now.dev !== dir.stat.dev) throw new RepoError("遍历时目录已变化");
    for (const file of files.sort((a, b) => a.name.localeCompare(b.name))) {
      if (++seen > MAX_ENTRIES) throw new RepoError("扫描的文件过多，请缩小检索子路径");
      if (noise.has(file.name) || isGitMetadata(file.name) || /[\\\x00-\x1f]/.test(file.name) || file.isSymbolicLink()) continue;
      const item = entry(root, join(dir.name, file.name));
      if (item.stat.isDirectory()) {
        if (depth < maxDepth) pending.push({ dir: item, depth: depth + 1 });
      } else if (!item.stat.isFile() || item.stat.nlink !== 1) continue;
      yield item;
    }
  }
}

function textFile(root: string, item: Entry, skipBinary = false): string | null {
  const { stat, path, name } = item;
  if (!stat.isFile() || stat.nlink !== 1) throw new RepoError("只能读取普通文件，禁止硬链接");
  if (stat.size > MAX_FILE) {
    if (skipBinary) return null;
    throw new RepoError("文件超过 1 MiB，请选用较小的文本文件");
  }
  // 打开后核对身份，避免在路径校验后被调换成链接、设备或另一个文件。
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    const checked = entry(root, name).stat;
    if ([opened, checked].some(s => s.dev !== stat.dev || s.ino !== stat.ino || s.size !== stat.size || s.nlink !== 1))
      throw new RepoError("读取期间文件已变化");
    const bytes = Buffer.alloc(stat.size);
    for (let pos = 0; pos < bytes.length;) {
      const size = readSync(fd, bytes, pos, bytes.length - pos, pos);
      if (!size) throw new RepoError("读取期间文件已变化");
      pos += size;
    }
    if (!bytes.includes(0)) {
      try {
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        // 非 UTF-8 与含空字节的文件均按二进制处理，目录检索需跳过。
      }
    }
    if (skipBinary) return null;
    throw new RepoError("不支持二进制或非 UTF-8 文件");
  } finally {
    closeSync(fd);
  }
}

function lines(text: string) {
  if (!text) return [];
  const parts = text.split(/\r?\n/);
  if (parts.at(-1) === "") parts.pop();
  return parts;
}

export function repoList(access: RepoAccess, { path = ".", maxDepth = 1, limit = 200 } = {}) {
  const root = rootFor(access);
  numberOption(maxDepth, 32, "max_depth");
  numberOption(limit, 2000, "limit");
  if (!entry(root, path).stat.isDirectory()) throw new RepoError("请指定目录");
  const out: string[] = [];
  for (const item of walk(root, path, maxDepth)) {
    out.push(item.name + (item.stat.isDirectory() ? "/" : ""));
    if (out.length === limit) break;
  }
  return out.join("\n") || "目录为空";
}

// offset 与 bb_read 一致，从 0 开始跳过行；展示与检索结果使用编辑器的 1 基行号。
export function repoRead(access: RepoAccess, { path, offset = 0, limit = 500 }: {
  path: string; offset?: number; limit?: number;
}) {
  const root = rootFor(access);
  validatePath(path);
  numberOption(offset, MAX_FILE, "offset", 0);
  numberOption(limit, 10_000, "limit");
  const all = lines(textFile(root, entry(root, path))!);
  const slice = all.slice(offset, offset + limit);
  return [`${path} · 共 ${all.length} 行`, ...slice.map((line, i) => `${offset + i + 1}\t${line}`)].join("\n");
}

// 仅在独立 Worker 中运行扫描，外层负责终止耗时过长的正则匹配。
export function scanRepo(access: RepoAccess, { path = ".", query, regex, glob, limit = 100 }: RepoSearchOptions) {
  const root = rootFor(access);
  numberOption(limit, 500, "limit");
  if (!query || query.length > 1024) throw new RepoError("检索词长度须为 1 至 1024 个字符");
  if (glob && glob.length > 256) throw new RepoError("文件名 glob 过长");
  let pattern: RegExp | undefined;
  let files: Bun.Glob | undefined;
  try {
    if (regex) pattern = new RegExp(query, "u");
    if (glob) files = new Bun.Glob(glob);
  } catch {
    throw new RepoError("正则表达式或文件名 glob 无效");
  }
  const hits: string[] = [];
  let bytes = 0;
  for (const item of walk(root, path, 128)) {
    if (!item.stat.isFile() || item.stat.size > MAX_FILE) continue;
    if (files && !files.match(item.name) && !files.match(basename(item.name))) continue;
    bytes += item.stat.size;
    if (bytes > MAX_SEARCH_BYTES) throw new RepoError("扫描文本超过 64 MiB，请缩小检索子路径或加 glob");
    const text = textFile(root, item, true);
    if (!text) continue;
    let i = 0;
    for (const line of lines(text)) {
      i++;
      const index = pattern ? line.search(pattern) : line.indexOf(query);
      if (index < 0) continue;
      const start = Math.max(index - 100, 0);
      hits.push(`${item.name}:${i}:${start ? "…" : ""}${line.slice(start, start + 500)}${line.length > start + 500 ? "…" : ""}`);
      if (hits.length >= limit) return hits.join("\n");
    }
  }
  return hits.join("\n") || "未找到匹配";
}

export async function repoSearch(access: RepoAccess, options: RepoSearchOptions, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const worker = new Worker(new URL("./repo-search-worker.ts", import.meta.url));
  const abort = new AbortController();
  const timeout = AbortSignal.timeout(10_000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    return await new Promise<string>((done, fail) => {
      stop.addEventListener("abort", () => fail(new RepoError(signal?.aborted ? "检索已中止" : "检索超时，请缩小范围或简化正则")),
        { once: true, signal: abort.signal });
      worker.onmessage = ({ data }) => data.error ? fail(new RepoError(data.error)) : done(data.text);
      worker.onerror = () => fail(new RepoError("仓库检索失败"));
      worker.postMessage({ access, options });
    });
  } finally {
    abort.abort();
    worker.terminate();
  }
}

function checkText(value: string): number {
  if (typeof value !== "string" || value.includes("\0")) throw new RepoError("仅支持 UTF-8 文本，禁止二进制写入");
  const size = Buffer.byteLength(value);
  if (size > MAX_FILE) throw new RepoError("单次写入不能超过 1 MiB");
  return size;
}

export function repoWrite(access: RepoAccess, { path, content }: { path: string; content: string }) {
  const root = rootFor(access, true);
  const parts = validatePath(path);
  const bytes = checkText(content);
  const replaced = commitRepoFile(root, parts, content);
  return `${replaced ? "覆盖" : "创建"} ${path}，${bytes} 字节，${lines(content).length} 行`;
}

function diffPreview(path: string, before: string, after: string) {
  const a = lines(before);
  const b = lines(after);
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  let j = a.length;
  let k = b.length;
  while (j > i && k > i && a[j - 1] === b[k - 1]) { j--; k--; }
  if (j === i && k === i) return "仅换行符发生变化";
  const preview = (part: string[], end: number, sign: string) =>
    part.slice(i, Math.min(end, i + 6)).map(line => sign + line.slice(0, 300));
  return [
    `--- a/${path}`, `+++ b/${path}`,
    `@@ -${j === i ? i : i + 1},${j - i} +${k === i ? i : i + 1},${k - i} @@`,
    ...preview(a, j, "-"), ...preview(b, k, "+"),
    ...(Math.max(j, k) - i > 6 ? ["… 仅展示部分变更"] : []),
  ].join("\n");
}

export function repoEdit(access: RepoAccess, { path, oldText, newText, replaceAll = false }: {
  path: string; oldText: string; newText: string; replaceAll?: boolean;
}) {
  const root = rootFor(access, true);
  const parts = validatePath(path);
  if (!oldText) throw new RepoError("old_text 不能为空");
  const oldSize = checkText(oldText);
  const newSize = checkText(newText);
  const item = entry(root, path);
  const before = textFile(root, item)!;
  const first = before.indexOf(oldText);
  if (first < 0) throw new RepoError("未找到匹配的 old_text，请核对原文");
  if (!replaceAll && before.indexOf(oldText, first + 1) >= 0)
    throw new RepoError("old_text 命中多处，请补充上下文或指定 replace_all");
  // 先计算替换后的字节数，避免短锚点配超长文本时先构造巨大字符串。
  let matches = 0;
  for (let pos = first; pos !== -1; pos = before.indexOf(oldText, pos + oldText.length)) matches++;
  if (item.stat.size + matches * (newSize - oldSize) > MAX_FILE) throw new RepoError("替换后文件超过 1 MiB");
  if (oldText === newText) return "内容未变化";
  const after = before.replaceAll(oldText, () => newText);
  const diff = diffPreview(path, before, after);
  commitRepoFile(root, parts, after, item.stat);
  return `已替换 ${matches} 处\n${diff}`;
}
