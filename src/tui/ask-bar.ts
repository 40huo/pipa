import {
  Input,
  Key,
  matchesKey,
  wrapTextWithAnsi,
  type Component,
  type Focusable,
} from "../host.ts";
import type { Decision } from "../state.ts";
import { fitLine, type TuiTheme } from "./theme.ts";

export interface AskBarCallbacks {
  resolveTaskTitle: (taskId: string) => string | undefined;
  onAnswer: (decisionId: string, answer: unknown) => void;
  onExitFocus: () => void;
  onRequestRender: () => void;
}

/**
 * 底部内联待决提问条：无 pending 决策时自动折叠为 0 行；
 * 支持单选快答、triage 多选勾选与自由文本回复。
 */
export class AskBarComponent implements Component, Focusable {
  focused = false;
  private decisions: Decision[] = [];
  private activeIdx = 0;
  private optionIdx = 0;
  private selected = new Set<string>();
  private dropRest = false;
  private freeMode = false;
  private readonly freeInput: Input;
  private readonly theme: TuiTheme;
  private readonly cb: AskBarCallbacks;
  private currentId?: string;

  constructor(theme: TuiTheme, cb: AskBarCallbacks) {
    this.theme = theme;
    this.cb = cb;
    this.freeInput = new Input({
      prompt: "回复 › ",
      placeholder: "输入自定义回答后回车提交（Esc 返回对话输入）",
      placeholderStyle: (s) => this.theme.dim(s),
    });
    this.freeInput.onSubmit = (val) => {
      const cur = this.currentDecision();
      if (!cur || !val.trim()) return;
      this.freeInput.setValue("");
      this.cb.onAnswer(cur.id, val.trim());
    };
    this.freeInput.onEscape = () => this.cb.onExitFocus();
  }

  setPending(list: Decision[]): void {
    const wasFocused = this.focused;
    this.decisions = list.filter((d) => d.status === "pending");
    if (this.activeIdx >= this.decisions.length) this.activeIdx = Math.max(0, this.decisions.length - 1);
    this.syncDecisionState();
    if (wasFocused && this.decisions.length === 0) {
      this.cb.onExitFocus();
    }
  }

  hasPending(): boolean {
    return this.decisions.length > 0;
  }

  currentDecision(): Decision | undefined {
    return this.decisions[this.activeIdx];
  }

  private syncDecisionState(): void {
    const cur = this.currentDecision();
    if (!cur) {
      this.currentId = undefined;
      this.freeInput.focused = false;
      return;
    }
    if (cur.id !== this.currentId) {
      this.currentId = cur.id;
      this.optionIdx = 0;
      this.selected.clear();
      this.dropRest = false;
      this.freeMode = !cur.options?.length;
      this.freeInput.setValue("");
    }
    this.freeInput.focused = this.focused && this.freeMode;
  }

  invalidate(): void {
    this.freeInput.invalidate();
  }

  handleInput(data: string): void {
    const cur = this.currentDecision();
    if (!cur) return;

    if (matchesKey(data, Key.escape)) {
      this.cb.onExitFocus();
      return;
    }
    if (this.decisions.length > 1 && data === "[") {
      this.activeIdx = (this.activeIdx - 1 + this.decisions.length) % this.decisions.length;
      this.syncDecisionState();
      this.cb.onRequestRender();
      return;
    }
    if (this.decisions.length > 1 && data === "]") {
      this.activeIdx = (this.activeIdx + 1) % this.decisions.length;
      this.syncDecisionState();
      this.cb.onRequestRender();
      return;
    }

    const opts = cur.options ?? [];
    const isTriage = cur.kind === "triage" || cur.multi === true;

    if (this.freeMode) {
      if (opts.length && !isTriage && matchesKey(data, Key.tab)) {
        this.freeMode = false;
        this.freeInput.focused = false;
        this.cb.onRequestRender();
        return;
      }
      this.freeInput.focused = true;
      this.freeInput.handleInput(data);
      this.cb.onRequestRender();
      return;
    }

    if (isTriage) {
      if (matchesKey(data, Key.up) && opts.length) {
        this.optionIdx = (this.optionIdx - 1 + opts.length) % opts.length;
        this.cb.onRequestRender();
        return;
      }
      if (matchesKey(data, Key.down) && opts.length) {
        this.optionIdx = (this.optionIdx + 1) % opts.length;
        this.cb.onRequestRender();
        return;
      }
      if (data === " " && opts[this.optionIdx]) {
        const id = opts[this.optionIdx];
        if (this.selected.has(id)) this.selected.delete(id);
        else this.selected.add(id);
        this.cb.onRequestRender();
        return;
      }
      if (data === "d" || data === "D") {
        this.dropRest = !this.dropRest;
        this.cb.onRequestRender();
        return;
      }
      if (matchesKey(data, Key.enter)) {
        const selected = opts.filter((o) => this.selected.has(o));
        this.cb.onAnswer(cur.id, cur.kind === "triage" ? { selected, dropRest: this.dropRest } : selected);
        return;
      }
      return;
    }

    // 单选模式：支持 1-9 快选、左右方向键选、Tab 切自由回复。
    if (/^[1-9]$/.test(data)) {
      const idx = Number(data) - 1;
      if (idx < opts.length) {
        this.cb.onAnswer(cur.id, opts[idx]);
        return;
      }
    }
    if ((matchesKey(data, Key.left) || matchesKey(data, Key.up)) && opts.length) {
      this.optionIdx = (this.optionIdx - 1 + opts.length) % opts.length;
      this.cb.onRequestRender();
      return;
    }
    if ((matchesKey(data, Key.right) || matchesKey(data, Key.down)) && opts.length) {
      this.optionIdx = (this.optionIdx + 1) % opts.length;
      this.cb.onRequestRender();
      return;
    }
    if (matchesKey(data, Key.enter) && opts[this.optionIdx]) {
      this.cb.onAnswer(cur.id, opts[this.optionIdx]);
      return;
    }
    if (matchesKey(data, Key.tab)) {
      this.freeMode = true;
      this.freeInput.focused = this.focused;
      this.cb.onRequestRender();
      return;
    }
    if (data.length === 1 && data >= " ") {
      this.freeMode = true;
      this.freeInput.focused = this.focused;
      this.freeInput.handleInput(data);
      this.cb.onRequestRender();
    }
  }

