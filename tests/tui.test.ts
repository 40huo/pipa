import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootRuntime, type PipaRuntime } from "../src/boot.ts";
import { Bus } from "../src/bus.ts";
import {
  createLocalClientApi,
  type ClientEventHandler,
  type ClientEventKey,
  type PipaClientApi,
} from "../src/client-api.ts";
import {
  Host,
  Key,
  stripTerminalSequences,
  type ExtensionAPI,
  type ExtensionContext,
  type InlineExtension,
  type InteractiveSidebarBridge,
  type ProgramStatus,
  type Terminal,
  type Theme,
  type TUI,
  type TuiMouseEvent,
  visibleWidth,
} from "../src/host.ts";
import { startSocketTui, type SocketTuiClient, type SocketTuiHandle } from "../src/tui/app.ts";
import { PipaDaemonClient } from "../src/daemon/client.ts";
import { startDaemon, type PipaDaemon } from "../src/daemon/server.ts";
import { makeFakeHost } from "./fixtures/fake-daemon-host.ts";
import type { DaemonStatusInfo, RouterInfo } from "../src/contract.ts";
import { createPipaExtensions } from "../src/tui/extensions/index.ts";
import { AskModalComponent, pipaAskExtension, type AskExtensionBridge } from "../src/tui/extensions/pipa-ask.ts";
import { formatPipaStatus, pipaStatusExtension } from "../src/tui/extensions/pipa-status.ts";
import { SnapshotFeed, type SnapshotFeedState } from "../src/tui/extensions/snapshot-feed.ts";
import { openTextViewer, plainViewerText, TextViewer, transcriptText } from "../src/tui/extensions/viewer.ts";
import { createPipaSidebar, OverviewTab, SidebarDrawerComponent, SidebarShell, TasksTab, WorkersTab, type PipaSidebarController } from "../src/tui/extensions/sidebar/index.ts";
import type { SidebarTabContext, SidebarTabView } from "../src/tui/extensions/sidebar/types.ts";
import { runVaultOnboarding } from "../src/tui/onboarding.ts";
import type { Assignment, CreateTaskBody, Decision, StateSnapshot, TaskDetail, TranscriptItem } from "../src/web/contract.ts";

const roots: string[] = [];

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

class FakeTerminal implements Terminal {
  columns = 100;
  rows = 30;
  kittyProtocolActive = false;
  writes: string[] = [];
  titles: string[] = [];
  progressStates: boolean[] = [];
  programStatuses: ProgramStatus[] = [];
  onInput?: (data: string) => void;
  onResize?: () => void;

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.onInput = onInput;
    this.onResize = onResize;
  }
  stop(): void {}
  click(x: number, y: number): void {
    this.onInput?.(`\x1b[<0;${x + 1};${y + 1}M`);
    this.onInput?.(`\x1b[<0;${x + 1};${y + 1}m`);
  }
  async drainInput(): Promise<void> {}
  write(data: string): void {
    this.writes.push(data);
  }
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(title: string): void {
    this.titles.push(title);
  }
  setProgress(active: boolean): void {
    this.progressStates.push(active);
  }
  setProgramStatus(status: ProgramStatus): void {
    this.programStatuses.push(status);
  }
}

