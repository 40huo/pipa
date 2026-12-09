import { Input, Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../../../host.ts";
import type { Assignment, StateSnapshot, TranscriptItem } from "../../../contract.ts";
import { openTextViewer, transcriptText } from "../viewer.ts";
import {
  fitLine,
  formatElapsedSince,
  renderSectionHeader,
  uiColor,
  type ClickRegion,
  type SidebarTabContext,
  type SidebarTabView,
} from "./types.ts";

interface LiveToolEntry {
  id?: string;
  name: string;
  running: boolean;
  isError?: boolean;
  durationMs?: number;
}

interface WorkerLiveBuffer {
  thinking: string;
  text: string;
  tools: LiveToolEntry[];
  assignmentId?: string;
  completed: TranscriptItem[];
}

function emptyLiveBuffer(): WorkerLiveBuffer {
  return { thinking: "", text: "", tools: [], completed: [] };
}

function formatDurationMs(ms: number | undefined): string {
  if (!ms || ms < 0) return "";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * 侧边栏 Tab 3：Worker 实时盯盘（历史转录 + 实时事件流 + 内联插话 + 中止）。
 */
export class WorkersTab implements SidebarTabView {
  readonly id = "workers" as const;
  readonly label = "Workers";

  private readonly ctx: SidebarTabContext;
  private readonly onTaskSelected?: () => void;
  private activeTaskId?: string;
  private readonly transcripts = new Map<string, TranscriptItem[]>();
  private readonly liveByTask = new Map<string, WorkerLiveBuffer>();
  private readonly reads = new Map<string, { dirty: boolean; promise: Promise<void> }>();
  private readonly errors = new Map<string, string>();
  private generation = 0;
  private suspended = false;
  private draftTaskId?: string;
  private viewerAbort?: AbortController;
  private clickRegions: ClickRegion[] = [];
  private composingMessage = false;
  private busyAction = false;
  private readonly messageInput: Input;
  private readonly unsubs: (() => void)[] = [];

  constructor(ctx: SidebarTabContext, onTaskSelected?: () => void) {
    this.ctx = ctx;
    this.onTaskSelected = onTaskSelected;
    this.messageInput = new Input({
      prompt: "插话 › ",
      placeholder: "输入消息回车发给 Worker（Esc 取消）",
      placeholderStyle: (s) => uiColor.fg(this.ctx.getTheme(), "dim", s),
    });
    this.messageInput.onSubmit = (val) => {
      const text = val.trim();
      const target = this.draftTaskId;
      if (!text || !target || this.busyAction) return;
      void this.sendMessage(target, text);
    };
    this.messageInput.onEscape = () => {
      this.composingMessage = false;
      this.messageInput.focused = false;
      this.messageInput.setValue("");
      this.ctx.requestRender();
    };

    this.unsubs.push(
      ctx.client.on("worker_step", (ev) => {
        const buf = this.ensureLive(ev.taskId, ev.assignmentId);
        if (!buf) return;
        if (ev.phase === "end") {
          // 先保留已完成消息，正式转录成功返回后才移交，下一轮 start 不会抹掉它。
          if (buf.text.trim()) buf.completed.push({ role: "assistant", text: buf.text });
          buf.completed = buf.completed.slice(-12);
          buf.text = "";
          buf.thinking = "";
          void this.loadTranscript(ev.taskId, true);
        }
        this.onLiveUpdate();
      }),
      ctx.client.on("worker_thinking", (ev) => {
        const buf = this.ensureLive(ev.taskId, ev.assignmentId);
        if (!buf) return;
        buf.thinking += ev.delta;
        if (buf.thinking.length > 2000) buf.thinking = buf.thinking.slice(-2000);
        this.onLiveUpdate();
      }),
      ctx.client.on("worker_delta", (ev) => {
        const buf = this.ensureLive(ev.taskId, ev.assignmentId);
        if (!buf) return;
        buf.text += ev.delta;
        if (buf.text.length > 4000) buf.text = buf.text.slice(-4000);
        this.onLiveUpdate();
      }),
      ctx.client.on("worker_tool", (ev) => {
        const buf = this.ensureLive(ev.taskId, ev.assignmentId);
        if (!buf) return;
        if (ev.end) {
          const existing = [...buf.tools].reverse().find((t) => (ev.id ? t.id === ev.id : t.name === ev.name && t.running));
          if (existing) {
            existing.running = false;
            existing.isError = ev.isError;
            existing.durationMs = ev.durationMs;
          } else {
            buf.tools.push({ id: ev.id, name: ev.name, running: false, isError: ev.isError, durationMs: ev.durationMs });
          }
        } else {
          buf.tools.push({ id: ev.id, name: ev.name, running: true });
          if (buf.tools.length > 30) buf.tools.shift();
        }
        this.onLiveUpdate();
      }),
      ctx.client.on("assignment", (a) => {
        if (this.suspended) return;
        const current = this.ctx.getSnapshot()?.assignments.find((run) => run.taskId === a.taskId && run.status === "running");
        if (a.status !== "running" && current && current.id !== a.id) return;
        const buf = this.liveByTask.get(a.taskId);
        if (a.status !== "running" && buf?.assignmentId && buf.assignmentId !== a.id) return;
        if (a.status === "running" && buf?.assignmentId !== a.id) {
          this.reads.delete(a.taskId);
          this.transcripts.delete(a.taskId);
          this.errors.delete(a.taskId);
          this.liveByTask.set(a.taskId, { ...emptyLiveBuffer(), assignmentId: a.id });
        }
        if (a.status !== "running" || this.resolveActiveTaskId() === a.taskId) {
          void this.loadTranscript(a.taskId, true);
        }
        this.ctx.requestRender();
      }),
    );
  }

  private ensureLive(taskId: string, assignmentId?: string): WorkerLiveBuffer | undefined {
    if (this.suspended) return undefined;
    const active = this.ctx.getSnapshot()?.assignments.find((a) => a.taskId === taskId && a.status === "running");
    let buf = this.liveByTask.get(taskId);
    const expected = buf?.assignmentId ?? active?.id;
    if (assignmentId && expected && assignmentId !== expected) return undefined;
    if (!buf) {
      buf = { ...emptyLiveBuffer(), assignmentId: assignmentId ?? active?.id };
      this.liveByTask.set(taskId, buf);
      if (this.liveByTask.size > 24) this.liveByTask.delete(this.liveByTask.keys().next().value!);
    }
    return buf;
  }

  private onLiveUpdate(): void {
    // 原生 ScrollView 只在跟随态自动到底，不用实时事件抢走用户正在阅读的位置。
    this.ctx.requestRender();
  }

  badge(snapshot: StateSnapshot | undefined): string | undefined {
    if (!snapshot) return undefined;
    const running = snapshot.assignments.filter((a) => a.status === "running").length;
    return running > 0 ? String(running) : undefined;
  }

  isCapturingInput(): boolean {
    return this.composingMessage;
  }

  /** 跳转到指定任务的盯盘视图。 */
  selectTask(taskId: string): void {
    const changed = this.activeTaskId !== taskId;
    this.activeTaskId = taskId;
    if (changed) this.onTaskSelected?.();
    this.composingMessage = false;
    this.messageInput.focused = false;
    this.messageInput.setValue("");
    this.draftTaskId = undefined;
    void this.loadTranscript(taskId);
    this.ctx.requestRender();
  }

  onActivate(): void {
    const target = this.resolveActiveTaskId();
    if (target) void this.loadTranscript(target, true);
  }

  onSnapshot(): void {
    const target = this.resolveActiveTaskId();
    if (target && !this.transcripts.has(target) && !this.reads.has(target)) {
      void this.loadTranscript(target, true);
    }
  }

  private uniqueAssignments(): Assignment[] {
    const snap = this.ctx.getSnapshot();
    if (!snap) return [];
    const seen = new Set<string>();
    const out: Assignment[] = [];
    for (const a of snap.assignments) {
      if (seen.has(a.taskId)) continue;
      seen.add(a.taskId);
      out.push(a);
    }
    return out;
  }

  private resolveActiveTaskId(): string | undefined {
    const list = this.uniqueAssignments();
    if (this.activeTaskId && (list.some((a) => a.taskId === this.activeTaskId) || this.liveByTask.has(this.activeTaskId))) {
      return this.activeTaskId;
    }
    const running = list.find((a) => a.status === "running");
    const next = running?.taskId ?? list[0]?.taskId;
    if (next) this.activeTaskId = next;
    return next;
  }

  private loadTranscript(taskId: string, _silent = false): Promise<void> {
    if (this.suspended) return Promise.resolve();
    const existing = this.reads.get(taskId);
    if (existing) {
      existing.dirty = true;
      return existing.promise;
    }
    const generation = this.generation;
    const read = { dirty: true, promise: Promise.resolve() };
    read.promise = Promise.resolve().then(async () => {
      while (read.dirty && generation === this.generation && this.reads.get(taskId) === read) {
        read.dirty = false;
        const live = this.liveByTask.get(taskId);
        const completed = [...(live?.completed ?? [])];
        try {
          const items = await this.ctx.client.tasks.transcript(taskId);
          if (generation !== this.generation || this.reads.get(taskId) !== read) return;
          if (read.dirty) continue;
          this.transcripts.delete(taskId);
          this.transcripts.set(taskId, items.slice(-200));
          if (this.transcripts.size > 24) this.transcripts.delete(this.transcripts.keys().next().value!);
          this.errors.delete(taskId);
          if (live && this.liveByTask.get(taskId) === live) {
            // 成功响应也可能尚未包含刚完成的消息；只移交已经能在正式转录中确认的项。
            const remaining = [...items.filter((item) => item.role === "assistant")];
            const confirmedTools = new Set(items.filter((item) => item.role === "toolResult").map((item) => item.toolCallId));
            live.tools = live.tools.filter((tool) => tool.running || !tool.id || !confirmedTools.has(tool.id));
            const confirmed = new Set(completed.filter((item) => {
              const index = remaining.findIndex((stored) =>
                stored.text.endsWith(item.text) && (item.calls ?? []).every((call) => stored.calls?.some((c) => c.id === call.id)),
              );
              if (index < 0) return false;
              remaining.splice(index, 1);
              return true;
            }));
            live.completed = live.completed.filter((item) => !confirmed.has(item));
          }
        } catch (error) {
          if (generation !== this.generation || this.reads.get(taskId) !== read) return;
          if (read.dirty) continue;
          this.errors.set(taskId, error instanceof Error ? error.message : String(error));
        }
      }
    }).finally(() => {
      if (this.reads.get(taskId) !== read) return;
      this.reads.delete(taskId);
      this.ctx.requestRender();
    });
    this.reads.set(taskId, read);
    this.ctx.requestRender();
    return read.promise;
  }

  suspend(): void {
    this.viewerAbort?.abort();
    this.viewerAbort = undefined;
    this.suspended = true;
    this.generation++;
    this.reads.clear();
    this.busyAction = false;
  }

  /** 切换 Vault 时清空旧工作区选中的 Worker、草稿与转录缓存。 */
  resetForVaultSwitch(): void {
    this.suspend();
    this.activeTaskId = undefined;
    this.draftTaskId = undefined;
    this.composingMessage = false;
    this.messageInput.focused = false;
    this.messageInput.setValue("");
    this.transcripts.clear();
    this.liveByTask.clear();
    this.errors.clear();
  }

  resume(): void {
    this.suspended = false;
    // Router 换会话期间 Worker 仍可能继续执行，重新拉取，不把暂停前缓存当最新事实。
    this.liveByTask.clear();
    this.transcripts.clear();
    this.errors.clear();
  }

  renderBody(width: number): readonly string[] {
    const theme = this.ctx.getTheme();
    const snap = this.ctx.getSnapshot();
    const lines: string[] = [];
    this.clickRegions = [];

    const assignments = this.uniqueAssignments();
    const activeId = this.resolveActiveTaskId();

    if (!activeId) {
      lines.push(fitLine("", width));
      lines.push(fitLine(uiColor.fg(theme, "dim", " 暂无活跃或近期 Worker 派工"), width));
      lines.push(fitLine(uiColor.fg(theme, "dim", " 在「任务」页按 d 可手动派工"), width));
      return lines;
    }

    // 1. 顶部任务切换条（最多展示 4 个，支持点击或 [ / ] 切换）
    let cursor = 1;
    const chipParts: string[] = [];
    for (const a of assignments.slice(0, 4)) {
      const isActive = a.taskId === activeId;
      const dot = a.status === "running" ? "●" : a.status === "failed" ? "✕" : "✓";
      const label = `${dot}${a.taskId.slice(-5)}`;
      const styled = isActive
        ? uiColor.bold(theme, uiColor.fg(theme, "accent", `[${label}]`))
        : uiColor.fg(theme, a.status === "running" ? "text" : "dim", label);
      const w = visibleWidth(isActive ? `[${label}]` : label);
      this.clickRegions.push({
        row: 0,
        startX: cursor,
        endX: cursor + w - 1,
        action: () => this.selectTask(a.taskId),
      });
      chipParts.push(styled);
      cursor += w + 1;
    }
    if (chipParts.length > 0) {
      lines.push(fitLine(` ${chipParts.join(" ")}`, width));
    }

    const current = assignments.find((a) => a.taskId === activeId);
    const taskView = snap?.tasks.find((t) => t.id === activeId);
    const isRunning = current?.status === "running";
    const elapsed = current?.status === "running" ? formatElapsedSince(current.startedAt) : "";
    const statusText = isRunning
      ? uiColor.fg(theme, "accent", `● 运行中${elapsed ? ` ${elapsed}` : ""}`)
      : uiColor.fg(theme, current?.status === "failed" ? "error" : "muted", current?.status ?? "已结束");

    lines.push(
      fitLine(
        ` ${uiColor.bold(theme, activeId)} ${uiColor.fg(theme, "muted", current?.role ?? "")} · ${statusText}`,
        width,
      ),
    );
    if (taskView?.title) {
      lines.push(fitLine(uiColor.fg(theme, "dim", ` ${truncateToWidth(taskView.title, Math.max(8, width - 2), "…")}`), width));
    }
    lines.push(fitLine(uiColor.fg(theme, "borderMuted", "─".repeat(width)), width));

    // 2. 历史转录（最近 12 条，精简呈现）
    const history = [...(this.transcripts.get(activeId) ?? []), ...(this.liveByTask.get(activeId)?.completed ?? [])];
    const error = this.errors.get(activeId);
    if (error) lines.push(fitLine(uiColor.fg(theme, "warning", ` 转录刷新失败：${error} · r 重试`), width));
    if (this.reads.has(activeId) && history.length === 0) {
      lines.push(fitLine(uiColor.fg(theme, "dim", " 正在加载执行记录…"), width));
    } else {
      const recent = history.slice(-12);
      const toolErrors = new Set(
        history.filter((h) => h.role === "toolResult" && h.isError && h.toolCallId).map((h) => h.toolCallId!),
      );
      for (const item of recent) {
        if (item.role === "user") {
          const text = item.text.replace(/\s+/g, " ").trim();
          if (!text) continue;
          lines.push(fitLine(` ${uiColor.fg(theme, "muted", "▸")} ${uiColor.fg(theme, "muted", truncateToWidth(text, Math.max(8, width - 4), "…"))}`, width));
        } else if (item.role === "assistant") {
          if (item.calls?.length) {
            for (const call of item.calls) {
              const isErr = toolErrors.has(call.id);
              const icon = isErr ? uiColor.fg(theme, "error", "✕") : uiColor.fg(theme, "success", "✓");
              lines.push(fitLine(`  ${icon} ${uiColor.fg(theme, "muted", call.name)}`, width));
            }
          }
          const body = item.text.trim();
          if (body) {
            for (const raw of body.split("\n").slice(0, 8)) {
              for (const w of wrapTextWithAnsi(raw, Math.max(10, width - 2))) {
                lines.push(fitLine(` ${w}`, width));
              }
            }
          }
        }
      }
    }

    // 3. 实时流缓冲（正在运行的工具、思考预览与增量正文）
    const live = this.liveByTask.get(activeId);
    if (live && (live.tools.length > 0 || live.thinking.trim() || live.text.trim())) {
      lines.push(fitLine("", width));
      lines.push(renderSectionHeader("实时活动", isRunning ? "live" : undefined, width, theme));
      for (const tool of live.tools.slice(-8)) {
        const icon = tool.running
          ? uiColor.fg(theme, "accent", "◌")
          : tool.isError
            ? uiColor.fg(theme, "error", "✕")
            : uiColor.fg(theme, "success", "✓");
        const dur = formatDurationMs(tool.durationMs);
        lines.push(fitLine(`  ${icon} ${uiColor.fg(theme, tool.running ? "text" : "muted", tool.name)}${dur ? uiColor.fg(theme, "dim", ` ${dur}`) : ""}`, width));
      }
      const thinkClean = live.thinking.replace(/\s+/g, " ").trim();
      if (thinkClean && !live.text.trim()) {
        const preview = thinkClean.slice(-Math.max(20, (width - 6) * 2));
        for (const w of wrapTextWithAnsi(preview, Math.max(10, width - 4)).slice(-2)) {
          lines.push(fitLine(`  ${uiColor.fg(theme, "dim", w)}`, width));
        }
      }
      if (live.text.trim()) {
        for (const raw of live.text.trim().split("\n").slice(-10)) {
          for (const w of wrapTextWithAnsi(raw, Math.max(10, width - 2))) {
            lines.push(fitLine(` ${w}`, width));
          }
        }
      }
    } else if (history.length === 0 && !this.reads.has(activeId)) {
      lines.push(fitLine(uiColor.fg(theme, "dim", " 暂无输出，等待 Worker 回传…"), width));
    }

    return lines;
  }

  renderFooter(width: number): readonly string[] {
    const theme = this.ctx.getTheme();
    if (this.composingMessage) {
      return this.messageInput.render(width).map((l) => fitLine(l, width));
    }
    const activeId = this.resolveActiveTaskId();
    const isRunning = !!activeId && this.uniqueAssignments().some((a) => a.taskId === activeId && a.status === "running");
    const hint = isRunning
      ? "[/] 切换 · m 插话 · x 中止 · o 任务详情"
      : "[/] 切换 · o 任务详情 · r 刷新";
    return [fitLine(` ${uiColor.fg(theme, "dim", "h 完整执行记录（当前会话快照）")}`, width), fitLine(` ${uiColor.fg(theme, "dim", hint)}`, width)];
  }

  handleInput(data: string): boolean {
    if (this.busyAction || this.viewerAbort) return true;
    if (this.composingMessage) {
      this.messageInput.handleInput(data);
      return true;
    }

    const list = this.uniqueAssignments();
    const activeId = this.resolveActiveTaskId();

    if (data === "[" || data === "]") {
      if (list.length > 1 && activeId) {
        const idx = list.findIndex((a) => a.taskId === activeId);
        const delta = data === "[" ? -1 : 1;
        const next = list[(idx + delta + list.length) % list.length];
        if (next) this.selectTask(next.taskId);
      }
      return true;
    }

    if (data === "h" && activeId) {
      void this.inspectHistory(activeId);
      return true;
    }

    if (data === "m" && activeId) {
      const running = list.some((a) => a.taskId === activeId && a.status === "running");
      if (!running) {
        this.ctx.notify("该任务当前没有运行中的 Worker", "info");
        return true;
      }
      this.draftTaskId = activeId;
      this.composingMessage = true;
      this.messageInput.focused = true;
      return true;
    }

    if (data === "x" && activeId) {
      void this.confirmAbort(activeId);
      return true;
    }

    if (data === "o" && activeId) {
      this.ctx.openTask(activeId);
      return true;
    }

    if (data === "r") {
      void this.ctx.refreshSnapshot();
      if (activeId) void this.loadTranscript(activeId);
      return true;
    }

    return false;
  }

  handleBodyClick(row: number, x: number): boolean {
    if (this.busyAction || this.composingMessage || this.viewerAbort) return true;
    for (const region of this.clickRegions) {
      if (
        region.row === row &&
        x >= (region.startX ?? 0) &&
        x <= (region.endX ?? Number.MAX_SAFE_INTEGER)
      ) {
        region.action();
        return true;
      }
    }
    return false;
  }

  private async inspectHistory(taskId: string): Promise<void> {
    const ui = this.ctx.getUiContext();
    if (!ui?.hasUI || this.suspended || this.viewerAbort) return;
    const controller = new AbortController();
    this.viewerAbort = controller;
    try {
      await openTextViewer(ui, `${taskId} · 完整执行记录（当前会话快照）`, async () =>
        transcriptText(await this.ctx.client.tasks.transcript(taskId)) || "暂无执行记录", controller.signal);
    } finally {
      if (this.viewerAbort === controller) this.viewerAbort = undefined;
    }
  }

  private async sendMessage(taskId: string, text: string): Promise<void> {
    this.busyAction = true;
    const generation = this.generation;
    try {
      await this.ctx.client.tasks.message(taskId, text);
      if (generation !== this.generation) return;
      this.composingMessage = false;
      this.messageInput.focused = false;
      this.messageInput.setValue("");
      this.draftTaskId = undefined;
      this.ctx.notify(`已向 ${taskId} 的 Worker 插话`, "info");
      await this.loadTranscript(taskId, true);
    } catch (error) {
      if (generation !== this.generation) return;
      this.ctx.notify(`插话失败，草稿已保留：${error instanceof Error ? error.message : String(error)}`, "error");
    } finally {
      if (generation === this.generation) {
        this.busyAction = false;
        this.ctx.requestRender();
      }
    }
  }

  private async confirmAbort(taskId: string): Promise<void> {
    const uiCtx = this.ctx.getUiContext();
    if (!uiCtx?.hasUI) return;
    this.busyAction = true;
    const generation = this.generation;
    try {
      const ok = await uiCtx.ui.confirm(`中止 ${taskId}？`, "确定要中止当前正在运行的 Worker 吗？");
      if (!ok || generation !== this.generation) return;
      await this.ctx.client.tasks.abort(taskId);
      if (generation !== this.generation) return;
      this.ctx.notify(`已中止 ${taskId}`, "info");
      await this.ctx.refreshSnapshot();
    } catch (error) {
      if (generation === this.generation) this.ctx.notify(String((error as Error)?.message ?? error), "error");
    } finally {
      if (generation === this.generation) {
        this.busyAction = false;
        this.ctx.requestRender();
      }
    }
  }

  dispose(): void {
    this.suspend();
    this.transcripts.clear();
    this.liveByTask.clear();
    this.errors.clear();
    for (const off of this.unsubs) off();
    this.unsubs.length = 0;
  }
}