  render(width: number): string[] {
    const cur = this.currentDecision();
    if (!cur) return [];

    this.freeInput.focused = this.focused && this.freeMode;
    const safeWidth = Math.max(24, width);
    const innerWidth = safeWidth - 4;
    const queueLabel = this.decisions.length > 1 ? ` (${this.activeIdx + 1}/${this.decisions.length} · [ / ] 切换)` : "";
    const focusHint = this.focused ? this.theme.accent(" [作答中 · Esc 返回]") : this.theme.dim(" [按 Ctrl+G 作答]");
    const header = `${this.theme.warn(`─ [待决 ${cur.id}]${queueLabel}`)}${cur.taskId ? this.theme.muted(` · ${cur.taskId}`) : ""}${focusHint}`;

    const lines: string[] = [fitLine(header, safeWidth, this.theme.askBg)];
    for (const qLine of wrapTextWithAnsi(`  ${this.theme.text(cur.question.replace(/\s+/g, " ").trim())}`, safeWidth)) {
      lines.push(fitLine(qLine, safeWidth, this.theme.askBg));
    }

    const opts = cur.options ?? [];
    const isTriage = cur.kind === "triage" || cur.multi === true;

    if (this.freeMode || !opts.length) {
      for (const inputLine of this.freeInput.render(innerWidth)) {
        lines.push(fitLine(`  ${inputLine}`, safeWidth, this.theme.askBg));
      }
      if (opts.length && !isTriage) {
        lines.push(fitLine(`  ${this.theme.dim("Tab 切回预设选项 · Enter 提交")}`, safeWidth, this.theme.askBg));
      }
    } else if (isTriage) {
      const start = opts.length > 5 ? Math.max(0, Math.min(opts.length - 5, this.optionIdx - 4)) : 0;
      const end = Math.min(opts.length, start + 5);
      for (let i = start; i < end; i++) {
        const opt = opts[i];
        const mark = this.selected.has(opt) ? this.theme.success("[x]") : this.theme.muted("[ ]");
        const cursor = this.focused && i === this.optionIdx ? this.theme.accent("› ") : "  ";
        const title = cur.kind === "triage" ? this.cb.resolveTaskTitle(opt) : undefined;
        const label = title ? `${opt} ${title}` : opt;
        lines.push(fitLine(`  ${cursor}${mark} ${label}`, safeWidth, this.theme.askBg));
      }
      if (opts.length > 5) {
        lines.push(fitLine(`  ${this.theme.dim(`第 ${start + 1}-${end}/${opts.length} 项 · ↑/↓ 浏览`)}`, safeWidth, this.theme.askBg));
      }
      const dropTip = cur.kind === "triage" ? ` · d 其余置为${this.dropRest ? "放弃" : "保留候选"}` : "";
      lines.push(fitLine(`  ${this.theme.dim(`Space 勾选 · Enter 提交 (${this.selected.size} 项)${dropTip}`)}`, safeWidth, this.theme.askBg));
    } else {
      const renderedOpts = opts.map((opt, idx) => {
        const tag = `[${idx + 1}] ${opt}`;
        return this.focused && idx === this.optionIdx ? this.theme.selectedBg(` ${tag} `) : this.theme.accent(tag);
      });
      for (const l of wrapTextWithAnsi(`  ${renderedOpts.join("  ")}  ${this.theme.dim("· Tab 自由回复")}`, safeWidth)) {
        lines.push(fitLine(l, safeWidth, this.theme.askBg));
      }
    }

    return lines;
  }
}