describe("Socket 客户端 TUI 底座与扩展挂载", () => {
  test("runVaultOnboarding 支持确认创建目录与 Esc 取消", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-onboard-"));
    roots.push(root);
    const target = join(root, "new-vault");

    const term1 = new FakeTerminal();
    const p1 = runVaultOnboarding(target, term1);
    term1.onInput?.("\r");
    const chosen = await p1;
    expect(chosen).toBe(realpathSync(target));
    expect(existsSync(target)).toBe(true);

    const term2 = new FakeTerminal();
    const p2 = runVaultOnboarding(join(root, "cancelled-vault"), term2);
    term2.onInput?.("\x1b");
    expect(await p2).toBeUndefined();
    expect(existsSync(join(root, "cancelled-vault"))).toBe(false);
  });

  test("Socket 客户端 TUI 底座：严守工具面与 ~/.pi 零污染、宽屏分栏与鼠标切换、浮层焦点隔离、查看器与 /quit 干净断开", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-pi-base-"));
    roots.push(root);
    const vault = join(root, "vault");
    const globalHome = join(root, "global-home");
    const fakeUserPi = join(root, "user-pi-agent");
    mkdirSync(vault, { recursive: true });
    mkdirSync(fakeUserPi, { recursive: true });

    const prevOffline = process.env.PI_OFFLINE;
    process.env.PI_OFFLINE = "1";

    let runtime: PipaRuntime | undefined;
    let tuiHandle: SocketTuiHandle | undefined;

    try {
      const host = await Host.create(join(vault, ".pipa"), fakeUserPi);
      const bus = new Bus();
      runtime = await bootRuntime({
        vault,
        globalHome,
        bus,
        host,
        startScheduler: false,
      });
      const localClient = createLocalClientApi({ bus, getRuntime: () => runtime });
      const socketClient = Object.assign(localClient, {
        systemStatus: async () => ({
          instanceId: "inst-test",
          setup: false,
          vault: runtime!.vault,
          pid: 42424,
          startedAt: runtime!.clock.stamp(),
          socketPath: join(root, "pipa.sock"),
        }),
      });

      // 1. 严守工具面：Vault 模板命令带 pipa: 前缀，~/.pi/agent 零污染。
      expect(readdirSync(fakeUserPi)).toEqual([]);
      const promptNames = runtime.kernel.routerCommands().filter((c) => c.source === "prompt").map((c) => c.name);
      expect(promptNames).toEqual(expect.arrayContaining(["pipa:today", "pipa:yesterday", "pipa:status", "pipa:task"]));
      expect(promptNames.every((name) => name.startsWith("pipa:"))).toBe(true);

      // 2. 启动纯 pi-tui Socket 客户端（宽屏 128 列），右侧常驻分栏与底部状态栏同时渲染。
      const term = new FakeTerminal();
      term.columns = 128;
      tuiHandle = await startSocketTui({ client: socketClient, terminal: term });
      await Bun.sleep(60);

      const { sidebarBridge, sidebar } = tuiHandle;
      expect(sidebarBridge.canDock()).toBe(true);
      expect(sidebarBridge.isDockedVisible()).toBe(true);
      expect(term.writes.length).toBeGreaterThan(0);
      const rendered = stripTerminalSequences(term.writes.join(""));
      expect(rendered).toContain("pipa:");
      expect(rendered).toContain("Workers 0/");
      expect(rendered).toContain("1:总览");
      expect(rendered).toContain("2:任务");
      expect(rendered).toContain("42424");

      // 用真实终端鼠标序列点击两栏空白处，焦点在左右栏间切换；输入文本进入主编辑器。
      term.click(127, 15);
      expect(sidebarBridge.isSidebarFocused()).toBe(true);
      term.click(0, 15);
      expect(sidebarBridge.isSidebarFocused()).toBe(false);
      term.onInput?.("chat focus");
      await Bun.sleep(35);
      expect(stripTerminalSequences(term.writes.join(""))).toContain("chat focus");
      term.click(99, 0);
      expect(sidebarBridge.isSidebarFocused()).toBe(true);
      expect(sidebar.component.getActiveTabId()).toBe("tasks");
      term.click(20, 15);
      expect(sidebarBridge.isSidebarFocused()).toBe(false);

      // 聚焦切换与窄屏自动收起校验
      sidebarBridge.focusSidebar();
      expect(sidebarBridge.isSidebarFocused()).toBe(true);
      sidebarBridge.setDockedOpen(false);
      expect(sidebarBridge.isDockedVisible()).toBe(false);
      expect(sidebarBridge.isSidebarFocused()).toBe(false);
      sidebarBridge.setDockedOpen(true);
      term.columns = 90;
      term.onResize?.();
      await Bun.sleep(35);
      expect(sidebarBridge.canDock()).toBe(false);
      expect(sidebarBridge.isDockedVisible()).toBe(false);
      term.click(89, 15);
      expect(sidebarBridge.isSidebarFocused()).toBe(false);
      term.columns = 140;
      term.onResize?.();
      await Bun.sleep(35);
      term.click(95, 15);
      expect(sidebarBridge.isSidebarFocused()).toBe(false);
      term.click(110, 15);
      expect(sidebarBridge.isSidebarFocused()).toBe(true);
      term.click(40, 15);
      expect(sidebarBridge.isSidebarFocused()).toBe(false);

      // 3. 验证薄接口任务读写 + 实时 Router 流渲染。
      const snap = await socketClient.snapshot();
      expect(snap.setup).toBe(false);
      expect(snap.system.maxWorkers).toBeGreaterThan(0);
      const created = await socketClient.tasks.create({ title: "侧边栏集成测试任务" });
      await socketClient.tasks.setStatus(created.id, "ready");
      expect((await socketClient.tasks.get(created.id)).meta.status).toBe("ready");

      bus.emit("router", { busy: true });
      bus.emit("router_delta", { delta: "正在流式回复客户端" });
      await Bun.sleep(35);
      expect(stripTerminalSequences(term.writes.join(""))).toContain("正在流式回复客户端");
      bus.emit("router", { busy: false });
      await Bun.sleep(35);

      // 4. 浮层打开时点侧栏保留作答焦点，关闭浮层后恢复分栏点击。
      await runtime.kernel.ask({ question: "焦点测试提问", options: ["确认"], timeoutMinutes: 0 });
      term.onInput?.("\x1ba");
      await Bun.sleep(45);
      expect(stripTerminalSequences(term.writes.join(""))).toContain("[1] 确认");
      term.click(139, 15);
      expect(sidebarBridge.isSidebarFocused()).toBe(false);
      term.onInput?.("\x1b");
      await Bun.sleep(35);
      term.click(139, 15);
      expect(sidebarBridge.isSidebarFocused()).toBe(true);
      term.click(0, 15);

      // 5. 只读查看器可在浮层中打开/关闭，且不改变任务状态。
      sidebar.component.setActiveTab("tasks");
      const taskTab = sidebar.component.getActiveTab() as TasksTab;
      taskTab.openTask(created.id);
      await Bun.sleep(30);
      sidebar.component.handleInput("v");
      await Bun.sleep(45);
      expect(stripTerminalSequences(term.writes.join(""))).toContain("任务全文 · 只读");
      term.onInput?.("\x1b");
      await Bun.sleep(25);
      expect((await socketClient.tasks.get(created.id)).meta.status).toBe("ready");

      // 6. 输入 /quit 干净断开 TUI，后台运行时未被停机且 ~/.pi/agent 零污染。
      tuiHandle.chatPane.editor.setText("");
      term.onInput?.("/quit");
      term.onInput?.("\r");
      await tuiHandle.exited;
      expect((await socketClient.tasks.get(created.id)).meta.status).toBe("ready");
      expect(readdirSync(fakeUserPi)).toEqual([]);
    } finally {
      await tuiHandle?.stop();
      await runtime?.stop();
      if (prevOffline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = prevOffline;
    }
  });

  test("双客户端共用无头 daemon 切换 Vault：发起端与跟随端各只初始化一次且界面同步切换", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-tui-vault-sync-"));
    roots.push(root);
    const vaultA = join(root, "vault-alpha");
    const vaultB = join(root, "vault-beta");
    mkdirSync(vaultA, { recursive: true });
    mkdirSync(vaultB, { recursive: true });

    let daemon: PipaDaemon | undefined;
    let c1: PipaDaemonClient | undefined;
    let c2: PipaDaemonClient | undefined;
    let tui1: SocketTuiHandle | undefined;
    let tui2: SocketTuiHandle | undefined;

    const waitUntil = async (fn: () => boolean, ms = 5_000) => {
      const deadline = Date.now() + ms;
      while (!fn()) {
        if (Date.now() > deadline) throw new Error("等待双端 Vault 同步超时");
        await Bun.sleep(15);
      }
    };

    try {
      daemon = await startDaemon({
        vault: vaultB,
        globalHome: join(root, "home"),
        host: makeFakeHost(),
        startScheduler: false,
      });

      c1 = new PipaDaemonClient({ socketPath: daemon.socketPath, clientName: "tui-1", autoReconnect: false });
      c2 = new PipaDaemonClient({ socketPath: daemon.socketPath, clientName: "tui-2", autoReconnect: false });
      await c1.connect();
      await c2.connect();

      await c1.tasks.create({ title: "Beta专属任务" });
      await c1.selectVault(vaultA);
      await c1.tasks.create({ title: "Alpha专属任务" });

      const wrapCounter = (client: PipaDaemonClient) => {
        const counts = { routerInfo: 0, snapshot: 0, reset: 0 };
        const wrapped: SocketTuiClient = {
          systemStatus: () => client.systemStatus(),
          selectVault: (v) => client.selectVault(v),
          shutdownDaemon: () => client.shutdownDaemon(),
          snapshot: async () => {
            counts.snapshot++;
            return client.snapshot();
          },
          on: (type, handler) => client.on(type, handler),
          onAny: (handler) => client.onAny(handler),
          decisions: client.decisions,
          tasks: client.tasks,
          schedules: client.schedules,
          router: {
            ...client.router,
            info: async () => {
              counts.routerInfo++;
              return client.router.info();
            },
          },
        };
        return { wrapped, counts };
      };

      const w1 = wrapCounter(c1);
      const w2 = wrapCounter(c2);
      const term1 = new FakeTerminal();
      const term2 = new FakeTerminal();
      term1.columns = 128;
      term2.columns = 128;

      tui1 = await startSocketTui({ client: w1.wrapped, terminal: term1, initialStatus: await c1.systemStatus() });
      tui2 = await startSocketTui({ client: w2.wrapped, terminal: term2, initialStatus: await c2.systemStatus() });

      const spyReset = (handle: SocketTuiHandle, counts: { reset: number }) => {
        const orig = handle.chatPane.resetForVaultChange.bind(handle.chatPane);
        handle.chatPane.resetForVaultChange = () => {
          counts.reset++;
          orig();
        };
      };
      spyReset(tui1, w1.counts);
      spyReset(tui2, w2.counts);

      tui1.sidebar.component.setActiveTab("tasks");
      tui2.sidebar.component.setActiveTab("tasks");
      await waitUntil(() =>
        stripTerminalSequences(term1.writes.join("")).includes("Alpha专属任务") &&
        stripTerminalSequences(term2.writes.join("")).includes("Alpha专属任务"),
      );

      // 重置计数与屏幕缓冲，由客户端 1 发起 /vault 切换到 vault-beta。
      w1.counts.routerInfo = 0;
      w1.counts.snapshot = 0;
      w1.counts.reset = 0;
      w2.counts.routerInfo = 0;
      w2.counts.snapshot = 0;
      w2.counts.reset = 0;
      term1.writes.length = 0;
      term2.writes.length = 0;

      term1.onInput?.(`/vault ${vaultB}`);
      term1.onInput?.("\r");
      await waitUntil(() =>
        stripTerminalSequences(term1.writes.join("")).includes("Beta专属任务") &&
        stripTerminalSequences(term2.writes.join("")).includes("Beta专属任务") &&
        stripTerminalSequences(term1.writes.join("")).includes("vault-beta") &&
        stripTerminalSequences(term2.writes.join("")).includes("vault-beta"),
      );
      await Bun.sleep(80);

      // 无论广播与 RPC 回执谁先到，发起端与跟随端都只执行一次切换初始化。
      expect(w1.counts.reset).toBe(1);
      expect(w1.counts.routerInfo).toBe(1);
      expect(w2.counts.reset).toBe(1);
      expect(w2.counts.routerInfo).toBe(1);

      // 反方向由客户端 2 切回 vault-alpha，同样各自只初始化一次。
      w1.counts.routerInfo = 0;
      w1.counts.reset = 0;
      w2.counts.routerInfo = 0;
      w2.counts.reset = 0;
      term1.writes.length = 0;
      term2.writes.length = 0;

      term2.onInput?.(`/vault ${vaultA}`);
      term2.onInput?.("\r");
      await waitUntil(() =>
        stripTerminalSequences(term1.writes.join("")).includes("Alpha专属任务") &&
        stripTerminalSequences(term2.writes.join("")).includes("Alpha专属任务"),
      );
      await Bun.sleep(80);

      expect(w1.counts.reset).toBe(1);
      expect(w1.counts.routerInfo).toBe(1);
      expect(w2.counts.reset).toBe(1);
      expect(w2.counts.routerInfo).toBe(1);
    } finally {
      await tui1?.stop();
      await tui2?.stop();
      c1?.disconnect();
      c2?.disconnect();
      await daemon?.stop();
    }
  }, 15_000);

  test("Vault 切换乱序去重（广播先到 / RPC 回执先到）且旧 Vault 延迟响应不覆盖新界面", async () => {
    const makeControlledClient = (order: "broadcast-first" | "rpc-first") => {
      const bus = new Bus();
      const statusA: DaemonStatusInfo = {
        instanceId: "inst-order",
        setup: false,
        vault: "/tmp/vault-one",
        vaultId: "vault-id-1",
        pid: 9001,
        startedAt: "2026-12-09 09:00:00",
        socketPath: "/tmp/test.sock",
      };
      const statusB: DaemonStatusInfo = {
        ...statusA,
        vault: "/tmp/vault-two",
        vaultId: "vault-id-2",
      };
      let current = statusA;
      const counts = { routerInfo: 0, snapshot: 0, systemStatus: 0 };
      let delayedOldRouter: ReturnType<typeof deferred<RouterInfo>> | undefined;
      let delayedOldSnapshot: ReturnType<typeof deferred<StateSnapshot>> | undefined;
      let delayedOldTaskDetail: ReturnType<typeof deferred<TaskDetail>> | undefined;

      const snapshotFor = (st: DaemonStatusInfo): StateSnapshot => makeSnapshot({
        vault: st.vault,
        tasks: st === statusA
          ? [{ id: "T-A1", title: "旧Vault任务", status: "ready" }]
          : [{ id: "T-B1", title: "新Vault任务", status: "ready" }],
      });
      const routerInfoFor = (st: DaemonStatusInfo): RouterInfo => ({
        busy: false,
        model: st === statusA ? "mock/alpha" : "mock/beta",
        transcript: [{ role: "assistant", text: st === statusA ? "旧Vault历史消息" : "新Vault干净消息" }],
      });

      const client: SocketTuiClient = {
        systemStatus: async () => {
          counts.systemStatus++;
          return current;
        },
        selectVault: async () => {
          current = statusB;
          if (order === "broadcast-first") {
            // 模拟广播先于 RPC 回执到达（且广播不含 vault 字段，需走 systemStatus 解析）。
            bus.emit("state", { vaultChanged: true });
            await Bun.sleep(20);
            return statusB;
          }
          // 模拟 RPC 回执先到达，广播稍后才到达。
          setTimeout(() => {
            bus.emit("state", { vaultChanged: true, vault: statusB.vault, vaultId: statusB.vaultId });
          }, 15);
          return statusB;
        },
        snapshot: async () => {
          counts.snapshot++;
          if (current === statusA && delayedOldSnapshot) {
            const d = delayedOldSnapshot;
            delayedOldSnapshot = undefined;
            return d.promise;
          }
          return snapshotFor(current);
        },
        on<K extends ClientEventKey>(type: K, handler: ClientEventHandler<K>) {
          return bus.on((ev) => {
            if (ev.type !== type) return;
            handler(ev.data as never, { seq: ev.seq, t: ev.t });
          });
        },
        onAny(handler) {
          return bus.on((ev) => handler({ seq: ev.seq, type: ev.type, data: ev.data, t: ev.t }));
        },
        decisions: {
          listPending: async () => [],
          get: async () => { throw new Error("not found"); },
          answer: async () => { throw new Error("not found"); },
        },
        tasks: {
          get: async (id) => {
            if (current === statusA && delayedOldTaskDetail) {
              const d = delayedOldTaskDetail;
              delayedOldTaskDetail = undefined;
              return d.promise;
            }
            return {
              path: `${current.vault}/50-Tasks/${id}.md`,
              meta: { id, title: id === "T-A1" ? "旧Vault任务" : "新Vault任务", status: "ready" },
              body: id === "T-A1" ? "旧Vault详情正文" : "新Vault详情正文",
              assignments: [],
              artifacts: [],
              running: false,
            };
          },
          transcript: async () => [],
          artifact: async (_id, path) => ({ kind: "text", path, size: 0, text: "" }),
          artifactExport: async (_id, path) => ({ path, name: path, mime: "text/plain", size: 0, bytesBase64: "" }),
          create: async () => ({ id: "T-NEW" }),
          setStatus: async () => {},
          setOptions: async () => {},
          dispatch: async () => ({ status: "running", assignmentId: "A-1" }),
          abort: async () => {},
          message: async () => {},
        },
        router: {
          info: async () => {
            counts.routerInfo++;
            if (current === statusA && delayedOldRouter) {
              const d = delayedOldRouter;
              delayedOldRouter = undefined;
              return d.promise;
            }
            return routerInfoFor(current);
          },
          message: async () => {},
          abort: async () => {},
          rotate: async () => {},
          models: async () => ({ models: [] }),
          setModel: async () => {},
        },
        schedules: {
          list: async () => [],
          preview: async () => ({ kind: "at", valid: true, timezone: "Asia/Shanghai", occurrences: [] }),
          upsert: async () => [],
          remove: async () => [],
          toggle: async () => {},
          runNow: async () => {},
        },
      };

      return {
        bus,
        client,
        statusA,
        statusB,
        counts,
        armDelayedOldReads() {
          delayedOldRouter = deferred<RouterInfo>();
          delayedOldSnapshot = deferred<StateSnapshot>();
          delayedOldTaskDetail = deferred<TaskDetail>();
          return {
            router: delayedOldRouter,
            snapshot: delayedOldSnapshot,
            detail: delayedOldTaskDetail,
          };
        },
      };
    };

    for (const order of ["broadcast-first", "rpc-first"] as const) {
      const mock = makeControlledClient(order);
      const term = new FakeTerminal();
      term.columns = 128;
      let handle: SocketTuiHandle | undefined;
      try {
        handle = await startSocketTui({ client: mock.client, terminal: term, initialStatus: mock.statusA });
        await Bun.sleep(40);
        let resetCount = 0;
        const origReset = handle.chatPane.resetForVaultChange.bind(handle.chatPane);
        handle.chatPane.resetForVaultChange = () => {
          resetCount++;
          origReset();
        };

        // 在旧 Vault 发起在途的 router.info / snapshot / tasks.get 读取并挂起。
        handle.sidebar.component.setActiveTab("tasks");
        const taskTab = handle.sidebar.component.getActiveTab() as TasksTab;
        const delayed = mock.armDelayedOldReads();
        mock.bus.emit("router", { busy: false });
        mock.bus.emit("tasks", undefined);
        taskTab.openTask("T-A1");
        await Bun.sleep(70);

        mock.counts.routerInfo = 0;
        mock.counts.snapshot = 0;
        term.writes.length = 0;

        // 发起 /vault 切换（目标路径使用已存在的临时目录，避免在 /tmp 下新建多余目录）。
        const switchDir = mkdtempSync(join(realpathSync(tmpdir()), "pipa-vault-dir-"));
        roots.push(switchDir);
        term.onInput?.(`/vault ${switchDir}`);
        term.onInput?.("\r");
        await Bun.sleep(120);

        // 无论广播与 RPC 回执谁先到，都只初始化一次。
        expect(resetCount).toBe(1);
        expect(mock.counts.routerInfo).toBe(1);
        expect(mock.counts.snapshot).toBe(1);

        // 现在放行旧 Vault 的延迟响应：绝不能覆盖新 Vault 的对话流、任务列表或详情页。
        delayed.router.resolve({
          busy: false,
          model: "mock/alpha",
          transcript: [{ role: "assistant", text: "旧Vault延迟污染消息" }],
        });
        delayed.snapshot.resolve(makeSnapshot({
          vault: mock.statusA.vault,
          tasks: [{ id: "T-A1", title: "旧Vault延迟污染任务", status: "ready" }],
        }));
        delayed.detail.resolve({
          path: "/tmp/vault-one/50-Tasks/T-A1.md",
          meta: { id: "T-A1", title: "旧Vault延迟污染详情", status: "ready" },
          body: "旧Vault延迟污染正文",
          assignments: [],
          artifacts: [],
          running: false,
        });
        await flushMicrotasks();
        await Bun.sleep(60);

        // 强制全量重绘一次，断言最终屏幕只含新 Vault 内容，无任何旧 Vault 污染。
        term.writes.length = 0;
        handle.tui.requestRender(true);
        await Bun.sleep(40);
        const finalScreen = stripTerminalSequences(term.writes.join(""));
        expect(finalScreen).toContain("vault-two");
        expect(finalScreen).toContain("新Vault干净消息");
        expect(finalScreen).toContain("新Vault任务");
        expect(finalScreen).not.toContain("旧Vault延迟污染消息");
        expect(finalScreen).not.toContain("旧Vault延迟污染任务");
        expect(finalScreen).not.toContain("旧Vault延迟污染详情");
        expect(finalScreen).not.toContain("旧Vault延迟污染正文");
      } finally {
        await handle?.stop();
      }
    }
  });

  test("旧 Vault 发送失败回执不覆盖新 Vault 草稿，同 Vault 仅在无新草稿且同一次提交时恢复原文", async () => {
    const bus = new Bus();
    const statusA: DaemonStatusInfo = {
      instanceId: "inst-draft",
      setup: false,
      vault: "/tmp/vault-a",
      vaultId: "vault-a",
      pid: 9002,
      startedAt: "2026-12-09 09:00:00",
      socketPath: "/tmp/draft.sock",
    };
    const statusB: DaemonStatusInfo = {
      ...statusA,
      vault: "/tmp/vault-b",
      vaultId: "vault-b",
    };
    let current = statusA;
    const pendingMessages = new Map<string, ReturnType<typeof deferred<void>>>();

    const client: SocketTuiClient = {
      systemStatus: async () => current,
      selectVault: async () => {
        current = statusB;
        bus.emit("state", { vaultChanged: true, vault: statusB.vault, vaultId: statusB.vaultId });
        return statusB;
      },
      snapshot: async () => makeSnapshot({ vault: current.vault }),
      on<K extends ClientEventKey>(type: K, handler: ClientEventHandler<K>) {
        return bus.on((ev) => {
          if (ev.type !== type) return;
          handler(ev.data as never, { seq: ev.seq, t: ev.t });
        });
      },
      onAny(handler) {
        return bus.on((ev) => handler({ seq: ev.seq, type: ev.type, data: ev.data, t: ev.t }));
      },
      decisions: {
        listPending: async () => [],
        get: async () => { throw new Error("not found"); },
        answer: async () => { throw new Error("not found"); },
      },
      tasks: {
        get: async () => { throw new Error("not found"); },
        transcript: async () => [],
        artifact: async (_id, path) => ({ kind: "text", path, size: 0, text: "" }),
        artifactExport: async (_id, path) => ({ path, name: path, mime: "text/plain", size: 0, bytesBase64: "" }),
        create: async () => ({ id: "T-1" }),
        setStatus: async () => {},
        setOptions: async () => {},
        dispatch: async () => ({ status: "running", assignmentId: "A-1" }),
        abort: async () => {},
        message: async () => {},
      },
      router: {
        info: async () => ({ busy: false, transcript: [] }),
        message: (text) => {
          const d = deferred<void>();
          pendingMessages.set(text, d);
          return d.promise;
        },
        abort: async () => {},
        rotate: async () => {},
        models: async () => ({ models: [] }),
        setModel: async () => {},
      },
      schedules: {
        list: async () => [],
        preview: async () => ({ kind: "at", valid: true, timezone: "Asia/Shanghai", occurrences: [] }),
        upsert: async () => [],
        remove: async () => [],
        toggle: async () => {},
        runNow: async () => {},
      },
    };

    const term = new FakeTerminal();
    term.columns = 128;
    const switchDir = mkdtempSync(join(realpathSync(tmpdir()), "pipa-draft-vault-b-"));
    roots.push(switchDir);

    let handle: SocketTuiHandle | undefined;
    try {
      handle = await startSocketTui({ client, terminal: term, initialStatus: statusA });
      await Bun.sleep(30);

      // 1. 在 Vault A 提交消息并挂起回执，切换到 Vault B 后输入新草稿 draft-in-B，再让 A 失败：绝不覆盖 B 草稿。
      term.onInput?.("draft-from-A");
      term.onInput?.("\r");
      await flushMicrotasks();
      expect(pendingMessages.has("draft-from-A")).toBe(true);

      term.onInput?.(`/vault ${switchDir}`);
      term.onInput?.("\r");
      await Bun.sleep(60);

      term.onInput?.("draft-in-B");
      await flushMicrotasks();
      expect(handle.chatPane.editor.getText()).toBe("draft-in-B");

      pendingMessages.get("draft-from-A")!.reject(new Error("Vault A 网络超时"));
      await flushMicrotasks();
      await Bun.sleep(20);
      expect(handle.chatPane.editor.getText()).toBe("draft-in-B");

      // 清空草稿，验证同 Vault 场景。
      handle.chatPane.editor.setText("");

      // 2. 同 Vault 内提交 msg-1 挂起期间输入新草稿，msg-1 失败不得覆盖新草稿。
      term.onInput?.("msg-1");
      term.onInput?.("\r");
      await flushMicrotasks();
      term.onInput?.("typing-next");
      await flushMicrotasks();
      pendingMessages.get("msg-1")!.reject(new Error("临时失败"));
      await flushMicrotasks();
      expect(handle.chatPane.editor.getText()).toBe("typing-next");
      handle.chatPane.editor.setText("");

      // 3. 同 Vault 内连续提交 msg-2 与 msg-3，较早的 msg-2 失败不得覆盖输入框或清掉 msg-3 的发送态。
      term.onInput?.("msg-2");
      term.onInput?.("\r");
      await flushMicrotasks();
      term.onInput?.("msg-3");
      term.onInput?.("\r");
      await flushMicrotasks();
      pendingMessages.get("msg-2")!.reject(new Error("旧提交失败"));
      await flushMicrotasks();
      expect(handle.chatPane.editor.getText()).toBe("");
      pendingMessages.get("msg-3")!.resolve();
      await flushMicrotasks();

      // 4. 同 Vault 内最后一次提交失败且输入框为空时，正常恢复原文以便重发。
      term.onInput?.("msg-4");
      term.onInput?.("\r");
      await flushMicrotasks();
      pendingMessages.get("msg-4")!.reject(new Error("服务端忙"));
      await flushMicrotasks();
      expect(handle.chatPane.editor.getText()).toBe("msg-4");
    } finally {
      await handle?.stop();
    }
  });
});

