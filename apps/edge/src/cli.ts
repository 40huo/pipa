// pipa-edge 常驻守护进程 CLI：出站反向隧道 (/edge/ws) + 本地 Obsidian Vault 实时双向同步
import { watch, type FSWatcher } from "node:fs";
import { mkdir } from "node:fs/promises";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { LocalEdgeExecutor } from "./executor.ts";
import { HttpVaultSyncRemote } from "./http-remote.ts";
import { EdgeTunnelClient } from "./tunnel.ts";
import { VaultSyncEngine } from "./vault-sync-engine.ts";

export interface EdgeCliConfig {
  endpoint: string;
  token?: string;
  nodeId: string;
  vaultDir?: string;
  allowedRoots: string[];
  shellEnabled: boolean;
  syncIntervalMs: number;
}

export function buildEdgeWsUrl(endpoint: string, nodeId: string, token?: string): string {
  const base = endpoint.replace(/\/+$/, "").replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
  const params = new URLSearchParams({ nodeId });
  if (token) params.set("token", token);
  return `${base}/edge/ws?${params.toString()}`;
}

export function parseEdgeCliArgs(
  argv: string[],
  env: Record<string, string | undefined> = {},
): EdgeCliConfig | "help" {
  let endpoint = env.PIPA_ENDPOINT ?? "http://127.0.0.1:7421";
  let token = env.PIPA_MASTER_SECRET || undefined;
  let nodeId = env.PIPA_EDGE_NODE_ID ?? hostname().replace(/[^a-zA-Z0-9._-]/g, "-") ?? "local-edge";
  let vaultDir = env.PIPA_VAULT_DIR || undefined;
  const allowedRoots: string[] = [];
  let shellEnabled = false;
  let syncIntervalMs = 30_000;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") return "help";
    if (arg === "--endpoint" && argv[i + 1]) {
      endpoint = argv[++i]!;
    } else if (arg === "--token" && argv[i + 1]) {
      token = argv[++i]!;
    } else if (arg === "--node-id" && argv[i + 1]) {
      nodeId = argv[++i]!;
    } else if (arg === "--vault" && argv[i + 1]) {
      vaultDir = resolve(argv[++i]!);
    } else if (arg === "--allow-root" && argv[i + 1]) {
      allowedRoots.push(resolve(argv[++i]!));
    } else if (arg === "--shell") {
      shellEnabled = true;
    } else if (arg === "--sync-interval" && argv[i + 1]) {
      const sec = Number(argv[++i]!);
      if (Number.isFinite(sec) && sec >= 2) syncIntervalMs = sec * 1000;
    }
  }

  if (vaultDir && !allowedRoots.includes(vaultDir)) {
    allowedRoots.unshift(vaultDir);
  }
  if (allowedRoots.length === 0) {
    allowedRoots.push(process.cwd());
  }

  return {
    endpoint,
    token,
    nodeId,
    vaultDir,
    allowedRoots,
    shellEnabled,
    syncIntervalMs,
  };
}

export interface RunningEdgeAgent {
  stop: () => Promise<void>;
  triggerSync: () => Promise<void>;
}

