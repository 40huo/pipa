import { join } from "node:path";
import type { PipaRuntime } from "../boot.ts";
import type { LogCapture } from "../logger.ts";
import type { Decision } from "../state.ts";
import { findNote, listNotes, TASKS_DIR } from "../vault.ts";
import type { AskBarComponent } from "./ask-bar.ts";
import type { ComposerComponent } from "./composer.ts";
import type { HeaderSnapshot } from "./header.ts";
import type { StreamState } from "./stream.ts";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export interface TuiControllerDeps {
  runtime: PipaRuntime;
  logCapture: LogCapture;
  streamState: StreamState;
  askBar: AskBarComponent;
  composer: ComposerComponent;
  requestRender: (force?: boolean) => void;
  onQuit: () => void;
}

/** 连接 PipaRuntime 的 Bus / Kernel 与 TUI 各组件的事件、节流渲染及斜杠命令。 */
export class TuiController {
  private readonly deps: TuiControllerDeps;
  private unsubBus?: () => void;
  private renderTimer?: ReturnType<typeof setTimeout>;
  private spinnerTimer?: ReturnType<typeof setInterval>;
  private spinnerIdx = 0;
  private cachedModelLabel?: string;
  private cachedContextPercent: number | null | undefined = undefined;
  private pendingCount = 0;
  private workersUsed = 0;
  private busy = false;
  private disposed = false;

  constructor(deps: TuiControllerDeps) {
    this.deps = deps;
    this.syncSnapshot();
    this.syncTranscript();
    this.deps.composer.updateCommands(this.deps.runtime.kernel.routerCommands());
    this.unsubBus = this.deps.runtime.bus.on((event) => this.onBusEvent(event.type, event.data));
    void this.refreshModelLabel();
  }

  headerSnapshot(): HeaderSnapshot {
    return {
      vaultPath: this.deps.runtime.vault,
      modelLabel: this.cachedModelLabel,
      busy: this.busy,
      workersUsed: this.workersUsed,
      workersMax: this.deps.runtime.config.maxWorkers,
      contextPercent: this.cachedContextPercent,
      pendingCount: this.pendingCount,
      spinnerFrame: SPINNER[this.spinnerIdx % SPINNER.length],
    };
  }

  isBusy(): boolean {
    return this.busy;
  }

  resolveTaskTitle(taskId: string): string | undefined {
    try {
      const note = findNote(this.deps.runtime.vault, taskId);
      return note?.meta.title ? String(note.meta.title) : undefined;
    } catch {
      return undefined;
    }
  }

  answerDecision(id: string, answer: unknown): void {
    try {
      this.deps.runtime.kernel.answer(id, answer);
      this.syncSnapshot();
      this.scheduleRender();
    } catch (error) {
      this.deps.streamState.addNotice({
        at: this.deps.runtime.clock.stamp().slice(11, 16),
        level: "error",
        title: "提交回答失败",
        text: error instanceof Error ? error.message : String(error),
      });
      this.scheduleRender();
    }
  }

  async refreshModelLabel(): Promise<void> {
    try {
      const label = await this.deps.runtime.kernel.modelLabel();
      if (!this.disposed) {
        this.cachedModelLabel = label;
        this.deps.streamState.modelLabel = label;
        this.scheduleRender();
      }
    } catch {
      // 模型名读取失败不阻断 TUI 渲染。
    }
  }

  private syncSnapshot(): void {
    const { runtime, streamState, askBar } = this.deps;
    const pending: Decision[] = runtime.store.get().decisions.filter((d) => d.status === "pending");
    this.pendingCount = pending.length;
    this.workersUsed = runtime.kernel.activeWorkers().length;
    this.busy = runtime.kernel.isRouterBusy();
    this.cachedContextPercent = runtime.kernel.routerContextUsage()?.percent;
    streamState.vaultName = runtime.vault;
    askBar.setPending(pending);
    this.updateSpinner();
  }

  private syncTranscript(): void {
    this.deps.streamState.transcript = this.deps.runtime.kernel.routerTranscript();
  }

  private updateSpinner(): void {
    if (this.busy && !this.spinnerTimer && !this.disposed) {
      this.spinnerTimer = setInterval(() => {
        this.spinnerIdx = (this.spinnerIdx + 1) % SPINNER.length;
        this.deps.streamState.spinnerFrame = SPINNER[this.spinnerIdx];
        this.deps.requestRender();
      }, 120);
      this.spinnerTimer.unref();
    } else if (!this.busy && this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = undefined;
    }
  }

