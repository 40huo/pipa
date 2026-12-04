import type { PipaClientApi } from "../../client-api.ts";
import type { InlineExtension } from "../../host.ts";
import { pipaAskExtension } from "./pipa-ask.ts";
import { pipaStatusExtension } from "./pipa-status.ts";

/** 传给 TUI 扩展装配层的宿主对象：功能扩展只拿薄接口 client，绝不直接碰 Kernel / Vault。 */
export interface PipaExtensionHost {
  client: PipaClientApi;
  /** 仅给隐藏的 pipa-core 生命周期扩展使用。 */
  onQuit: () => Promise<void>;
}

/**
 * 构建挂载到原生 pi InteractiveMode 的 pipa 内联扩展列表。
 *
 * - `pipa-core`：隐藏生命周期扩展，在原生退出（session_shutdown: quit）时安全停掉后台运行时；
 * - `pipa-status`：footer 状态摘要 + 非提问类通知转发；
 * - `pipa-ask`：待决提问编辑器上方提示条 + `/ask` / `Alt+A` 交互作答浮层。
 * 后续每增加一项 pipa 专属能力（任务看板、Worker 实时盯盘、运维控制等），均按独立扩展在此挂入。
 */
export function createPipaExtensions(host: PipaExtensionHost): InlineExtension[] {
  const coreLifecycle: InlineExtension = {
    name: "pipa-core",
    hidden: true,
    factory: (pi) => {
      pi.on("session_shutdown", async (event) => {
        if (event.reason !== "quit") return;
        await host.onQuit();
      });
    },
  };

  return [coreLifecycle, pipaStatusExtension(host.client), pipaAskExtension(host.client)];
}