function makeFakeTheme(): Theme {
  return {
    fg: (_color: string, text: string) => text,
    bg: (token: string, text: string) =>
      token === "selectedBg" ? `\x1b[44m${text}\x1b[49m` : `\x1b[48;5;236m${text}\x1b[49m`,
    bold: (text: string) => text,
    italic: (text: string) => text,
    underline: (text: string) => text,
    inverse: (text: string) => text,
    strikethrough: (text: string) => text,
    getBgAnsi: (token: string) => (token === "toolPendingBg" ? "\x1b[48;5;236m" : ""),
    getFgAnsi: () => "",
  } as unknown as Theme;
}

function makeDecision(overrides: Partial<Decision> & { id: string; question: string }): Decision {
  return {
    kind: "question",
    level: "ask",
    status: "pending",
    createdAt: "2026-12-04 09:00:00",
    ...overrides,
  };
}

function makeAssignment(overrides: Partial<Assignment> & { id: string; taskId: string }): Assignment {
  return {
    role: "worker",
    status: "running",
    createdAt: "2026-12-04 09:00:00",
    startedAt: "2026-12-04 09:00:00",
    ...overrides,
  };
}

function makeClickEvent(x: number, y: number): TuiMouseEvent {
  return {
    type: "click",
    button: "left",
    x,
    y,
    screenX: x,
    screenY: y,
    width: 72,
    height: 20,
    shift: false,
    alt: false,
    ctrl: false,
  };
}

function mountExtension(ext: InlineExtension, pi: ExtensionAPI): void {
  if (typeof ext === "function") ext(pi);
  else ext.factory(pi);
}

function makeSnapshot(overrides: Partial<StateSnapshot> = {}): StateSnapshot {
  return {
    setup: false,
    vault: "/tmp/fake-vault",
    timezone: "Asia/Shanghai",
    now: "2026-12-04 09:00:00",
    today: "2026-12-04",
    tasks: [],
    decisions: [],
    assignments: [],
    schedules: [],
    system: {
      bun: "1.3.0",
      pi: "1.6.1",
      model: "test/model",
      routerBusy: false,
      maxWorkers: 3,
      roles: [],
    },
    ...overrides,
  };
}

function createMemoryClient(initial: Partial<StateSnapshot> = {}) {
  const bus = new Bus();
  let snapshot = makeSnapshot(initial);
  const answerCalls: { id: string; answer: unknown }[] = [];
  const createCalls: CreateTaskBody[] = [];
  const statusCalls: { id: string; status: string }[] = [];
  const dispatchCalls: { id: string; input?: { instructions?: string; role?: string; fresh?: boolean } }[] = [];
  const abortCalls: string[] = [];
  const messageCalls: { id: string; text: string }[] = [];
  const taskDetails = new Map<string, TaskDetail>();
  const transcripts = new Map<string, TranscriptItem[]>();

  let answerImpl: (id: string, answer: unknown) => Promise<Decision> = async (id, answer) => {
    const found = snapshot.decisions.find((d) => d.id === id);
    if (!found) throw new Error(`待决问题 ${id} 不存在`);
    const updated: Decision = { ...found, status: "answered", answer };
    snapshot = {
      ...snapshot,
      decisions: snapshot.decisions.map((d) => (d.id === id ? updated : d)),
    };
    bus.emit("decision", updated);
    return updated;
  };

  const client: PipaClientApi = {
    async snapshot() {
      return snapshot;
    },
    on<K extends ClientEventKey>(type: K, handler: ClientEventHandler<K>) {
      return bus.on((ev) => {
        if (ev.type !== type) return;
        handler(ev.data as never, { seq: ev.seq, t: ev.t });
      });
    },
    onAny(handler) {
      return bus.on((ev) => handler({ seq: ev.seq, type: ev.type, data: ev.data, t: ev.t }));
    },
    decisions: {
      async listPending() {
        return snapshot.decisions.filter((d) => d.status === "pending");
      },
      async answer(id, answer) {
        answerCalls.push({ id, answer });
        return answerImpl(id, answer);
      },
    },
    tasks: {
      async artifact(_id, path) { return { kind: "text", path, size: 0, text: "测试产物" }; },
      async get(id) {
        const custom = taskDetails.get(id);
        if (custom) return custom;
        const found = snapshot.tasks.find((t) => t.id === id);
        if (!found) throw new Error(`找不到任务 ${id}`);
        return {
          path: `/vault/50-Tasks/${id}.md`,
          meta: { id: found.id, title: found.title, status: found.status, role: found.role, priority: found.priority },
          body: `## 摘要\n${found.title}`,
          assignments: snapshot.assignments.filter((a) => a.taskId === id),
          artifacts: [],
          running: snapshot.assignments.some((a) => a.taskId === id && a.status === "running"),
        };
      },
      async transcript(id) {
        return transcripts.get(id) ?? [];
      },
      async create(input) {
        createCalls.push(input);
        const id = `T-20261204-0${createCalls.length + 5}`;
        snapshot = {
          ...snapshot,
          tasks: [...snapshot.tasks, { id, title: input.title, status: input.dispatch ? "running" : "ready" }],
        };
        bus.emit("tasks", undefined);
        return { id };
      },
      async setStatus(id, status) {
        statusCalls.push({ id, status });
        snapshot = {
          ...snapshot,
          tasks: snapshot.tasks.map((t) => (t.id === id ? { ...t, status } : t)),
        };
        bus.emit("task", { id, meta: { id, status } });
      },
      async dispatch(id, input) {
        dispatchCalls.push({ id, input });
        return { status: "running", assignmentId: `A-${dispatchCalls.length}` };
      },
      async abort(id) {
        abortCalls.push(id);
      },
      async message(id, text) {
        messageCalls.push({ id, text });
      },
    },
  };

  return {
    bus,
    client,
    answerCalls,
    createCalls,
    statusCalls,
    dispatchCalls,
    abortCalls,
    messageCalls,
    setTaskDetail(id: string, detail: TaskDetail) {
      taskDetails.set(id, detail);
    },
    setTranscript(id: string, items: TranscriptItem[]) {
      transcripts.set(id, items);
    },
    setSnapshot(next: Partial<StateSnapshot>) {
      snapshot = { ...snapshot, ...next };
    },
    setDecisions(decisions: Decision[]) {
      snapshot = { ...snapshot, decisions };
    },
    setAnswerImpl(fn: (id: string, answer: unknown) => Promise<Decision>) {
      answerImpl = fn;
    },
    emit(type: string, data: unknown) {
      bus.emit(type, data);
    },
  };
}

interface MountedCustomOverlay {
  component: {
    render: (width: number) => string[];
    handleInput?: (data: string) => void;
    handleMouse?: (ev: unknown) => unknown;
    dispose?: () => void;
  };
  options?: { overlay?: boolean; blocked?: { kind: string; message?: string } };
  done: (val: unknown) => void;
}

