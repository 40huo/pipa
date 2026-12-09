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
import { Kernel, type HostApi } from "./kernel.ts";
import { acquireVaultLock, type VaultLock } from "./daemon/lock.ts";
import { attachNotifyChannel } from "./notify.ts";
import { mutateSchedule, Scheduler, type ScheduleDef } from "./scheduler.ts";
import { Store } from "./state.ts";
import { ensureVault } from "./template.ts";
import type { ScheduleToolRequest } from "./tools.ts";

export interface BootOptions {
  vault: string;
  globalHome?: string;
  portOverride?: number;
  preserveToken?: string;
  bus?: Bus;
  host?: HostApi;
  startScheduler?: boolean;
  /** 由上层预先获取的独占锁（如 Daemon）；省略时 bootRuntime 自己加锁。 */
  lock?: VaultLock;
  /** 持锁模式标识（仅作诊断日志）。 */
  mode?: "tui" | "web" | "daemon";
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
      const { schedules: _schedules, ...summary } = mutateSchedule({ vault: root, clock, scheduler, audit }, req, actor);
      return summary;
    };

    const onTaskResolved = (taskId: string, status: "done" | "dropped", _actor: Actor) => {
      const disabledIds = scheduler?.disableTaskSchedules(taskId) ?? [];
      for (const id of disabledIds) {
        audit.add("kernel", "schedule.toggle", { id, disabled: true, reason: `task_${status}`, taskId });
      }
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
      onTaskResolved,
      audit,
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

    startBackground();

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
