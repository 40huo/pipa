import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { Audit, type Actor } from "./audit.ts";
import { Bus } from "./bus.ts";
import { Clock } from "./clock.ts";
import {
  expandHome,
  loadVaultConfig,
  localConfigPath,
  migrateLegacyIfNeeded,
  saveVaultConfig,
  vaultRuntimeDir,
  writeLastVault,
  type Config,
} from "./config.ts";
import type { InlineExtension } from "./host.ts";
import { Kernel, type HostApi } from "./kernel.ts";
import { acquireVaultLock, type VaultLock } from "./daemon/lock.ts";
import { attachNotifyChannel } from "./notify.ts";
import { parseDuration, previewSchedule, saveSchedules, Scheduler, type ScheduleDef } from "./scheduler.ts";
import { Store } from "./state.ts";
import { ensureVault } from "./template.ts";
import type { ScheduleToolRequest } from "./tools.ts";
import { findNote } from "./vault.ts";

const MAX_MODEL_SCHEDULES = 50;
const MIN_MODEL_EVERY_MS = 60_000;

export interface BootOptions {
  vault: string;
  globalHome?: string;
  portOverride?: number;
  preserveToken?: string;
  bus?: Bus;
  host?: HostApi;
  startScheduler?: boolean;
  /** 由上层预先获取的独占锁（如 TUI 或 Daemon）；省略时 bootRuntime 自己加锁。 */
  lock?: VaultLock;
  /** 持锁模式标识（仅作诊断日志）。 */
  mode?: "tui" | "web" | "daemon";
  /** 以原生 pi InteractiveMode 宿主方式创建 Router 的 AgentSessionRuntime。 */
  interactive?: boolean;
  /** 挂载到 Router 会话的内联 pi 扩展列表。 */
  routerExtensions?: InlineExtension[];
  /** 延迟启动恢复扫描、日程与初始对账，待 InteractiveMode 完成挂载后调用 startBackground()。 */
  deferBackground?: boolean;
}

export interface PipaRuntime {
  vault: string;
  runtimeDir: string;
  config: Config;
  bus: Bus;
  clock: Clock;
  store: Store;
  audit: Audit;
  kernel: Kernel;
  scheduler?: Scheduler;
  lock: VaultLock;
  saveConfig: (patch: Partial<Config>) => Config;
  startBackground: () => void;
  stop: (opts?: { skipRouterDispose?: boolean }) => Promise<void>;
}

/**
 * 无头启动整套 pipa 运行时（Kernel + Scheduler + Audit）。
 * 供 TUI、Daemon 与 Web 前端共用，不启动 HTTP 服务、不触发前端构建。
 */
