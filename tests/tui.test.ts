import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootRuntime } from "../src/boot.ts";
import { Key, ScrollView, stripTerminalSequences, TuiAltScreen, visibleWidth, VStack, type Terminal } from "../src/host.ts";
import type { HostApi } from "../src/kernel.ts";
import { LogCapture } from "../src/logger.ts";
import { AskBarComponent } from "../src/tui/ask-bar.ts";
import { ComposerComponent } from "../src/tui/composer.ts";
import { TuiController } from "../src/tui/controller.ts";
import { HeaderComponent } from "../src/tui/header.ts";
import { groupTranscript, StreamComponent, StreamState } from "../src/tui/stream.ts";
import { createTuiTheme } from "../src/tui/theme.ts";

const roots: string[] = [];

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

class FakeTerminal implements Terminal {
  columns = 100;
  rows = 30;
  kittyProtocolActive = false;
  writes: string[] = [];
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
  setTitle(): void {}
  setProgress(): void {}
  setProgramStatus(): void {}
}

function fakeHost(): HostApi {
  return {
    modelRuntime: {
      getAvailable: async () => [{ id: "glm-5", name: "GLM-5", provider: "zhipu", reasoning: true }],
    } as unknown as HostApi["modelRuntime"],
    resolveModel: async () => ({ id: "glm-5", provider: "zhipu" } as unknown as Awaited<ReturnType<HostApi["resolveModel"]>>),
    modelLabel: async () => "zhipu/glm-5",
    open: async (spec) => ({
      sessionFile: spec.sessionManager.getSessionFile(),
      messages: [],
      isStreaming: false,
      model: { id: "glm-5", provider: "zhipu" },
      promptTemplates: [],
      resourceLoader: { getSkills: () => ({ skills: [] }) },
      prompt: async () => {},
      followUp: async () => {},
      steer: async () => {},
      abort: async () => {},
      dispose: () => {},
      getActiveToolNames: () => [],
      getLastAssistantText: () => "",
      setModel: async () => {},
      subscribe: () => () => {},
      bindExtensions: async () => {},
    }) as unknown as Awaited<ReturnType<HostApi["open"]>>,
  };
}

