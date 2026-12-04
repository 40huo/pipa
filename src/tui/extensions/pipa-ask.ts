import type { PipaClientApi } from "../../client-api.ts";
import { SnapshotFeed } from "./snapshot-feed.ts";
import {
  Container,
  Input,
  Key,
  matchesKey,
  MouseRegion,
  Text,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type ExtensionContext,
  type Focusable,
  type InlineExtension,
  type Theme,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "../../host.ts";
import type { Decision } from "../../web/contract.ts";

export interface AskModalCallbacks {
  resolveTaskTitle: (taskId: string) => string | undefined;
  onAnswer: (decisionId: string, answer: unknown) => Promise<void>;
  onClose: () => void;
  onRequestRender: () => void;
}

interface ClickRegion {
  row: number;
  startX: number;
  endX: number;
  action: () => void;
}

/** 适配原生 pi Theme 的圆角浮层边框，保证每行严格等宽且随 pi 主题实时换色。 */
function renderThemedModal(
  width: number,
  bodyLines: readonly string[],
  theme: Theme,
  opts: { title: string; rightTitle?: string; footer?: string },
): string[] {
  const safeWidth = Math.max(24, width);
  const inner = safeWidth - 2;
  const border = (s: string) => theme.fg("borderAccent", s);
  const bgAnsi = theme.getBgAnsi("toolPendingBg");
  const padBg = (raw: string) => {
    const clipped = truncateToWidth(raw, safeWidth, "…");
    const pad = " ".repeat(Math.max(0, safeWidth - visibleWidth(clipped)));
    // 内层 selectedBg 会以 \x1b[49m 重置背景，这里续回底板背景色，避免右侧边框漏底。
    const restored = bgAnsi ? clipped.replaceAll("\x1b[49m", bgAnsi) : clipped;
    return theme.bg("toolPendingBg", `${restored}${pad}`);
  };

  const titlePart = ` ${theme.bold(theme.fg("warning", opts.title))} `;
  const rightPart = opts.rightTitle ? ` ${opts.rightTitle} ` : "";
  const titleW = visibleWidth(titlePart);
  const rightW = visibleWidth(rightPart);
  let topBar: string;
  if (titleW + rightW + 2 <= inner) {
    const fill = Math.max(1, inner - titleW - rightW - 1);
    topBar = `${border("╭─")}${titlePart}${border("─".repeat(fill))}${rightPart}${border("╮")}`;
  } else {
    const clipped = truncateToWidth(titlePart, Math.max(1, inner - 2), "…");
    const fill = Math.max(0, inner - visibleWidth(clipped) - 1);
    topBar = `${border("╭─")}${clipped}${border("─".repeat(fill))}${border("╮")}`;
  }

  let bottomBar: string;
  if (opts.footer) {
    const foot = ` ${theme.fg("dim", opts.footer)} `;
    const clipped = truncateToWidth(foot, Math.max(1, inner - 2), "…");
    const fill = Math.max(0, inner - visibleWidth(clipped) - 1);
    bottomBar = `${border("╰─")}${clipped}${border("─".repeat(fill))}${border("╯")}`;
  } else {
    bottomBar = border(`╰${"─".repeat(inner)}╯`);
  }

  const out: string[] = [padBg(topBar)];
  for (const row of bodyLines) {
    const clipped = truncateToWidth(row, inner, "…");
    const pad = " ".repeat(Math.max(0, inner - visibleWidth(clipped)));
    out.push(padBg(`${border("│")}${clipped}${pad}${border("│")}`));
  }
  out.push(padBg(bottomBar));
  return out;
}

/**
 * 交互式待决提问作答浮层（供 ctx.ui.custom({ overlay: true }) 渲染）：
 * 支持单选快答（1-9/方向键/点击）、晨报 triage 多选勾选（Space/d/Enter/点击）、
 * 自由文本回复（Input）与多条待决队列切换（[ / ]）。
 */
export class AskModalComponent implements Component, Focusable {
  readonly capturesViewportInput = true;
  private _focused = true;
  private decisions: Decision[];
  private activeIdx = 0;
  private optionIdx = 0;
  private selected = new Set<string>();
  private dropRest = false;
  private freeMode = false;
  private submittingId?: string;

  private get submitting(): boolean {
    return this.submittingId !== undefined && this.submittingId === this.currentId;
  }
  private errorMsg?: string;
  private currentId?: string;
  private clickRegions: ClickRegion[] = [];
  private readonly freeInput: Input;
  private readonly theme: Theme;
  private readonly cb: AskModalCallbacks;

  constructor(decisions: Decision[], theme: Theme, cb: AskModalCallbacks, initialDecisionId?: string) {
    this.decisions = decisions.filter((d) => d.status === "pending");
    if (initialDecisionId) {
      const found = this.decisions.findIndex((d) => d.id === initialDecisionId);
      if (found >= 0) this.activeIdx = found;
    }
    this.theme = theme;
    this.cb = cb;
    this.freeInput = new Input({
      prompt: "回复 › ",
      placeholder: "输入自定义回答后回车提交（Esc 关闭）",
      placeholderStyle: (s) => this.theme.fg("dim", s),
    });
    this.freeInput.onSubmit = (val) => {
      const cur = this.currentDecision();
      if (!cur || !val.trim()) return;
      void this.submitAnswer(cur.id, val.trim());
    };
    this.freeInput.onEscape = () => this.cb.onClose();
    this.syncDecisionState();
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(val: boolean) {
    this._focused = val;
    this.freeInput.focused = val && this.freeMode;
  }

  updatePending(list: Decision[]): void {
    const activeId = this.currentId;
    // 刷新到下一帧之前，不让上一题的点击区域提交过期选项。
    this.clickRegions = [];
    this.decisions = list.filter((d) => d.status === "pending");
    if (this.decisions.length === 0) {
      this.cb.onClose();
      return;
    }
    // 队列插入或重排不应换掉人正在回答的问题；原问题消失才回退到相邻项。
    const retained = this.decisions.findIndex((d) => d.id === activeId);
    this.activeIdx = retained >= 0 ? retained : Math.min(this.activeIdx, this.decisions.length - 1);
    this.syncDecisionState();
    this.cb.onRequestRender();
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
      this.errorMsg = undefined;
      this.freeMode = !cur.options?.length;
      this.freeInput.setValue("");
    }
    this.freeInput.focused = this._focused && this.freeMode;
  }

  private async submitAnswer(id: string, answer: unknown): Promise<void> {
    if (this.submittingId) return;
    this.submittingId = id;
    this.errorMsg = undefined;
    this.cb.onRequestRender();
    try {
      await this.cb.onAnswer(id, answer);
      if (this.currentId === id) this.freeInput.setValue("");
    } catch (err) {
      // 回答期间队列可能已移到下一题，旧请求不能清空新草稿或污染新题错误。
      if (this.currentId === id) this.errorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      this.submittingId = undefined;
      this.cb.onRequestRender();
    }
  }

  invalidate(): void {
    this.freeInput.invalidate();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "click" && event.button === "left") {
      if (this.submitting) return { handled: true, focus: true };
      for (const region of this.clickRegions) {
        if (event.y === region.row && event.x >= region.startX && event.x < region.endX) {
          region.action();
          return { handled: true, focus: true, render: true };
        }
      }
      return { handled: true, focus: true };
    }
    return undefined;
  }

  handleInput(data: string): void {
    const cur = this.currentDecision();
    if (!cur || this.submitting) {
      if (matchesKey(data, Key.escape)) this.cb.onClose();
      return;
    }

    if (matchesKey(data, Key.escape)) {
      this.cb.onClose();
      return;
    }
    if (this.decisions.length > 1 && ((!this.freeMode && data === "[") || matchesKey(data, Key.pageUp))) {
      this.activeIdx = (this.activeIdx - 1 + this.decisions.length) % this.decisions.length;
      this.syncDecisionState();
      this.cb.onRequestRender();
      return;
    }
    if (this.decisions.length > 1 && ((!this.freeMode && data === "]") || matchesKey(data, Key.pageDown))) {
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
        const opt = opts[this.optionIdx];
        if (this.selected.has(opt)) this.selected.delete(opt);
        else this.selected.add(opt);
        this.cb.onRequestRender();
        return;
      }
      if (cur.kind === "triage" && (data === "d" || data === "D")) {
        this.dropRest = !this.dropRest;
        this.cb.onRequestRender();
        return;
      }
      if (matchesKey(data, Key.enter)) {
        const selected = opts.filter((o) => this.selected.has(o));
        const payload = cur.kind === "triage" ? { selected, dropRest: this.dropRest } : selected;
        void this.submitAnswer(cur.id, payload);
        return;
      }
      return;
    }

    // 单选模式：支持 1-9 快选、方向键选择、Enter 提交、Tab 或直接打字进入自由回复。
    if (/^[1-9]$/.test(data)) {
      const idx = Number(data) - 1;
      if (idx < opts.length) {
        void this.submitAnswer(cur.id, opts[idx]);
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
      void this.submitAnswer(cur.id, opts[this.optionIdx]);
      return;
    }
    if (matchesKey(data, Key.tab)) {
      this.freeMode = true;
      this.freeInput.focused = this._focused;
      this.cb.onRequestRender();
      return;
    }
    if (data.length === 1 && data >= " ") {
      this.freeMode = true;
      this.freeInput.focused = this._focused;
      this.freeInput.handleInput(data);
      this.cb.onRequestRender();
    }
  }

  render(width: number): string[] {
    const cur = this.currentDecision();
    const safeWidth = Math.max(36, width);
    const inner = safeWidth - 4;
    if (!cur) {
      this.clickRegions = [];
      return renderThemedModal(safeWidth, [` ${this.theme.fg("muted", "当前没有待决提问。")}`], this.theme, {
        title: "待决提问",
        footer: "Esc 关闭",
      });
    }

    this.freeInput.focused = this._focused && this.freeMode;
    const body: string[] = [];
    const regions: ClickRegion[] = [];

    const metaParts: string[] = [];
    if (cur.taskId) metaParts.push(cur.taskId);
    if (cur.timeoutAt) metaParts.push(`截止 ${cur.timeoutAt.slice(11, 16)}`);
    if (metaParts.length) {
      body.push(` ${this.theme.fg("muted", metaParts.join(" · "))}`);
    }

    const qLines = wrapTextWithAnsi(this.theme.bold(cur.question.replace(/\s+/g, " ").trim()), inner);
    for (const ql of qLines) body.push(` ${ql}`);
    body.push("");

    const opts = cur.options ?? [];
    const isTriage = cur.kind === "triage" || cur.multi === true;
    let footer = "Esc 暂不作答";

    if (this.freeMode || !opts.length) {
      for (const l of this.freeInput.render(inner)) body.push(` ${l}`);
      footer = opts.length && !isTriage ? "Enter 提交 · Tab 切回预设选项 · Esc 关闭" : "Enter 提交 · Esc 关闭";
    } else if (isTriage) {
      const cap = 8;
      const start = opts.length > cap ? Math.max(0, Math.min(opts.length - cap, this.optionIdx - cap + 1)) : 0;
      const end = Math.min(opts.length, start + cap);
      for (let i = start; i < end; i++) {
        const opt = opts[i];
        const checked = this.selected.has(opt);
        const mark = checked ? this.theme.fg("success", "[x]") : this.theme.fg("muted", "[ ]");
        const isCursor = i === this.optionIdx;
        const prefix = isCursor ? this.theme.fg("accent", "▸ ") : "  ";
        const title = cur.kind === "triage" ? this.cb.resolveTaskTitle(opt) : undefined;
        const label = title ? `${opt} ${title}` : opt;
        const rowText = truncateToWidth(`${prefix}${mark} ${label}`, inner, "…");
        // modal 顶边框占 1 行，因此点击行坐标为 1 + body.length。
        const screenRow = 1 + body.length;
        body.push(isCursor ? ` ${this.theme.bg("selectedBg", rowText)}` : ` ${rowText}`);
        regions.push({
          row: screenRow,
          startX: 2,
          endX: safeWidth - 2,
          action: () => {
            this.optionIdx = i;
            if (this.selected.has(opt)) this.selected.delete(opt);
            else this.selected.add(opt);
            this.cb.onRequestRender();
          },
        });
      }
      if (opts.length > cap) {
        body.push(` ${this.theme.fg("dim", `第 ${start + 1}-${end}/${opts.length} 项 · ↑/↓ 浏览`)}`);
      }
      body.push("");
      const submitBtn = this.theme.bg("selectedBg", ` 提交已选 (${this.selected.size}) `);
      const dropTip = cur.kind === "triage"
        ? `  ${this.theme.fg("muted", `d 其余：${this.dropRest ? "置为放弃" : "保留候选"}`)}`
        : "";
      const submitRow = 1 + body.length;
      body.push(` ${submitBtn}${dropTip}`);
      regions.push({
        row: submitRow,
        startX: 2,
        endX: 2 + visibleWidth(submitBtn),
        action: () => {
          const selected = opts.filter((o) => this.selected.has(o));
          const payload = cur.kind === "triage" ? { selected, dropRest: this.dropRest } : selected;
          void this.submitAnswer(cur.id, payload);
        },
      });
      footer = cur.kind === "triage"
        ? "↑/↓ 移动 · Space 勾选 · d 切换其余处理 · Enter 提交 · Esc 关闭"
        : "↑/↓ 移动 · Space 勾选 · Enter 提交 · Esc 关闭";
    } else {
      for (let idx = 0; idx < opts.length; idx++) {
        const opt = opts[idx];
        const isSel = idx === this.optionIdx;
        const prefix = isSel ? this.theme.fg("accent", "▸ ") : "  ";
        const tag = `[${idx + 1}] ${opt}`;
        const rowText = truncateToWidth(`${prefix}${tag}`, inner, "…");
        const screenRow = 1 + body.length;
        body.push(isSel ? ` ${this.theme.bg("selectedBg", rowText)}` : ` ${rowText}`);
        regions.push({
          row: screenRow,
          startX: 2,
          endX: safeWidth - 2,
          action: () => {
            this.optionIdx = idx;
            void this.submitAnswer(cur.id, opt);
          },
        });
      }
      footer = "1-9 快选 · ↑/↓+Enter 提交 · Tab 自由回复 · Esc 关闭";
    }

    if (this.submitting) {
      body.push("", ` ${this.theme.fg("warning", "正在提交回答…")}`);
    }
    if (this.errorMsg) {
      body.push("", ` ${this.theme.fg("error", `提交失败：${this.errorMsg}`)}`);
    }

    this.clickRegions = regions;
    const queueBadge = this.decisions.length > 1
      ? this.theme.fg("muted", `${this.activeIdx + 1}/${this.decisions.length} · [/] 切换`)
      : this.theme.fg("dim", cur.id);
    return renderThemedModal(safeWidth, body, this.theme, {
      title: cur.kind === "triage" ? "晨报筛选 · 待决" : "待决提问",
      rightTitle: queueBadge,
      footer,
    });
  }
}

