import type { PipaClientApi } from "../../../client-api.ts";
import {
  Key,
  type ExtensionContext,
  type InlineExtension,
  type InteractiveSidebarBridge,
  type Theme,
} from "../../../host.ts";
import type { StateSnapshot } from "../../../contract.ts";
import type { AskExtensionBridge } from "../pipa-ask.ts";
import { SnapshotFeed } from "../snapshot-feed.ts";
import { OverviewTab } from "./overview-tab.ts";
import { SidebarDrawerComponent, SidebarShell } from "./shell.ts";
import { TasksTab } from "./tasks-tab.ts";
import type { SidebarTabContext, SidebarTabId } from "./types.ts";
import { WorkersTab } from "./workers-tab.ts";

export interface PipaSidebarController {
  /** 由 TUI 宿主装配分栏根组件时注入的侧边栏主体。 */
  readonly component: SidebarShell;
  /** 由 TUI 宿主初始化完成后注入，连接宽屏真分栏与焦点切换。 */
  bindBridge(bridge: InteractiveSidebarBridge): void;
  /** 供 Divider 按当前主题着色的帮助方法。 */
  dividerChar(focused: boolean): string;
  /** 挂载到原生 pi 扩展列表的内联扩展。 */
  readonly extension: InlineExtension;
}

/**
 * 创建 pipa 控制室右侧边栏模块（仅依赖 PipaClientApi）：
 * - 宽屏（≥110 列 + fullscreen）默认常驻右侧真分栏，不遮挡主聊天区；
 * - 窄屏（<110 列）或 regular 模式下自动退化为右侧抽屉 overlay；
 * - 注册 `Alt+B`（开关）及 `/pipa:panel`、`/pipa:tasks`、`/pipa:workers` 命令。
 */
