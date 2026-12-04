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
  InteractiveMode,
  Key,
  stripTerminalSequences,
  type ExtensionAPI,
  type ExtensionContext,
  type InlineExtension,
  type ProgramStatus,
  type Terminal,
  type Theme,
  type TUI,
  type TuiMouseEvent,
} from "../src/host.ts";
import { createPipaExtensions } from "../src/tui/extensions/index.ts";
import { AskModalComponent, pipaAskExtension } from "../src/tui/extensions/pipa-ask.ts";
import { formatPipaStatus, pipaStatusExtension } from "../src/tui/extensions/pipa-status.ts";
import { runVaultOnboarding } from "../src/tui/onboarding.ts";
import type { Assignment, Decision, StateSnapshot } from "../src/web/contract.ts";

const roots: string[] = [];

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

describe("默认 pi InteractiveMode 底座与扩展挂载", () => {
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

  test("原生 InteractiveMode 底座：零凭证可进入 /login、严守工具面与 ~/.pi 零污染、支持 /new 与扩展挂载及退出钩子", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-pi-base-"));
    roots.push(root);
    const vault = join(root, "vault");
    const globalHome = join(root, "global-home");
    const fakeUserPi = join(root, "user-pi-agent");
    mkdirSync(vault, { recursive: true });
    mkdirSync(fakeUserPi, { recursive: true });

    const prevOffline = process.env.PI_OFFLINE;
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_OFFLINE = "1";
    process.env.PI_CODING_AGENT_DIR = join(vault, ".pipa", "pi-agent");

    let quitCalls = 0;
    let extraCmdRegistered = false;
    let mode: InteractiveMode | undefined;

    try {
      const host = await Host.create(join(vault, ".pipa"), fakeUserPi);
      const bus = new Bus();
      let runtime: PipaRuntime | undefined;
      const client = createLocalClientApi({ bus, getRuntime: () => runtime });
      const extraExtension: InlineExtension = {
        name: "test-pipa-ui",
        factory: (pi) => {
          pi.registerCommand("pipa-ping", {
            description: "测试扩展命令",
            handler: async () => {},
          });
          extraCmdRegistered = true;
        },
      };

      runtime = await bootRuntime({
        vault,
        globalHome,
        bus,
        host,
        interactive: true,
        deferBackground: true,
        startScheduler: false,
        routerExtensions: [
          ...createPipaExtensions({
            client,
            onQuit: async () => {
              quitCalls++;
              await runtime?.stop({ skipRouterDispose: true });
            },
          }),
          extraExtension,
        ],
      });

      const runtimeHost = runtime.kernel.routerRuntimeHost();
      expect(runtimeHost).toBeDefined();

      // 1. Router 工具面严格锁定为 5 个 pipa 工具 + 5 个安全文件工具（绝无 bash，扩展不注入新工具），且未污染 ~/.pi/agent。
      const activeTools = runtimeHost!.session.getActiveToolNames().sort();
      expect(activeTools).toEqual(["ask", "dispatch", "edit", "find", "grep", "notify", "read", "set_task", "status", "write"]);
      expect(readdirSync(fakeUserPi)).toEqual([]);

      // 2. 挂载真实的原生 pi InteractiveMode 并完成 init()，不抛错且 pipa-status 已写入 footer。
      const term = new FakeTerminal();
      mode = new InteractiveMode(runtimeHost!, { terminal: term, tuiMode: "fullscreen" });
      await mode.init();
      runtime.startBackground();
      await Bun.sleep(60);

      expect(extraCmdRegistered).toBe(true);
      expect(term.writes.length).toBeGreaterThan(0);
      const rendered = stripTerminalSequences(term.writes.join(""));
      expect(rendered).toContain("pipa:");
      expect(rendered).toContain("Workers 0/");

      // 3. 验证通过扩展注册的命令（pipa-ask 的 /ask 与测试命令）均已绑定到会话扩展运行器。
      const extCommands = runtimeHost!.session.extensionRunner.getRegisteredCommands();
      expect(extCommands.some((c) => c.name === "ask")).toBe(true);
      expect(extCommands.some((c) => c.name === "pipa-ping")).toBe(true);

      // 3.5 验证薄接口 PipaClientApi 对真实内核可用。
      const snap = await client.snapshot();
      expect(snap.setup).toBe(false);
      expect(snap.system.maxWorkers).toBeGreaterThan(0);
      expect(await client.decisions.listPending()).toEqual([]);
      await expect(client.decisions.answer("not-exist", "ok")).rejects.toThrow();

      // 4. 会话切换（/new）会重建带守卫与工具面的 Router 会话并更新 state.json，且绝不误触发 quit 停机。
      const prevSessionFile = runtimeHost!.session.sessionFile;
      const newRes = await runtimeHost!.newSession();
      expect(newRes.cancelled).toBe(false);
      expect(quitCalls).toBe(0);
      expect(runtimeHost!.session.sessionFile).not.toBe(prevSessionFile);
      expect(runtimeHost!.session.getActiveToolNames().sort()).toEqual(activeTools);
      expect(runtimeHost!.session.extensionRunner.getRegisteredCommands().some((c) => c.name === "ask")).toBe(true);
      const stateJson = JSON.parse(readFileSync(join(vault, ".pipa", "state.json"), "utf8")) as { router?: { sessionFile?: string } };
      expect(stateJson.router?.sessionFile).toBe(runtimeHost!.session.sessionFile);

      // 5. 真正退出（runtimeHost.dispose()）触发 session_shutdown(reason="quit")，干净停掉后台运行时。
      mode.stop();
      await runtimeHost!.dispose();
      expect(quitCalls).toBe(1);
      expect(readdirSync(fakeUserPi)).toEqual([]);
    } finally {
      mode?.stop();
      if (prevOffline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = prevOffline;
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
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
    connectors: [],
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
  };

  return {
    bus,
    client,
    answerCalls,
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
  const fakeTui = {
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

  test("pipaAskExtension 提示条自动显隐、/ask 与 Alt+A 打开浮层并完整闭环提交", async () => {
    const mem = createMemoryClient({
      tasks: [{ id: "T-1", title: "整理发版清单", status: "inbox" }],
    });
    const harness = createMockPiHarness();
    mountExtension(pipaAskExtension(mem.client), harness.pi);

    expect(harness.commands.has("ask")).toBe(true);
    expect(harness.shortcuts.has(Key.alt("a"))).toBe(true);

    // 初始无待决：widget 清空，调用 /ask 仅提示无待决且不弹浮层
    await harness.emitEvent("session_start");
    await Bun.sleep(10);
    expect(harness.widgets.get("pipa-ask")?.content).toBeUndefined();

    await harness.commands.get("ask")!.handler("", harness.ctx);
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
