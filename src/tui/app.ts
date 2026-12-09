import { existsSync, mkdirSync } from "node:fs";
import type { PipaFullClientApi } from "../client-api.ts";
import type { DaemonStatusInfo, RouterInfo } from "../contract.ts";
import { expandHome } from "../config.ts";
import {
  createTuiTheme,
  HStack,
  Key,
  matchesKey,
  ProcessTerminal,
  SIDEBAR_SPLIT_MIN_WIDTH,
  TuiAltScreen,
  type Component,
  type InteractiveSidebarBridge,
  type SlashCommand,
  type Terminal,
  type Theme,
} from "../host.ts";
import { createPipaExtensions } from "./extensions/index.ts";
import type { PipaSidebarController } from "./extensions/sidebar/index.ts";
import { RouterChatPane, type TuiConnStatus } from "./chat-pane.ts";
import { TuiExtensionHost } from "./ui-host.ts";

export interface SocketTuiClient extends PipaFullClientApi {
  systemStatus(): Promise<DaemonStatusInfo>;
  selectVault?(vault: string): Promise<DaemonStatusInfo>;
  shutdownDaemon?(): Promise<{ ok: boolean }>;
  onConnectionStatus?(handler: (status: TuiConnStatus) => void): () => void;
}

export interface SocketTuiOptions {
  client: SocketTuiClient;
  terminal?: Terminal;
  theme?: Theme;
  initialStatus?: DaemonStatusInfo;
  /** 测试或调用方可注入退出回调。 */
  onExit?: () => void;
}

export interface SocketTuiHandle {
  readonly tui: TuiAltScreen;
  readonly sidebarBridge: InteractiveSidebarBridge;
  readonly sidebar: PipaSidebarController;
  readonly chatPane: RouterChatPane;
  readonly exited: Promise<void>;
  stop(): Promise<void>;
}

type VaultIdentity = Partial<Pick<DaemonStatusInfo, "vault" | "vaultId" | "setup">>;

function sameVault(a?: VaultIdentity, b?: VaultIdentity): boolean {
  if (!a || !b) return false;
  if (a.vaultId && b.vaultId) return a.vaultId === b.vaultId;
  if (a.vault && b.vault) return a.vault === b.vault;
  if (a.setup && b.setup) return true;
  return false;
}

/** 竖直分隔线组件：在 HStack 中占 1 列，填满当前视口高度。 */
class VerticalDivider implements Component {
  private readonly getHeight: () => number;
  private readonly renderChar: () => string;

  constructor(
    getHeight: () => number,
    renderChar: () => string,
  ) {
    this.getHeight = getHeight;
    this.renderChar = renderChar;
  }
  invalidate(): void {}
  render(_width: number): readonly string[] {
    const rows = Math.max(1, this.getHeight());
    const ch = this.renderChar();
    return Array.from({ length: rows }, () => ch);
  }
}

/**
 * 纯 Unix socket 客户端 TUI 控制室：
 * - 左侧为 Router 对话流与 Editor 输入框，右侧为复用 pipa-sidebar 的常驻真分栏（窄屏退化为右侧抽屉）；
 * - 所有数据与实时事件走 PipaFullClientApi（生产为 PipaDaemonClient，单测可注入内存假实现）；
 * - 退出仅断开终端连接，不停止后台 daemon（除非用户显式执行 /shutdown）。
 */
