import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { Audit } from "./audit.ts";
import { Bus } from "./bus.ts";
import { Clock } from "./clock.ts";
import {
  connectorAuthorized,
  expandHome,
  loadVaultConfig,
  localConfigPath,
  migrateLegacyIfNeeded,
  saveVaultConfig,
  vaultRuntimeDir,
  writeLastVault,
  type Config,
} from "./config.ts";
import { loadConnectors, runConnector, type ConnectorDef } from "./connectors.ts";
import type { InlineExtension } from "./host.ts";
import { Kernel, type HostApi } from "./kernel.ts";
import { acquireVaultLock, type VaultLock } from "./daemon/lock.ts";
import { attachNotifyChannel } from "./notify.ts";
import { Scheduler, type ScheduleDef } from "./scheduler.ts";
import { Store } from "./state.ts";
import { ensureVault } from "./template.ts";
import { META_DIR, watchDir } from "./vault.ts";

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
  connectors: () => { list: ConnectorDef[]; error?: string };
  reloadConnectors: () => void;
  intakeAll: () => Promise<void>;
  saveConfig: (patch: Partial<Config>) => Config;
  startBackground: () => void;
  stop: (opts?: { skipRouterDispose?: boolean }) => Promise<void>;
}

/**
 * 无头启动整套 pipa 运行时（Kernel + Scheduler + Connectors + Audit）。
 * 供 TUI、Daemon 与 Web 前端共用，不启动 HTTP 服务、不触发前端构建。
 */
export async function bootRuntime(opts: BootOptions): Promise<PipaRuntime> {
  const expanded = expandHome(opts.vault);
  const ownedLock = !opts.lock;
  const lock = opts.lock ?? acquireVaultLock(expanded, { globalHome: opts.globalHome, mode: opts.mode ?? "runtime" });

  let stopped = false;
  let offBus: (() => void) | undefined;
  let detachNotify: (() => void) | undefined;
  let unwatchConnectors: (() => void) | undefined;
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

    let connectorDefs: ConnectorDef[] = [];
    let connectorError: string | undefined;
    const reloadConnectors = () => {
      const loaded = loadConnectors(root);
      connectorDefs = loaded.connectors;
      connectorError = loaded.error;
      bus.emit("state", undefined);
    };

    const intakeAll = async () => {
      for (const def of connectorDefs) {
        if (!connectorAuthorized(config, def.id, def.run)) continue;
        await runConnector(def, { vault: root, clock, state: store, bus, audit }).catch((error: unknown) =>
          console.error(`[intake] 来源 ${def.id} 执行失败：`, error),
        );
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
      audit,
      interactive: opts.interactive,
      routerExtensions: opts.routerExtensions,
      deferBackground: opts.deferBackground,
      ...(opts.host ? { host: opts.host } : {}),
    });

    await kernel.start();

    reloadConnectors();
    unwatchConnectors = watchDir(join(root, META_DIR), (name) => {
      if (name === "connectors.yaml") reloadConnectors();
    });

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
              if (def.intake) {
                return intakeAll().then(() => {
                  if (def.wake) kernel!.wake(def.wake + note);
                });
              }
              if (def.wake) kernel!.wake(def.wake + note);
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
      unwatchConnectors?.();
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
      connectors: () => ({ list: connectorDefs, error: connectorError }),
      reloadConnectors,
      intakeAll,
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
    unwatchConnectors?.();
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