export function createPipaSidebar(client: PipaClientApi, askBridge?: AskExtensionBridge, snapshots = new SnapshotFeed(client)): PipaSidebarController {
  let activeCtx: ExtensionContext | undefined;
  let bridge: InteractiveSidebarBridge | undefined;
  let latestSnapshot: StateSnapshot | undefined;
  let drawerOpen = false;
  let closeDrawer: (() => void) | undefined;
  let drawerRender: (() => void) | undefined;
  let snapshotError: string | undefined;
  let generation = 0;
  let unsubs: (() => void)[] = [];

  const getTheme = (): Theme | undefined => (activeCtx?.hasUI ? activeCtx.ui.theme : undefined);
  const requestRender = () => {
    bridge?.requestRender();
    drawerRender?.();
  };

  const shell = new SidebarShell({
    getTheme,
    getSnapshot: () => latestSnapshot,
    getError: () => snapshotError,
    onReleaseFocus: () => {
      if (drawerOpen) {
        closeDrawer?.();
      } else {
        bridge?.focusEditor();
      }
    },
    onRequestRender: requestRender,
  });

  const refreshSnapshot = () => snapshots.refresh();

  const openDrawer = async (ctx: ExtensionContext) => {
    if (!ctx.hasUI || drawerOpen) return;
    drawerOpen = true;
    const epoch = generation;
    try {
      await ctx.ui.custom<void>(
        (tui, _theme, _kb, done) => {
          let closed = false;
          const closeOnce = () => {
            if (closed) return;
            closed = true;
            closeDrawer = undefined;
            drawerRender = undefined;
            done();
          };
          closeDrawer = closeOnce;
          drawerRender = () => tui.requestRender();
          const drawer = new SidebarDrawerComponent(
            shell,
            closeOnce,
            () => Math.max(12, tui.terminal.rows - 2),
            () => tui.requestRender(),
          );
          return Object.assign(drawer, {
            dispose: () => {
              if (closeDrawer === closeOnce) {
                closeDrawer = undefined;
                drawerRender = undefined;
              }
              if (epoch === generation) shell.focused = false;
            },
          });
        },
        {
          overlay: true,
          overlayOptions: {
            anchor: "top-right",
            width: "84%",
            minWidth: 34,
            maxHeight: "100%",
            margin: { top: 0, right: 0, bottom: 0, left: 2 },
          },
        },
      );
    } finally {
      if (epoch === generation) {
        drawerOpen = false;
        closeDrawer = undefined;
        drawerRender = undefined;
        shell.focused = false;
      }
    }
  };

  const openOrFocusTab = async (ctx: ExtensionContext, tab?: SidebarTabId) => {
    if (tab) shell.setActiveTab(tab);
    if (bridge?.canDock()) {
      if (!bridge.isDockedOpen()) bridge.setDockedOpen(true);
      bridge.focusSidebar();
      return;
    }
    if (!drawerOpen) {
      await openDrawer(ctx);
    }
  };

  const toggleSidebar = async (ctx: ExtensionContext) => {
    if (bridge?.canDock()) {
      const next = !bridge.isDockedOpen();
      bridge.setDockedOpen(next);
      return;
    }
    if (drawerOpen) {
      closeDrawer?.();
    } else {
      await openDrawer(ctx);
    }
  };

  let tasksTab!: TasksTab;
  let workersTab!: WorkersTab;

  const tabCtx: SidebarTabContext = {
    client,
    getSnapshot: () => latestSnapshot,
    getTheme,
    requestRender,
    refreshSnapshot,
    notify: (msg, level = "info") => {
      if (activeCtx?.hasUI) activeCtx.ui.notify(msg, level);
    },
    openAsk: async (decisionId?: string) => {
      if (askBridge?.open) {
        await askBridge.open(decisionId);
      } else if (activeCtx?.hasUI) {
        activeCtx.ui.notify("请按 Alt+A 或输入 /pipa:ask 打开待决面板", "info");
      }
    },
    switchTab: (tab) => {
      shell.setActiveTab(tab);
    },
    openTask: (taskId) => {
      shell.setActiveTab("tasks");
      tasksTab.openTask(taskId);
    },
    openWorker: (taskId) => {
      shell.setActiveTab("workers");
      workersTab.selectTask(taskId);
    },
    focusSidebar: () => {
      if (bridge?.isDockedVisible()) bridge.focusSidebar();
    },
    getUiContext: () => activeCtx,
  };

  const overviewTab = new OverviewTab(tabCtx);
  tasksTab = new TasksTab(tabCtx);
  workersTab = new WorkersTab(tabCtx, () => {
    if (shell.getActiveTabId() === "workers") {
      shell.scrollView.scrollToEnd();
    }
  });
  shell.setTabs([overviewTab, tasksTab, workersTab]);

  const teardown = () => {
    generation++;
    for (const off of unsubs) off();
    unsubs = [];
    closeDrawer?.();
    closeDrawer = undefined;
    drawerOpen = false;
    shell.focused = false;
    drawerRender = undefined;
    activeCtx = undefined;
    shell.suspend();
  };

  const extension: InlineExtension = {
    name: "pipa-sidebar",
    hidden: true,
    factory: (pi) => {
      pi.registerCommand("pipa:panel", {
        description: "开关 pipa 右侧控制室边栏（Alt+B）",
        handler: async (_args, ctx) => {
          await toggleSidebar(ctx);
        },
      });

      pi.registerCommand("pipa:tasks", {
        description: "打开 pipa 任务面板并聚焦侧边栏",
        handler: async (_args, ctx) => {
          await openOrFocusTab(ctx, "tasks");
        },
      });

      pi.registerCommand("pipa:workers", {
        description: "打开 pipa Worker 实时盯盘面板",
        handler: async (_args, ctx) => {
          await openOrFocusTab(ctx, "workers");
        },
      });

      pi.registerShortcut(Key.alt("b"), {
        description: "开关 pipa 控制室侧边栏",
        handler: async (ctx) => {
          await toggleSidebar(ctx);
        },
      });

      pi.on("session_start", (_event, ctx) => {
        teardown();
        if (!ctx.hasUI) return;
        activeCtx = ctx;
        shell.resume();
        unsubs.push(snapshots.subscribe(({ snapshot, error }) => {
          snapshotError = error;
          if (snapshot !== latestSnapshot) {
            latestSnapshot = snapshot;
            if (snapshot) shell.notifySnapshot(snapshot);
          }
          requestRender();
        }));
      });

      pi.on("session_shutdown", (event) => {
        teardown();
        if ((event.reason as string) === "switch") {
          latestSnapshot = undefined;
          snapshotError = undefined;
          tasksTab.resetForVaultSwitch();
          workersTab.resetForVaultSwitch();
        }
        // /new、/resume 或轮换会复用同一个 SidebarShell 实例，仅真正退出时释放内部 Tab 订阅。
        if (event.reason === "quit") shell.dispose();
      });
    },
  };

  return {
    component: shell,
    bindBridge(nextBridge: InteractiveSidebarBridge) {
      bridge = nextBridge;
      bridge.requestRender();
    },
    dividerChar(focused: boolean) {
      const theme = getTheme();
      if (!theme) return focused ? "┃" : "│";
      return focused ? theme.fg("borderAccent", "┃") : theme.fg("borderMuted", "│");
    },
    extension,
  };
}

export { OverviewTab, SidebarDrawerComponent, SidebarShell, TasksTab, WorkersTab };
