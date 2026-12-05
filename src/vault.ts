import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Clock } from "./clock.ts";
import { scopedPath } from "./paths.ts";

/** 任务状态。含义写在 vault 的 runbook 里；代码只校验取值。 */
export const STATUSES = ["candidate", "ready", "running", "review", "waiting", "done", "blocked", "failed", "dropped"] as const;
export type Status = (typeof STATUSES)[number];

export const TASKS_DIR = "50-Tasks";
export const ARCHIVE_DIR = "60-Archive";
export const META_DIR = "90-Meta";
export const JOURNAL_DIR = "40-Journal";

export interface Parsed {
  meta: Record<string, unknown>;
  /** frontmatter 的各行，不含首尾的 `---`；文件没有 frontmatter 时为 null。 */
  fm: string[] | null;
  body: string;
}

export interface Note extends Parsed {
  path: string;
  name: string;
}

function normalize(value: unknown): unknown {
  if (value instanceof Date) {
    // 有的 YAML 解析器会把日期读成 Date；vault 里一律当字符串用。
    return value.toISOString().slice(0, 10);
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = normalize(v);
    return out;
  }
  return value;
}

export function parseNote(raw: string): Parsed {
  if (!raw.startsWith("---")) return { meta: {}, fm: null, body: raw };
  const lines = raw.split("\n");
  if (lines[0].trim() !== "---") return { meta: {}, fm: null, body: raw };
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
  if (end < 0) return { meta: {}, fm: null, body: raw };
  let meta: unknown = {};
  try {
    meta = Bun.YAML.parse(lines.slice(1, end).join("\n")) ?? {};
  } catch {
    meta = {};
  }
  return { meta: (normalize(meta) ?? {}) as Record<string, unknown>, fm: lines.slice(1, end), body: lines.slice(end + 1).join("\n") };
}

/** 标量转成 YAML：该引号的地方老实引号。 */
function scalar(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  const s = String(value);
  if (s === "" || /[\n:"#\[\]{}&*!|>'%@`,]/.test(s) || /^\s|\s$/.test(s) || /^(true|false|null|~|-?\d)/i.test(s) || s.endsWith(":") || s.includes(": ")) {
    return JSON.stringify(s);
  }
  return s;
}

/**
 * frontmatter 用块状 YAML：每个键独占一行（Obsidian 的要求；Bun.YAML.stringify
 * 输出的是单行流式格式，会毁掉逐行更新，所以自己写）。
 * 值只支持标量、标量数组和一层嵌套对象——够任务笔记用。
 */
export function frontmatterLines(meta: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(meta)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      if (value.length === 0) out.push(`${key}: []`);
      else {
        out.push(`${key}:`);
        for (const item of value) out.push(`  - ${scalar(item)}`);
      }
    } else if (value !== null && typeof value === "object") {
      out.push(`${key}:`);
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) out.push(`  ${k}: ${scalar(v)}`);
    } else {
      out.push(`${key}: ${scalar(value)}`);
    }
  }
  return out;
}

export function readNote(path: string): Note | undefined {
  if (!existsSync(path)) return undefined;
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1) return undefined;
  const raw = readFileSync(path, "utf8");
  return { ...parseNote(raw), path, name: basename(path) };
}

export function listNotes(dir: string, filter: RegExp = /\.md$/): Note[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => filter.test(name))
    .sort()
    .map((name) => readNote(join(dir, name)))
    .filter((n): n is Note => n !== undefined);
}

export function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function yamlBlock(key: string, value: unknown): string[] {
  return frontmatterLines({ [key]: value });
}

