import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { DaemonClientError, PipaDaemonClient } from "./client.ts";
import { ensurePrivateRunDir, resolveSocketPath } from "./lock.ts";
import { formatProtocolMismatchMessage, parseServerProtocolVersion, PROTOCOL_VERSION } from "./protocol.ts";

export interface LaunchOptions {
  globalHome: string;
  vault?: string;
  socketPath?: string;
}

interface DaemonMetaHint {
  socketPath?: string;
  pid?: number;
  protocolVersion?: number;
}

function readDaemonMeta(runDir: string): DaemonMetaHint | undefined {
  const file = join(runDir, "daemon.json");
  if (!existsSync(file)) return undefined;
  try {
    const meta = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    return {
      ...(typeof meta.socketPath === "string" ? { socketPath: meta.socketPath } : {}),
      ...(typeof meta.pid === "number" ? { pid: meta.pid } : {}),
      ...(typeof meta.protocolVersion === "number" ? { protocolVersion: meta.protocolVersion } : {}),
    };
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

function endpoint(opts: LaunchOptions, runDir: string, meta?: DaemonMetaHint): string {
  if (opts.socketPath) return resolveSocketPath("pipa", opts.globalHome, opts.socketPath);
  if (meta?.socketPath) return meta.socketPath;
  return resolveSocketPath("pipa", opts.globalHome);
}

async function connect(opts: LaunchOptions, runDir: string) {
  const meta = readDaemonMeta(runDir);
  const socketPath = endpoint(opts, runDir, meta);
  const client = new PipaDaemonClient({ socketPath, clientName: "pipa-cli", autoReconnect: false });
  try {
    await client.connect(1_000, false);
    return client;
  } catch (error) {
    client.disconnect();
    if (error instanceof DaemonClientError && error.code === "UNSUPPORTED_VERSION") {
      // 旧版 v1 daemon 握手错误不含 PID；如果 daemon.json 指向同一 socket，补充 PID 与协议版本方便人决定何时停止。
      const sameSocket = !meta?.socketPath || meta.socketPath === socketPath;
      const details = error.details && typeof error.details === "object"
        ? (error.details as Record<string, unknown>)
        : {};
      const serverProtocolVersion = parseServerProtocolVersion(error) ?? (sameSocket ? meta?.protocolVersion : undefined);
      const daemonPid = typeof details.pid === "number" ? details.pid : (sameSocket ? meta?.pid : undefined);
      throw new DaemonClientError({
        code: error.code,
        message: formatProtocolMismatchMessage({
          serverProtocolVersion,
          clientProtocolVersion: PROTOCOL_VERSION,
          daemonPid,
          rawMessage: error.message,
        }),
        details: {
          ...details,
          ...(serverProtocolVersion !== undefined ? { serverProtocolVersion } : {}),
          ...(daemonPid !== undefined ? { pid: daemonPid } : {}),
          clientProtocolVersion: PROTOCOL_VERSION,
        },
      });
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ECONNREFUSED") throw error;
  }
}

/**
 * 连接已有本机 daemon，或以纯无头脱离进程拉起一个新的 daemon（不依赖 GNU Screen / PTY）。
 * 并发冷启动由 daemon.lock 裁决，所有调用方等待获锁者发布 Unix socket 端点。
 */
export async function connectOrStartDaemon(opts: LaunchOptions) {
  const runDir = ensurePrivateRunDir(opts.globalHome);
  const existing = await connect(opts, runDir);
  if (existing) return { client: existing, started: false };

  const launchId = "pipa-" + crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const errorFile = join(runDir, launchId + ".error");
  const cli = Bun.main.startsWith("/$bunfs/") ? [process.execPath] : [process.execPath, Bun.main];
  const args = [
    ...cli,
    "daemon-host",
    ...(opts.vault ? ["--vault", opts.vault] : []),
    ...(opts.socketPath ? ["--socket", opts.socketPath] : []),
  ];
  const child = Bun.spawn(args, {
    env: { ...process.env, PIPA_HOME: opts.globalHome, PIPA_LAUNCH_ID: launchId, PI_SKIP_VERSION_CHECK: "1" },
    detached: true,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  child.unref();

  try {
    const deadline = performance.now() + 20_000;
    while (performance.now() < deadline) {
      const client = await connect(opts, runDir);
      if (client) {
        const status = await client.systemStatus();
        return { client, started: status.pid === child.pid, child };
      }
      if (existsSync(errorFile)) throw new Error(readFileSync(errorFile, "utf8"));
      await Bun.sleep(80);
    }
    throw new Error("等待后台服务就绪超时，请检查本机 daemon 运行目录与权限");
  } finally {
    if (existsSync(errorFile)) unlinkSync(errorFile);
  }
}
