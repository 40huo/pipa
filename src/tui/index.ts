import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { bootRuntime, type PipaRuntime } from "../boot.ts";
import { Bus } from "../bus.ts";
import { createLocalClientApi } from "../client-api.ts";
import { discoverVault, migrateLegacyIfNeeded, PIPA_HOME, vaultRuntimeDir } from "../config.ts";
import { attachInteractiveSidebar, InteractiveMode, type InteractiveModeOptions, type Terminal } from "../host.ts";
import { LogCapture } from "../logger.ts";
import { ensureVault } from "../template.ts";
import { createPipaExtensions } from "./extensions/index.ts";
import type { PipaSidebarController } from "./extensions/sidebar/index.ts";
import { runVaultOnboarding } from "./onboarding.ts";

export interface RunTuiOptions {
  vaultArg?: string;
  envVault?: string;
  globalHome?: string;
  /** 测试可注入假终端，避免接触真实 TTY。 */
  terminal?: Terminal;
  /** 测试可透传 InteractiveMode 选项。 */
  interactiveOptions?: Omit<InteractiveModeOptions, "terminal">;
}

/**
 * 启动 100% 原生 pi InteractiveMode 底座，并同进程托管 pipa 的 Kernel、Scheduler 与 Connectors。
 * 后续 pipa 专属 TUI 能力全部通过 src/tui/extensions/ 以 pi 扩展的形式逐步叠加。
 */
export async function runTuiMode(opts: RunTuiOptions = {}): Promise<void> {
  process.title = "pipa";
  const globalHome = opts.globalHome ?? PIPA_HOME;

  const discovered = discoverVault({ cliArg: opts.vaultArg, envVault: opts.envVault, globalHome });
  const vault = discovered?.vault ?? (await runVaultOnboarding(undefined, opts.terminal));
  if (!vault) return;

  if (existsSync(vault)) migrateLegacyIfNeeded(realpathSync(vault), globalHome);
  ensureVault(vault);
  const runtimeDir = vaultRuntimeDir(vault);

  // 将 pi InteractiveMode 内部对 getAgentDir() 的调用隔离在 <VAULT>/.pipa/pi-agent/，严守零污染 ~/.pi/agent/；
  // 同时关闭 pi 自身版本升级提示（pipa 锁定了 pi SDK 精确版本，提示 `pi update` 对用户无意义，且不影响 /login 与模型目录刷新）。
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevSkipVersionCheck = process.env.PI_SKIP_VERSION_CHECK;
  process.env.PI_CODING_AGENT_DIR = join(runtimeDir, "pi-agent");
  process.env.PI_SKIP_VERSION_CHECK = "1";

  // 接管后台 Kernel / Scheduler / Connectors 的 console.* 输出，避免污染 InteractiveMode 画面。
  const logCapture = new LogCapture();
  logCapture.setFile(join(runtimeDir, "pipa.log"));
  logCapture.install();

  let runtime: PipaRuntime | undefined;
  let cleanedUp = false;

  const restoreEnvAndLogs = () => {
    logCapture.restore();
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevSkipVersionCheck === undefined) delete process.env.PI_SKIP_VERSION_CHECK;
    else process.env.PI_SKIP_VERSION_CHECK = prevSkipVersionCheck;
  };

  const stopBackground = async (skipRouterDispose: boolean) => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      await runtime?.stop({ skipRouterDispose });
    } catch (error) {
      logCapture.restore();
      console.error("[pipa] 退出清理异常：", error);
    } finally {
      restoreEnvAndLogs();
    }
  };

  try {
    // 在 bootRuntime() 之前先建 Bus 与薄接口，保证扩展工厂阶段即可安全订阅且不漏首启后台事件。
    const bus = new Bus();
    const client = createLocalClientApi({ bus, getRuntime: () => runtime });
    let sidebar: PipaSidebarController | undefined;
    const extensions = createPipaExtensions({
      client,
      // 由 AgentSessionRuntime.dispose() 触发 session_shutdown(quit)，Router 会话由 runtimeHost 自己释放。
      onQuit: () => stopBackground(true),
      onSidebarReady: (ctrl) => {
        sidebar = ctrl;
      },
    });

    runtime = await bootRuntime({
      vault,
      globalHome,
      bus,
      interactive: true,
      deferBackground: true,
      routerExtensions: extensions,
    });
    logCapture.setClock(runtime.clock);

    const runtimeHost = runtime.kernel.routerRuntimeHost();
    if (!runtimeHost) {
      throw new Error("未能创建交互式 Router 会话运行时");
    }

    const mode = new InteractiveMode(runtimeHost, {
      ...opts.interactiveOptions,
      ...(opts.terminal ? { terminal: opts.terminal } : {}),
    });

    // 先完成 InteractiveMode 初始化与事件订阅，挂载宽屏真分栏侧边栏，再启动后台调度与恢复扫描。
    await mode.init();
    if (sidebar) {
      const bridge = attachInteractiveSidebar(mode, sidebar.component, {
        dividerChar: (focused) => sidebar!.dividerChar(focused),
      });
      sidebar.bindBridge(bridge);
    }
    runtime.startBackground();
    await mode.run();
  } catch (error) {
    await stopBackground(false);
    throw error;
  } finally {
    await stopBackground(false);
  }
}
