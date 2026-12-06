import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "./clock.ts";
import type { Config } from "./config.ts";
import { piVersion } from "./host.ts";
import type { Kernel } from "./kernel.ts";
import { scopedPath } from "./paths.ts";
import type { Scheduler } from "./scheduler.ts";
import type { Store } from "./state.ts";
import { artifactDir, findNote, listNotes, TASKS_DIR, type Note } from "./vault.ts";
import type { StateSnapshot, SubtaskCounts, SystemInfo, TaskDetail, TaskView } from "./contract.ts";

/** 待决项排序：未回答（pending）优先，同状态按创建时间倒序。 */
export function pendingFirst(a: { status: string; createdAt: string }, b: { status: string; createdAt: string }): number {
  return Number(b.status === "pending") - Number(a.status === "pending") || Date.parse(b.createdAt) - Date.parse(a.createdAt);
}

/** 递归列出产物目录下的相对普通文件路径（跳过符号链接与隐藏项由上层守卫与 stat 保证）。 */
export function listArtifactFiles(root: string, prefix = ""): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listArtifactFiles(join(root, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

function projectTaskViews(notes: Note[], runningTaskIds: Set<string>): TaskView[] {
  const countsByParent = new Map<string, SubtaskCounts>();
  for (const n of notes) {
    const parentId = typeof n.meta.parent === "string" && n.meta.parent.trim() ? n.meta.parent.trim() : undefined;
    if (!parentId) continue;
    const id = String(n.meta.id ?? n.name.replace(/\.md$/, ""));
    const st = String(n.meta.status ?? "");
    const c = countsByParent.get(parentId) ?? { total: 0, running: 0, done: 0, review: 0, failed: 0, blocked: 0 };
    c.total++;
    if (runningTaskIds.has(id) || st === "running") c.running++;
    if (st === "done") c.done++;
    if (st === "review") c.review++;
    if (st === "failed") c.failed++;
    if (st === "blocked") c.blocked++;
    countsByParent.set(parentId, c);
  }
  return notes.map((n) => {
    const id = String(n.meta.id ?? n.name.replace(/\.md$/, ""));
    const parent = typeof n.meta.parent === "string" && n.meta.parent.trim() ? n.meta.parent.trim() : undefined;
    const subtasks = countsByParent.get(id);
    return {
      id,
      title: String(n.meta.title ?? n.name),
      status: String(n.meta.status ?? ""),
      priority: n.meta.priority ? String(n.meta.priority) : undefined,
      planned: n.meta.planned ? String(n.meta.planned) : undefined,
      role: n.meta.role ? String(n.meta.role) : undefined,
      ...(parent ? { parent } : {}),
      source: n.meta.source ? String(n.meta.source) : undefined,
      sourceId: n.meta.source_id ? String(n.meta.source_id) : undefined,
      url: n.meta.source_url ? String(n.meta.source_url) : undefined,
      updated: n.meta.updated ? String(n.meta.updated) : undefined,
      created: n.meta.created ? String(n.meta.created) : undefined,
      ...(Array.isArray(n.meta.blocked_by) && n.meta.blocked_by.length
        ? { blockedBy: n.meta.blocked_by.filter((x): x is string => typeof x === "string") }
        : {}),
      ...(n.meta.allow_worker_done === true ? { allowWorkerDone: true } : {}),
      ...(subtasks ? { subtasks } : {}),
    };
  });
}

export interface SnapshotDeps {
  config: Config;
  clock: Clock;
  store: Store;
  kernel?: Kernel;
  scheduler?: Scheduler;
}

/**
 * 组装给桌面端、TUI 与 Web 轻客户端共用的 StateSnapshot，避免多端各自拼装漂移。
 */
export async function buildStateSnapshot(deps: SnapshotDeps): Promise<StateSnapshot> {
  const { config, clock, store, kernel, scheduler } = deps;
  const s = store.get();
  if (!config.vault) {
    return {
      setup: true,
      timezone: config.timezone,
      now: clock.stamp(),
      today: clock.date(),
      tasks: [],
      decisions: [],
      assignments: [],
      schedules: [],
      system: { bun: Bun.version, pi: piVersion(), routerBusy: false, maxWorkers: config.maxWorkers, roles: [] },
    };
  }

  const vault = config.vault;
  const today = clock.date();
  const active = s.assignments.filter((a) => a.status === "running" || a.status === "queued");
  const runningIds = new Set(s.assignments.filter((a) => a.status === "running").map((a) => a.taskId));
  const tasks = projectTaskViews(listNotes(join(vault, TASKS_DIR)), runningIds);
  const recent = s.assignments.filter((a) => a.status !== "running" && a.status !== "queued").slice(-20).reverse();
  const system: SystemInfo = {
    bun: Bun.version,
    pi: piVersion(),
    model: await kernel?.modelLabel(),
    routerBusy: kernel?.isRouterBusy() ?? false,
    maxWorkers: config.maxWorkers,
    roles: kernel?.rolesList() ?? [],
    scheduleError: scheduler?.errorText(),
  };

  return {
    setup: false,
    vault,
    timezone: config.timezone,
    now: clock.stamp(),
    today,
    tasks,
    decisions: [...s.decisions].sort(pendingFirst),
    assignments: [...active, ...recent],
    schedules: scheduler?.info() ?? [],
    system,
  };
}

/** 组装单条任务的完整详情（正文、产物清单、最近 20 条派工记录、运行状态与父子任务关系）。 */
export function buildTaskDetail(vault: string, id: string, store: Store, kernel?: Kernel): TaskDetail {
  const note = findNote(vault, id);
  if (!note) throw new Error(`找不到任务 ${id}`);
  let root: string;
  try {
    root = scopedPath(vault, artifactDir(vault, id));
  } catch {
    throw new Error("产物目录不可用");
  }
  const assignments = store.get().assignments;
  const runningIds = new Set(assignments.filter((a) => a.status === "running").map((a) => a.taskId));
  const allNotes = listNotes(join(vault, TASKS_DIR));
  const allViews = projectTaskViews(allNotes, runningIds);
  const byId = new Map(allViews.map((t) => [t.id, t]));
  const parentId = typeof note.meta.parent === "string" && note.meta.parent.trim() ? note.meta.parent.trim() : undefined;
  const parent = parentId ? byId.get(parentId) : undefined;
  const children = allViews
    .filter((t) => t.parent === id)
    .sort((a, b) => (a.created ?? "").localeCompare(b.created ?? "") || a.id.localeCompare(b.id));

  let effectiveAllowWorkerDone = note.meta.allow_worker_done === true;
  if (!effectiveAllowWorkerDone && parentId) {
    const visited = new Set<string>([id]);
    let cur: string | undefined = parentId;
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      const ancestor = byId.get(cur);
      if (!ancestor) break;
      if (ancestor.allowWorkerDone === true) {
        effectiveAllowWorkerDone = true;
        break;
      }
      cur = ancestor.parent;
    }
  }

  return {
    path: note.path,
    meta: note.meta,
    body: note.body,
    assignments: assignments.filter((a) => a.taskId === id).slice(-20).reverse(),
    artifacts: listArtifactFiles(root),
    running: !!kernel && assignments.some((a) => a.taskId === id && a.status === "running"),
    ...(parent ? { parent } : {}),
    ...(children.length ? { children } : {}),
    ...(effectiveAllowWorkerDone ? { effectiveAllowWorkerDone: true } : {}),
  };
}
