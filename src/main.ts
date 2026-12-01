import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Audit } from "./audit.ts";
import { Bus } from "./bus.ts";
import { Clock } from "./clock.ts";
import { PIPA_HOME, connectorAuthorized, loadConfig, saveConfig } from "./config.ts";
import { type ConnectorDef, loadConnectors, runConnector } from "./connectors.ts";
import { Kernel } from "./kernel.ts";
import { attachNotifyChannel } from "./notify.ts";
import { type ScheduleDef, Scheduler } from "./scheduler.ts";
import { Store } from "./state.ts";
import { ensureVault } from "./template.ts";
import { META_DIR, watchDir } from "./vault.ts";
import { ensureWeb } from "./web/build.ts";
import { startServer } from "./web/server.ts";

process.title = "pipa";

// 首次启动就把配置落盘（带令牌），页面与 CLI 才拿得到地址。
const config = existsSync(join(PIPA_HOME, "config.json")) ? loadConfig() : saveConfig({});
const bus = new Bus();
const clock = new Clock(config.timezone);
const store = new Store(join(PIPA_HOME, "state.json"), bus);
store.load();
const audit = new Audit(PIPA_HOME, clock);
// 日程的每次触发也进审计：是按点跑的、补跑的，还是人在页面上手动点的。事件里只有 id 与时间。
bus.on((event) => {
  const data = (event.data ?? {}) as { id?: string };
  if (event.type === "schedule_run") audit.add("manual" in data ? "human" : "kernel", "schedule.run", data);
  else if (event.type === "schedule_missed") audit.add("kernel", "schedule.missed", data);
});
const detachNotify = attachNotifyChannel(bus, () => config.notify, clock);

let kernel: Kernel | undefined;
let scheduler: Scheduler | undefined;
let connectorDefs: ConnectorDef[] = [];
let connectorError: string | undefined;
let unwatchConnectors: (() => void) | undefined;

function reloadConnectors(vaultRoot: string): void {
  const loaded = loadConnectors(vaultRoot);
  connectorDefs = loaded.connectors;
  connectorError = loaded.error;
  bus.emit("state", undefined);
}

/** 展开 ~ 并确保目录可用。 */
function expandHome(input: string): string {
  return input.startsWith("~") ? join(homedir(), input.slice(1)) : input;
}

/** 执行全部采集来源，按顺序，互不影响。 */
async function intakeAll(): Promise<void> {
  for (const def of connectorDefs) {
    if (!connectorAuthorized(config, def.id, def.run)) continue;
    await runConnector(def, { vault: config.vault!, clock, state: store, bus, audit }).catch((error: unknown) =>
      console.error(`[intake] 来源 ${def.id} 执行失败：`, error),
    );
  }
}

/** 对账：只有真的有积压时才叫 Router，避免定时唤醒白花一次模型调用。 */
function reconcile(): void {
  if (!kernel) return;
  const backlog = kernel.reconcileBacklog();
  if (backlog > 0) {
    kernel.wake(`[对账] 有 ${backlog} 个待做（ready）的任务没有在执行。请按 runbook 处理：该派的派，不该派的在任务笔记里写明原因。`);
  }
}

/** 启动内核与调度。只在 vault 就绪后调用一次。 */
async function boot(): Promise<void> {
  if (!config.vault) throw new Error("还没有指定 vault");
  const vault = expandHome(config.vault);
  ensureVault(vault);

  const root = realpathSync(vault);
  config.vault = root;
  kernel = new Kernel({
    vault: root,
    trustedRoles: config.trustedRoles,
    workerReadRoots: config.workerReadRoots,
    home: PIPA_HOME,
    clock,
    state: store,
    bus,
    maxWorkers: config.maxWorkers,
    routerRotatePercent: config.routerRotatePercent,
    routerRotateDays: config.routerRotateDays,
    scheduleInfo: () => scheduler?.info(),
    audit,
  });
  await kernel.start();

  reloadConnectors(root);
  unwatchConnectors?.();
  unwatchConnectors = watchDir(join(root, META_DIR), (name) => {
    if (name === "connectors.yaml") reloadConnectors(root);
  });

  scheduler = new Scheduler({
    clock,
    state: store,
    bus,
    hooks: {
      isIdle: () => kernel?.isIdle() ?? false,
      run: (def: ScheduleDef, late: boolean) => {
        const note = late ? "（这次是补跑，来晚了。）" : "";
        if (def.reconcile) {
          reconcile();
          return;
        }
        if (def.intake) {
          // 先把数据备齐，再叫 Router。
          void intakeAll().then(() => {
            if (def.wake && kernel) kernel.wake(def.wake + note);
          });
          return;
        }
        if (def.wake && kernel) kernel.wake(def.wake + note);
      },
    },
  });
  scheduler.start(vault);
  reconcile();
}

await ensureWeb();

if (config.vault) {
  try {
    await boot();
  } catch (error) {
    console.error("[pipa] 内核启动失败：", error);
  }
}

const server = startServer({
  config,
  clock,
  bus,
  store,
  audit,
  kernel: () => kernel,
  scheduler: () => scheduler,
  connectors: () => ({ list: connectorDefs, error: connectorError }),
  reloadConnectors: () => {
    if (config.vault) reloadConnectors(config.vault);
  },
  saveConfig: (patch) => {
    const next = saveConfig(patch);
    Object.assign(config, next);
    return next;
  },
  onSetup: async (vaultInput: string) => {
    const vault = expandHome(vaultInput);
    if (!existsSync(vault)) throw new Error(`目录不存在：${vault}。请先建好目录。`);
    Object.assign(config, saveConfig({ vault }));
    await boot();
  },
});

console.log(`pipa 已启动：http://127.0.0.1:${server.port}/#token=${config.token}（令牌不写入日志）`);

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("\n[pipa] 正在退出…");
  scheduler?.stop();
  unwatchConnectors?.();
  detachNotify();
  server.stop(true);
  try {
    await Promise.race([
      kernel?.stop() ?? Promise.resolve(),
      new Promise<void>((resolve) => setTimeout(resolve, 3_000).unref()),
    ]);
  } catch (error) {
    console.error("[pipa] 退出清理异常：", error);
  }
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