function createMockPiHarness() {
  const listeners = new Map<string, ((event: unknown, ctx: ExtensionContext) => unknown)[]>();
  const commands = new Map<string, { description?: string; handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
  const shortcuts = new Map<string, { description?: string; handler: (ctx: ExtensionContext) => Promise<void> | void }>();

  const statuses = new Map<string, string | undefined>();
  const widgets = new Map<string, { content: unknown; options?: { placement?: string } }>();
  const notifications: { message: string; level: string }[] = [];
  let activeOverlay: MountedCustomOverlay | undefined;
  let renderRequests = 0;

  const theme = makeFakeTheme();
  const inputQueue: (string | undefined)[] = [];
  const selectQueue: (string | undefined)[] = [];
  const confirmQueue: boolean[] = [];
  const fakeTui = {
    terminal: { columns: 100, rows: 30 },
    requestRender: () => {
      renderRequests++;
    },
  } as unknown as TUI;

  const ctx = {
    hasUI: true,
    ui: {
      theme,
      setStatus(key: string, text: string | undefined) {
        statuses.set(key, text);
      },
      setWidget(key: string, content: unknown, options?: { placement?: string }) {
        widgets.set(key, { content, options });
      },
      notify(message: string, level = "info") {
        notifications.push({ message, level });
      },
      async input() {
        return inputQueue.shift();
      },
      async select() {
        return selectQueue.shift();
      },
      async confirm() {
        return confirmQueue.shift() ?? false;
      },
      custom<T>(
        factory: (tui: TUI, t: Theme, kb: unknown, done: (v: T) => void) => MountedCustomOverlay["component"],
        options?: MountedCustomOverlay["options"],
      ): Promise<T> {
        return new Promise<T>((resolve) => {
          const done = (v: T) => {
            if (activeOverlay?.component.dispose) activeOverlay.component.dispose();
            activeOverlay = undefined;
            resolve(v);
          };
          const component = factory(fakeTui, theme, {}, done);
          activeOverlay = { component, options, done: done as (v: unknown) => void };
        });
      },
    },
  } as unknown as ExtensionContext;

  const pi = {
    on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
    },
    registerCommand(name: string, def: { description?: string; handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) {
      commands.set(name, def);
    },
    registerShortcut(key: string, def: { description?: string; handler: (ctx: ExtensionContext) => Promise<void> | void }) {
      shortcuts.set(key, def);
    },
  } as unknown as ExtensionAPI;

  return {
    pi,
    ctx,
    theme,
    fakeTui,
    statuses,
    widgets,
    notifications,
    commands,
    shortcuts,
    inputQueue,
    selectQueue,
    confirmQueue,
    getActiveOverlay: () => activeOverlay,
    getRenderRequests: () => renderRequests,
    async emitEvent(name: string, payload: unknown = {}) {
      for (const fn of listeners.get(name) ?? []) {
        await fn(payload, ctx);
      }
    },
  };
}

describe("PipaClientApi 与 TUI 扩展（纯内存单测）", () => {
  test("createLocalClientApi 在内核就绪前即可安全订阅 Bus，就绪前调用业务方法明确报错", async () => {
    const bus = new Bus();
    const client = createLocalClientApi({ bus, getRuntime: () => undefined });

    const seen: string[] = [];
    const anySeen: string[] = [];
    const offNotif = client.on("notification", (n) => seen.push(n.text));
    const offAny = client.onAny((ev) => anySeen.push(ev.type));

    bus.emit("notification", { level: "info", title: "", text: "启动前事件", at: "2026-12-04 09:00:00" });
    expect(seen).toEqual(["启动前事件"]);
    expect(anySeen).toEqual(["notification"]);

    offNotif();
    offAny();
    bus.emit("notification", { level: "info", title: "", text: "取消订阅后", at: "2026-12-04 09:00:01" });
    expect(seen).toEqual(["启动前事件"]);
    expect(anySeen).toEqual(["notification"]);

    await expect(client.snapshot()).rejects.toThrow("pipa 内核尚未就绪");
    await expect(client.decisions.listPending()).rejects.toThrow("pipa 内核尚未就绪");
    await expect(client.decisions.answer("D-1", "是")).rejects.toThrow("pipa 内核尚未就绪");
  });

  test("formatPipaStatus 正确渲染空闲、活跃任务、待审任务与待决提醒", () => {
    const theme = makeFakeTheme();
    expect(formatPipaStatus(makeSnapshot(), theme)).toBe("pipa: Workers 0/3");

    const withActive = formatPipaStatus(
      makeSnapshot({
        tasks: [
          { id: "T-1", title: "调研", status: "doing" },
          { id: "T-2", title: "收尾", status: "todo" },
          { id: "T-3", title: "已完成", status: "done" },
        ],
      }),
      theme,
    );
    expect(withActive).toBe("pipa: Workers 0/3 · 任务 2");

    const busy = formatPipaStatus(
      makeSnapshot({
        assignments: [makeAssignment({ id: "A-1", taskId: "T-1" })],
        tasks: [{ id: "T-2", title: "验收", status: "review" }],
        decisions: [
          makeDecision({ id: "D-1", question: "Q1" }),
          makeDecision({ id: "D-2", question: "Q2", createdAt: "2026-12-04 09:01:00" }),
          makeDecision({ id: "D-3", question: "Q3", status: "answered", createdAt: "2026-12-04 08:00:00" }),
        ],
      }),
      theme,
    );
    expect(busy).toBe("pipa: Workers 1/3 · 待审 1 · 待决 2 · Alt+A");
  });

  test("pipaStatusExtension 实时更新 footer 状态、按类型分流通知并在 session_shutdown 清理订阅", async () => {
    const mem = createMemoryClient();
    const harness = createMockPiHarness();
    mountExtension(pipaStatusExtension(mem.client), harness.pi);

    await harness.emitEvent("session_start");
    await Bun.sleep(10);
    expect(harness.statuses.get("pipa")).toBe("pipa: Workers 0/3");

    // 变更状态并触发 Bus 事件，防抖后应更新 footer 状态。
    mem.setSnapshot({
      assignments: [makeAssignment({ id: "A-1", taskId: "T-1" })],
      decisions: [makeDecision({ id: "D-1", question: "选哪项？" })],
    });
    mem.emit("assignment", { id: "A-1" });
    await Bun.sleep(70);
    expect(harness.statuses.get("pipa")).toBe("pipa: Workers 1/3 · 待决 1 · Alt+A");

    // 通知转发：urgent -> error；info -> info；无 decisionId 的 ask -> warning；带 decisionId 的 ask 交给 pipa-ask 不重复弹。
    mem.emit("notification", { level: "urgent", title: "告警", text: "连接器失败", at: "2026-12-04 09:01:00" });
    mem.emit("notification", { level: "info", title: "", text: "任务已归档", at: "2026-12-04 09:01:01" });
    mem.emit("notification", { level: "ask", title: "提问", text: "由面板承载", decisionId: "D-1", at: "2026-12-04 09:01:02" });
    mem.emit("notification", { level: "ask", title: "提醒", text: "请留意外部事项", at: "2026-12-04 09:01:03" });
    expect(harness.notifications).toEqual([
      { message: "告警：连接器失败", level: "error" },
      { message: "任务已归档", level: "info" },
      { message: "提醒：请留意外部事项", level: "warning" },
    ]);

    // session_shutdown 后取消全部订阅，不再响应后续事件。
    await harness.emitEvent("session_shutdown", { reason: "new" });
    mem.emit("notification", { level: "info", title: "", text: "销毁后不该收到", at: "2026-12-04 09:02:00" });
    expect(harness.notifications).toHaveLength(3);
  });

  test("AskModalComponent 支持单选快答、鼠标点击、自由回复（含 [] 字符）、晨报 triage 滚动多选、队列切换与错误展示", async () => {
    const theme = makeFakeTheme();
    const submitted: { id: string; answer: unknown }[] = [];
    let closed = 0;
    let renders = 0;

    // 1. 单选 + 自由回复 + 多条队列切换
    const d1 = makeDecision({
      id: "D-1",
      taskId: "T-10",
      question: "是否立即发布 v0.6？",
      options: ["立即发布", "延后一天"],
      timeoutAt: "2026-12-04 12:30:00",
    });
    const d2 = makeDecision({
      id: "D-2",
      question: "请补充备注",
      createdAt: "2026-12-04 09:01:00",
    });

    const modal = new AskModalComponent([d1, d2], theme, {
      resolveTaskTitle: () => undefined,
      onAnswer: async (id, answer) => {
        submitted.push({ id, answer });
      },
      onClose: () => {
        closed++;
      },
      onRequestRender: () => {
        renders++;
      },
    });

    const lines = modal.render(72);
    const plain = lines.map(stripTerminalSequences).join("\n");
    expect(plain).toContain("是否立即发布 v0.6？");
    expect(plain).toContain("[1] 立即发布");
    expect(plain).toContain("[2] 延后一天");
    expect(plain).toContain("1/2 · [/] 切换");
    // 高亮行内部 \x1b[49m 必须续回 toolPendingBg，避免右侧边框漏底。
    const selectedLine = lines.find((l) => l.includes("\x1b[44m"));
    expect(selectedLine).toBeDefined();
    expect(selectedLine!).toContain("\x1b[48;5;236m");
    expect(selectedLine!.indexOf("\x1b[48;5;236m", selectedLine!.indexOf("\x1b[44m"))).toBeGreaterThan(0);

    // 按数字 2 快选第二项
    modal.handleInput("2");
    await Bun.sleep(5);
    expect(submitted.at(-1)).toEqual({ id: "D-1", answer: "延后一天" });

    // Tab 切到自由回复模式，输入含 '[' 与 ']' 的文本不得误切队列
    modal.handleInput("\t");
    for (const ch of "先发[灰度]") modal.handleInput(ch);
    modal.handleInput("\r");
    await Bun.sleep(5);
    expect(submitted.at(-1)).toEqual({ id: "D-1", answer: "先发[灰度]" });
    expect(modal.currentDecision()?.id).toBe("D-1");

    // 切回预设选项，鼠标点击第 1 项提交
    modal.handleInput("\t");
    const optionRow = modal.render(72).findIndex((l) => stripTerminalSequences(l).includes("[1] 立即发布"));
    expect(optionRow).toBeGreaterThan(0);
    modal.handleMouse(makeClickEvent(6, optionRow));
    await Bun.sleep(5);
    expect(submitted.at(-1)).toEqual({ id: "D-1", answer: "立即发布" });

    // ']' 切到 D-2（纯自由文本），PgUp 可切回 D-1
    modal.handleInput("]");
    expect(modal.currentDecision()?.id).toBe("D-2");
    modal.handleInput("\x1b[5~");
    expect(modal.currentDecision()?.id).toBe("D-1");
    expect(renders).toBeGreaterThan(0);

    // 2. 晨报 triage：超过 8 项时分页滚动、标题解析、Space 勾选、d 切换 dropRest、Enter 提交
    const triageIds = Array.from({ length: 10 }, (_, i) => `T-${i + 1}`);
    const triageDecision = makeDecision({
      id: "D-TRIAGE",
      kind: "triage",
      multi: true,
      question: "今天优先推进哪几个任务？",
      options: triageIds,
      createdAt: "2026-12-04 09:05:00",
    });
    const triageModal = new AskModalComponent([triageDecision], theme, {
      resolveTaskTitle: (id) => `标题-${id}`,
      onAnswer: async (id, answer) => {
        submitted.push({ id, answer });
      },
      onClose: () => {
        closed++;
      },
      onRequestRender: () => {},
    });

    const triagePlain = triageModal.render(76).map(stripTerminalSequences).join("\n");
    expect(triagePlain).toContain("晨报筛选 · 待决");
    expect(triagePlain).toContain("T-1 标题-T-1");
    expect(triagePlain).toContain("第 1-8/10 项");
    expect(triagePlain).toContain("d 其余：保留候选");

    // 勾选第 1 项，向下移动 9 次滚到第 10 项并勾选，按 d 切为置为放弃，回车提交
    triageModal.handleInput(" ");
    for (let i = 0; i < 9; i++) triageModal.handleInput("\x1b[B");
    const scrolledPlain = triageModal.render(76).map(stripTerminalSequences).join("\n");
    expect(scrolledPlain).toContain("第 3-10/10 项");
    triageModal.handleInput(" ");
    triageModal.handleInput("d");
    expect(triageModal.render(76).map(stripTerminalSequences).join("\n")).toContain("d 其余：置为放弃");
    triageModal.handleInput("\r");
    await Bun.sleep(5);
    expect(submitted.at(-1)).toEqual({
      id: "D-TRIAGE",
      answer: { selected: ["T-1", "T-10"], dropRest: true },
    });

    // 3. 提交失败时在浮层内展示中文错误且不崩，队列清空时自动关闭
    const errModal = new AskModalComponent([d1], theme, {
      resolveTaskTitle: () => undefined,
      onAnswer: async () => {
        throw new Error("已被 Web 端抢先作答");
      },
      onClose: () => {
        closed++;
      },
      onRequestRender: () => {},
    });
    errModal.handleInput("1");
    await Bun.sleep(5);
    expect(errModal.render(72).map(stripTerminalSequences).join("\n")).toContain("提交失败：已被 Web 端抢先作答");
    errModal.updatePending([]);
    expect(closed).toBe(1);
  });

  test("pipaAskExtension 提示条自动显隐、/pipa:ask 与 Alt+A 打开浮层并完整闭环提交", async () => {
    const mem = createMemoryClient({
      tasks: [{ id: "T-1", title: "整理发版清单", status: "inbox" }],
    });
    const harness = createMockPiHarness();
    mountExtension(pipaAskExtension(mem.client), harness.pi);

    expect(harness.commands.has("pipa:ask")).toBe(true);
    expect(harness.commands.has("ask")).toBe(false);
    expect(harness.shortcuts.has(Key.alt("a"))).toBe(true);

    // 初始无待决：widget 清空，调用 /pipa:ask 仅提示无待决且不弹浮层
    await harness.emitEvent("session_start");
    await Bun.sleep(10);
    expect(harness.widgets.get("pipa-ask")?.content).toBeUndefined();

    await harness.commands.get("pipa:ask")!.handler("", harness.ctx);
    expect(harness.getActiveOverlay()).toBeUndefined();
    expect(harness.notifications.at(-1)).toEqual({ message: "当前没有待决提问", level: "info" });

    // 新来一条待决提问：aboveEditor 提示条立刻挂载并展示问题摘要
    const pendingDecision = makeDecision({
      id: "D-42",
      taskId: "T-1",
      question: "确认把 T-1 安排在今天上午执行吗？",
      options: ["同意", "暂缓"],
      createdAt: "2026-12-04 09:10:00",
    });
    mem.setDecisions([pendingDecision]);
    mem.emit("decision", pendingDecision);
    await Bun.sleep(15);

    const widgetEntry = harness.widgets.get("pipa-ask");
    expect(widgetEntry?.options?.placement).toBe("aboveEditor");
    expect(typeof widgetEntry?.content).toBe("function");
    const widgetFactory = widgetEntry!.content as (tui: TUI, theme: Theme) => { render: (w: number) => string[] };
    const widgetPlain = widgetFactory(harness.fakeTui, harness.theme).render(90).map(stripTerminalSequences).join("\n");
    expect(widgetPlain).toContain("待你决定");
    expect(widgetPlain).toContain("确认把 T-1 安排在今天上午执行吗？");

    // 触发 Alt+A 快捷键打开居中 blocked 浮层，按 '1' 作答后自动通知、清空 widget 并关闭浮层
    const overlayPromise = harness.shortcuts.get(Key.alt("a"))!.handler(harness.ctx);
    await Bun.sleep(15);
    const overlay = harness.getActiveOverlay();
    expect(overlay).toBeDefined();
    expect(overlay!.options?.overlay).toBe(true);
    expect(overlay!.options?.blocked?.kind).toBe("question");

    overlay!.component.handleInput?.("1");
    await overlayPromise;

    expect(mem.answerCalls).toEqual([{ id: "D-42", answer: "同意" }]);
    expect(harness.getActiveOverlay()).toBeUndefined();
    expect(harness.widgets.get("pipa-ask")?.content).toBeUndefined();
    expect(harness.notifications.at(-1)).toEqual({ message: "已提交回答", level: "info" });

    // 销毁后不再响应后续 decision 事件
    await harness.emitEvent("session_shutdown", { reason: "quit" });
    mem.setDecisions([pendingDecision]);
    mem.emit("decision", pendingDecision);
    await Bun.sleep(15);
    expect(harness.widgets.get("pipa-ask")?.content).toBeUndefined();
  });
});

describe("TUI 交付检查只读查看器", () => {
  const noop = () => {};
  function context(snapshot: StateSnapshot, client: PipaClientApi, harness: ReturnType<typeof createMockPiHarness>): SidebarTabContext {
    return {
      client, getSnapshot: () => snapshot, getTheme: makeFakeTheme, requestRender: noop,
      refreshSnapshot: async () => {}, notify: (msg, level) => harness.ctx.ui.notify(msg, level),
      openAsk: async () => {}, switchTab: noop, openTask: noop, openWorker: noop, focusSidebar: noop,
      getUiContext: () => harness.ctx,
    };
  }

  test("全文查看器有界滚动、搜索、翻页、缩放和输入焦点，中文长行不越宽", () => {
    let rows = 12;
    let closed = false;
    const text = Array.from({ length: 80 }, (_, i) => `第${i}行 ${i === 60 ? "目标位置" : "中文 🐈 内容"}`).join("\n");
    const viewer = new TextViewer("全文", text, makeFakeTheme(), () => rows, noop, () => { closed = true; });
    expect(viewer.render(42)).toHaveLength(12);
    viewer.handleInput("\x1b[6~");
    viewer.render(42);
    expect(viewer.scrollView.scrollTop).toBeGreaterThan(0);
    viewer.handleInput("/");
    viewer.handleInput("目标位置");
    expect(viewer.render(42).map(stripTerminalSequences).join("\n")).toContain("搜索 /");
    viewer.handleInput("\r");
    const searched = viewer.render(42).map(stripTerminalSequences).join("\n");
    expect(searched).toContain("目标位置");
    expect(searched).toContain("搜索 1/1");
    viewer.handleInput("\x1b[F");
    expect(viewer.render(42).join("\n")).toContain("第79行");
    viewer.handleMouse({ ...makeClickEvent(2, 3), type: "wheel", wheelDelta: -4 });
    viewer.render(42);
    expect(viewer.scrollView.scrollTop).toBeLessThan(70);
    viewer.handleInput("\x1b[H");
    viewer.render(42);
    expect(viewer.scrollView.scrollTop).toBe(0);
    rows = 5;
    viewer.invalidate();
    const narrow = viewer.render(9);
    expect(narrow).toHaveLength(5);
    expect(narrow.every((line) => visibleWidth(line) <= 9)).toBe(true);
    rows = 1;
    expect(viewer.render(1)).toHaveLength(1);
    viewer.handleInput("\x1b");
    expect(closed).toBe(true);
  });

  test("搜索 n/N 循环命中、无结果可取消，输入中失焦不丢草稿", () => {
    const text = Array.from({ length: 50 }, (_, i) => `第${i}行${i === 5 || i === 35 ? "命中" : ""}`).join("\n");
    const viewer = new TextViewer("搜索", text, makeFakeTheme(), () => 8, noop, noop);
    viewer.render(60);
    viewer.handleInput("/");
    viewer.handleInput("命中");
    viewer.focused = false;
    viewer.focused = true;
    expect(viewer.render(60).map(stripTerminalSequences).join("\n")).toContain("搜索 / 命中");
    viewer.handleInput("\r");
    expect(viewer.scrollView.scrollTop).toBe(5);
    viewer.handleInput("n");
    expect(viewer.scrollView.scrollTop).toBe(35);
    viewer.handleInput("n");
    expect(viewer.scrollView.scrollTop).toBe(5);
    viewer.handleInput("N");
    expect(viewer.scrollView.scrollTop).toBe(35);
    viewer.handleInput("/");
    viewer.handleInput("不存在");
    viewer.handleInput("\r");
    expect(viewer.render(60).map(stripTerminalSequences).join("\n")).toContain("搜索 0/0");
    viewer.handleInput("/");
    viewer.handleInput("\x1b");
    expect(viewer.render(60).map(stripTerminalSequences).join("\n")).not.toContain("搜索 / ");
  });

  test("产物与转录中的 ANSI/OSC/控制字符不执行，完整转录保留工具参数和结果", () => {
    const unsafe = "正常\x1b[2J\x1b]52;c;secret\x07正文\x1b]8;;https://evil\x07链接\x1b]8;;\x07\x00";
    const clean = plainViewerText(unsafe);
    expect(clean).toContain("正常");
    expect(clean).toContain("正文");
    expect(clean).not.toContain("\x1b");
    expect(clean).not.toContain("\x07");
    expect(clean).not.toContain("secret");
    const text = transcriptText([
      { role: "assistant", text: "完成", thinking: "已有思考", calls: [{ id: "c1", name: "write", args: "完整参数" }] },
      { role: "toolResult", text: "完整工具输出", toolCallId: "c1", toolName: "write", isError: true },
    ]);
    expect(text).toContain("完整参数");
    expect(text).toContain("完整工具输出");
    expect(text).toContain("已有思考");
    expect(text).toContain("失败");
  });

  test("任务全文和执行记录不受侧栏截断影响，产物选择可到第十三项且不修改任务", async () => {
    const snapshot = makeSnapshot({ tasks: [{ id: "A", title: "待验收任务", status: "review" }] });
    const mem = createMemoryClient(snapshot);
    const body = Array.from({ length: 90 }, (_, i) => `正文行 ${i}`).join("\n");
    mem.setTaskDetail("A", { path: "50-Tasks/A.md", meta: { id: "A" }, body,
      assignments: [], running: false, artifacts: Array.from({ length: 15 }, (_, i) => `产物-${i}.md`) });
    mem.setTranscript("A", Array.from({ length: 230 }, (_, i) => ({ role: "toolResult", text: `完整记录 ${i}` })));
    const artifacts: string[] = [];
    mem.client.tasks.artifact = async (id, path) => {
      expect(id).toBe("A"); artifacts.push(path);
      return { kind: "text", path, size: 8, text: "完整产物内容" };
    };
    const harness = createMockPiHarness();
    const tab = new TasksTab(context(snapshot, mem.client, harness));
    tab.openTask("A");
    await flushMicrotasks();
    tab.handleInput("v");
    await flushMicrotasks();
    let viewer = harness.getActiveOverlay()!.component;
    viewer.render(70);
    viewer.handleInput?.("\x1b[F");
    expect(viewer.render(70).join("\n")).toContain("正文行 89");
    viewer.handleInput?.("\x1b");
    await flushMicrotasks();
    tab.handleInput("h");
    await flushMicrotasks();
    viewer = harness.getActiveOverlay()!.component;
    expect(viewer.render(70).join("\n")).toContain("完整记录 0");
    viewer.handleInput?.("\x1b[F");
    expect(viewer.render(70).join("\n")).toContain("完整记录 229");
    viewer.handleInput?.("\x1b");
    await flushMicrotasks();
    harness.selectQueue.push("13. 产物-12.md");
    tab.handleInput("a");
    await flushMicrotasks();
    viewer = harness.getActiveOverlay()!.component;
    expect(viewer.render(70).join("\n")).toContain("完整产物内容");
    expect(artifacts).toEqual(["产物-12.md"]);
    viewer.handleInput?.("\x1b");
    await flushMicrotasks();
    expect(mem.statusCalls).toHaveLength(0);
    expect(mem.dispatchCalls).toHaveLength(0);
    expect(mem.createCalls).toHaveLength(0);
    expect(mem.messageCalls).toHaveLength(0);
    expect(tab.renderBody(50).join("\n")).toContain("返回列表");
  });

  test("文本产物行可点击，二进制只显示说明，查看器退出后返回详情", async () => {
    const snapshot = makeSnapshot({ tasks: [{ id: "A", title: "A", status: "review" }] });
    const mem = createMemoryClient(snapshot);
    mem.setTaskDetail("A", { path: "A.md", meta: {}, body: "正文", assignments: [], running: false, artifacts: ["结果.bin"] });
    mem.client.tasks.artifact = async (_id, path) => ({ kind: "unsupported", path, size: 2048, reason: "不可预览的二进制文件" });
    const harness = createMockPiHarness();
    const tab = new TasksTab(context(snapshot, mem.client, harness));
    tab.openTask("A");
    await flushMicrotasks();
    const lines = tab.renderBody(60).map(stripTerminalSequences);
    const row = lines.findIndex((line) => line.includes("结果.bin"));
    expect(tab.handleBodyClick(row, 3)).toBe(true);
    await flushMicrotasks();
    expect(harness.getActiveOverlay()!.component.render(70).join("\n")).toContain("不可预览的二进制文件");
    tab.suspend();
    await flushMicrotasks();
    expect(harness.getActiveOverlay()).toBeUndefined();
    expect(tab.renderBody(60).join("\n")).toContain("返回列表");
  });

  test("Worker 完整记录从薄接口重读，不使用最近 200 项缓存，关闭后保留当前 Worker", async () => {
    const snapshot = makeSnapshot({ assignments: [makeAssignment({ id: "RUN", taskId: "A" })] });
    const mem = createMemoryClient(snapshot);
    const history: TranscriptItem[] = Array.from({ length: 250 }, (_, i) => ({ role: "assistant", text: `执行信息 ${i}` }));
    mem.setTranscript("A", history);
    const harness = createMockPiHarness();
    const tab = new WorkersTab(context(snapshot, mem.client, harness));
    tab.selectTask("A");
    await flushMicrotasks();
    expect(tab.renderBody(70).join("\n")).not.toContain("执行信息 0");
    tab.handleInput("h");
    await flushMicrotasks();
    const viewer = harness.getActiveOverlay()!.component;
    expect(viewer.render(70).join("\n")).toContain("执行信息 0");
    viewer.handleInput?.("\x1b[F");
    expect(viewer.render(70).join("\n")).toContain("执行信息 249");
    viewer.handleInput?.("\x1b");
    await flushMicrotasks();
    expect(tab.renderBody(70).join("\n")).toContain("A");
    expect(mem.statusCalls).toHaveLength(0);
    tab.dispose();
  });

  test("查看器读取失败可见，等待读取时退出不打开旧浮层，重复按键不重复开窗", async () => {
    const snapshot = makeSnapshot({ assignments: [makeAssignment({ id: "RUN", taskId: "A" })] });
    const mem = createMemoryClient(snapshot);
    const harness = createMockPiHarness();
    const pending = deferred<TranscriptItem[]>();
    let calls = 0;
    mem.client.tasks.transcript = () => { calls++; return pending.promise; };
    const tab = new WorkersTab(context(snapshot, mem.client, harness));
    tab.handleInput("h");
    tab.handleInput("h");
    expect(calls).toBe(1);
    tab.suspend();
    pending.resolve([{ role: "assistant", text: "旧输出" }]);
    await flushMicrotasks();
    expect(harness.getActiveOverlay()).toBeUndefined();
    tab.resume();
    mem.client.tasks.transcript = async () => { throw new Error("无法读取转录"); };
    tab.handleInput("h");
    await flushMicrotasks();
    expect(harness.notifications.at(-1)?.message).toContain("无法读取转录");
    expect(harness.getActiveOverlay()).toBeUndefined();
    const controller = new AbortController();
    const loadingController = new AbortController();
    const delayed = deferred<string>();
    const loading = openTextViewer(harness.ctx, "等待读取", () => delayed.promise, loadingController.signal);
    loadingController.abort();
    await loading;
    expect(harness.getActiveOverlay()).toBeUndefined();
    delayed.reject(new Error("退出后迟到的读取失败"));
    await flushMicrotasks();
    const opened = openTextViewer(harness.ctx, "只读", async () => "正文", controller.signal);
    await flushMicrotasks();
    expect(harness.getActiveOverlay()).toBeDefined();
    controller.abort();
    await opened;
    expect(harness.getActiveOverlay()).toBeUndefined();
    tab.dispose();
  });
});

describe("TUI 共享刷新与失败恢复", () => {
  const noop = () => {};
  function workerContext(snapshot: StateSnapshot, client: PipaClientApi, notices: string[] = []): SidebarTabContext {
    return {
      client, getSnapshot: () => snapshot, getTheme: makeFakeTheme, requestRender: noop,
      refreshSnapshot: async () => {}, notify: (message) => notices.push(message), openAsk: async () => {},
      switchTab: noop, openTask: noop, openWorker: noop, focusSidebar: noop, getUiContext: () => undefined,
    };
  }

  test("全部扩展共用首轮与事件快照，退出后不再扫描文件", async () => {
    const mem = createMemoryClient();
    const snapshot = mem.client.snapshot;
    let calls = 0;
    mem.client.snapshot = async () => { calls++; return snapshot(); };
    const harness = createMockPiHarness();
    for (const ext of createPipaExtensions({ client: mem.client, onQuit: async () => {} })) mountExtension(ext, harness.pi);
    await harness.emitEvent("session_start");
    await flushMicrotasks();
    expect(calls).toBe(1);
    mem.emit("task", { id: "A", meta: {} });
    mem.emit("tasks", undefined);
    mem.emit("state", undefined);
    await Bun.sleep(70);
    expect(calls).toBe(2);
    await harness.emitEvent("session_shutdown", { reason: "quit" });
    mem.emit("tasks", undefined);
    await Bun.sleep(70);
    expect(calls).toBe(2);
  });

  test("请求中变更只串行补拉，过期快照不发布，失败保留旧数据且可恢复", async () => {
    const mem = createMemoryClient();
    const reads: ReturnType<typeof deferred<StateSnapshot>>[] = [];
    mem.client.snapshot = () => { const read = deferred<StateSnapshot>(); reads.push(read); return read.promise; };
    const feed = new SnapshotFeed(mem.client);
    const seen: SnapshotFeedState[] = [];
    const off = feed.subscribe((state) => seen.push(state));
    await flushMicrotasks();
    mem.emit("task", { id: "A", meta: {} });
    mem.emit("tasks", undefined);
    const joined = feed.refresh();
    expect(reads).toHaveLength(1);
    reads[0]!.resolve(makeSnapshot({ now: "旧" }));
    await flushMicrotasks();
    expect(reads).toHaveLength(2);
    expect(seen.some((s) => s.snapshot?.now === "旧")).toBe(false);
    const latest = makeSnapshot({ now: "新" });
    reads[1]!.resolve(latest);
    await joined;
    expect(seen.at(-1)?.snapshot).toBe(latest);
    const failed = feed.refresh();
    await flushMicrotasks();
    reads[2]!.reject(new Error("读取被拒绝"));
    await failed;
    expect(seen.at(-1)?.snapshot).toBe(latest);
    expect(seen.at(-1)?.error).toContain("读取被拒绝");
    const retry = feed.refresh();
    await flushMicrotasks();
    reads[3]!.resolve(makeSnapshot({ now: "恢复" }));
    await retry;
    expect(seen.at(-1)?.error).toBeUndefined();
    expect(seen.at(-1)?.snapshot?.now).toBe("恢复");
    off();
  });

  test("退出和重开隔离旧快照，即使旧请求最后返回也不覆盖新会话", async () => {
    const mem = createMemoryClient();
    const old = deferred<StateSnapshot>();
    const next = deferred<StateSnapshot>();
    let calls = 0;
    mem.client.snapshot = () => ++calls === 1 ? old.promise : next.promise;
    const feed = new SnapshotFeed(mem.client);
    const first: SnapshotFeedState[] = [];
    const off = feed.subscribe((s) => first.push(s));
    await flushMicrotasks();
    off();
    const previousCount = first.length;
    const second: SnapshotFeedState[] = [];
    const offNext = feed.subscribe((s) => second.push(s));
    await flushMicrotasks();
    next.resolve(makeSnapshot({ now: "新会话" }));
    await flushMicrotasks();
    old.resolve(makeSnapshot({ now: "旧会话" }));
    await flushMicrotasks();
    expect(first).toHaveLength(previousCount);
    expect(second.at(-1)?.snapshot?.now).toBe("新会话");
    expect(second.some((s) => s.snapshot?.now === "旧会话")).toBe(false);
    offNext();
  });

  test("重复打开 ask 只产生一个浮层，等待刷新时退出不弹出旧浮层", async () => {
    const mem = createMemoryClient({ decisions: [makeDecision({ id: "D", question: "问题" })] });
    const harness = createMockPiHarness();
    mountExtension(pipaAskExtension(mem.client), harness.pi);
    await harness.emitEvent("session_start");
    await flushMicrotasks();
    let overlays = 0;
    const custom = harness.ctx.ui.custom.bind(harness.ctx.ui);
    harness.ctx.ui.custom = ((...args: Parameters<typeof custom>) => { overlays++; return custom(...args); }) as typeof custom;
    const one = harness.commands.get("pipa:ask")!.handler("", harness.ctx);
    const two = harness.commands.get("pipa:ask")!.handler("", harness.ctx);
    await flushMicrotasks();
    expect(overlays).toBe(1);
    harness.getActiveOverlay()!.component.handleInput?.("\x1b");
    await Promise.all([one, two]);
    const delayed = deferred<StateSnapshot>();
    mem.client.snapshot = () => delayed.promise;
    const waiting = harness.commands.get("pipa:ask")!.handler("", harness.ctx);
    await flushMicrotasks();
    await harness.emitEvent("session_shutdown", { reason: "new" });
    delayed.resolve(makeSnapshot({ decisions: [makeDecision({ id: "D", question: "过期问题" })] }));
    await waiting;
    expect(overlays).toBe(1);
    expect(harness.getActiveOverlay()).toBeUndefined();
  });

  test("窄屏抽屉无分栏桥时实时事件也重绘，退出重开不残留旧抽屉", async () => {
    const mem = createMemoryClient({ assignments: [makeAssignment({ id: "RUN", taskId: "A" })] });
    const harness = createMockPiHarness();
    const sidebar = createPipaSidebar(mem.client);
    mountExtension(sidebar.extension, harness.pi);
    await harness.emitEvent("session_start");
    await flushMicrotasks();
    const opened = harness.commands.get("pipa:workers")!.handler("", harness.ctx);
    await flushMicrotasks();
    expect(harness.getActiveOverlay()).toBeDefined();
    const before = harness.getRenderRequests();
    mem.emit("worker_delta", { taskId: "A", assignmentId: "RUN", delta: "实时抽屉输出" });
    expect(harness.getRenderRequests()).toBeGreaterThan(before);
    expect(harness.getActiveOverlay()!.component.render(50).join("\n")).toContain("实时抽屉输出");
    await harness.emitEvent("session_shutdown", { reason: "new" });
    await harness.emitEvent("session_start");
    await opened;
    const next = harness.commands.get("pipa:workers")!.handler("", harness.ctx);
    await flushMicrotasks();
    expect(harness.getActiveOverlay()).toBeDefined();
    harness.getActiveOverlay()!.component.handleInput?.("\x1b");
    await next;
    await harness.emitEvent("session_shutdown", { reason: "quit" });
  });

  test("同一任务详情合并刷新且不发布过期结果，关闭重开和退出均隔离旧响应", async () => {
    const snapshot = makeSnapshot({ tasks: [{ id: "A", title: "A", status: "ready" }] });
    const mem = createMemoryClient(snapshot);
    const reads: ReturnType<typeof deferred<TaskDetail>>[] = [];
    mem.client.tasks.get = () => { const read = deferred<TaskDetail>(); reads.push(read); return read.promise; };
    const tab = new TasksTab(workerContext(snapshot, mem.client));
    const detail = (body: string): TaskDetail => ({ path: "50-Tasks/A.md", meta: { id: "A" }, body, assignments: [], artifacts: [], running: false });
    tab.openTask("A");
    await flushMicrotasks();
    tab.onSnapshot();
    tab.onSnapshot();
    expect(reads).toHaveLength(1);
    reads[0]!.resolve(detail("旧正文"));
    await flushMicrotasks();
    expect(reads).toHaveLength(2);
    expect(tab.renderBody(60).join("\n")).not.toContain("旧正文");
    reads[1]!.resolve(detail("最新正文"));
    await flushMicrotasks();
    expect(tab.renderBody(60).join("\n")).toContain("最新正文");
    tab.handleInput("r");
    await flushMicrotasks();
    reads[2]!.reject(new Error("详情不可读"));
    await flushMicrotasks();
    expect(tab.renderBody(60).join("\n")).toContain("最新正文");
    expect(tab.renderBody(60).join("\n")).toContain("详情不可读");
    tab.handleInput("r");
    await flushMicrotasks();
    tab.handleInput("\x1b");
    tab.openTask("A");
    await flushMicrotasks();
    reads[4]!.resolve(detail("重开正文"));
    await flushMicrotasks();
    reads[3]!.resolve(detail("关闭前旧正文"));
    await flushMicrotasks();
    expect(tab.renderBody(60).join("\n")).toContain("重开正文");
    expect(tab.renderBody(60).join("\n")).not.toContain("关闭前旧正文");
    tab.handleInput("r");
    await flushMicrotasks();
    tab.suspend();
    reads[5]!.resolve(detail("退出后正文"));
    await flushMicrotasks();
    expect(tab.renderBody(60).join("\n")).not.toContain("退出后正文");
  });

  test("Worker 步骤交接保留已完成输出，转录失败可重试并去重，旧派工事件不串轮", async () => {
    const snapshot = makeSnapshot({ assignments: [makeAssignment({ id: "RUN-1", taskId: "A" })] });
    const mem = createMemoryClient(snapshot);
    const reads: ReturnType<typeof deferred<TranscriptItem[]>>[] = [];
    mem.client.tasks.transcript = () => { const read = deferred<TranscriptItem[]>(); reads.push(read); return read.promise; };
    const tab = new WorkersTab(workerContext(snapshot, mem.client));
    mem.emit("worker_delta", { taskId: "A", assignmentId: "RUN-1", delta: "上一轮输出" });
    mem.emit("worker_step", { taskId: "A", assignmentId: "RUN-1", phase: "end" });
    await flushMicrotasks();
    mem.emit("worker_step", { taskId: "A", assignmentId: "RUN-1", phase: "start" });
    mem.emit("worker_delta", { taskId: "A", assignmentId: "RUN-1", delta: "当前输出" });
    expect(tab.renderBody(60).join("\n")).toContain("上一轮输出");
    reads[0]!.reject(new Error("转录读取失败"));
    await flushMicrotasks();
    expect(tab.renderBody(60).join("\n")).toContain("转录读取失败");
    expect(tab.renderBody(60).join("\n")).toContain("上一轮输出");
    tab.handleInput("r");
    await flushMicrotasks();
    reads[1]!.resolve([{ role: "assistant", text: "上一轮输出" }]);
    await flushMicrotasks();
    const body = tab.renderBody(60).map(stripTerminalSequences).join("\n");
    expect(body.match(/上一轮输出/g)).toHaveLength(1);
    expect(body).toContain("当前输出");
    snapshot.assignments = [makeAssignment({ id: "RUN-2", taskId: "A" })];
    mem.emit("assignment", snapshot.assignments[0]);
    mem.emit("worker_delta", { taskId: "A", assignmentId: "RUN-1", delta: "过期派工输出" });
    mem.emit("worker_delta", { taskId: "A", assignmentId: "RUN-2", delta: "新派工输出" });
    expect(tab.renderBody(60).join("\n")).not.toContain("过期派工输出");
    expect(tab.renderBody(60).join("\n")).toContain("新派工输出");
    await flushMicrotasks();
    tab.dispose();
    reads[2]!.resolve([{ role: "assistant", text: "退出后转录" }]);
    await flushMicrotasks();
    expect(tab.renderBody(60).join("\n")).not.toContain("退出后转录");
  });

  test("转录请求期间的新完成步骤不被旧响应抹掉，刷新串行补拉且完成后不重复", async () => {
    const snapshot = makeSnapshot({ assignments: [makeAssignment({ id: "RUN", taskId: "A" })] });
    const mem = createMemoryClient(snapshot);
    const reads: ReturnType<typeof deferred<TranscriptItem[]>>[] = [];
    mem.client.tasks.transcript = () => { const read = deferred<TranscriptItem[]>(); reads.push(read); return read.promise; };
    const tab = new WorkersTab(workerContext(snapshot, mem.client));
    tab.selectTask("A");
    await flushMicrotasks();
    mem.emit("worker_delta", { taskId: "A", assignmentId: "RUN", delta: "第一步" });
    mem.emit("worker_step", { taskId: "A", assignmentId: "RUN", phase: "end" });
    mem.emit("worker_step", { taskId: "A", assignmentId: "RUN", phase: "start" });
    mem.emit("worker_delta", { taskId: "A", assignmentId: "RUN", delta: "第二步" });
    mem.emit("worker_step", { taskId: "A", assignmentId: "RUN", phase: "end" });
    expect(reads).toHaveLength(1);
    reads[0]!.resolve([]);
    await flushMicrotasks();
    expect(reads).toHaveLength(2);
    reads[1]!.resolve([]);
    await flushMicrotasks();
    let body = tab.renderBody(60).join("\n");
    expect(body).toContain("第一步");
    expect(body).toContain("第二步");
    tab.handleInput("r");
    await flushMicrotasks();
    reads[2]!.resolve([{ role: "assistant", text: "第一步" }, { role: "assistant", text: "第二步" }]);
    await flushMicrotasks();
    body = tab.renderBody(60).join("\n");
    expect(body.match(/第一步/g)).toHaveLength(1);
    expect(body.match(/第二步/g)).toHaveLength(1);
    tab.suspend();
    tab.resume();
    mem.emit("worker_delta", { taskId: "A", assignmentId: "RUN", delta: "重开后的输出" });
    tab.onSnapshot();
    await flushMicrotasks();
    expect(reads).toHaveLength(4);
    tab.dispose();
    reads[3]!.resolve([]);
    await flushMicrotasks();
  });

  test("Worker 插话失败保留草稿和目标，回车重试成功后才清空，退出后结果不发通知", async () => {
    const snapshot = makeSnapshot({ assignments: [makeAssignment({ id: "RUN-1", taskId: "A" })] });
    const mem = createMemoryClient(snapshot);
    const notices: string[] = [];
    let attempts = 0;
    const pending = deferred<void>();
    mem.client.tasks.message = async (id, text) => {
      expect(id).toBe("A");
      expect(text).toBe("请保留我的输入");
      if (++attempts === 1) throw new Error("暂不可发送");
      if (attempts === 3) await pending.promise;
    };
    const tab = new WorkersTab(workerContext(snapshot, mem.client, notices));
    tab.handleInput("m");
    tab.handleInput("请保留我的输入");
    tab.handleInput("\r");
    await flushMicrotasks();
    expect(tab.isCapturingInput()).toBe(true);
    expect(tab.renderFooter(70).join("\n")).toContain("请保留我的输入");
    expect(notices.at(-1)).toContain("草稿已保留");
    tab.handleInput("\r");
    await flushMicrotasks();
    expect(attempts).toBe(2);
    expect(tab.isCapturingInput()).toBe(false);
    tab.handleInput("m");
    expect(tab.renderFooter(70).join("\n")).not.toContain("请保留我的输入");
    tab.handleInput("请保留我的输入");
    tab.handleInput("\r");
    tab.suspend();
    const count = notices.length;
    pending.resolve();
    await flushMicrotasks();
    expect(notices).toHaveLength(count);
    tab.dispose();
  });
});

describe("TUI 动态交互回归", () => {
  const noop = () => {};
  function tabContext(snapshot: StateSnapshot, client = createMemoryClient(snapshot).client): SidebarTabContext {
    return {
      client, getSnapshot: () => snapshot, getTheme: makeFakeTheme, requestRender: noop,
      refreshSnapshot: async () => {}, notify: noop, openAsk: async () => {}, switchTab: noop,
      openTask: noop, openWorker: noop, focusSidebar: noop, getUiContext: () => undefined,
    };
  }

  test("待决插入和重排保持问题 ID 与草稿，删除后才回退，空队列关闭", async () => {
    const a = makeDecision({ id: "A", question: "问题 A" });
    const b = makeDecision({ id: "B", question: "问题 B" });
    const c = makeDecision({ id: "C", question: "问题 C" });
    const answers: { id: string; answer: unknown }[] = [];
    let closed = false;
    const modal = new AskModalComponent([a, b], makeFakeTheme(), {
      resolveTaskTitle: () => undefined, onAnswer: async (id, answer) => { answers.push({ id, answer }); },
      onClose: () => { closed = true; }, onRequestRender: noop,
    }, "B");
    modal.handleInput("保留草稿");
    modal.updatePending([c, a, b]);
    expect(modal.currentDecision()?.id).toBe("B");
    expect(modal.render(70).join("\n")).toContain("保留草稿");
    modal.handleInput("\r");
    await Promise.resolve();
    expect(answers).toEqual([{ id: "B", answer: "保留草稿" }]);
    modal.updatePending([c, a]);
    expect(modal.currentDecision()?.id).toBe("A");
    modal.updatePending([]);
    expect(closed).toBe(true);
  });

  test("待决重排保留多选与其余处理，提交中鼠标不切换选项", async () => {
    const a = makeDecision({ id: "A", question: "普通问题", options: ["是", "否"] });
    const b = makeDecision({ id: "B", question: "筛选任务", kind: "triage", options: ["T-1", "T-2"], multi: true });
    const answers: { id: string; answer: unknown }[] = [];
    let finish!: () => void;
    const request = new Promise<void>((resolve) => { finish = resolve; });
    const modal = new AskModalComponent([a, b], makeFakeTheme(), {
      resolveTaskTitle: () => undefined,
      onAnswer: async (id, answer) => { answers.push({ id, answer }); await request; },
      onClose: () => {}, onRequestRender: noop,
    }, "B");
    modal.handleInput(" ");
    modal.handleInput("d");
    modal.updatePending([b, a]);
    expect(modal.currentDecision()?.id).toBe("B");
    modal.handleInput("\r");
    const rows = modal.render(70).map(stripTerminalSequences);
    const optionRow = rows.findIndex((line) => line.includes("T-2"));
    modal.handleMouse(makeClickEvent(6, optionRow));
    expect(answers).toEqual([{ id: "B", answer: { selected: ["T-1"], dropRest: true } }]);
    expect(modal.render(70).map(stripTerminalSequences).find((line) => line.includes("T-2"))).toContain("[ ]");
    finish();
    await request;
  });

  test.each([false, true])("旧回答完成不清空或污染下一题草稿（失败=%s）", async (fail) => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve, reject) => {
      finish = () => fail ? reject(new Error("旧问题失败")) : resolve();
    });
    const a = makeDecision({ id: "A", question: "旧问题" });
    const b = makeDecision({ id: "B", question: "新问题" });
    const modal = new AskModalComponent([a, b], makeFakeTheme(), {
      resolveTaskTitle: () => undefined, onAnswer: () => pending, onClose: noop, onRequestRender: noop,
    });
    modal.handleInput("旧回复");
    modal.handleInput("\r");
    modal.updatePending([b]);
    // 旧问题已从队列移除时允许起草下一题，旧请求完成不能清掉它。
    modal.handleInput("新草稿");
    finish();
    await Promise.resolve();
    await Promise.resolve();
    const plain = modal.render(70).map(stripTerminalSequences).join("\n");
    expect(plain).toContain("新草稿");
    expect(plain).not.toContain("旧问题失败");
    expect(plain).not.toContain("正在提交回答");
  });

  test("任务重排后改状态和打开详情仍针对同一 ID，删除后回退首项，空列表不执行动作", async () => {
    const snapshot = makeSnapshot({ tasks: [
      { id: "A", title: "任务 A", status: "ready", updated: "2026-12-04T12:00:00" },
      { id: "B", title: "任务 B", status: "ready", updated: "2026-12-04T11:00:00" },
    ] });
    const mem = createMemoryClient(snapshot);
    const harness = createMockPiHarness();
    const ctx = tabContext(snapshot, mem.client);
    ctx.getUiContext = () => harness.ctx;
    const tab = new TasksTab(ctx);
    tab.renderBody(50);
    tab.handleInput("j");
    snapshot.tasks[0]!.updated = "2026-12-04T10:00:00";
    harness.selectQueue.push("done — 已完成");
    tab.handleInput("s");
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(mem.statusCalls).toEqual([{ id: "B", status: "done" }]);
    tab.handleInput("\r");
    await Promise.resolve();
    expect(tab.renderBody(50).map(stripTerminalSequences).join("\n")).toContain("任务 B");
    tab.handleInput("\x1b");
    snapshot.tasks = snapshot.tasks.filter((t) => t.id !== "B");
    tab.handleInput("\r");
    await flushMicrotasks();
    expect(tab.renderBody(50).map(stripTerminalSequences).join("\n")).toContain("任务 A");
    tab.handleInput("\x1b");
    snapshot.tasks = [];
    tab.renderBody(50);
    tab.handleInput("s");
    expect(mem.statusCalls).toHaveLength(1);
  });

  test("总览新增待决项和重排不改变选中任务，删除后明确回退", () => {
    const snapshot = makeSnapshot({ tasks: [
      { id: "A", title: "任务 A", status: "ready", updated: "2026-12-04T12:00:00" },
      { id: "B", title: "任务 B", status: "ready", updated: "2026-12-04T11:00:00" },
    ] });
    const opened: string[] = [];
    const ctx = tabContext(snapshot);
    ctx.openTask = (id) => opened.push(id);
    const tab = new OverviewTab(ctx);
    tab.renderBody(50);
    tab.handleInput("j");
    snapshot.decisions = [makeDecision({ id: "D", question: "新问题" })];
    snapshot.tasks[0]!.updated = "2026-12-04T10:00:00";
    tab.handleInput("\r");
    expect(opened).toEqual(["B"]);
    snapshot.decisions = [];
    snapshot.tasks = snapshot.tasks.filter((t) => t.id !== "B");
    tab.handleInput("\r");
    expect(opened).toEqual(["B", "A"]);
    tab.dispose();
  });

  test("抽屉翻页和滚轮不回弹，键盘选中移动后才追选，点击使用滚动后的坐标", () => {
    let selected = 0;
    let clicked = -1;
    const shell = new SidebarShell({ getTheme: () => undefined, getSnapshot: () => undefined, onReleaseFocus: noop, onRequestRender: noop });
    const tab: SidebarTabView = {
      id: "overview", label: "总览", renderBody: () => Array.from({ length: 60 }, (_, i) => `ROW-${i}`),
      getSelectedRow: () => selected,
      handleInput: (data) => { if (data !== "j") return false; selected++; return true; },
      handleBodyClick: (row) => { clicked = row; return true; },
    };
    shell.setTabs([tab]);
    const drawer = new SidebarDrawerComponent(shell, noop, () => 18, noop);
    drawer.render(40);
    drawer.handleInput("\x1b[6~");
    drawer.render(40);
    const paged = shell.scrollView.scrollTop;
    expect(paged).toBeGreaterThan(0);
    drawer.render(40);
    expect(shell.scrollView.scrollTop).toBe(paged);
    drawer.handleMouse({ ...makeClickEvent(5, 5), type: "wheel", wheelDelta: 3 });
    drawer.render(40);
    expect(shell.scrollView.scrollTop).toBe(paged + 3);
    drawer.handleMouse(makeClickEvent(4, 3));
    expect(clicked).toBe(paged + 3);
    drawer.handleInput("j");
    drawer.render(40);
    expect(shell.scrollView.scrollTop).toBe(1);
    shell.dispose();
  });

  test("Worker 分栏和抽屉暂停后新输出不抢位置，End 或滚到底部恢复跟随，切页不误跟随", async () => {
    const mem = createMemoryClient({
      tasks: [{ id: "A", title: "运行中", status: "running" }],
      assignments: [makeAssignment({ id: "RUN-A", taskId: "A" })],
    });
    const harness = createMockPiHarness();
    const sidebar = createPipaSidebar(mem.client);
    mountExtension(sidebar.extension, harness.pi);
    await harness.emitEvent("session_start");
    await Promise.resolve();
    const shell = sidebar.component;
    shell.setActiveTab("workers");
    await Promise.resolve();
    const scroll = shell.scrollView;
    scroll.updateLayout(80, 10, noop);
    expect(scroll.scrollTop).toBe(70);
    // 分栏滚轮和拖动滚动条均修改同一个原生滚动对象。
    scroll.scrollBy(-20);
    mem.emit("worker_delta", { taskId: "A", assignmentId: "RUN-A", delta: "新输出" });
    scroll.updateLayout(90, 10, noop);
    expect(scroll.scrollTop).toBe(50);
    expect(scroll.isFollowingEnd).toBe(false);
    expect(shell.renderDrawerSections(60).footer.join("\n")).toContain("跟随已暂停");
    shell.handleInput("\x1b[F");
    scroll.updateLayout(100, 10, noop);
    expect(scroll.scrollTop).toBe(90);
    scroll.scrollTo(40);
    scroll.scrollBy(1000);
    scroll.updateLayout(110, 10, noop);
    expect(scroll.scrollTop).toBe(100);
    shell.setActiveTab("overview");
    scroll.updateLayout(120, 10, noop);
    expect(scroll.scrollTop).toBe(0);
    shell.setActiveTab("workers");
    // 抽屉复用同一个滚动对象，而不是维护第二份 scrollTop。
    const drawer = new SidebarDrawerComponent(shell, noop, () => 18, noop);
    mem.emit("worker_delta", { taskId: "A", assignmentId: "RUN-A", delta: Array.from({ length: 30 }, (_, i) => `\n输出 ${i}`).join("") });
    drawer.render(40);
    const bottom = scroll.scrollTop;
    expect(bottom).toBeGreaterThan(0);
    drawer.handleInput("\x1b[5~");
    drawer.render(40);
    const paused = scroll.scrollTop;
    expect(paused).toBeLessThan(bottom);
    mem.emit("worker_delta", { taskId: "A", assignmentId: "RUN-A", delta: "\n又一条输出" });
    drawer.render(40);
    expect(scroll.scrollTop).toBe(paused);
    drawer.handleInput("\x1b[F");
    drawer.render(40);
    expect(scroll.isFollowingEnd).toBe(true);
    await harness.emitEvent("session_shutdown", { reason: "quit" });
  });
});