describe("TUI 组件渲染与交互", () => {
  test("HeaderComponent 在任意窄/宽屏幕都不超宽并显示关键指标", () => {
    const theme = createTuiTheme("dark");
    const header = new HeaderComponent(
      () => ({
        vaultPath: "/Users/me/my-vault",
        modelLabel: "zhipu/GLM-5.3",
        busy: true,
        workersUsed: 1,
        workersMax: 3,
        contextPercent: 34.4,
        pendingCount: 2,
        spinnerFrame: "⠋",
      }),
      theme,
    );

    for (const width of [40, 80, 120]) {
      const lines = header.render(width);
      expect(lines).toHaveLength(1);
      expect(visibleWidth(lines[0])).toBeLessThanOrEqual(width);
    }
    const plain = stripTerminalSequences(header.render(100)[0]);
    expect(plain).toContain("my-vault");
    expect(plain).toContain("待决 2");
    expect(plain).toContain("GLM-5.3");
    expect(plain).toContain("1/3");
    expect(plain).toContain("Ctx 34%");
  });

  test("StreamComponent 折叠后台轮次、合并只读工具并渲染实时流与思考预览", () => {
    const theme = createTuiTheme("dark");
    const state = new StreamState();
    state.vaultName = "/tmp/v";
    state.transcript = [
      { role: "user", text: "2026-12-02T08:45:00（Wed）\n\n[晨报] 请整理今日候选", at: "2026-12-02T08:45:00" },
      { role: "assistant", text: "晨报已完成，共筛选 2 项", at: "2026-12-02T08:45:05", durationMs: 1200 },
      { role: "user", text: "帮我检查接口改动", at: "2026-12-02T09:00:00" },
      {
        role: "assistant",
        text: "",
        thinking: "先读一下配置文件",
        calls: [
          { id: "c1", name: "read", args: JSON.stringify({ path: "a.md" }) },
          { id: "c2", name: "grep", args: JSON.stringify({ pattern: "TODO" }) },
          { id: "c3", name: "dispatch", args: JSON.stringify({ id: "T-20261202-01", role: "coder" }) },
        ],
      },
      { role: "toolResult", toolCallId: "c1", toolName: "read", text: "ok", durationMs: 200 },
      { role: "toolResult", toolCallId: "c2", toolName: "grep", text: "ok", durationMs: 300 },
      { role: "toolResult", toolCallId: "c3", toolName: "dispatch", text: "ok", durationMs: 100 },
      { role: "assistant", text: "已派给 coder 执行。", durationMs: 1800, usage: { input: 800, output: 400, cacheRead: 0, cacheWrite: 0 } },
    ];
    state.live = {
      active: true,
      thinking: "第一行思考\n第二行思考\n第三行思考",
      text: "正在回复增量",
      tools: [{ id: "live-1", name: "read", args: { path: "note.md" } }],
    };

    expect(groupTranscript(state.transcript)).toHaveLength(2);
    const stream = new StreamComponent(state, theme);
    const plain = stream.render(80).map(stripTerminalSequences).join("\n");
    expect(plain).toContain("[08:45 晨报]");
    expect(plain).toContain("▸ 你：帮我检查接口改动");
    expect(plain).toContain("已查阅 2 项 (read×1, grep×1)");
    expect(plain).toContain("dispatch T-20261202-01 → coder");
    expect(plain).toContain("已派给 coder 执行");
    expect(plain).toContain("1.8s · 1.2k tok");
    expect(plain).toContain("第二行思考");
    expect(plain).toContain("第三行思考");
    expect(plain).not.toContain("第一行思考");
    expect(plain).toContain("正在回复增量");

    state.expandWakeTurns = true;
    const expanded = stream.render(80).map(stripTerminalSequences).join("\n");
    expect(expanded).toContain("[08:45 晨报] 请整理今日候选");
    expect(expanded).not.toContain("[08:45 晨报] [晨报]");
  });

  test("AskBarComponent 支持单选快答、triage 多选滚动与清空时自动退回焦点", () => {
    const theme = createTuiTheme("dark");
    const answers: { id: string; value: unknown }[] = [];
    let exited = 0;
    const bar = new AskBarComponent(theme, {
      resolveTaskTitle: (id) => (id === "T-1" ? "修登录" : id === "T-2" ? "写测试" : undefined),
      onAnswer: (id, value) => answers.push({ id, value }),
      onExitFocus: () => { exited++; },
      onRequestRender: () => {},
    });

    expect(bar.render(80)).toEqual([]);

    bar.setPending([
      {
        id: "D-1",
        kind: "question",
        question: "是否保留兼容字段？",
        options: ["保留兼容", "直接清理"],
        level: "ask",
        createdAt: "2026-12-02T09:00:00",
        status: "pending",
      },
    ]);
    bar.focused = true;
    expect(stripTerminalSequences(bar.render(80).join("\n"))).toContain("[1] 保留兼容");
    bar.handleInput("2");
    expect(answers[0]).toEqual({ id: "D-1", value: "直接清理" });

    bar.setPending([
      {
        id: "D-2",
        kind: "triage",
        multi: true,
        question: "今天做哪几项？",
        options: ["T-1", "T-2", "T-3", "T-4", "T-5", "T-6"],
        level: "ask",
        createdAt: "2026-12-02T09:05:00",
        status: "pending",
      },
    ]);
    expect(stripTerminalSequences(bar.render(80).join("\n"))).toContain("T-1 修登录");
    // 按 5 次向下键，窗口应跟随滚动并展示第 6 项 T-6。
    for (let i = 0; i < 5; i++) bar.handleInput("\x1b[B");
    const scrolled = stripTerminalSequences(bar.render(80).join("\n"));
    expect(scrolled).toContain("T-6");
    expect(scrolled).toContain("第 2-6/6 项");

    bar.handleInput(" ");
    bar.handleInput("d");
    bar.handleInput("\r");
    expect(answers[1]).toEqual({ id: "D-2", value: { selected: ["T-6"], dropRest: true } });

    // 待决清空时若当前仍聚焦在 AskBar，自动交回焦点。
    bar.setPending([]);
    expect(exited).toBe(1);
  });

  test("TuiController 接入真实 bootRuntime 与 TuiAltScreen 完整布局渲染及斜杠命令", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-tui-int-"));
    roots.push(root);
    const vault = join(root, "vault");
    const globalHome = join(root, "global");
    mkdirSync(vault, { recursive: true });

    const runtime = await bootRuntime({ vault, globalHome, host: fakeHost(), startScheduler: false });
    const term = new FakeTerminal();
    const tui = new TuiAltScreen(term, true);
    const theme = createTuiTheme("dark");
    const logCapture = new LogCapture();
    const streamState = new StreamState();
    let quitCalled = false;

    const askBar = new AskBarComponent(theme, {
      resolveTaskTitle: (id) => controller.resolveTaskTitle(id),
      onAnswer: (id, ans) => controller.answerDecision(id, ans),
      onExitFocus: () => tui.setFocus(composer),
      onRequestRender: () => tui.requestRender(),
    });
    const composer = new ComposerComponent(
      tui,
      runtime.vault,
      theme,
      () => ({ busy: controller.isBusy(), hasPendingAsk: askBar.hasPending(), askFocused: false }),
      (txt) => controller.handleSubmit(txt),
    );
    const controller = new TuiController({
      runtime,
      logCapture,
      streamState,
      askBar,
      composer,
      requestRender: (force) => tui.requestRender(force),
      onQuit: () => { quitCalled = true; },
    });

    const header = new HeaderComponent(() => controller.headerSnapshot(), theme);
    const stream = new StreamComponent(streamState, theme);
    const scrollView = new ScrollView(stream, { follow: "end", primary: true, scrollbar: "auto" });
    const layout = new VStack([
      { component: header, basis: 1, grow: 0, shrink: 0 },
      { component: scrollView, basis: 0, grow: 1, shrink: 1, minSize: 1 },
      { component: askBar, basis: "auto", grow: 0, shrink: 0, maxSize: 10 },
      { component: composer, basis: "auto", grow: 0, shrink: 0, maxSize: 12 },
    ]);

    tui.start();
    tui.setLayoutRoot(layout);
    tui.setFocus(composer);
    tui.renderNow(true);

    try {
      expect(tui.getScreenLines()).toHaveLength(30);
      controller.handleSubmit("/help");
      controller.handleSubmit("/tasks");
      expect(streamState.notices.some((n) => n.title === "pipa TUI 命令与快捷键")).toBe(true);
      expect(streamState.notices.some((n) => n.title?.startsWith("未结束任务"))).toBe(true);

      // 多步工具调用期间收到新的 router_step start，前一步的工具与正文应继续保留。
      runtime.bus.emit("router", { busy: true });
      runtime.bus.emit("router_step", { phase: "start" });
      runtime.bus.emit("router_thinking", { delta: "正在思考..." });
      runtime.bus.emit("router_delta", { delta: "第一步" });
      runtime.bus.emit("router_tool", { id: "t-1", name: "read", args: { path: "a.md" } });
      runtime.bus.emit("router_tool", { id: "t-1", name: "read", end: true, durationMs: 120 });
      runtime.bus.emit("router_step", { phase: "start" });
      runtime.bus.emit("router_delta", { delta: "第二步" });
      await new Promise((r) => setTimeout(r, 60));
      expect(streamState.live.tools).toHaveLength(1);
      expect(streamState.live.tools[0].id).toBe("t-1");
      expect(streamState.live.text).toBe("第一步\n\n第二步");
      runtime.bus.emit("router", { busy: false });

      controller.handleSubmit("/quit");
      expect(quitCalled).toBe(true);
      expect(Key.ctrl("g")).toBe("ctrl+g");
    } finally {
      controller.dispose();
      tui.stop({ preserveScreen: true });
      await runtime.stop();
    }
  });
});