/** 只改 frontmatter 里的目标属性行，正文原样保留。值为 null 表示删掉这个属性。 */
export function writeMeta(path: string, patch: Record<string, unknown>): Parsed {
  const current = existsSync(path) ? parseNote(readFileSync(path, "utf8")) : { meta: {}, fm: null, body: "" };
  const lines = current.fm ? [...current.fm] : [];
  for (const [key, value] of Object.entries(patch)) {
    const head = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:(\\s|$)`);
    const at = lines.findIndex((line) => head.test(line));
    let end = at + 1;
    while (end < lines.length && /^[ \t]/.test(lines[end])) end++;
    if (value === null) {
      // null = 删掉这个属性（连同它的子行）；没有这个键就是空操作。
      if (at >= 0) lines.splice(at, end - at);
      continue;
    }
    const block = yamlBlock(key, value);
    if (at < 0) {
      lines.push(...block);
      continue;
    }
    lines.splice(at, end - at, ...block);
  }
  const next = `---\n${lines.join("\n")}\n---\n${current.body}`;
  atomicWrite(path, next);
  return parseNote(next);
}

export function createNote(path: string, meta: Record<string, unknown>, body: string): Parsed {
  const raw = `---\n${frontmatterLines(meta).join("\n")}\n---\n\n${body.trimEnd()}\n`;
  atomicWrite(path, raw);
  return parseNote(raw);
}

/** T-YYYYMMDD-NN：同一天内顺延。 */
export function nextId(vault: string, clock: Clock, prefix: string): string {
  const day = clock.compact();
  const re = new RegExp(`^${prefix}-${day}-(\\d+)\\.md$`);
  let max = 0;
  for (const note of listNotes(join(vault, TASKS_DIR))) {
    const m = note.name.match(re);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${prefix}-${day}-${String(max + 1).padStart(2, "0")}`;
}

/** 任务 ID：T-YYYYMMDD-NN。文件名、笔记里的 id、URL 参数都以它为准。 */
export const TASK_ID_RE = /^[A-Z]-\d{8}-\d+$/;

export function taskPath(vault: string, id: string): string {
  if (!TASK_ID_RE.test(id)) throw new Error(`任务 ID 不合法：${id}`);
  return join(vault, TASKS_DIR, `${id}.md`);
}

export function findNote(vault: string, id: string): Note | undefined {
  return readNote(scopedPath(vault, taskPath(vault, id)));
}

/** 从当前笔记计算候选，不创建归档目录或改动笔记。 */
export function planTaskArchive(
  vault: string,
  clock: Clock,
  olderThanDays = 30,
  skipIds: ReadonlySet<string> = new Set(),
  now = Date.now(),
) {
  const days = Math.max(0, Number.isFinite(olderThanDays) ? olderThanDays : 30);
  const cutoffWall = Date.parse(`${clock.stamp(new Date(now - days * 86_400_000))}Z`);
  const root = scopedPath(vault, vault);
  const archiveRoot = scopedPath(vault, join(vault, ARCHIVE_DIR));
  const candidates: { id: string; src: string; dest: string }[] = [];
  for (const note of listNotes(scopedPath(root, join(root, TASKS_DIR)))) {
    const id = note.name.replace(/\.md$/, "");
    if (!TASK_ID_RE.test(id) || skipIds.has(id)) continue;
    const status = String(note.meta.status ?? "");
    if (status !== "done" && status !== "dropped") continue;
    if (days > 0) {
      const stamp = String(note.meta.updated ?? note.meta.created ?? "");
      const stampWall = stamp ? Date.parse(`${stamp}Z`) : NaN;
      if (!Number.isFinite(stampWall) || stampWall > cutoffWall) continue;
    }
    const dest = join(archiveRoot, note.name);
    if (lstatSync(dest, { throwIfNoEntry: false })) continue;
    candidates.push({ id, src: scopedPath(root, note.path), dest });
  }
  return candidates;
}

export function archiveFinishedTasks(
  vault: string,
  clock: Clock,
  olderThanDays = 30,
  skipIds: ReadonlySet<string> = new Set(),
  now = Date.now(),
): string[] {
  return moveTaskArchive(planTaskArchive(vault, clock, olderThanDays, skipIds, now));
}

/** 只移动调用方刚校验过的计划；不重新扫描纳入未经确认的任务。 */
export function moveTaskArchive(plan: ReturnType<typeof planTaskArchive>): string[] {
  const archived: string[] = [];
  for (const { id, src, dest } of plan) {
    mkdirSync(dirname(dest), { recursive: true });
    if (lstatSync(dest, { throwIfNoEntry: false })) continue;
    renameSync(src, dest);
    archived.push(id);
  }
  return archived;
}

/** Worker 的工作目录，也就是产物目录。 */
export function artifactDir(vault: string, id: string): string {
  return join(vault, TASKS_DIR, "artifacts", id);
}

export function readFileIfExists(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/** 在笔记的指定小节末尾追加一段；小节不存在就建在文末。frontmatter 原样保留。 */
export function appendUnderHeading(path: string, heading: string, text: string): void {
  const current = existsSync(path) ? parseNote(readFileSync(path, "utf8")) : { meta: {}, fm: null, body: "" };
  const lines = current.body.split("\n");
  const at = lines.findIndex((line) => line.trim() === heading);
  if (at < 0) {
    while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
    lines.push("", heading, "", ...text.trimEnd().split("\n"), "");
  } else {
    // 小节范围：到下一个二级标题为止。
    let end = at + 1;
    while (end < lines.length && !/^##\s/.test(lines[end])) end++;
    // 去掉小节尾部原有的空行，把新内容接在末尾，再补回分隔。
    let insert = end;
    while (insert > at + 1 && lines[insert - 1].trim() === "") insert--;
    const nextIsHeading = insert < lines.length && /^##\s/.test(lines[insert]);
    const lead = insert > at + 1 ? [""] : [];
    lines.splice(insert, 0, ...lead, ...text.trimEnd().split("\n"), ...(nextIsHeading ? [""] : []));
  }
  const body = lines.join("\n");
  atomicWrite(path, current.fm ? `---\n${current.fm.join("\n")}\n---\n${body}` : body);
}

/** 监听目录变化，折叠成一次回调（Obsidian 保存会触发多次事件）。 */
export function watchDir(dir: string, onChange: (name: string) => void, delayMs = 400): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Set<string>();
  try {
    const watcher = watch(dir, (_event, name) => {
      pending.add(String(name));
      clearTimeout(timer);
      timer = setTimeout(() => {
        const names = [...pending];
        pending.clear();
        for (const n of names) onChange(n);
      }, delayMs);
    });
    return () => {
      clearTimeout(timer);
      watcher.close();
    };
  } catch {
    return () => {};
  }
}
