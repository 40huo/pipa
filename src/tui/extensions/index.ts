import type { PipaClientApi } from "../../client-api.ts";
import type { InlineExtension } from "../../host.ts";
import { pipaAskExtension, type AskExtensionBridge } from "./pipa-ask.ts";
import { pipaStatusExtension } from "./pipa-status.ts";
import { SnapshotFeed } from "./snapshot-feed.ts";
import { createPipaSidebar, type PipaSidebarController } from "./sidebar/index.ts";

/** 传给 TUI 扩展装配层的宿主对象：功能扩展只拿薄接口 client，绝不直接碰 Kernel / Vault。 */
export interface PipaExtensionHost {
  client: PipaClientApi;
  /** 仅给隐藏的 pipa-core 生命周期扩展使用。 */
  onQuit?: () => Promise<void>;
  daemonPid?: number;
  /** 可选：接收侧边栏控制器，供 InteractiveMode.init() 完成后挂载真左右分栏。 */
  onSidebarReady?: (sidebar: PipaSidebarController) => void;
}

/**
 * 构建挂载到原生 pi InteractiveMode 的 pipa 内联扩展列表。
 *
 * - `pipa-core`：隐藏生命周期扩展，在原生退出（session_shutdown: quit）时安全停掉后台运行时；
 * - `pipa-status`：footer 状态摘要 + 非提问类通知转发；
 * - `pipa-ask`：待决提问编辑器上方提示条 + `/pipa:ask` / `Alt+A` 交互作答浮层；
 * - `pipa-sidebar`：右侧控制室边栏（总览 / 任务 / Workers 实时盯盘），宽屏常驻真分栏、窄屏退化抽屉。
 */
export function createPipaExtensions(host: PipaExtensionHost): InlineExtension[] {
  const coreLifecycle: InlineExtension = {
    name: "pipa-core",
    hidden: true,
    factory: (pi) => {
      pi.on("session_shutdown", async (event) => {
        if (event.reason !== "quit") return;
        await host.onQuit?.();
      });
    },
  };

  const snapshots = new SnapshotFeed(host.client);
  const askBridge: AskExtensionBridge = {};
  const sidebar = createPipaSidebar(host.client, askBridge, snapshots);
  host.onSidebarReady?.(sidebar);

  return [
    ...(host.onQuit ? [coreLifecycle] : []),
    pipaStatusExtension(host.client, snapshots, host.daemonPid),
    pipaAskExtension(host.client, askBridge, snapshots),
    sidebar.extension,
  ];
}