/** 启动 pipa-edge 运行时（可供 CLI 主入口与端到端测试复用） */
export async function startEdgeAgent(
  cfg: EdgeCliConfig,
  opts: {
    log?: (msg: string) => void;
    autoReconnect?: boolean;
  } = {},
): Promise<RunningEdgeAgent> {
  const log = opts.log ?? ((m) => console.log(`[pipa-edge:${cfg.nodeId}] ${m}`));

  const executor = new LocalEdgeExecutor({
    allowedRoots: cfg.allowedRoots,
    obsidianVault: Boolean(cfg.vaultDir),
    shellEnabled: cfg.shellEnabled,
  });

  let syncEngine: VaultSyncEngine | null = null;
  let fsWatcher: FSWatcher | null = null;
  let syncInterval: ReturnType<typeof setInterval> | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let activeSyncPromise: Promise<void> | null = null;
  let syncQueued = false;

  const runSync = async (): Promise<void> => {
    if (!syncEngine) return;
    if (activeSyncPromise) {
      syncQueued = true;
      await activeSyncPromise;
      if (syncQueued) {
        syncQueued = false;
        await runSync();
      }
      return;
    }
    const exec = (async () => {
      try {
        const report = await syncEngine.syncOnce();
        const total =
          report.pulled.length +
          report.pushed.length +
          report.autoMerged.length +
          report.conflicts.length;
        if (total > 0) {
          log(
            `同步完成：下拉 ${report.pulled.length}，上推 ${report.pushed.length}，自动合并 ${report.autoMerged.length}，冲突另存 ${report.conflicts.length}`,
          );
        }
      } catch (err) {
        log(`Vault 同步异常：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        activeSyncPromise = null;
      }
    })();
    activeSyncPromise = exec;
    await exec;
    if (syncQueued) {
      syncQueued = false;
      await runSync();
    }
  };

  const scheduleSync = () => {
    if (!syncEngine) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void runSync();
    }, 300);
    debounceTimer.unref?.();
  };

  if (cfg.vaultDir) {
    await mkdir(cfg.vaultDir, { recursive: true });
    const remote = new HttpVaultSyncRemote({ endpoint: cfg.endpoint, token: cfg.token });
    syncEngine = new VaultSyncEngine({ vaultRoot: cfg.vaultDir, remote });
    await runSync();

    try {
      fsWatcher = watch(cfg.vaultDir, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        const name = String(filename);
        if (name.includes(".pipa-sync.sqlite") || name.includes(".pipa-tmp-")) return;
        if (!name.endsWith(".md")) return;
        scheduleSync();
      });
    } catch (err) {
      log(`文件监听降级为定时轮询：${err instanceof Error ? err.message : String(err)}`);
    }

    syncInterval = setInterval(() => {
      void runSync();
    }, cfg.syncIntervalMs);
    syncInterval.unref?.();
  }

  const tunnel = new EdgeTunnelClient({
    wsUrl: buildEdgeWsUrl(cfg.endpoint, cfg.nodeId, cfg.token),
    nodeId: cfg.nodeId,
    executor,
    autoReconnect: opts.autoReconnect ?? true,
    onBbDelta: () => scheduleSync(),
    onStateChange: (connected) => {
      log(connected ? `已连接云端反向隧道 -> ${cfg.endpoint}` : "隧道连接已断开，等待自动重连...");
    },
  });
  tunnel.connect();

  return {
    triggerSync: runSync,
    stop: async () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      if (syncInterval) clearInterval(syncInterval);
      fsWatcher?.close();
      tunnel.close();
      syncEngine?.close();
    },
  };
}

function printHelp(): void {
  console.log(`用法：bun run v2:edge [选项]

选项：
  --endpoint <url>        Pipa v2 后端地址（默认 http://127.0.0.1:7421，或 PIPA_ENDPOINT）
  --token <secret>        Bearer 鉴权令牌（或 PIPA_MASTER_SECRET）
  --node-id <id>          本地节点 ID（默认本机主机名，或 PIPA_EDGE_NODE_ID）
  --vault <dir>           开启本地 Obsidian Vault 实时双向同步（或 PIPA_VAULT_DIR）
  --allow-root <dir>      允许 Focus 通过 edge_exec 访问的本地白名单目录（可多次指定）
  --shell                 显式允许本机 shell.exec（默认关闭以保证纵深安全）
  --sync-interval <sec>   Vault 兜底轮询周期（秒，默认 30）
  -h, --help              显示此帮助`);
}

if (import.meta.main) {
  const parsed = parseEdgeCliArgs(process.argv.slice(2), process.env);
  if (parsed === "help") {
    printHelp();
    process.exit(0);
  }
  const agent = await startEdgeAgent(parsed);
  const shutdown = async () => {
    await agent.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}
