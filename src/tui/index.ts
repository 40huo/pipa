import { mkdirSync } from "node:fs";
import { discoverVault, PIPA_HOME } from "../config.ts";
import { PipaDaemonClient } from "../daemon/client.ts";
import { connectOrStartDaemon } from "../daemon/launch.ts";
import { canonicalVaultPath } from "../daemon/lock.ts";
import { startSocketTui, type SocketTuiClient } from "./app.ts";
import type { TuiConnStatus } from "./chat-pane.ts";
import { runVaultOnboarding } from "./onboarding.ts";

/**
 * 终端 TUI 入口：作为纯 Unix socket 客户端连接（或拉起）无头 daemon。
 * 退出 TUI 仅断开 socket，后台日程、Router 与 Worker 继续运行。
 */
export async function runTuiMode(opts: { vaultArg?: string; envVault?: string; globalHome?: string } = {}): Promise<void> {
  const globalHome = opts.globalHome ?? PIPA_HOME;
  const discovered = discoverVault({ cliArg: opts.vaultArg, envVault: opts.envVault, globalHome });
  const { client: bootstrap } = await connectOrStartDaemon({ globalHome, vault: discovered?.vault });

  let socketPath: string;
  let initialStatus;
  try {
    initialStatus = await bootstrap.systemStatus();
    socketPath = initialStatus.socketPath;
    const explicit = discovered?.source === "arg" || discovered?.source === "env";
    if (!initialStatus.vault || explicit) {
      const vault = discovered?.vault ?? (await runVaultOnboarding());
      if (!vault) return;
      if (canonicalVaultPath(vault) !== initialStatus.vault) {
        mkdirSync(vault, { recursive: true });
        initialStatus = await bootstrap.selectVault(vault);
      }
    }
  } finally {
    bootstrap.disconnect();
  }

  const statusListeners = new Set<(status: TuiConnStatus) => void>();
  const daemonClient = new PipaDaemonClient({
    socketPath,
    clientName: "pipa-tui",
    autoReconnect: true,
    onStatusChange: (status) => {
      for (const fn of statusListeners) fn(status);
    },
  });

  await daemonClient.connect();
  initialStatus = await daemonClient.systemStatus();

  const tuiClient: SocketTuiClient = Object.assign(daemonClient, {
    onConnectionStatus(handler: (status: TuiConnStatus) => void) {
      statusListeners.add(handler);
      return () => statusListeners.delete(handler);
    },
  });

  const handle = await startSocketTui({
    client: tuiClient,
    initialStatus,
  });

  const onSignal = () => {
    void handle.stop();
  };
  process.once("SIGTERM", onSignal);
  try {
    await handle.exited;
  } finally {
    process.removeListener("SIGTERM", onSignal);
    daemonClient.disconnect();
  }
}
