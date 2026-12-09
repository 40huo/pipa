#!/usr/bin/env bun
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Audit } from "./audit.ts";
import { bootRuntime, type PipaRuntime } from "./boot.ts";
import { Bus } from "./bus.ts";
import { Clock } from "./clock.ts";
import { defaultConfig, discoverVault, expandHome, loadVaultConfig, migrateLegacyIfNeeded, PIPA_HOME, saveVaultConfig, writeLastVault, type Config } from "./config.ts";
import { connectOrStartDaemon } from "./daemon/launch.ts";
import { DaemonAlreadyRunningError, ensurePrivateRunDir } from "./daemon/lock.ts";
import { startDaemon } from "./daemon/server.ts";
import { formatDoctorReport, runDoctor } from "./doctor.ts";
import { findPackageRoot } from "./paths.ts";
import { Store } from "./state.ts";
import { ensureVault } from "./template.ts";
import { runTuiMode } from "./tui/index.ts";
import { ensureWeb } from "./web/build.ts";
import { startServer } from "./web/server.ts";

export type CliCommand =
  | { mode: "tui"; vaultArg?: string }
  | { mode: "web"; port?: number; vaultArg?: string }
  | { mode: "daemon"; vaultArg?: string; socketPath?: string; ensure?: boolean }
  | { mode: "doctor"; vaultArg?: string; json?: boolean }
  | { mode: "init"; dir?: string }
  | { mode: "help" }
  | { mode: "version" };

const HELP_TEXT = `pipa — 基于 pi 的个人 Agent 控制室

用法：
  pipa [tui] [vaultPath]              进入终端 TUI 控制室（兼容入口，默认）
  pipa daemon [--vault dir] [--socket path] 启动后台 Unix socket 服务
  pipa doctor [vaultPath] [--json]    只读环境与 Vault 健康体检
  pipa web [--port 7420] [dir]        启动浏览器 Web 服务（兼容入口）
  pipa init [dir]                     初始化一个新 Vault 目录骨架
  pipa -h, --help                     显示帮助
  pipa -v, --version                  显示版本号
`;

function parsePort(raw: string | undefined): number {
  const port = Number(raw);
  if (!raw || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`端口号不合法：${raw ?? "(空)"}（应为 1-65535 的整数）`);
  }
  return port;
}

export function parseCliArgs(argv: string[]): CliCommand {
  if (!argv.length) return { mode: "tui" };
  const [first, ...rest] = argv;
  if (first === "-h" || first === "--help" || first === "help") return { mode: "help" };
  if (first === "-v" || first === "--version") return { mode: "version" };

  if (first === "init") {
    let dir: string | undefined;
    for (const arg of rest) {
      if (arg === "-h" || arg === "--help") return { mode: "help" };
      if (arg.startsWith("-")) throw new Error(`init 不支持选项：${arg}`);
      if (dir !== undefined) throw new Error(`init 只接受一个目录参数，多余参数：${arg}`);
      dir = arg;
    }
    return { mode: "init", dir };
  }

  if (first === "doctor") {
    let vaultArg: string | undefined;
    let json = false;
    for (const arg of rest) {
      if (arg === "-h" || arg === "--help") return { mode: "help" };
      if (arg === "--json") { json = true; continue; }
      if (arg.startsWith("-")) throw new Error(`doctor 不支持选项：${arg}`);
      if (vaultArg !== undefined) throw new Error(`doctor 只接受一个 Vault 路径，多余参数：${arg}`);
      vaultArg = arg;
    }
    return { mode: "doctor", ...(json ? { json } : {}), ...(vaultArg ? { vaultArg } : {}) };
  }

  if (first === "daemon") {
    let vaultArg: string | undefined;
    let socketPath: string | undefined;
    let ensure = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "-h" || arg === "--help") return { mode: "help" };
      if (arg === "--ensure") { ensure = true; continue; }
      if (arg === "--vault") {
        const val = rest[++i];
        if (!val) throw new Error("--vault 缺少目录参数");
        vaultArg = val;
        continue;
      }
      if (arg.startsWith("--vault=")) {
        vaultArg = arg.slice("--vault=".length);
        continue;
      }
      if (arg === "--socket") {
        const val = rest[++i];
        if (!val) throw new Error("--socket 缺少路径参数");
        socketPath = val;
        continue;
      }
      if (arg.startsWith("--socket=")) {
        socketPath = arg.slice("--socket=".length);
        continue;
      }
      if (arg.startsWith("-")) throw new Error(`daemon 不支持选项：${arg}`);
      if (vaultArg !== undefined) throw new Error(`daemon 只接受一个 Vault 路径，多余参数：${arg}`);
      vaultArg = arg;
    }
    return { mode: "daemon", ...(ensure ? { ensure } : {}), ...(vaultArg ? { vaultArg } : {}), ...(socketPath ? { socketPath } : {}) };
  }

  if (first === "web") {
    let port: number | undefined;
    let vaultArg: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "-h" || arg === "--help") return { mode: "help" };
      if (arg === "--port" || arg === "-p") {
        port = parsePort(rest[++i]);
        continue;
      }
      if (arg.startsWith("--port=")) {
        port = parsePort(arg.slice("--port=".length));
        continue;
      }
      if (arg.startsWith("-")) throw new Error(`web 不支持选项：${arg}`);
      if (vaultArg !== undefined) throw new Error(`web 只接受一个 Vault 路径，多余参数：${arg}`);
      vaultArg = arg;
    }
    return { mode: "web", ...(port !== undefined ? { port } : {}), ...(vaultArg ? { vaultArg } : {}) };
  }

  let vaultArg: string | undefined;
  for (const arg of first === "tui" ? rest : argv) {
    if (arg === "-h" || arg === "--help") return { mode: "help" };
    if (arg === "-v" || arg === "--version") return { mode: "version" };
    if (arg.startsWith("-")) throw new Error(`不支持的选项：${arg}`);
    if (vaultArg !== undefined) throw new Error(`只接受一个 Vault 路径，多余参数：${arg}`);
    vaultArg = arg;
  }
  return { mode: "tui", vaultArg };
}

