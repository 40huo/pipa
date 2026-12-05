import { join } from "node:path";
import { bootRuntime, type BootOptions, type PipaRuntime } from "../boot.ts";
import type { Bus } from "../bus.ts";
import { createLocalClientApi } from "../client-api.ts";
import { attachInteractiveSidebar, createDaemonInteractiveMode, type InteractiveMode } from "../host.ts";
import { LogCapture } from "../logger.ts";
import { createPipaExtensions } from "./extensions/index.ts";
import type { PipaSidebarController } from "./extensions/sidebar/index.ts";

export interface DaemonTerminal {
  session: string;
  detach(): void;
}

export interface DaemonRuntime extends PipaRuntime {
  openTerminal?(): Promise<void>;
}

/** 同一 Router 可先服务桌面端，首次连接终端时再挂原生界面与侧栏。 */
export async function bootDaemonVault(opts: BootOptions & { bus: Bus }, terminal?: DaemonTerminal): Promise<DaemonRuntime> {
  if (!terminal) return bootRuntime(opts);
  const { bus } = opts;
  let runtime: PipaRuntime | undefined;
  let sidebar: PipaSidebarController | undefined;
  const extensions = createPipaExtensions({
    client: createLocalClientApi({ bus, getRuntime: () => runtime }),
    daemonPid: process.pid,
    onSidebarReady: (ctrl) => { sidebar = ctrl; },
  });
  runtime = await bootRuntime({ ...opts, interactive: true, routerExtensions: extensions, deferBackground: true });
  const rt = runtime;
  const host = rt.kernel.routerRuntimeHost();
  if (!host) {
    await rt.stop();
    throw new Error("无法创建原生 Router 会话");
  }
  const bindHeadless = async () => {
    host.setBeforeSessionInvalidate(undefined);
    host.setRebindSession((session) => session.bindExtensions({}));
    await host.session.bindExtensions({});
  };
  try {
    await bindHeadless();
    rt.startBackground();
  } catch (error) {
    await rt.stop();
    throw error;
  }

  let mode: InteractiveMode | undefined;
  const log = new LogCapture();
  const stopView = () => {
    mode?.stop();
    mode = undefined;
    log.restore();
  };
  const openTerminal = async () => {
    if (mode) return;
    process.env.PI_CODING_AGENT_DIR = join(rt.runtimeDir, "pi-agent");
    log.setFile(join(rt.runtimeDir, "pipa.log"));
    log.setClock(rt.clock);
    log.install();
    try {
      mode = createDaemonInteractiveMode(host, terminal.detach);
      await mode.init();
      if (sidebar) {
        sidebar.bindBridge(attachInteractiveSidebar(mode, sidebar.component, {
          dividerChar: (focused) => sidebar!.dividerChar(focused),
        }));
      }
      void mode.run().catch((error: unknown) => {
        console.error("[pipa] 终端交互异常", error);
        terminal.detach();
        stopView();
        void bindHeadless().catch((cause) => console.error("[pipa] 恢复会话失败", cause));
      });
    } catch (error) {
      stopView();
      await bindHeadless();
      throw error;
    }
  };
  return {
    ...rt,
    openTerminal,
    async stop() {
      if (mode) terminal.detach();
      stopView();
      try {
        await rt.stop({ skipRouterDispose: true });
      } finally {
        await host.dispose();
      }
    },
  };
}