export async function startSocketTui(opts: SocketTuiOptions): Promise<SocketTuiHandle> {
  const terminal = opts.terminal ?? new ProcessTerminal();
  const theme = opts.theme ?? createTuiTheme("dark");
  const tui = new TuiAltScreen(terminal, true);
  let status = opts.initialStatus ?? (await opts.client.systemStatus().catch(() => undefined));
  let activeVault: DaemonStatusInfo | undefined = status;
  let pendingVault: DaemonStatusInfo | undefined;
  let switchLoop: Promise<void> | undefined;
  let switchResolveGen = 0;
  let statusReadGen = 0;
  let sidebarFocused = false;
  let dockedOpen = true;
  let stopped = false;
  let routerReadGen = 0;
  let submitSeq = 0;
  let lastCtrlCAt = 0;

  let resolveExit!: () => void;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });

  const canDock = () => terminal.columns >= SIDEBAR_SPLIT_MIN_WIDTH;
  const isDockedVisible = () => dockedOpen && canDock();

  let chatPane!: RouterChatPane;
  let sidebar!: PipaSidebarController;

  const focusEditor = () => {
    sidebarFocused = false;
    if (sidebar) sidebar.component.focused = false;
    tui.setFocus(chatPane.editor);
    tui.requestRender();
  };

  const focusSidebar = () => {
    if (!isDockedVisible()) return;
    sidebarFocused = true;
    sidebar.component.focused = true;
    tui.setFocus(sidebar.component);
    tui.requestRender();
  };

  const uiHost = new TuiExtensionHost(tui, theme, {
    onChanged: () => tui.requestRender(),
    onRestoreFocus: () => {
      if (sidebarFocused && isDockedVisible()) focusSidebar();
      else focusEditor();
    },
  });

  const extensions = createPipaExtensions({
    client: opts.client,
    daemonPid: status?.pid,
    onSidebarReady: (ctrl) => {
      sidebar = ctrl;
    },
  });
  uiHost.mountExtensions(extensions);

  const sidebarBridge: InteractiveSidebarBridge = {
    canDock,
    isDockedVisible,
    isDockedOpen: () => dockedOpen,
    setDockedOpen(open: boolean) {
      dockedOpen = open;
      if (!open && sidebarFocused) focusEditor();
      tui.requestRender();
    },
    focusSidebar,
    focusEditor,
    isSidebarFocused: () => sidebarFocused,
    requestRender: () => tui.requestRender(),
  };

  const builtinCommands = (): SlashCommand[] => {
    const cmds: SlashCommand[] = [
      { name: "model", description: "查看或切换 Router 当前模型（/model [ref]）" },
      { name: "rotate", description: "手动轮换 Router 会话并写入交接摘要" },
      { name: "new", description: "开启新的 Router 会话（等同 /rotate）" },
      { name: "abort", description: "中止当前正在运行的 Router 轮次" },
      { name: "vault", description: "切换后台服务绑定的 Vault 目录（/vault <path>）" },
      { name: "quit", description: "断开 TUI 连接（后台 daemon 继续运行）" },
      { name: "exit", description: "断开 TUI 连接（等同 /quit）" },
      { name: "shutdown", description: "停止后台 daemon 服务并退出" },
    ];
    for (const ext of uiHost.commands.values()) {
      cmds.push({ name: ext.name, description: ext.description });
    }
    return cmds;
  };

  const syncRouterInfo = async (infoOverride?: RouterInfo) => {
    const gen = ++routerReadGen;
    try {
      const info = infoOverride ?? (await opts.client.router.info());
      if (stopped || gen !== routerReadGen) return;
      chatPane.applyRouterInfo(info);
      chatPane.setCommands(builtinCommands(), info.commands);
    } catch (error) {
      if (stopped || gen !== routerReadGen) return;
      uiHost.showToast(`读取 Router 状态失败：${error instanceof Error ? error.message : String(error)}`, "warning");
    }
  };

  const handleModelCommand = async (args: string) => {
    const ref = args.trim();
    if (ref) {
      try {
        await opts.client.router.setModel(ref);
        uiHost.showToast(`Router 模型已切换为 ${ref}`, "info");
        await syncRouterInfo();
      } catch (error) {
        uiHost.showToast(`切换模型失败：${error instanceof Error ? error.message : String(error)}`, "error");
      }
      return;
    }
    try {
      const list = await opts.client.router.models();
      if (!list.models.length) {
        uiHost.showToast("当前没有可用模型，请先配置模型凭据或运行 `pi auth login`", "warning");
        return;
      }
      const labels = list.models.map((m) => (m.ref === list.current ? `${m.ref}（当前）` : m.ref));
      const picked = await uiHost.ctx.ui.select("切换 Router 模型", labels);
      if (!picked) return;
      const chosen = picked.replace(/（当前）$/, "");
      await opts.client.router.setModel(chosen);
      uiHost.showToast(`Router 模型已切换为 ${chosen}`, "info");
      await syncRouterInfo();
    } catch (error) {
      uiHost.showToast(`读取模型列表失败：${error instanceof Error ? error.message : String(error)}`, "error");
    }
  };

  const handleRotateCommand = async () => {
    try {
      await opts.client.router.rotate();
      uiHost.showToast("Router 会话已轮换", "info");
      await syncRouterInfo();
    } catch (error) {
      uiHost.showToast(`轮换失败：${error instanceof Error ? error.message : String(error)}`, "error");
    }
  };

  const performVaultSwitch = async (next: DaemonStatusInfo, gen: number): Promise<void> => {
    status = next;
    activeVault = next;
    // 立即作废旧 Vault 在途的 Router 读请求，防止延迟响应覆盖新界面。
    routerReadGen++;
    chatPane.resetForVaultChange();
    chatPane.setConnection({ status: "connected", vault: next.vault, pid: next.pid });
    await uiHost.emitShutdown("switch");
    if (stopped || gen !== switchResolveGen) return;
    await uiHost.emitStart();
    if (stopped || gen !== switchResolveGen) return;
    await syncRouterInfo();
  };

  /**
   * 统一的 Vault 切换汇流入口（/vault 回执、vaultChanged 广播与断线重连共用）：
   * 同目标 Vault 自动去重，只初始化一次；期间若再次切到新 Vault，中止旧轮并按最新目标收敛。
   */
  const applyVaultChange = (rawNext: DaemonStatusInfo): Promise<void> => {
    if (stopped) return Promise.resolve();
    const next: DaemonStatusInfo = {
      ...status,
      ...rawNext,
      pid: rawNext.pid || status?.pid || 0,
    };
    statusReadGen++;
    const effective = pendingVault ?? activeVault;
    if (sameVault(effective, next)) {
      status = next;
      if (!pendingVault) activeVault = next;
      chatPane.setConnection({ status: "connected", vault: next.vault, pid: next.pid || undefined });
      return switchLoop ?? Promise.resolve();
    }
    pendingVault = next;
    switchResolveGen++;
    // 立即作废当前 Vault 在途的 Router 读取，不让旧响应趁切换空隙落屏。
    routerReadGen++;
    if (!switchLoop) {
      switchLoop = (async () => {
        try {
          while (!stopped && pendingVault) {
            const target = pendingVault;
            pendingVault = undefined;
            if (sameVault(activeVault, target)) {
              status = target;
              chatPane.setConnection({ status: "connected", vault: target.vault, pid: target.pid });
              continue;
            }
            const gen = switchResolveGen;
            await performVaultSwitch(target, gen);
          }
        } finally {
          switchLoop = undefined;
        }
      })();
    }
    return switchLoop;
  };

  const handleVaultEvent = async (ev: unknown): Promise<void> => {
    if (stopped) return;
    const payload = ev && typeof ev === "object" ? (ev as { vault?: unknown; vaultId?: unknown }) : undefined;
    const evVault = typeof payload?.vault === "string" && payload.vault ? payload.vault : undefined;
    const evVaultId = typeof payload?.vaultId === "string" && payload.vaultId ? payload.vaultId : undefined;
    if (evVault || evVaultId) {
      const next: DaemonStatusInfo = {
        instanceId: status?.instanceId ?? "",
        setup: false,
        pid: status?.pid ?? 0,
        startedAt: status?.startedAt ?? "",
        socketPath: status?.socketPath ?? "",
        ...(evVault ? { vault: evVault } : {}),
        ...(evVaultId ? { vaultId: evVaultId } : {}),
      };
      await applyVaultChange(next);
      return;
    }
    const readGen = ++statusReadGen;
    const fetched = await opts.client.systemStatus().catch(() => undefined);
    if (stopped || !fetched || readGen !== statusReadGen) return;
    await applyVaultChange(fetched);
  };

  const handleVaultCommand = async (args: string) => {
    const raw = args.trim();
    if (!raw || !opts.client.selectVault) {
      uiHost.showToast("用法：/vault <目录路径>", "info");
      return;
    }
    const target = expandHome(raw);
    try {
      if (!existsSync(target)) mkdirSync(target, { recursive: true });
      const nextStatus = await opts.client.selectVault(target);
      await applyVaultChange(nextStatus);
      uiHost.showToast(`已切换 Vault：${nextStatus.vault ?? target}`, "info");
    } catch (error) {
      uiHost.showToast(`切换 Vault 失败：${error instanceof Error ? error.message : String(error)}`, "error");
    }
  };

  const handleShutdownCommand = async () => {
    if (!opts.client.shutdownDaemon) {
      await stop();
      return;
    }
    const ok = await uiHost.ctx.ui.confirm("停止后台服务？", "将停止本机 pipa daemon，正在运行的定时日程与 Worker 也会中止。");
    if (!ok) return;
    try {
      await opts.client.shutdownDaemon();
    } catch {
      // 服务停机时 socket 可能立即关闭，视为正常退出。
    }
    await stop();
  };

  const handleSubmit = async (raw: string) => {
    const text = raw.trim();
    if (!text) return;
    chatPane.editor.addToHistory(text);
    chatPane.editor.setText("");

    if (text.startsWith("/")) {
      const spaceAt = text.indexOf(" ");
      const cmdName = (spaceAt >= 0 ? text.slice(1, spaceAt) : text.slice(1)).trim();
      const args = spaceAt >= 0 ? text.slice(spaceAt + 1).trim() : "";

      if (cmdName === "quit" || cmdName === "exit") {
        await stop();
        return;
      }
      if (cmdName === "shutdown") {
        await handleShutdownCommand();
        return;
      }
      if (cmdName === "abort") {
        try {
          await opts.client.router.abort();
          uiHost.showToast("已请求中止当前轮次", "info");
        } catch (error) {
          uiHost.showToast(error instanceof Error ? error.message : String(error), "warning");
        }
        return;
      }
      if (cmdName === "rotate" || cmdName === "new") {
        await handleRotateCommand();
        return;
      }
      if (cmdName === "model") {
        await handleModelCommand(args);
        return;
      }
      if (cmdName === "vault") {
        await handleVaultCommand(args);
        return;
      }
      const extCmd = uiHost.commands.get(cmdName);
      if (extCmd) {
        try {
          await extCmd.handler(args, uiHost.ctx);
        } catch (error) {
          uiHost.showToast(`执行 /${cmdName} 失败：${error instanceof Error ? error.message : String(error)}`, "error");
        }
        return;
      }
      // 其余命令（如 Vault 模板 /pipa:today 等）原样发给后台 Router 由 pi SDK 展开。
    }

    const vaultGen = switchResolveGen;
    const submitId = ++submitSeq;
    chatPane.setOptimisticUserMessage(text);
    try {
      await opts.client.router.message(text, "auto");
    } catch (error) {
      if (stopped || vaultGen !== switchResolveGen) return;
      if (submitId === submitSeq) {
        chatPane.setOptimisticUserMessage(undefined);
        if (!chatPane.editor.getText()) {
          chatPane.editor.setText(text);
        }
      }
      uiHost.showToast(`发送失败：${error instanceof Error ? error.message : String(error)}`, "error");
    }
  };

  chatPane = new RouterChatPane(tui, theme, uiHost, {
    onSubmit: (text) => void handleSubmit(text),
    onRequestRender: () => tui.requestRender(),
    onFocusChat: () => {
      if (sidebarFocused) focusEditor();
    },
  });
  chatPane.setConnection({ status: "connected", vault: status?.vault, pid: status?.pid });
  chatPane.setCommands(builtinCommands());

  const showSplit = (viewport: { width: number }) => {
    const visible = dockedOpen && viewport.width >= SIDEBAR_SPLIT_MIN_WIDTH;
    if (!visible && sidebarFocused) {
      sidebarFocused = false;
      sidebar.component.focused = false;
      tui.setFocus(chatPane.editor);
    }
    return visible;
  };

  const origSidebarMouse = sidebar.component.handleMouse.bind(sidebar.component);
  sidebar.component.handleMouse = (ev) => {
    if (ev.type === "press" && ev.button === "left" && isDockedVisible() && !uiHost.hasOverlay()) {
      focusSidebar();
    }
    return origSidebarMouse(ev);
  };

  const divider = new VerticalDivider(
    () => Math.max(1, terminal.rows),
    () => sidebar.dividerChar(sidebarFocused),
  );

  const splitRoot = new HStack(
    [
      { component: chatPane.root, basis: 0, grow: 1, shrink: 1, minSize: 52 },
      { component: divider, basis: 1, grow: 0, shrink: 0, minSize: 1, maxSize: 1, visible: showSplit },
      { component: sidebar.component, basis: 38, grow: 0, shrink: 1, minSize: 32, maxSize: 46, visible: showSplit },
    ],
    { align: "stretch" },
  );

  tui.setLayoutRoot(splitRoot);
  sidebar.bindBridge(sidebarBridge);

  const unsubs: (() => void)[] = [];

  // 全局输入监听：快捷键（Alt+A / Alt+B / Ctrl+C / Ctrl+D / Esc）与对话翻页。
  unsubs.push(
    tui.addInputListener((data) => {
      if (uiHost.hasOverlay()) return undefined;

      if (matchesKey(data, Key.ctrl("d")) && !sidebarFocused && !chatPane.editor.getText()) {
        void stop();
        return { consume: true };
      }

      if (matchesKey(data, Key.ctrl("c"))) {
        if (chatPane.isBusy()) {
          void opts.client.router.abort().catch(() => {});
          uiHost.showToast("已中止当前轮次（再按一次 Ctrl+C 断开 TUI）", "info");
          lastCtrlCAt = Date.now();
          return { consume: true };
        }
        if (chatPane.editor.getText()) {
          chatPane.editor.setText("");
          tui.requestRender();
          lastCtrlCAt = Date.now();
          return { consume: true };
        }
        if (Date.now() - lastCtrlCAt < 1500) {
          void stop();
        } else {
          lastCtrlCAt = Date.now();
          uiHost.showToast("再按一次 Ctrl+C 或输入 /quit 断开连接（后台服务继续运行）", "info");
        }
        return { consume: true };
      }

      if (matchesKey(data, Key.escape) && !sidebarFocused && chatPane.isBusy() && !chatPane.editor.getText()) {
        void opts.client.router.abort().catch(() => {});
        return { consume: true };
      }

      for (const sc of uiHost.shortcuts) {
        if (matchesKey(data, sc.key)) {
          void Promise.resolve(sc.handler(uiHost.ctx)).catch((error) => {
            uiHost.showToast(error instanceof Error ? error.message : String(error), "error");
          });
          return { consume: true };
        }
      }

      if (!sidebarFocused && chatPane.handleViewportKey(data)) {
        return { consume: true };
      }

      return undefined;
    }),
  );

  // 订阅后台 Router 实时事件与状态同步。
  unsubs.push(
    opts.client.on("router", (ev) => {
      const busy = Boolean((ev as { busy?: boolean } | undefined)?.busy);
      chatPane.setBusy(busy);
      if (!busy) void syncRouterInfo();
    }),
    opts.client.on("router_step", (ev) => {
      if ((ev as { phase?: string } | undefined)?.phase === "start") {
        chatPane.pushLiveStepStart();
      }
    }),
    opts.client.on("router_thinking", (ev) => {
      const delta = (ev as { delta?: string } | undefined)?.delta;
      if (delta) chatPane.pushLiveThinking(delta);
    }),
    opts.client.on("router_delta", (ev) => {
      const delta = (ev as { delta?: string } | undefined)?.delta;
      if (delta) chatPane.pushLiveText(delta);
    }),
    opts.client.on("router_tool", (ev) => {
      if (ev && typeof ev === "object") chatPane.pushLiveTool(ev as Parameters<RouterChatPane["pushLiveTool"]>[0]);
    }),
    opts.client.on("router_error", (ev) => {
      const message = (ev as { message?: string } | undefined)?.message ?? "Router 调用失败";
      chatPane.pushLiveError(message);
    }),
    opts.client.on("state", (ev) => {
      const changed = Boolean((ev as { vaultChanged?: boolean } | undefined)?.vaultChanged);
      if (!changed) return;
      void handleVaultEvent(ev);
    }),
  );

  if (opts.client.onConnectionStatus) {
    unsubs.push(
      opts.client.onConnectionStatus((nextStatus) => {
        chatPane.setConnection({ status: nextStatus });
        if (nextStatus === "connected") {
          void (async () => {
            const readGen = ++statusReadGen;
            const fetched = await opts.client.systemStatus().catch(() => undefined);
            if (stopped || !fetched || readGen !== statusReadGen) return;
            if (!sameVault(activeVault, fetched)) {
              await applyVaultChange(fetched);
              return;
            }
            status = fetched;
            chatPane.setConnection({ status: "connected", vault: fetched.vault, pid: fetched.pid });
            await syncRouterInfo();
          })();
        }
      }),
    );
  }

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    pendingVault = undefined;
    switchResolveGen++;
    statusReadGen++;
    routerReadGen++;
    for (const off of unsubs.splice(0)) off();
    await uiHost.emitShutdown("quit");
    tui.stop({ preserveScreen: false });
    opts.onExit?.();
    resolveExit();
  };

  tui.start();
  tui.setFocus(chatPane.editor);
  await uiHost.emitStart();
  await syncRouterInfo();
  tui.requestRender(true);

  return {
    tui,
    sidebarBridge,
    sidebar,
    chatPane,
    exited,
    stop,
  };
}
