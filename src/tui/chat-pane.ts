import { basename } from "node:path";
import type { ContextUsageView, RouterInfo, SlashCommandView, TranscriptItem } from "../contract.ts";
import {
  buildEditorTheme,
  buildMarkdownTheme,
  CombinedAutocompleteProvider,
  Editor,
  Key,
  Markdown,
  matchesKey,
  ScrollView,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  VStack,
  wrapTextWithAnsi,
  type Component,
  type SlashCommand,
  type Theme,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "../host.ts";
import type { TuiExtensionHost } from "./ui-host.ts";

export type TuiConnStatus = "connecting" | "connected" | "reconnecting" | "disconnected";

export interface LiveToolState {
  id: string;
  name: string;
  args?: string;
  state: "running" | "done" | "error";
  durationMs?: number;
  output?: string;
}

export interface LiveStepState {
  thinking: string;
  text: string;
  tools: LiveToolState[];
}

export interface RouterLiveState {
  active: boolean;
  steps: LiveStepState[];
  error?: string;
}

function cleanText(raw: string): string {
  return stripTerminalSequences(raw)
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
}

function fitLine(text: string, width: number): string {
  const safe = Math.max(1, width);
  const clipped = truncateToWidth(text, safe, "…");
  const pad = Math.max(0, safe - visibleWidth(clipped));
  return pad > 0 ? `${clipped}${" ".repeat(pad)}` : clipped;
}

function formatDuration(ms?: number): string {
  if (!ms || ms <= 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  return sec < 60 ? `${sec.toFixed(1)}s` : `${Math.floor(sec / 60)}m${Math.round(sec % 60)}s`;
}

function formatTokens(usage?: { input: number; output: number }): string {
  if (!usage) return "";
  const total = (usage.input ?? 0) + (usage.output ?? 0);
  if (total <= 0) return "";
  return total >= 1000 ? `${(total / 1000).toFixed(1)}k tok` : `${total} tok`;
}

function formatArgsSnippet(args: unknown): string {
  if (args === undefined || args === null) return "";
  const raw = typeof args === "string" ? args : (() => {
    try { return JSON.stringify(args); } catch { return String(args); }
  })();
  const compact = cleanText(raw).replace(/\s+/g, " ").trim();
  return compact.length > 72 ? `${compact.slice(0, 71)}…` : compact;
}

export interface ChatPaneCallbacks {
  onSubmit: (text: string) => void;
  onRequestRender: () => void;
  onFocusChat?: () => void;
}

/**
 * 左侧 Router 对话主视口：标题栏 + 可滚动转录与实时流 + 待决提示条 + Editor 输入框 + 状态底栏。
 * 纯 pi-tui 组件，所有数据来自 Unix socket 后端事件与 RPC。
 */
export class RouterChatPane {
  readonly root: VStack;
  readonly editor: Editor;
  readonly scrollView: ScrollView;

  private vaultPath?: string;
  private daemonPid?: number;
  private connStatus: TuiConnStatus = "connecting";
  private busy = false;
  private modelLabel?: string;
  private contextUsage?: ContextUsageView;
  private transcript: TranscriptItem[] = [];
  private optimisticUser?: string;
  private live: RouterLiveState = { active: false, steps: [] };
  private followBottom = true;
  private hasUnreadBelow = false;
  private renderedLines: string[] = [];
  private renderedWidth = 0;
  private contentDirty = true;

  private readonly theme: Theme;
  private readonly uiHost: TuiExtensionHost;
  private readonly cb: ChatPaneCallbacks;

  constructor(
    tui: TUI,
    theme: Theme,
    uiHost: TuiExtensionHost,
    cb: ChatPaneCallbacks,
  ) {
    this.theme = theme;
    this.uiHost = uiHost;
    this.cb = cb;
    this.editor = new Editor(tui, buildEditorTheme(theme));
    this.editor.onSubmit = (text) => {
      this.cb.onSubmit(text);
    };

    const transcriptBody: Component = {
      invalidate: () => {
        this.contentDirty = true;
      },
      render: (width) => {
        const safe = Math.max(16, width);
        if (this.contentDirty || this.renderedWidth !== safe) {
          this.renderedWidth = safe;
          this.renderedLines = this.buildTranscriptLines(safe);
          this.contentDirty = false;
        }
        return this.renderedLines;
      },
    };

    this.scrollView = new ScrollView(transcriptBody, { overscroll: "contain", scrollbar: "auto" });
    const origScrollMouse = this.scrollView.handleMouse.bind(this.scrollView);
    this.scrollView.handleMouse = (ev: TuiMouseEvent) => {
      if (ev.type === "press" && ev.button === "left") {
        this.cb.onFocusChat?.();
      }
      const res = origScrollMouse(ev);
      if (ev.type === "wheel") this.syncFollowState();
      return res;
    };

    const header: Component = {
      invalidate: () => {},
      render: (width) => this.renderHeader(width),
      handleMouse: (ev: TuiMouseEvent): TuiMouseEventResult | undefined => {
        if (ev.type === "press" && ev.button === "left") {
          this.cb.onFocusChat?.();
          return { handled: true, render: true };
        }
        return undefined;
      },
    };

    const followHint: Component = {
      invalidate: () => {},
      render: (width) => {
        if (this.followBottom || !this.hasUnreadBelow) return [];
        const hint = this.theme.fg("accent", " ↓ 有新消息 · 按 End 回到底部");
        return [fitLine(hint, width)];
      },
    };

    const widgetsSlot: Component = {
      invalidate: () => {},
      render: (width) => {
        const widgets = this.uiHost.getWidgets("aboveEditor");
        if (!widgets.length) return [];
        const lines: string[] = [];
        for (const w of widgets) {
          lines.push(...w.render(width));
        }
        return lines;
      },
      handleMouse: (ev: TuiMouseEvent): TuiMouseEventResult | undefined => {
        const widgets = this.uiHost.getWidgets("aboveEditor");
        let rowOffset = 0;
        for (const w of widgets) {
          const rendered = w.render(Math.max(16, ev.width));
          if (ev.y >= rowOffset && ev.y < rowOffset + rendered.length) {
            return w.handleMouse?.({ ...ev, y: ev.y - rowOffset, height: rendered.length });
          }
          rowOffset += rendered.length;
        }
        return undefined;
      },
    };

    const footer: Component = {
      invalidate: () => {},
      render: (width) => this.renderFooter(width),
      handleMouse: (ev: TuiMouseEvent): TuiMouseEventResult | undefined => {
        if (ev.type === "press" && ev.button === "left") {
          this.cb.onFocusChat?.();
          return { handled: true, render: true };
        }
        return undefined;
      },
    };

    const origEditorMouse = this.editor.handleMouse?.bind(this.editor);
    this.editor.handleMouse = (ev: TuiMouseEvent): TuiMouseEventResult | undefined => {
      if (ev.type === "press" && ev.button === "left") {
        this.cb.onFocusChat?.();
      }
      const res = origEditorMouse?.(ev);
      if (res) return res;
      if (ev.type === "press" && ev.button === "left") return { handled: true, render: true };
      return undefined;
    };

    this.root = new VStack(
      [
        { component: header, shrink: 0 },
        { component: this.scrollView, basis: 0, grow: 1, shrink: 1, minSize: 4 },
        { component: followHint, shrink: 0 },
        { component: widgetsSlot, shrink: 0 },
        { component: this.editor, shrink: 0 },
        { component: footer, shrink: 0 },
      ],
      { align: "stretch" },
    );
  }

  setConnection(opts: { status?: TuiConnStatus; vault?: string; pid?: number }): void {
    if (opts.status !== undefined) this.connStatus = opts.status;
    if (opts.vault !== undefined) this.vaultPath = opts.vault;
    if (opts.pid !== undefined) this.daemonPid = opts.pid;
    this.cb.onRequestRender();
  }

  setCommands(builtins: SlashCommand[], routerCommands: readonly SlashCommandView[] = []): void {
    const seen = new Set<string>();
    const all: SlashCommand[] = [];
    for (const cmd of builtins) {
      if (seen.has(cmd.name)) continue;
      seen.add(cmd.name);
      all.push(cmd);
    }
    for (const cmd of routerCommands) {
      if (seen.has(cmd.name)) continue;
      seen.add(cmd.name);
      all.push({ name: cmd.name, description: cmd.description });
    }
    this.editor.setAutocompleteProvider(new CombinedAutocompleteProvider(all, this.vaultPath ?? process.cwd(), null));
  }

  applyRouterInfo(info: RouterInfo): void {
    this.busy = info.busy;
    this.modelLabel = info.model;
    this.contextUsage = info.contextUsage;
    this.transcript = info.transcript ?? [];
    if (!info.busy) {
      this.live = { active: false, steps: [] };
      this.optimisticUser = undefined;
    }
    this.markDirtyAndScroll();
  }

  setOptimisticUserMessage(text: string | undefined): void {
    this.optimisticUser = text;
    if (text) {
      this.followBottom = true;
      this.hasUnreadBelow = false;
    }
    this.markDirtyAndScroll();
  }

  setBusy(busy: boolean): void {
    this.busy = busy;
    if (busy) {
      this.live = { active: true, steps: this.live.steps.length ? this.live.steps : [] };
    } else {
      this.live.active = false;
    }
    this.markDirtyAndScroll();
  }

  isBusy(): boolean {
    return this.busy;
  }

  pushLiveStepStart(): void {
    this.live.active = true;
    this.live.steps.push({ thinking: "", text: "", tools: [] });
    this.markDirtyAndScroll();
  }

  pushLiveThinking(delta: string): void {
    if (!delta) return;
    this.live.active = true;
    const step = this.ensureLiveStep();
    step.thinking += delta;
    this.markDirtyAndScroll();
  }

  pushLiveText(delta: string): void {
    if (!delta) return;
    this.live.active = true;
    const step = this.ensureLiveStep();
    step.text += delta;
    this.markDirtyAndScroll();
  }

  pushLiveTool(ev: { id?: string; name?: string; args?: unknown; end?: boolean; isError?: boolean; durationMs?: number; output?: string }): void {
    this.live.active = true;
    const step = this.ensureLiveStep();
    const id = ev.id ?? `${ev.name ?? "tool"}-${step.tools.length}`;
    const existing = step.tools.find((t) => t.id === id);
    if (ev.end) {
      if (existing) {
        existing.state = ev.isError ? "error" : "done";
        existing.durationMs = ev.durationMs;
        existing.output = ev.output;
      } else {
        step.tools.push({
          id,
          name: ev.name ?? "tool",
          state: ev.isError ? "error" : "done",
          durationMs: ev.durationMs,
          output: ev.output,
        });
      }
    } else if (!existing) {
      step.tools.push({
        id,
        name: ev.name ?? "tool",
        args: formatArgsSnippet(ev.args),
        state: "running",
      });
    }
    this.markDirtyAndScroll();
  }

  pushLiveError(message: string): void {
    this.live.active = false;
    this.live.error = message;
    this.markDirtyAndScroll();
  }

  resetForVaultChange(): void {
    this.transcript = [];
    this.live = { active: false, steps: [] };
    this.optimisticUser = undefined;
    this.busy = false;
    this.modelLabel = undefined;
    this.contextUsage = undefined;
    this.followBottom = true;
    this.hasUnreadBelow = false;
    this.markDirtyAndScroll();
  }

  /** 处理聊天区的翻页/回到底部快捷键（仅在输入框非空导航冲突之外生效）。 */
  handleViewportKey(data: string): boolean {
    if (matchesKey(data, Key.pageUp)) {
      this.scrollView.scrollBy(-Math.max(4, this.scrollView.viewportHeight - 2));
      this.syncFollowState();
      this.cb.onRequestRender();
      return true;
    }
    if (matchesKey(data, Key.pageDown)) {
      this.scrollView.scrollBy(Math.max(4, this.scrollView.viewportHeight - 2));
      this.syncFollowState();
      this.cb.onRequestRender();
      return true;
    }
    if (matchesKey(data, Key.end) && !this.editor.getText()) {
      this.followBottom = true;
      this.hasUnreadBelow = false;
      this.scrollView.scrollToEnd();
      this.cb.onRequestRender();
      return true;
    }
    if (matchesKey(data, Key.home) && !this.editor.getText()) {
      this.followBottom = false;
      this.scrollView.scrollToStart();
      this.cb.onRequestRender();
      return true;
    }
    return false;
  }

  private ensureLiveStep(): LiveStepState {
    let last = this.live.steps[this.live.steps.length - 1];
    if (!last) {
      last = { thinking: "", text: "", tools: [] };
      this.live.steps.push(last);
    }
    return last;
  }

  private syncFollowState(): void {
    const maxTop = Math.max(0, this.renderedLines.length - this.scrollView.viewportHeight);
    if (this.scrollView.scrollTop >= maxTop) {
      this.followBottom = true;
      this.hasUnreadBelow = false;
    } else {
      this.followBottom = false;
    }
  }

  private markDirtyAndScroll(): void {
    this.contentDirty = true;
    if (this.followBottom) {
      this.scrollView.scrollToEnd();
      this.hasUnreadBelow = false;
    } else {
      this.hasUnreadBelow = true;
    }
    this.cb.onRequestRender();
  }

  private renderHeader(width: number): readonly string[] {
    const safe = Math.max(20, width);
    const t = this.theme;
    const vaultLabel = this.vaultPath ? basename(this.vaultPath) : "未选 Vault";
    const connBadge = this.connStatus === "connected"
      ? t.fg("success", "● 已连接")
      : this.connStatus === "reconnecting"
        ? t.fg("warning", "◐ 重连中")
        : this.connStatus === "connecting"
          ? t.fg("accent", "◐ 连接中")
          : t.fg("error", "○ 已断开");
    const busyBadge = this.busy ? ` ${t.fg("accent", "⚡ 处理中")}` : "";
    const left = ` ${t.bold(t.fg("accent", "pipa"))} ${t.fg("text", vaultLabel)}${busyBadge}`;

    const rightParts: string[] = [];
    if (this.modelLabel) rightParts.push(t.fg("muted", this.modelLabel));
    if (this.contextUsage?.percent !== null && this.contextUsage?.percent !== undefined) {
      const pct = Math.round(this.contextUsage.percent);
      rightParts.push(t.fg(pct >= 65 ? "warning" : "dim", `${pct}%`));
    }
    rightParts.push(connBadge);
    if (this.daemonPid) rightParts.push(t.fg("dim", `PID ${this.daemonPid}`));
    const right = `${rightParts.join(t.fg("dim", " · "))} `;

    const gap = Math.max(1, safe - visibleWidth(left) - visibleWidth(right));
    const topLine = visibleWidth(left) + visibleWidth(right) + 1 <= safe
      ? fitLine(`${left}${" ".repeat(gap)}${right}`, safe)
      : fitLine(`${left}  ${connBadge}`, safe);
    const rule = t.fg("borderMuted", "─".repeat(safe));
    return [topLine, rule];
  }

  private renderFooter(width: number): readonly string[] {
    const safe = Math.max(20, width);
    const t = this.theme;
    const out: string[] = [];
    const toast = this.uiHost.currentToast();
    if (toast) {
      const icon = toast.level === "error" ? t.fg("error", "✕") : toast.level === "warning" ? t.fg("warning", "▲") : t.fg("success", "✓");
      const color = toast.level === "error" ? "error" : toast.level === "warning" ? "warning" : "text";
      out.push(fitLine(` ${icon} ${t.fg(color, cleanText(toast.text))}`, safe));
    }
    const statusText = [...this.uiHost.statuses.values()].join(t.fg("dim", " · "));
    const left = statusText ? ` ${statusText}` : ` ${t.fg("dim", "pipa:")} ${t.fg("muted", "就绪")}`;
    const hint = t.fg("dim", "Alt+A 待决 · Alt+B 侧栏 · /quit 断开 ");
    const gap = Math.max(1, safe - visibleWidth(left) - visibleWidth(hint));
    const bar = visibleWidth(left) + visibleWidth(hint) + 1 <= safe
      ? fitLine(`${left}${" ".repeat(gap)}${hint}`, safe)
      : fitLine(left, safe);
    out.push(bar);
    return out;
  }

  private buildTranscriptLines(width: number): string[] {
    const t = this.theme;
    const inner = Math.max(12, width - 2);
    const mdTheme = buildMarkdownTheme(t);
    const lines: string[] = [];

    if (!this.transcript.length && !this.optimisticUser && !this.live.active && !this.live.steps.length) {
      lines.push(
        "",
        `  ${t.bold(t.fg("text", "pipa 控制室已连接到本机后台服务"))}`,
        `  ${t.fg("muted", "直接输入与 Router 对话；输入 / 查看命令补全（如 /pipa:today、/model、/rotate、/quit）。")}`,
        `  ${t.fg("dim", "退出 TUI（/quit 或 Ctrl+D）仅断开终端连接，后台日程与任务继续运行。")}`,
        "",
      );
      return lines;
    }

    for (const item of this.transcript) {
      if (item.role === "user") {
        const text = cleanText(item.text ?? "").trim();
        if (!text) continue;
        const isWake = /^\[[^\]]+\]/.test(text);
        const at = item.at ? ` · ${item.at.slice(11, 16)}` : "";
        if (isWake) {
          const firstLine = text.split("\n")[0] ?? text;
          lines.push(` ${t.fg("dim", `── 内核唤醒${at} ── ${truncateToWidth(firstLine, Math.max(10, inner - 18), "…")}`)}`);
        } else {
          lines.push("");
          lines.push(` ${t.bold(t.fg("accent", "你"))}${t.fg("dim", at)}`);
          for (const wrapped of wrapTextWithAnsi(text, inner - 2)) {
            lines.push(`  ${t.fg("userMessageText", wrapped)}`);
          }
        }
        lines.push("");
        continue;
      }

      if (item.role === "toolResult") {
        const toolName = cleanText(item.toolName ?? "tool");
        const icon = item.isError ? t.fg("error", "✕") : t.fg("success", "✓");
        const preview = cleanText(item.text ?? "").replace(/\s+/g, " ").trim();
        const short = preview ? ` ${t.fg("dim", truncateToWidth(preview, Math.max(10, inner - toolName.length - 8), "…"))}` : "";
        lines.push(`   ${t.fg("dim", "↳")} ${icon} ${t.fg("muted", toolName)}${short}`);
        continue;
      }

      // assistant turn
      const meta: string[] = [];
      if (item.at) meta.push(item.at.slice(11, 16));
      const dur = formatDuration(item.durationMs);
      if (dur) meta.push(dur);
      const tok = formatTokens(item.usage);
      if (tok) meta.push(tok);
      lines.push(` ${t.bold(t.fg("text", "Router"))}${meta.length ? t.fg("dim", ` · ${meta.join(" · ")}`) : ""}`);

      if (item.thinking?.trim()) {
        const preview = cleanText(item.thinking).replace(/\s+/g, " ").trim();
        lines.push(`  ${t.fg("thinkingText", `💭 ${truncateToWidth(preview, Math.max(10, inner - 6), "…")}`)}`);
      }
      if (item.calls?.length) {
        for (const call of item.calls) {
          const args = formatArgsSnippet(call.args);
          const argPart = args ? ` ${t.fg("dim", args)}` : "";
          lines.push(`  ${t.fg("muted", `⚙ ${cleanText(call.name)}`)}${argPart}`);
        }
      }
      if (item.text?.trim()) {
        const md = new Markdown(cleanText(item.text.trim()), 2, 0, mdTheme);
        lines.push(...md.render(width));
      }
      lines.push("");
    }

    if (this.optimisticUser) {
      lines.push(` ${t.bold(t.fg("accent", "你"))}${t.fg("dim", " · 发送中")}`);
      for (const wrapped of wrapTextWithAnsi(cleanText(this.optimisticUser), inner - 2)) {
        lines.push(`  ${t.fg("userMessageText", wrapped)}`);
      }
      lines.push("");
    }

    if (this.live.active || this.live.steps.length > 0 || this.live.error) {
      lines.push(` ${t.bold(t.fg("accent", "Router"))}${this.live.active ? t.fg("accent", " · 正在输出…") : ""}`);
      for (const step of this.live.steps) {
        if (step.thinking.trim()) {
          const preview = cleanText(step.thinking).replace(/\s+/g, " ").trim();
          lines.push(`  ${t.fg("thinkingText", `💭 ${truncateToWidth(preview, Math.max(10, inner - 6), "…")}`)}`);
        }
        for (const tool of step.tools) {
          const glyph = tool.state === "running"
            ? t.fg("warning", "⏳")
            : tool.state === "error"
              ? t.fg("error", "✕")
              : t.fg("success", "✓");
          const dur = formatDuration(tool.durationMs);
          const extra = [tool.args, dur].filter(Boolean).join(" · ");
          lines.push(`  ${glyph} ${t.fg("muted", cleanText(tool.name))}${extra ? ` ${t.fg("dim", extra)}` : ""}`);
        }
        if (step.text.trim()) {
          const md = new Markdown(cleanText(step.text), 2, 0, mdTheme);
          lines.push(...md.render(width));
        }
      }
      if (this.live.error) {
        lines.push(`  ${t.fg("error", `✕ ${cleanText(this.live.error)}`)}`);
      }
      lines.push("");
    }

    return lines;
  }
}