function readPackageVersion(): string {
  try {
    const pkgPath = join(findPackageRoot(import.meta.url), "package.json");
    return String(JSON.parse(readFileSync(pkgPath, "utf8")).version ?? "0.0.0");
  } catch {
    return "0.0.0";
  }
}

export async function runInitMode(dirArg?: string, globalHome = PIPA_HOME): Promise<string> {
  const target = resolve(process.cwd(), expandHome(dirArg?.trim() || "."));
  if (existsSync(target)) migrateLegacyIfNeeded(realpathSync(target), globalHome);
  ensureVault(target);
  const root = realpathSync(target);
  loadVaultConfig(root, globalHome);
  writeLastVault(root, globalHome);
  console.log(`已初始化 Vault：${root}`);
  console.log("  - 90-Meta/pipa.yaml：可同步知识库配置");
  console.log("  - .pipa/local.json：本机安全边界与令牌（已写入 .pipa/.gitignore）");
  console.log("提示：若 Vault 放在 iCloud Drive 或 Dropbox，请在云盘设置中排除 .pipa/ 目录。");
  return root;
}

export async function runWebMode(opts: { vaultArg?: string; port?: number; envVault?: string; globalHome?: string } = {}): Promise<void> {
  process.title = "pipa";
  await ensureWeb();

  const globalHome = opts.globalHome ?? PIPA_HOME;
  const discovered = discoverVault({ cliArg: opts.vaultArg, envVault: opts.envVault, globalHome });
  const bus = new Bus();

  let runtime: PipaRuntime | undefined;
  let config: Config = defaultConfig();
  if (opts.port !== undefined) config.port = opts.port;

  let clock = new Clock(config.timezone);
  let store = new Store(join(globalHome, "state.json"), bus);
  let audit = new Audit(globalHome, clock);

  if (discovered && existsSync(discovered.vault)) {
    try {
      runtime = await bootRuntime({
        vault: discovered.vault,
        globalHome,
        portOverride: opts.port,
        bus,
      });
      config = runtime.config;
      clock = runtime.clock;
      store = runtime.store;
      audit = runtime.audit;
    } catch (error) {
      console.error("[pipa] 内核启动失败：", error);
    }
  }

  const server = startServer({
    config,
    clock: () => clock,
    bus,
    store: () => store,
    audit: () => audit,
    kernel: () => runtime?.kernel,
    scheduler: () => runtime?.scheduler,
    saveConfig: (patch) => {
      if (runtime) return runtime.saveConfig(patch);
      if (config.vault) {
        const next = saveVaultConfig(config.vault, patch, globalHome);
        Object.assign(config, next);
        return next;
      }
      Object.assign(config, patch);
      return config;
    },
    onSetup: async (vaultInput: string) => {
      const vault = expandHome(vaultInput);
      if (!existsSync(vault)) throw new Error(`目录不存在：${vault}。请先建好目录。`);
      runtime = await bootRuntime({
        vault,
        globalHome,
        portOverride: opts.port,
        preserveToken: config.token,
        bus,
      });
      Object.assign(config, runtime.config);
      clock = runtime.clock;
      store = runtime.store;
      audit = runtime.audit;
    },
  });

  console.log(`pipa 已启动：http://127.0.0.1:${server.port}/#token=${config.token}（令牌不写入日志）`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("\n[pipa] 正在退出…");
    server.stop(true);
    try {
      await runtime?.stop();
    } catch (error) {
      console.error("[pipa] 退出清理异常：", error);
    }
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

async function runDaemonHost(cmd: Extract<CliCommand, { mode: "daemon" }>): Promise<void> {
  process.title = "pipa-daemon";
  const daemon = await startDaemon({
    vault: cmd.vaultArg,
    socketPath: cmd.socketPath,
    globalHome: PIPA_HOME,
    onShutdown: () => process.exit(0),
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await daemon.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

async function main(): Promise<void> {
  const [first, ...rest] = process.argv.slice(2);
  if (first === "daemon-host") {
    const id = process.env.PIPA_LAUNCH_ID;
    if (!id || !/^pipa-[0-9a-f]{12}$/.test(id)) throw new Error("后台宿主需要由 pipa daemon 启动");
    const cmd = parseCliArgs(["daemon", ...rest]);
    if (cmd.mode !== "daemon") throw new Error("后台宿主参数错误");
    try {
      await runDaemonHost(cmd);
    } catch (error) {
      if (error instanceof DaemonAlreadyRunningError) return;
      writeFileSync(join(ensurePrivateRunDir(PIPA_HOME), id + ".error"), error instanceof Error ? error.message : String(error), { mode: 0o600 });
      throw error;
    }
    return;
  }
  const cmd = parseCliArgs(process.argv.slice(2));
  if (cmd.mode === "help") {
    console.log(HELP_TEXT.trimEnd());
    return;
  }
  if (cmd.mode === "version") {
    console.log(`pipa ${readPackageVersion()}`);
    return;
  }
  if (cmd.mode === "init") {
    await runInitMode(cmd.dir, PIPA_HOME);
    return;
  }
  if (cmd.mode === "doctor") {
    const report = await runDoctor({
      vaultArg: cmd.vaultArg,
      envVault: process.env.PIPA_VAULT,
      globalHome: PIPA_HOME,
      cwd: process.cwd(),
    });
    console.log(cmd.json ? JSON.stringify(report, null, 2) : formatDoctorReport(report));
    if (!report.ok) process.exit(1);
    return;
  }
  if (cmd.mode === "daemon") {
    const discovered = discoverVault({ cliArg: cmd.vaultArg, envVault: process.env.PIPA_VAULT, globalHome: PIPA_HOME });
    const { client, started, child } = await connectOrStartDaemon({ vault: discovered?.vault, socketPath: cmd.socketPath, globalHome: PIPA_HOME });
    const status = await client.systemStatus();
    if (cmd.ensure) {
      console.log(JSON.stringify({ started, socketPath: status.socketPath }));
    } else {
      console.log(`pipa daemon · PID ${status.pid} · ${status.vault ?? "等待选择 Vault"} · ${status.socketPath}`);
    }
    if (started && !cmd.ensure && child) {
      const stop = () => { void client.shutdownDaemon().catch(() => client.disconnect()); };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      child.ref();
      await child.exited;
    }
    client.disconnect();
    return;
  }
  if (cmd.mode === "web") {
    await runWebMode({ vaultArg: cmd.vaultArg, port: cmd.port, envVault: process.env.PIPA_VAULT, globalHome: PIPA_HOME });
    return;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error("pipa TUI 需要交互式终端（TTY）；无头环境请使用 `pipa web` 或 `pipa init [dir]`。");
    process.exit(1);
  }
  await runTuiMode({ vaultArg: cmd.vaultArg, envVault: process.env.PIPA_VAULT, globalHome: PIPA_HOME });
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