  private scheduleRender(): void {
    if (this.disposed || this.renderTimer) return;
    // 30ms 帧合并：将高频 delta 聚合成单次差分刷新。
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined;
      if (!this.disposed) this.deps.requestRender();
    }, 30);
    this.renderTimer.unref();
  }

  private onBusEvent(type: string, data: unknown): void {
    if (this.disposed) return;
    const payload = (data ?? {}) as Record<string, unknown>;
    const { streamState, runtime } = this.deps;

    if (type === "router") {
      const wasBusy = this.busy;
      this.busy = payload.busy === true;
      if (this.busy && !wasBusy) {
        streamState.resetLive();
        streamState.live.active = true;
      } else if (!this.busy) {
        streamState.resetLive();
        this.syncTranscript();
        this.deps.composer.updateCommands(runtime.kernel.routerCommands());
        void this.refreshModelLabel();
      }
      this.syncSnapshot();
      this.scheduleRender();
      return;
    }
    if (type === "router_step") {
      if (payload.phase === "start") {
        streamState.live.active = true;
        streamState.live.thinking = "";
        if (streamState.live.text.trim()) streamState.live.text = `${streamState.live.text.trimEnd()}\n\n`;
        this.scheduleRender();
      }
      return;
    }
    if (type === "router_thinking") {
      streamState.live.active = true;
      streamState.live.thinking += String(payload.delta ?? "");
      this.scheduleRender();
      return;
    }
    if (type === "router_delta") {
      streamState.live.active = true;
      streamState.live.text += String(payload.delta ?? "");
      this.scheduleRender();
      return;
    }
    if (type === "router_tool") {
      streamState.live.active = true;
      const id = String(payload.id ?? "");
      const name = String(payload.name ?? "");
      const existing = streamState.live.tools.find((t) => t.id === id);
      if (payload.end) {
        if (existing) {
          existing.done = true;
          existing.isError = payload.isError === true;
          existing.durationMs = typeof payload.durationMs === "number" ? payload.durationMs : undefined;
        }
      } else {
        streamState.live.tools.push({ id, name, args: payload.args });
      }
      this.scheduleRender();
      return;
    }
    if (type === "router_error") {
      streamState.resetLive();
      streamState.addNotice({
        at: runtime.clock.stamp().slice(11, 16),
        level: "error",
        title: "Router 出错",
        text: String(payload.message ?? "未知错误"),
      });
      this.syncSnapshot();
      this.scheduleRender();
      return;
    }
    if (type === "notification") {
      const level = payload.level === "urgent" ? "error" : payload.level === "ask" ? "warn" : "info";
      streamState.addNotice({
        at: runtime.clock.stamp().slice(11, 16),
        level,
        title: payload.title ? String(payload.title) : undefined,
        text: String(payload.text ?? ""),
      });
      this.scheduleRender();
      return;
    }
    if (type === "decision" || type === "assignment" || type === "state" || type === "tasks") {
      this.syncSnapshot();
      this.scheduleRender();
    }
  }

  handleSubmit(raw: string): void {
    const text = raw.trim();
    if (!text) return;
    if (text.startsWith("/")) {
      const handled = this.handleLocalSlash(text);
      if (handled) return;
    }
    const mode = this.busy ? "steer" : "auto";
    this.deps.runtime.kernel.routerMessage(text, mode);
  }

  private notice(title: string, text: string, level: "info" | "warn" | "error" = "info"): void {
    this.deps.streamState.addNotice({
      at: this.deps.runtime.clock.stamp().slice(11, 16),
      level,
      title,
      text,
    });
    this.scheduleRender();
  }

  private handleLocalSlash(raw: string): boolean {
    const [cmdRaw, ...rest] = raw.slice(1).trim().split(/\s+/);
    const cmd = cmdRaw.toLowerCase();
    const arg = rest.join(" ").trim();
    const { runtime, streamState, logCapture } = this.deps;

    if (cmd === "quit" || cmd === "exit" || cmd === "q") {
      this.deps.onQuit();
      return true;
    }
    if (cmd === "help") {
      this.notice(
        "pipa TUI 命令与快捷键",
        [
          "/status           查看运行事实与今日用量",
          "/tasks            查看未结束任务与运行中 Worker",
          "/model [ref]      查看可用模型或切换 Router 模型",
          "/schedules [run]  查看日程或立即触发指定日程",
          "/logs [n]         查看最近后台日志（默认 20 条）",
          "/expand           切换后台定时/闲时轮次的折叠与展开",
          "/rotate           手动轮换 Router 会话",
          "/quit             干净退出 pipa",
          "快捷键：Enter 发送/插话 · Esc 中止本轮 · Ctrl+G 作答待决 · Ctrl+L 重绘 · Ctrl+C×2 退出",
        ].join("\n"),
      );
      return true;
    }
    if (cmd === "expand") {
      streamState.expandWakeTurns = !streamState.expandWakeTurns;
      this.notice("视图已切换", streamState.expandWakeTurns ? "已展开后台定时与闲时轮次" : "已折叠后台定时与闲时轮次");
      return true;
    }
    if (cmd === "logs") {
      const limit = Math.min(100, Math.max(1, Number(arg) || 20));
      const items = logCapture.entries(limit);
      const body = items.length ? items.map((e) => `${e.t.slice(11)} [${e.level}] ${e.text}`).join("\n") : "（暂无后台日志）";
      this.notice(`最近 ${items.length} 条后台日志`, body);
      return true;
    }
    if (cmd === "status") {
      void runtime.kernel.status().then((s) => {
        const counts = s.taskCounts as Record<string, number>;
        const slots = s.slots as { used: number; total: number };
        const usage = s.usage as { total?: { input: number; output: number; cost: number } };
        const blocks = s.guardBlocks as { today: number };
        const pending = (s.pendingQuestions as unknown[]).length;
        const tok = usage.total ? `${usage.total.input + usage.total.output} tok ($${usage.total.cost.toFixed(4)})` : "0";
        this.notice(
          "运行状态",
          [
            `时间：${String(s.time)} | 模型：${this.cachedModelLabel ?? "未知"} | Router：${s.routerBusy ? "运行中" : "空闲"}`,
            `Worker 槽位：${slots.used}/${slots.total} | 待决问题：${pending} | 今日守卫拦截：${blocks.today}`,
            `任务分布：candidate=${counts.candidate ?? 0} ready=${counts.ready ?? 0} running=${counts.running ?? 0} review=${counts.review ?? 0} blocked=${counts.blocked ?? 0} done=${counts.done ?? 0}`,
            `今日用量：${tok}`,
          ].join("\n"),
        );
      });
      return true;
    }
    if (cmd === "tasks") {
      const notes = listNotes(join(runtime.vault, TASKS_DIR)).filter((n) => !["done", "dropped"].includes(String(n.meta.status ?? "")));
      const activeMap = new Map(runtime.kernel.activeWorkers().map((w) => [w.taskId, w]));
      const lines = notes.slice(0, 20).map((n) => {
        const id = String(n.meta.id ?? n.name.replace(/\.md$/, ""));
        const status = String(n.meta.status ?? "");
        const role = n.meta.role ? ` @${String(n.meta.role)}` : "";
        const live = activeMap.has(id) ? " [运行中]" : "";
        return `${id} [${status}${role}]${live} ${String(n.meta.title ?? "")}`;
      });
      this.notice(`未结束任务（${notes.length} 项）`, lines.length ? lines.join("\n") : "（没有未结束的任务）");
      return true;
    }
    if (cmd === "model") {
      void (async () => {
        if (!arg) {
          const { current, models } = await runtime.kernel.listModels();
          const lines = models.slice(0, 20).map((m) => `${m.ref === current ? "▸ " : "  "}${m.ref}`);
          this.notice(`可用模型（当前：${current ?? "未知"}）`, lines.length ? `${lines.join("\n")}\n用法：/model <provider/model>` : "（没有可用模型）");
          return;
        }
        runtime.audit.add("human", "router.model", { ref: arg });
        await runtime.kernel.setRouterModel(arg);
        await this.refreshModelLabel();
        this.notice("模型已切换", `当前 Router 模型：${arg}`);
      })().catch((err: unknown) => {
        this.notice("模型操作失败", err instanceof Error ? err.message : String(err), "error");
      });
      return true;
    }
    if (cmd === "schedules") {
      const parts = arg.split(/\s+/).filter(Boolean);
      if (parts[0] === "run" && parts[1]) {
        const ok = runtime.scheduler?.runNow(parts[1]) ?? false;
        this.notice(ok ? "已触发日程" : "触发失败", ok ? `已立即执行日程：${parts[1]}` : `找不到日程：${parts[1]}`, ok ? "info" : "warn");
        return true;
      }
      const list = runtime.scheduler?.info() ?? [];
      const lines = list.map((s) => `${s.def.id} ${s.disabled ? "[停用]" : "[启用]"} 上次:${s.lastRun ?? "-"} 下次:${s.nextRun ?? "-"}`);
      this.notice("日程与定时", lines.length ? `${lines.join("\n")}\n提示：/schedules run <id> 可立即触发` : "（未配置日程）");
      return true;
    }
    if (cmd === "rotate") {
      void runtime.kernel.rotateRouter("TUI 手动触发").then((ok) => {
        this.notice(ok ? "会话已轮换" : "当前无法轮换", ok ? "已开启新 Router 会话接续工作。" : "Router 正在忙碌，请空闲后再试。", ok ? "info" : "warn");
      });
      return true;
    }
    return false;
  }

  dispose(): void {
    this.disposed = true;
    this.unsubBus?.();
    this.unsubBus = undefined;
    if (this.renderTimer) clearTimeout(this.renderTimer);
    this.renderTimer = undefined;
    if (this.spinnerTimer) clearInterval(this.spinnerTimer);
    this.spinnerTimer = undefined;
  }
}
