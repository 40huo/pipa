import {
  Input, Key, matchesKey, ScrollView, stripTerminalSequences, truncateToWidth, wrapTextWithAnsi,
  type Component, type ExtensionContext, type Focusable, type Theme, type TuiMouseEvent, type TuiMouseEventResult,
} from "../../host.ts";
import type { TranscriptItem } from "../../web/contract.ts";

/** 不信任笔记、转录与产物中的终端指令；只将纯文本送入查看器。 */
export function plainViewerText(text: string): string {
  return stripTerminalSequences(text).replace(/\r\n?/g, "\n").replace(/[^\S\n\t ]/g, " ")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
}

export function transcriptText(items: readonly TranscriptItem[]): string {
  return items.map((item, i) => {
    const role = item.role === "assistant" ? "Worker" : item.role === "user" ? "输入" : "工具结果";
    const head = `── ${i + 1}. ${role}${item.at ? ` · ${item.at}` : ""}${item.isError ? " · 失败" : ""} ──`;
    const calls = item.calls?.map((call) => `工具 ${call.name} [${call.id}]\n参数：${call.args}`).join("\n\n");
    return [head, item.thinking ? `思考：\n${item.thinking}` : "", calls, item.toolName ? `工具：${item.toolName}` : "", item.text].filter(Boolean).join("\n\n");
  }).join("\n\n");
}

/** 有界视口、原生滚动与输入框；显示完整正文，不复用侧栏截断后的缓存。 */
export class TextViewer implements Component, Focusable {
  readonly capturesViewportInput = true;
  readonly scrollView: ScrollView;
  private _focused = true;
  private searching = false;
  private query = "";
  private matches: number[] = [];
  private matchIndex = -1;
  private width = 0;
  private lines: string[] = [];
  private pendingEnd = false;
  private readonly input: Input;
  private readonly title: string;
  private readonly text: string;
  private readonly theme: Theme;
  private readonly getRows: () => number;
  private readonly renderRequest: () => void;
  private readonly onClose: () => void;

  constructor(title: string, text: string, theme: Theme, getRows: () => number, renderRequest: () => void, onClose: () => void) {
    this.title = plainViewerText(title).replaceAll("\n", " ");
    this.text = plainViewerText(text);
    this.theme = theme;
    this.getRows = getRows;
    this.renderRequest = renderRequest;
    this.onClose = onClose;
    this.scrollView = new ScrollView({ render: () => this.lines, invalidate() {} }, { overscroll: "contain", scrollbar: "hidden" });
    this.input = new Input({ prompt: "搜索 / ", placeholder: "输入文字后回车；Esc 取消" });
    this.input.onSubmit = (value) => {
      this.query = value;
      this.searching = false;
      this.input.focused = false;
      this.findMatches();
      this.nextMatch(1);
    };
    this.input.onEscape = () => {
      this.searching = false;
      this.input.focused = false;
      this.renderRequest();
    };
  }

  get focused(): boolean { return this._focused; }
  set focused(value: boolean) {
    this._focused = value;
    this.input.focused = value && this.searching;
  }

  invalidate(): void { this.width = 0; this.input.invalidate(); }

  private findMatches(): void {
    this.matches = [];
    this.matchIndex = -1;
    if (!this.query) return;
    const needle = this.query.toLocaleLowerCase();
    this.lines.forEach((line, i) => { if (line.toLocaleLowerCase().includes(needle)) this.matches.push(i); });
  }

  private nextMatch(delta: number): void {
    if (this.matches.length) {
      this.matchIndex = this.matchIndex < 0 ? (delta > 0 ? 0 : this.matches.length - 1)
        : (this.matchIndex + delta + this.matches.length) % this.matches.length;
      this.scrollView.scrollTo(this.matches[this.matchIndex]!);
    }
    this.renderRequest();
  }

