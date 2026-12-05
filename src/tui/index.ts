import { mkdirSync } from "node:fs";
import { discoverVault, PIPA_HOME } from "../config.ts";
import type { DaemonStatusInfo } from "../contract.ts";
import { attachScreen, connectOrStartDaemon } from "../daemon/launch.ts";
import { canonicalVaultPath } from "../daemon/lock.ts";
import { runVaultOnboarding } from "./onboarding.ts";

export async function runTuiMode(opts: { vaultArg?: string; envVault?: string; globalHome?: string } = {}): Promise<void> {
  const globalHome = opts.globalHome ?? PIPA_HOME;
  const discovered = discoverVault({ cliArg: opts.vaultArg, envVault: opts.envVault, globalHome });
  const { client } = await connectOrStartDaemon({ globalHome, vault: discovered?.vault });
  let session: string;
  try {
    const status = await client.systemStatus();
    if (!status.terminalSession) throw new Error("运行中的 daemon 版本未提供原生终端，请从 App 设置停止后台后重新启动");
    const explicit = discovered?.source === "arg" || discovered?.source === "env";
    if (!status.vault || explicit) {
      const vault = discovered?.vault ?? await runVaultOnboarding();
      if (!vault) return;
      if (canonicalVaultPath(vault) !== status.vault) {
        mkdirSync(vault, { recursive: true });
        await client.selectVault(vault);
      }
    }
    const ready = await client.call<DaemonStatusInfo>("terminal.open");
    session = ready.terminalSession!;
  } finally {
    client.disconnect();
  }
  await attachScreen(globalHome, session);
}
