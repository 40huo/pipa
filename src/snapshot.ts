import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "./clock.ts";
import { connectorAuthorized, type Config } from "./config.ts";
import type { ConnectorDef } from "./connectors.ts";
import { piVersion } from "./host.ts";
import type { Kernel } from "./kernel.ts";
import { scopedPath } from "./paths.ts";
import type { Scheduler } from "./scheduler.ts";
import type { Store } from "./state.ts";
import { artifactDir, findNote, listNotes, TASKS_DIR } from "./vault.ts";
import type { ConnectorView, StateSnapshot, SystemInfo, TaskDetail, TaskView } from "./web/contract.ts";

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

export interface SnapshotDeps {
  config: Config;
  clock: Clock;
  store: Store;
  kernel?: Kernel;
  scheduler?: Scheduler;
  connectors: { list: ConnectorDef[]; error?: string };
}

/**
 * 组装给 Web 与 TUI 轻客户端共用的 StateSnapshot，避免双端各自拼装漂移。
 */
export async function buildStateSnapshot(deps: SnapshotDeps): Promise<StateSnapshot> {
  const { config, clock, store, kernel, scheduler, connectors } = deps;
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
      connectors: [],
      system: { bun: Bun.version, pi: piVersion(), routerBusy: false, maxWorkers: config.maxWorkers, roles: [] },
    };
  }

  const vault = config.vault;
  const today = clock.date();
  const tasks: TaskView[] = listNotes(join(vault, TASKS_DIR)).map((n) => ({
    id: String(n.meta.id ?? n.name.replace(/\.md$/, "")),
    title: String(n.meta.title ?? n.name),
    status: String(n.meta.status ?? ""),
    priority: n.meta.priority ? String(n.meta.priority) : undefined,
    planned: n.meta.planned ? String(n.meta.planned) : undefined,
    role: n.meta.role ? String(n.meta.role) : undefined,
    source: n.meta.source ? String(n.meta.source) : undefined,
    sourceId: n.meta.source_id ? String(n.meta.source_id) : undefined,
    url: n.meta.source_url ? String(n.meta.source_url) : undefined,
    updated: n.meta.updated ? String(n.meta.updated) : undefined,
    created: n.meta.created ? String(n.meta.created) : undefined,
    ...(Array.isArray(n.meta.blocked_by) && n.meta.blocked_by.length
      ? { blockedBy: n.meta.blocked_by.filter((x): x is string => typeof x === "string") }
      : {}),
    ...(n.meta.allow_worker_done === true ? { allowWorkerDone: true } : {}),
  }));

  const connectorsView: ConnectorView[] = connectors.list.map((def) => {
    const authorized = connectorAuthorized(config, def.id, def.run);
    return {
      id: def.id,
      run: def.run,
      ...(def.items ? { items: def.items } : {}),
      map: def.map,
      ...(def.if ? { if: def.if } : {}),
      ...(def.timeoutSeconds !== undefined ? { timeoutSeconds: def.timeoutSeconds } : {}),
      authorized,
      health: authorized ? s.connectors[def.id] : { fails: 0, skipped: "未在本机授权" },
    };
  });

  const active = s.assignments.filter((a) => a.status === "running" || a.status === "queued");
  const recent = s.assignments.filter((a) => a.status !== "running" && a.status !== "queued").slice(-20).reverse();
  const system: SystemInfo = {
    bun: Bun.version,
    pi: piVersion(),
    model: await kernel?.modelLabel(),
    routerBusy: kernel?.isRouterBusy() ?? false,
    maxWorkers: config.maxWorkers,
    roles: kernel?.rolesList() ?? [],
    scheduleError: scheduler?.errorText(),
    connectorError: connectors.error,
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
    connectors: connectorsView,
    system,
  };
}

/** 组装单条任务的完整详情（正文、产物清单、最近 20 条派工记录与运行状态）。 */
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
  return {
    path: note.path,
    meta: note.meta,
    body: note.body,
    assignments: assignments.filter((a) => a.taskId === id).slice(-20).reverse(),
    artifacts: listArtifactFiles(root),
    running: !!kernel && assignments.some((a) => a.taskId === id && a.status === "running"),
  };
}