export interface AskExtensionBridge {
  /** 由 pipa-ask 注册外部唤起入口，供侧边栏等扩展直接打开并定位指定待决项。 */
  open?: (decisionId?: string) => Promise<void>;
}

/**
 * pipa 待决提问扩展（仅依赖 PipaClientApi）：
 * - 有待决问题时在编辑器上方展示可点击的原生风格提示条，无待决时自动收起为 0 行；
 * - 注册 `/pipa:ask` 命令与 `Alt+A` 快捷键，打开 `ctx.ui.custom({ overlay: true, blocked })` 交互作答浮层。
 */
export function pipaAskExtension(client: PipaClientApi, bridge?: AskExtensionBridge, snapshots = new SnapshotFeed(client)): InlineExtension {
  return {
    name: "pipa-ask",
    hidden: true,
    factory: (pi) => {
      let unsubs: (() => void)[] = [];
      let activeCtx: ExtensionContext | undefined;
      let pending: Decision[] = [];
      let taskTitles = new Map<string, string>();
      let openModal: AskModalComponent | undefined;
      let overlayRunning = false;
      let generation = 0;
      let closeOverlay: (() => void) | undefined;
      let refreshError: string | undefined;

      const teardown = () => {
        generation++;
        closeOverlay?.();
        closeOverlay = undefined;
        for (const off of unsubs) off();
        unsubs = [];
        openModal = undefined;
        overlayRunning = false;
        activeCtx = undefined;
        if (bridge) bridge.open = undefined;
      };

      const renderDock = (ctx: ExtensionContext) => {
        if (!ctx.hasUI) return;
        if (pending.length === 0) {
          ctx.ui.setWidget("pipa-ask", refreshError ? [refreshError + " · /pipa:ask 重试"] : undefined);
          return;
        }
        const first = pending[0];
        const countTag = pending.length > 1 ? ` (1/${pending.length})` : "";
        const taskTag = first.taskId ? ` · ${first.taskId}` : "";
        const timeoutTag = first.timeoutAt ? ` · 截止 ${first.timeoutAt.slice(11, 16)}` : "";
        const qPreview = first.question.replace(/\s+/g, " ").trim();

        ctx.ui.setWidget(
          "pipa-ask",
          (_tui: TUI, theme: Theme) => {
            const box = new Container();
            box.addChild(
              new Text(
                `${theme.bold(theme.fg("warning", `◆ 待你决定${countTag}`))}${theme.fg("muted", `${taskTag}${timeoutTag}`)} ${theme.fg("dim", "· 按 Alt+A / /pipa:ask 或点击作答")}`,
                1,
                0,
              ),
            );
            box.addChild(new Text(theme.fg("text", `  ${qPreview}`), 1, 0));
            return new MouseRegion(box, (ev) => {
              if (ev.type === "click" && ev.button === "left") {
                void openAskOverlay(ctx);
                return { handled: true, render: true };
              }
              return undefined;
            });
          },
          { placement: "aboveEditor" },
        );
      };

      const openAskOverlay = async (ctx: ExtensionContext, decisionId?: string) => {
        if (!ctx.hasUI || overlayRunning || !activeCtx) return;
        const epoch = generation;
        overlayRunning = true;
        try {
          await snapshots.refresh();
          if (epoch !== generation) return;
          if (refreshError) {
            ctx.ui.notify(refreshError, "error");
            return;
          }
          if (pending.length === 0) {
            ctx.ui.notify("当前没有待决提问", "info");
            return;
          }
          const target = (decisionId ? pending.find((d) => d.id === decisionId) : undefined) ?? pending[0];
          const firstQuestion = target.question.replace(/\s+/g, " ").slice(0, 60);
          await ctx.ui.custom<void>(
            (tui, theme, _kb, done) => {
              let closed = false;
              const closeOnce = () => {
                if (closed) return;
                closed = true;
                done();
              };
              closeOverlay = closeOnce;
              const modal = new AskModalComponent(pending, theme, {
                resolveTaskTitle: (id) => taskTitles.get(id),
                onAnswer: async (id, answer) => {
                  await client.decisions.answer(id, answer);
                  if (epoch !== generation) return;
                  ctx.ui.notify("已提交回答", "info");
                  await snapshots.refresh();
                },
                onClose: closeOnce,
                onRequestRender: () => tui.requestRender(),
              }, decisionId);
              openModal = modal;
              return Object.assign(modal, {
                dispose: () => {
                  if (openModal === modal) openModal = undefined;
                },
              });
            },
            {
              overlay: true,
              overlayOptions: { anchor: "center", width: "78%", minWidth: 48, maxHeight: "82%", margin: 1 },
              blocked: { kind: "question", message: firstQuestion },
            },
          );
        } finally {
          if (epoch === generation) {
            overlayRunning = false;
            openModal = undefined;
            closeOverlay = undefined;
            renderDock(ctx);
          }
        }
      };

      pi.registerCommand("pipa:ask", {
        description: "打开 pipa 待决提问 / 晨报筛选作答面板（Alt+A）",
        handler: async (_args, ctx) => {
          await openAskOverlay(ctx);
        },
      });

      pi.registerShortcut(Key.alt("a"), {
        description: "打开 pipa 待决提问作答面板",
        handler: async (ctx) => {
          await openAskOverlay(ctx);
        },
      });

      pi.on("session_start", (_event, ctx) => {
        teardown();
        if (!ctx.hasUI) return;
        activeCtx = ctx;
        if (bridge) {
          bridge.open = (decisionId?: string) => openAskOverlay(ctx, decisionId);
        }
        unsubs.push(snapshots.subscribe(({ snapshot, error }) => {
          refreshError = error;
          pending = snapshot?.decisions.filter((d) => d.status === "pending") ?? [];
          taskTitles = new Map(snapshot?.tasks.map((t) => [t.id, t.title]) ?? []);
          renderDock(ctx);
          openModal?.updatePending(pending);
        }));
      });

      pi.on("session_shutdown", () => {
        teardown();
      });
    },
  };
}