  render(width: number): readonly string[] {
    const safe = Math.max(1, width);
    const height = Math.max(1, this.getRows());
    if (this.width !== safe) {
      this.width = safe;
      this.lines = this.text.split("\n").flatMap((line) => {
        const wrapped = wrapTextWithAnsi(line.replaceAll("\t", "    "), safe);
        return wrapped.length ? wrapped : [""];
      });
      if (!this.lines.length) this.lines = [""];
      this.findMatches();
    }
    const bodyHeight = Math.max(0, height - 2);
    this.scrollView.updateLayout(this.lines.length, bodyHeight, this.renderRequest);
    if (this.pendingEnd) { this.scrollView.scrollToEnd(); this.pendingEnd = false; }
    const top = this.scrollView.scrollTop;
    const body = this.lines.slice(top, top + bodyHeight).map((line, index) =>
      this.matches[this.matchIndex] === top + index ? this.theme.bg("selectedBg", line) : line);
    while (body.length < bodyHeight) body.push("");
    const search = this.query ? ` · 搜索 ${this.matches.length ? this.matchIndex + 1 : 0}/${this.matches.length}` : "";
    const header = this.theme.bold(`${this.title} · 只读 · ${top + 1}/${this.lines.length}${search}`);
    const footer = this.searching ? this.input.render(safe)[0] ?? "" : this.theme.fg("dim", "↑↓/PgUp/PgDn 滚动 · Home/End · / 搜索 · n/N 下/上项 · Esc 返回");
    if (height === 1) return [truncateToWidth(header, safe, "")];
    return [header, ...body, footer].map((line) => truncateToWidth(line, safe, ""));
  }

  handleInput(data: string): void {
    if (this.searching) { this.input.handleInput(data); this.renderRequest(); return; }
    if (matchesKey(data, Key.escape) || data === "q") { this.onClose(); return; }
    if (data === "/") {
      this.searching = true;
      this.input.setValue(this.query);
      this.input.focused = this._focused;
    } else if (data === "n") this.nextMatch(1);
    else if (data === "N") this.nextMatch(-1);
    else if (matchesKey(data, Key.end)) this.pendingEnd = true;
    else if (matchesKey(data, Key.home)) this.scrollView.scrollToStart();
    else if (matchesKey(data, Key.up) || data === "k") this.scrollView.scrollBy(-1);
    else if (matchesKey(data, Key.down) || data === "j") this.scrollView.scrollBy(1);
    else if (matchesKey(data, Key.pageUp)) this.scrollView.scrollBy(-Math.max(1, this.scrollView.viewportHeight - 1));
    else if (matchesKey(data, Key.pageDown) || data === " ") this.scrollView.scrollBy(Math.max(1, this.scrollView.viewportHeight - 1));
    this.renderRequest();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "wheel" || !event.wheelDelta) return undefined;
    this.scrollView.scrollBy(event.wheelDelta);
    return { handled: true, render: true };
  }
}

/** 查看器属于一次显式的人类交互；中止会关闭浮层，迟到的读取结果不再显示。 */
export async function openTextViewer(
  ctx: ExtensionContext, title: string, load: () => Promise<string>, signal: AbortSignal,
): Promise<void> {
  if (!ctx.hasUI || signal.aborted) return;
  let cancelRead: (() => void) | undefined;
  let text: string | undefined;
  try {
    const cancelled = new Promise<undefined>((resolve) => {
      cancelRead = () => resolve(undefined);
      signal.addEventListener("abort", cancelRead, { once: true });
    });
    text = await Promise.race([load(), cancelled]);
  } catch (error) {
    if (!signal.aborted) ctx.ui.notify(`读取失败：${plainViewerText(error instanceof Error ? error.message : String(error))}`, "error");
    return;
  } finally {
    if (cancelRead) signal.removeEventListener("abort", cancelRead);
  }
  if (signal.aborted || text === undefined) return;
  await ctx.ui.custom<void>((tui, theme, _kb, done) => {
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", close);
      done();
    };
    signal.addEventListener("abort", close, { once: true });
    return Object.assign(new TextViewer(title, text, theme, () => Math.max(1, tui.terminal.rows - 2), () => tui.requestRender(), close), {
      dispose: () => signal.removeEventListener("abort", close),
    });
  }, { overlay: true, overlayOptions: { anchor: "center", width: "96%", maxHeight: "100%", margin: 1 } });
}
