import { join } from "node:path";
import { scopedPath } from "../paths.ts";
import { listNotes, readNote, taskPath, TASKS_DIR, type Note } from "../vault.ts";

/** 等的任务到了这两种状态，就不必再等了：做完了，或者人决定不做了。failed 可能还会重做，不算。 */
export const RESOLVED_STATUSES = new Set(["done", "dropped"]);

/** frontmatter 里的字符串数组（blocked_by 这类）。手改坏了就当作没有。 */
export const idList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && !!v) : [];

/** 按 ID 找任务笔记。ID 不合法也当作没有：blocked_by 可能是人在 Obsidian 里手写的。 */
export function safeFindNote(vault: string, id: string): Note | undefined {
  try {
    return readNote(scopedPath(vault, taskPath(vault, id)));
  } catch {
    return undefined;
  }
}

/** 检查任务或其祖先父任务是否经人显式授权允许 Worker 直接置为 done。 */
export function taskAllowsWorkerDone(vault: string, taskId: string): boolean {
  const visited = new Set<string>();
  let current: string | undefined = taskId;
  while (current && !visited.has(current)) {
    visited.add(current);
    const note = safeFindNote(vault, current);
    if (!note) break;
    if (note.meta.allow_worker_done === true) return true;
    current = typeof note.meta.parent === "string" && note.meta.parent.trim() ? note.meta.parent.trim() : undefined;
  }
  return false;
}

/** 判断 childId 是否位于 ancestorId 的子任务树下（防环）。 */
export function isDescendantOf(vault: string, childId: string, ancestorId: string): boolean {
  if (childId === ancestorId) return false;
  const visited = new Set<string>([childId]);
  let current = safeFindNote(vault, childId);
  while (current) {
    const parent = typeof current.meta.parent === "string" && current.meta.parent.trim() ? current.meta.parent.trim() : undefined;
    if (!parent || visited.has(parent)) return false;
    if (parent === ancestorId) return true;
    visited.add(parent);
    current = safeFindNote(vault, parent);
  }
  return false;
}

/** 找出依赖指定 taskId 的其他任务 ID（仅看 blocked_by frontmatter 事实）。 */
export function dependentTaskIds(vault: string, taskId: string): string[] {
  const out: string[] = [];
  for (const note of listNotes(join(vault, TASKS_DIR))) {
    const id = note.name.replace(/\.md$/, "");
    if (id !== taskId && idList(note.meta.blocked_by).includes(taskId)) out.push(id);
  }
  return out;
}

/** 找出当前 Vault 中所有声明了 blocked_by 的任务 ID。 */
export function blockedTaskIds(vault: string): string[] {
  const out: string[] = [];
  for (const note of listNotes(join(vault, TASKS_DIR))) {
    if (idList(note.meta.blocked_by).length) out.push(note.name.replace(/\.md$/, ""));
  }
  return out;
}