export async function bootRuntime(opts: BootOptions): Promise<PipaRuntime> {
  const expanded = expandHome(opts.vault);
  const ownedLock = !opts.lock;
  const lock = opts.lock ?? acquireVaultLock(expanded, { globalHome: opts.globalHome, mode: opts.mode ?? "runtime" });

  let stopped = false;
  let offBus: (() => void) | undefined;
  let detachNotify: (() => void) | undefined;
  let scheduler: Scheduler | undefined;
  let kernel: Kernel | undefined;

  try {
    // 先于 ensureVault 执行旧配置迁移，避免模板默认的 pipa.yaml 抢先落盘而覆盖旧配置里的 timezone / maxWorkers 等字段。
    if (existsSync(expanded)) migrateLegacyIfNeeded(realpathSync(expanded), opts.globalHome);
    ensureVault(expanded);
    const root = realpathSync(expanded);
    const runtimeDir = vaultRuntimeDir(root);
    const hadLocalConfig = existsSync(localConfigPath(root));

    const config = loadVaultConfig(root, opts.globalHome);
    config.vault = root;
    if (opts.portOverride !== undefined) config.port = opts.portOverride;
    if (opts.preserveToken) {
      config.token = opts.preserveToken;
      // Web 首次 setup 阶段前端已拿到该 token，新建 local.json 时一并持久化避免重启失效。
      if (!hadLocalConfig) saveVaultConfig(root, { token: opts.preserveToken }, opts.globalHome);
    }
    writeLastVault(root, opts.globalHome);

    const bus = opts.bus ?? new Bus();
    const clock = new Clock(config.timezone);
    const store = new Store(join(runtimeDir, "state.json"), bus);
    store.load();
    const audit = new Audit(runtimeDir, clock);

    offBus = bus.on((event) => {
      const data = (event.data ?? {}) as { id?: string };
      if (event.type === "schedule_run") audit.add("manual" in data ? "human" : "kernel", "schedule.run", data);
      else if (event.type === "schedule_missed") audit.add("kernel", "schedule.missed", data);
    });
    detachNotify = attachNotifyChannel(bus, () => config.notify, clock);

    const manageSchedule = async (req: ScheduleToolRequest, actor: Actor): Promise<Record<string, unknown>> => {
      if (!scheduler) throw new Error("调度器未启动");
      const id = req.id?.trim();
      if (!id) throw new Error("请填写日程 ID");
      const current = scheduler.definitions();

      if (req.action === "toggle") {
        if (!current.some((s) => s.id === id)) throw new Error(`没有这个日程 ${id}`);
        if (typeof req.disabled !== "boolean") throw new Error("toggle 需要提供 disabled 布尔值");
        scheduler.setDisabled(id, req.disabled);
        audit.add(actor, "schedule.toggle", { id, disabled: req.disabled });
        return { ok: true, id, disabled: req.disabled };
      }

      if (req.action === "remove") {
        const target = current.find((s) => s.id === id);
        if (!target) throw new Error(`没有这个日程 ${id}`);
        if (target.at) scheduler.cancelSchedule(id);
        const nextList = current.filter((s) => s.id !== id);
        const file = saveSchedules(root, nextList);
        audit.noteSelfWrite(file);
        audit.add(actor, "schedule.delete", { id });
        scheduler.reload(root);
        return { ok: true, id, removed: true };
      }

      if (req.action !== "upsert") throw new Error(`未知日程操作：${String(req.action)}`);
      if (!req.kind) throw new Error("upsert 需要指定 kind（at / every / cron / idle）");
      if (req.kind === "every") {
        const ms = parseDuration(req.every, 0);
        if (!ms || ms < MIN_MODEL_EVERY_MS) throw new Error("every 间隔不能小于 1m");
      }
      const taskId = req.taskId?.trim() || undefined;
      if (taskId && !findNote(root, taskId)) throw new Error(`找不到关联任务 ${taskId}`);

      const check = previewSchedule(
        {
          id,
          label: req.label,
          kind: req.kind,
          at: req.at,
          afterMinutes: req.afterMinutes,
          every: req.every,
          cron: req.cron,
          idleWindows: req.idleWindows,
          window: req.window,
          startAt: req.startAt,
          endAt: req.endAt,
          catchUp: req.catchUp,
          taskId,
          wake: req.wake,
        },
        clock,
      );
      if (!check.valid) throw new Error(check.error ?? "日程配置无效");

      const exists = current.some((s) => s.id === id);
      if (!exists && current.length >= MAX_MODEL_SCHEDULES) {
        throw new Error(`日程数量已达上限（${MAX_MODEL_SCHEDULES}），请先清理过期日程`);
      }

      const base: ScheduleDef = {
        id,
        ...(req.label?.trim() ? { label: req.label.trim() } : {}),
        ...(req.window?.trim() ? { window: req.window.trim() } : {}),
        ...(req.startAt?.trim() ? { startAt: req.startAt.trim() } : {}),
        ...(req.endAt?.trim() ? { endAt: req.endAt.trim() } : {}),
        ...(req.catchUp !== undefined && req.catchUp.trim() !== "" ? { catchUp: req.catchUp.trim() } : {}),
        ...(taskId ? { taskId } : {}),
        ...(req.wake !== undefined ? { wake: req.wake } : {}),
      };
      const nextDef: ScheduleDef =
        req.kind === "at"
          ? { ...base, at: check.resolvedAt ?? req.at?.trim() }
          : req.kind === "every"
            ? { ...base, every: req.every?.trim() }
            : req.kind === "idle"
              ? { ...base, idle: { windows: (req.idleWindows ?? []).map((w) => w.trim()).filter(Boolean) } }
              : { ...base, cron: req.cron?.trim() };

      const idx = current.findIndex((s) => s.id === id);
      const nextList = idx >= 0 ? current.map((s, i) => (i === idx ? nextDef : s)) : [...current, nextDef];
      const file = saveSchedules(root, nextList);
      audit.noteSelfWrite(file);
      audit.add(actor, "schedule.save", { id, kind: req.kind, ...(taskId ? { taskId } : {}) });
      scheduler.clearCancelled(id);
      scheduler.reload(root);
      const info = scheduler.info().find((s) => s.def.id === id);
      return {
        ok: true,
        id,
        kind: req.kind,
        nextRun: info?.nextRun,
        occurrences: check.occurrences.map((o) => o.display),
      };
    };

    kernel = new Kernel({
      vault: root,
      home: runtimeDir,
      clock,
      state: store,
      bus,
      maxWorkers: config.maxWorkers,
      trustedRoles: config.trustedRoles,
      workerReadRoots: config.workerReadRoots,
      routerRotatePercent: config.routerRotatePercent,
      routerRotateDays: config.routerRotateDays,
      scheduleInfo: () => scheduler?.info(),
      manageSchedule,
      audit,
      interactive: opts.interactive,
      routerExtensions: opts.routerExtensions,
      deferBackground: opts.deferBackground,
      ...(opts.host ? { host: opts.host } : {}),
    });

    await kernel.start();

    const reconcile = () => {
      const backlog = kernel!.reconcileBacklog();
      if (backlog > 0) {
        kernel!.wake(`[对账] 有 ${backlog} 个待做（ready）的任务没有在执行。请按 runbook 处理：该派的派，不该派的在任务笔记里写明原因。`);
      }
    };

    let backgroundStarted = false;
    const startBackground = () => {
      if (backgroundStarted || stopped) return;
      backgroundStarted = true;
      kernel!.activateBackground();
      if (opts.startScheduler !== false) {
        scheduler = new Scheduler({
          clock,
          state: store,
          bus,
          hooks: {
            isIdle: () => kernel!.isIdle(),
            run: (def: ScheduleDef, late: boolean) => {
              const note = late ? "（这次是补跑，来晚了。）" : "";
              if (def.reconcile) {
                reconcile();
                return;
              }
              if (def.wake) {
                const taskHint = def.taskId ? `\n关联父任务：${def.taskId}` : "";
                kernel!.wake(def.wake + taskHint + note);
              }
            },
          },
        });
        scheduler.start(root);
        reconcile();
      }
    };

    if (!opts.deferBackground) {
      startBackground();
    }

    const stop = async (stopOpts?: { skipRouterDispose?: boolean }) => {
      if (stopped) return;
      stopped = true;
      scheduler?.stop();
      offBus?.();
      detachNotify?.();
      await Promise.race([
        kernel!.stop(stopOpts),
        new Promise<void>((resolve) => setTimeout(resolve, 3_000).unref()),
      ]);
      if (ownedLock) lock.release();
    };

    return {
      vault: root,
      runtimeDir,
      config,
      bus,
      clock,
      store,
      audit,
      kernel,
      lock,
      get scheduler() { return scheduler; },
      saveConfig: (patch) => {
        const next = saveVaultConfig(root, patch, opts.globalHome);
        Object.assign(config, next);
        return next;
      },
      startBackground,
      stop,
    };
  } catch (error) {
    offBus?.();
    detachNotify?.();
    scheduler?.stop();
    if (kernel) {
      await Promise.race([
        kernel.stop(),
        new Promise<void>((resolve) => setTimeout(resolve, 1_000).unref()),
      ]).catch(() => {});
    }
    if (ownedLock) lock.release();
    throw error;
  }
}
