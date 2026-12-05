import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { PipaDaemonClient } from "./client.ts";
import { ensurePrivateRunDir, resolveSocketPath } from "./lock.ts";

export interface LaunchOptions {
  globalHome: string;
  vault?: string;
  socketPath?: string;
}

function endpoint(opts: LaunchOptions, runDir: string): string {
  if (opts.socketPath) return resolveSocketPath("pipa", opts.globalHome, opts.socketPath);
  const file = join(runDir, "daemon.json");
  if (existsSync(file)) {
    try {
      const meta = JSON.parse(readFileSync(file, "utf8"));
      if (typeof meta.socketPath === "string") return meta.socketPath;
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return resolveSocketPath("pipa", opts.globalHome);
}

async function connect(opts: LaunchOptions, runDir: string) {
  const client = new PipaDaemonClient({ socketPath: endpoint(opts, runDir), clientName: "pipa-cli", autoReconnect: false });
  try {
    await client.connect(1_000, false);
    return client;
  } catch (error) {
    client.disconnect();
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ECONNREFUSED") throw error;
  }
}

function screenBinary(): string {
  const screen = process.platform === "darwin" ? "/usr/bin/screen" : Bun.which("screen");
  if (!screen || !existsSync(screen)) throw new Error("原生终端需要 GNU Screen，请先安装 screen");
  return screen;
}

function screenEnv(globalHome: string) {
  // screen 以「PID.会话名」建立 Unix socket，和 daemon 共用私有目录及长路径回退规则。
  const dir = dirname(resolveSocketPath("0000000000.pipa-000000000000", globalHome));
  const env = { ...process.env, SCREENDIR: dir, PIPA_HOME: globalHome, TERM: process.env.TERM || "xterm-256color" };
  delete (env as NodeJS.ProcessEnv).STY;
  return env;
}

export function detachScreen(globalHome: string, session: string): void {
  const result = Bun.spawnSync([screenBinary(), "-S", session, "-X", "detach"], {
    env: screenEnv(globalHome), stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  if (!result.success) console.error("[pipa] 断开终端失败", result.stderr.toString().trim() || result.stdout.toString().trim());
}

export async function attachScreen(globalHome: string, session: string): Promise<void> {
  if (!/^\d+\.pipa-[0-9a-f]{12}$/.test(session)) throw new Error("后台服务返回了无效的终端标识");
  const child = Bun.spawn([screenBinary(), "-c", "/dev/null", "-U", "-e", "^]^]", "-A", "-d", "-r", session], {
    env: screenEnv(globalHome), stdin: "inherit", stdout: "inherit", stderr: "inherit",
  });
  if (await child.exited !== 0) throw new Error("无法连接后台终端");
}

/** 两个入口均先握手。并发冷启动由 daemon.lock 裁决，两个调用方都等待获锁者发布端点。 */
export async function connectOrStartDaemon(opts: LaunchOptions) {
  const runDir = ensurePrivateRunDir(opts.globalHome);
  const existing = await connect(opts, runDir);
  if (existing) return { client: existing, started: false };

  const name = "pipa-" + crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const errorFile = join(runDir, name + ".error");
  const cli = Bun.main.startsWith("/$bunfs/") ? [process.execPath] : [process.execPath, Bun.main];
  const args = [...cli, "daemon-host", ...(opts.vault ? ["--vault", opts.vault] : []), ...(opts.socketPath ? ["--socket", opts.socketPath] : [])];
  const screen = Bun.spawn([screenBinary(), "-c", "/dev/null", "-U", "-e", "^]^]", "-D", "-m", "-S", name, ...args], {
    env: { ...screenEnv(opts.globalHome), PIPA_LAUNCH_ID: name, PI_SKIP_VERSION_CHECK: "1" },
    detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore",
  });
  screen.unref();
  try {
    const deadline = performance.now() + 20_000;
    while (performance.now() < deadline) {
      const client = await connect(opts, runDir);
      if (client) {
        const status = await client.systemStatus();
        return { client, started: status.terminalSession?.endsWith("." + name) === true, screen };
      }
      if (existsSync(errorFile)) throw new Error(readFileSync(errorFile, "utf8"));
      await Bun.sleep(80);
    }
    throw new Error("等待后台服务就绪超时，请检查本机 screen 和 daemon 的运行目录");
  } finally {
    if (existsSync(errorFile)) unlinkSync(errorFile);
  }
}