describe("pipa-sidebar 侧边栏（纯内存单测）", () => {
  function makeMockBridge(opts: { canDock?: boolean; open?: boolean } = {}) {
    let canDockVal = opts.canDock ?? true;
    let dockedOpen = opts.open ?? true;
    let focused = false;
    let renderCount = 0;

    const bridge: InteractiveSidebarBridge = {
      canDock: () => canDockVal,
      isDockedVisible: () => dockedOpen && canDockVal,
      isDockedOpen: () => dockedOpen,
      setDockedOpen(open) {
        dockedOpen = open;
        if (!open) focused = false;
        renderCount++;
      },
      focusSidebar() {
        if (dockedOpen && canDockVal) focused = true;
        renderCount++;
      },
      focusEditor() {
        focused = false;
        renderCount++;
      },
      isSidebarFocused: () => focused,
      requestRender() {
        renderCount++;
      },
    };

    return {
      bridge,
      setCanDock(v: boolean) {
        canDockVal = v;
      },
      getRenderCount: () => renderCount,
    };
  }

  test("总览 Tab 展示 Worker 实时工具、待决入口（联动 pipa-ask）与活跃任务跳转", async () => {
    const mem = createMemoryClient({
      tasks: [
        { id: "T-20261204-01", title: "修复构建脚本", status: "running", role: "coder" },
        { id: "T-20261204-02", title: "验收方案文档", status: "review", priority: "high" },
      ],
      assignments: [
        { id: "A-1", taskId: "T-20261204-01", role: "coder", status: "running", createdAt: "2026-12-04T09:00:00", startedAt: "2026-12-04T09:00:00" },
      ],
      decisions: [
        makeDecision({ id: "D-9", taskId: "T-20261204-01", question: "是否同步更新锁文件？", options: ["是", "否"] }),
      ],
    });
    const askOpened: (string | undefined)[] = [];
    const askBridge: AskExtensionBridge = {
      open: async (id) => {
        askOpened.push(id);
      },
    };
    const harness = createMockPiHarness();
    const sidebar = createPipaSidebar(mem.client, askBridge);
    const { bridge } = makeMockBridge({ canDock: true, open: true });
    sidebar.bindBridge(bridge);
    mountExtension(sidebar.extension, harness.pi);

    await harness.emitEvent("session_start");
    await Bun.sleep(20);

    // 推送实时 worker_tool 事件，总览应显示当前正在运行的工具名
    mem.emit("worker_tool", { taskId: "T-20261204-01", id: "tc-1", name: "edit" });
    const sections = sidebar.component.renderDrawerSections(40);
    const bodyPlain = sections.body.map(stripTerminalSequences).join("\n");
    expect(bodyPlain).toContain("Workers");
    expect(bodyPlain).toContain("1/3");
    expect(bodyPlain).toContain("T-20261204-01");
    expect(bodyPlain).toContain("edit");
    expect(bodyPlain).toContain("待你决定");
    expect(bodyPlain).toContain("是否同步更新锁文件？");
    expect(bodyPlain).toContain("验收方案文档");

    // 第 1 项是 running worker：按 Enter 跳到 Workers Tab
    sidebar.component.handleInput("\r");
    expect(sidebar.component.getActiveTabId()).toBe("workers");

    // 切回总览，向下选中待决提问按 Enter，应精准带上 decisionId 唤起 pipa-ask
    sidebar.component.handleInput("1");
    expect(sidebar.component.getActiveTabId()).toBe("overview");
    sidebar.component.handleInput("j");
    sidebar.component.handleInput("\r");
    await Bun.sleep(10);
    expect(askOpened).toEqual(["D-9"]);

    // 再向下选中活跃任务按 Enter，跳到 Tasks Tab 并打开详情
    sidebar.component.handleInput("j");
    sidebar.component.handleInput("\r");
    await Bun.sleep(15);
    expect(sidebar.component.getActiveTabId()).toBe("tasks");
    const detailPlain = sidebar.component.renderDrawerSections(40).body.map(stripTerminalSequences).join("\n");
    expect(detailPlain).toContain("返回列表");
    expect(detailPlain).toContain("T-20261204-02");
  });

  test("任务 Tab 支持筛选切换、详情预览、Esc 返回列表及新建/改状态/派工/中止操作", async () => {
    const mem = createMemoryClient({
      tasks: [
        { id: "T-20261204-01", title: "活跃任务 A", status: "ready", role: "generalist" },
        { id: "T-20261204-02", title: "候选任务 B", status: "candidate" },
      ],
      system: {
        bun: "1.4.4",
        pi: "1.6.1",
        routerBusy: false,
        maxWorkers: 3,
        roles: [{ name: "generalist", description: "通用" }],
      },
    });
    mem.setTaskDetail("T-20261204-01", {
      path: "/vault/50-Tasks/T-20261204-01.md",
      meta: { id: "T-20261204-01", title: "活跃任务 A", status: "ready", role: "generalist" },
      body: "## 摘要\n这是详细正文内容",
      assignments: [],
      artifacts: ["report.md"],
      running: false,
    });

    const harness = createMockPiHarness();
    const sidebar = createPipaSidebar(mem.client);
    const { bridge } = makeMockBridge({ canDock: true, open: true });
    sidebar.bindBridge(bridge);
    mountExtension(sidebar.extension, harness.pi);

    await harness.emitEvent("session_start");
    await Bun.sleep(20);
    await harness.commands.get("pipa:tasks")!.handler("", harness.ctx);
    expect(sidebar.component.getActiveTabId()).toBe("tasks");
    expect(bridge.isSidebarFocused()).toBe(true);

    // 默认筛选为「活跃」，不包含 candidate；按 f 两次切到「候选」可见候选任务 B
    const activePlain = sidebar.component.renderDrawerSections(40).body.map(stripTerminalSequences).join("\n");
    expect(activePlain).toContain("活跃任务 A");
    expect(activePlain).not.toContain("候选任务 B");

    sidebar.component.handleInput("f"); // review
    sidebar.component.handleInput("f"); // candidate
    const candPlain = sidebar.component.renderDrawerSections(40).body.map(stripTerminalSequences).join("\n");
    expect(candPlain).toContain("候选任务 B");

    // 切回 active 并进入详情
    sidebar.component.handleInput("f"); // all
    sidebar.component.handleInput("f"); // active
    sidebar.component.handleInput("\r");
    await Bun.sleep(15);
    const detailPlain = sidebar.component.renderDrawerSections(40).body.map(stripTerminalSequences).join("\n");
    expect(detailPlain).toContain("report.md");
    expect(detailPlain).toContain("这是详细正文内容");

    // 详情页按 s 改状态、d 派工、x 中止
    harness.selectQueue.push("review — 待验收");
    sidebar.component.handleInput("s");
    await Bun.sleep(20);
    expect(mem.statusCalls).toEqual([{ id: "T-20261204-01", status: "review" }]);

    harness.selectQueue.push("generalist — 通用");
    harness.inputQueue.push("按步骤执行");
    sidebar.component.handleInput("d");
    await Bun.sleep(20);
    expect(mem.dispatchCalls).toEqual([{ id: "T-20261204-01", input: { role: "generalist", instructions: "按步骤执行" } }]);

    harness.confirmQueue.push(true);
    sidebar.component.handleInput("x");
    await Bun.sleep(20);
    expect(mem.abortCalls).toEqual(["T-20261204-01"]);

    // 详情页按 Esc 先退回列表而不是立刻失焦侧边栏；再按 Esc 才交还焦点给主输入框
    sidebar.component.handleInput("\x1b");
    expect(bridge.isSidebarFocused()).toBe(true);
    const backPlain = sidebar.component.renderDrawerSections(40).body.map(stripTerminalSequences).join("\n");
    expect(backPlain).toContain("[活跃]");

    // 列表页按 n 新建任务
    harness.inputQueue.push("新侧栏任务", "附带说明");
    harness.confirmQueue.push(false);
    sidebar.component.handleInput("n");
    await Bun.sleep(25);
    expect(mem.createCalls).toEqual([{ title: "新侧栏任务", instructions: "附带说明", dispatch: false }]);

    // 返回列表后按 Esc 释放焦点回主输入框
    sidebar.component.handleInput("\x1b"); // 退出新建后打开的详情
    sidebar.component.handleInput("\x1b"); // 释放侧边栏焦点
    expect(bridge.isSidebarFocused()).toBe(false);
  });

  test("Workers Tab 支持历史转录 + 实时流渲染、内联插话与窄屏抽屉退化", async () => {
    const mem = createMemoryClient({
      tasks: [
        { id: "T-20261204-01", title: "编译任务", status: "running", role: "coder" },
        { id: "T-20261204-02", title: "已完成任务", status: "done", role: "generalist" },
      ],
      assignments: [
        { id: "A-1", taskId: "T-20261204-01", role: "coder", status: "running", createdAt: "2026-12-04T09:00:00", startedAt: "2026-12-04T09:00:00" },
        { id: "A-2", taskId: "T-20261204-02", role: "generalist", status: "done", createdAt: "2026-12-04T08:00:00", startedAt: "2026-12-04T08:00:00" },
      ],
    });
    mem.setTranscript("T-20261204-01", [
      { role: "user", text: "请修复测试" },
      { role: "assistant", text: "开始排查", calls: [{ id: "c1", name: "read", args: "{}" }] },
    ]);

    const harness = createMockPiHarness();
    const sidebar = createPipaSidebar(mem.client);
    const { bridge, setCanDock } = makeMockBridge({ canDock: true, open: true });
    sidebar.bindBridge(bridge);
    mountExtension(sidebar.extension, harness.pi);

    await harness.emitEvent("session_start");
    await Bun.sleep(20);
    expect([...harness.commands.keys()].sort()).toEqual(["pipa:panel", "pipa:tasks", "pipa:workers"]);
    expect(harness.shortcuts.has(Key.alt("]"))).toBe(false);
    expect(sidebar.component.renderDrawerSections(60).header.join("\n")).not.toContain("Alt+]");
    expect(sidebar.component.renderDrawerSections(60).footer.join("\n")).not.toContain("Alt+]");
    await harness.commands.get("pipa:workers")!.handler("", harness.ctx);
    expect(bridge.isSidebarFocused()).toBe(true);
    await Bun.sleep(20);

    // 推送实时事件：工具调用 + 文本增量
    mem.emit("worker_tool", { taskId: "T-20261204-01", id: "live-1", name: "grep" });
    mem.emit("worker_delta", { taskId: "T-20261204-01", assignmentId: "A-1", delta: "已定位到根因" });

    const livePlain = sidebar.component.renderDrawerSections(40).body.map(stripTerminalSequences).join("\n");
    expect(livePlain).toContain("T-20261204-01");
    expect(livePlain).toContain("开始排查");
    expect(livePlain).toContain("grep");
    expect(livePlain).toContain("已定位到根因");

    // 按 m 进入内联插话输入态，此时按数字 '1' 不切 Tab，回车提交给 client.tasks.message
    sidebar.component.handleInput("m");
    sidebar.component.handleInput("1");
    sidebar.component.handleInput("先跑单测");
    expect(sidebar.component.getActiveTabId()).toBe("workers");
    sidebar.component.handleInput("\r");
    await Bun.sleep(15);
    expect(mem.messageCalls).toEqual([{ id: "T-20261204-01", text: "1先跑单测" }]);

    // 按 ] 切换到另一条派工任务
    sidebar.component.handleInput("]");
    const switchedPlain = sidebar.component.renderDrawerSections(40).body.map(stripTerminalSequences).join("\n");
    expect(switchedPlain).toContain("T-20261204-02");

    // 宽屏下 Alt+B 开关常驻分栏
    await harness.shortcuts.get(Key.alt("b"))!.handler(harness.ctx);
    expect(bridge.isDockedOpen()).toBe(false);
    await harness.shortcuts.get(Key.alt("b"))!.handler(harness.ctx);
    expect(bridge.isDockedOpen()).toBe(true);

    // 模拟窄屏退化：canDock 为 false 时，Alt+B 弹出右侧抽屉 overlay，Esc 关闭抽屉
    setCanDock(false);
    const drawerPromise = harness.shortcuts.get(Key.alt("b"))!.handler(harness.ctx);
    await Bun.sleep(15);
    const overlay = harness.getActiveOverlay();
    expect(overlay).toBeDefined();
    expect(overlay!.options?.overlay).toBe(true);
    const drawerLines = overlay!.component.render(38).map(stripTerminalSequences);
    expect(drawerLines.join("\n")).toContain("3:Workers");
    overlay!.component.handleInput?.("\x1b");
    await drawerPromise;
    expect(harness.getActiveOverlay()).toBeUndefined();

    // 非 quit 的 session_shutdown（如 /new）再 session_start 后，实时订阅仍保持有效
    await harness.emitEvent("session_shutdown", { reason: "new" });
    await harness.emitEvent("session_start");
    await Bun.sleep(15);
    mem.emit("worker_delta", { taskId: "T-20261204-01", assignmentId: "A-1", delta: "续跑输出" });
    sidebar.component.handleInput("[");
    const afterNew = sidebar.component.renderDrawerSections(40).body.map(stripTerminalSequences).join("\n");
    expect(afterNew).toContain("续跑输出");
  });
});
