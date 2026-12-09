import {
  buildSelectListTheme,
  Container,
  Input,
  Key,
  matchesKey,
  SelectList,
  Text,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type ExtensionAPI,
  type ExtensionContext,
  type Focusable,
  type InlineExtension,
  type KeyId,
  type OverlayHandle,
  type OverlayOptions,
  type SelectItem,
  type Theme,
  type TUI,
  type TuiAltScreen,
} from "../host.ts";

export interface RegisteredCommand {
  name: string;
  description?: string;
  handler: (args: string, ctx: ExtensionContext) => Promise<void> | void;
}

export interface RegisteredShortcut {
  key: KeyId;
  description?: string;
  handler: (ctx: ExtensionContext) => Promise<void> | void;
}

export interface ToastNotice {
  text: string;
  level: "info" | "warning" | "error";
}

interface WidgetEntry {
  component: Component;
  placement: "aboveEditor" | "belowEditor";
}

/** 渲染带圆角边框的通用交互弹层（供 select / input / confirm 共用）。 */
function renderModalFrame(
  width: number,
  bodyLines: readonly string[],
  theme: Theme,
  opts: { title: string; footer?: string },
): string[] {
  const safeWidth = Math.max(24, width);
  const inner = safeWidth - 2;
  const border = (s: string) => theme.fg("borderAccent", s);
  const bgAnsi = theme.getBgAnsi("toolPendingBg");
  const padBg = (raw: string) => {
    const clipped = truncateToWidth(raw, safeWidth, "…");
    const pad = " ".repeat(Math.max(0, safeWidth - visibleWidth(clipped)));
    const restored = bgAnsi ? clipped.replaceAll("\x1b[49m", bgAnsi) : clipped;
    return theme.bg("toolPendingBg", `${restored}${pad}`);
  };
  const titlePart = ` ${theme.bold(theme.fg("accent", opts.title))} `;
  const titleW = visibleWidth(titlePart);
  const topFill = Math.max(1, inner - titleW - 1);
  const topBar = titleW + 2 <= inner
    ? `${border("╭─")}${titlePart}${border("─".repeat(topFill))}${border("╮")}`
    : `${border("╭─")}${truncateToWidth(titlePart, Math.max(1, inner - 1), "…")}${border("╮")}`;
  const bottomBar = opts.footer
    ? (() => {
        const foot = ` ${theme.fg("dim", opts.footer)} `;
        const clipped = truncateToWidth(foot, Math.max(1, inner - 2), "…");
        const fill = Math.max(0, inner - visibleWidth(clipped) - 1);
        return `${border("╰─")}${clipped}${border("─".repeat(fill))}${border("╯")}`;
      })()
    : border(`╰${"─".repeat(inner)}╯`);

  const out: string[] = [padBg(topBar)];
  for (const line of bodyLines) {
    const clipped = truncateToWidth(line, inner, "…");
    const pad = " ".repeat(Math.max(0, inner - visibleWidth(clipped)));
    out.push(padBg(`${border("│")}${clipped}${pad}${border("│")}`));
  }
  out.push(padBg(bottomBar));
  return out;
}

class SelectModal implements Component, Focusable {
  readonly capturesViewportInput = true;
  private _focused = true;
  private readonly list: SelectList;
  private readonly title: string;
  private readonly theme: Theme;

  constructor(
    title: string,
    items: string[],
    theme: Theme,
    onSelect: (value: string | undefined) => void,
    onRender: () => void,
  ) {
    this.title = title;
    this.theme = theme;
    const selectItems: SelectItem[] = items.map((label) => ({ value: label, label }));
    this.list = new SelectList(selectItems, Math.min(12, Math.max(4, items.length)), buildSelectListTheme(theme));
    this.list.onSelect = (item) => onSelect(item.value);
    this.list.onCancel = () => onSelect(undefined);
    this.list.onSelectionChange = () => onRender();
  }

  get focused(): boolean { return this._focused; }
  set focused(value: boolean) { this._focused = value; }
  invalidate(): void { this.list.invalidate(); }

  render(width: number): readonly string[] {
    const inner = Math.max(20, width - 2);
    const body = ["", ...this.list.render(inner), ""];
    return renderModalFrame(width, body, this.theme, {
      title: this.title,
      footer: "↑↓ 选择 · Enter 确认 · Esc 取消",
    });
  }

  handleInput(data: string): void {
    this.list.handleInput(data);
  }
}

class InputModal implements Component, Focusable {
  readonly capturesViewportInput = true;
  private _focused = true;
  private readonly input: Input;
  private readonly title: string;
  private readonly theme: Theme;

  private readonly onRender: () => void;

  constructor(
    title: string,
    placeholder: string | undefined,
    theme: Theme,
    onDone: (value: string | undefined) => void,
    onRender: () => void,
  ) {
    this.title = title;
    this.theme = theme;
    this.onRender = onRender;
    this.input = new Input({ prompt: "› ", placeholder });
    this.input.focused = true;
    this.input.onSubmit = (value) => onDone(value);
    this.input.onEscape = () => onDone(undefined);
  }

  get focused(): boolean { return this._focused; }
  set focused(value: boolean) {
    this._focused = value;
    this.input.focused = value;
  }
  invalidate(): void { this.input.invalidate(); }

  render(width: number): readonly string[] {
    const inner = Math.max(20, width - 2);
    const body = ["", ...this.input.render(inner), ""];
    return renderModalFrame(width, body, this.theme, {
      title: this.title,
      footer: "Enter 提交 · Esc 取消",
    });
  }

  handleInput(data: string): void {
    this.input.handleInput(data);
    this.onRender();
  }
}

class ConfirmModal implements Component, Focusable {
  readonly capturesViewportInput = true;
  private _focused = true;
  private selected = false;

  private readonly title: string;
  private readonly message: string;
  private readonly theme: Theme;
  private readonly onDone: (ok: boolean) => void;
  private readonly onRender: () => void;

  constructor(
    title: string,
    message: string,
    theme: Theme,
    onDone: (ok: boolean) => void,
    onRender: () => void,
  ) {
    this.title = title;
    this.message = message;
    this.theme = theme;
    this.onDone = onDone;
    this.onRender = onRender;
  }

  get focused(): boolean { return this._focused; }
  set focused(value: boolean) { this._focused = value; }
  invalidate(): void {}

  render(width: number): readonly string[] {
    const inner = Math.max(20, width - 2);
    const wrapped = wrapTextWithAnsi(this.message, Math.max(10, inner - 2)).map((line) => ` ${this.theme.fg("text", line)}`);
    const yesBtn = this.selected
      ? this.theme.bg("selectedBg", this.theme.bold(this.theme.fg("accent", " [确认 Enter] ")))
      : this.theme.fg("muted", "  确认 (y)  ");
    const noBtn = !this.selected
      ? this.theme.bg("selectedBg", this.theme.bold(this.theme.fg("text", " [取消 Esc] ")))
      : this.theme.fg("muted", "  取消 (n)  ");
    const body = ["", ...wrapped, "", ` ${yesBtn}   ${noBtn}`, ""];
    return renderModalFrame(width, body, this.theme, {
      title: this.title,
      footer: "←→ 切换 · y 确认 · n / Esc 取消",
    });
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape) || data === "n" || data === "N") {
      this.onDone(false);
      return;
    }
    if (data === "y" || data === "Y") {
      this.onDone(true);
      return;
    }
    if (matchesKey(data, Key.enter)) {
      this.onDone(this.selected);
      return;
    }
    if (matchesKey(data, Key.left) || matchesKey(data, Key.right) || matchesKey(data, Key.tab)) {
      this.selected = !this.selected;
      this.onRender();
    }
  }
}

/**
 * 纯 pi-tui 的扩展 UI 宿主：让 pipa-status / pipa-ask / pipa-sidebar / viewer 全部零改造运行在独立 Unix socket TUI 上，
 * 不依赖 InteractiveMode 或 AgentSession。
 */
export class TuiExtensionHost {
  readonly commands = new Map<string, RegisteredCommand>();
  readonly shortcuts: RegisteredShortcut[] = [];
  readonly statuses = new Map<string, string>();
  readonly widgets = new Map<string, WidgetEntry>();

  private readonly startHandlers: ((event: unknown, ctx: ExtensionContext) => unknown)[] = [];
  private readonly shutdownHandlers: ((event: { reason?: string }, ctx: ExtensionContext) => unknown)[] = [];
  private readonly activeOverlays = new Set<{ handle: OverlayHandle; dispose?: () => void }>();
  readonly theme: Theme;
  private readonly tui: TuiAltScreen;
  private readonly callbacks: {
    onChanged: () => void;
    onRestoreFocus: () => void;
  };
  private toast?: ToastNotice;
  private toastTimer?: ReturnType<typeof setTimeout>;
  readonly ctx: ExtensionContext;

  constructor(
    tui: TuiAltScreen,
    theme: Theme,
    callbacks: {
      onChanged: () => void;
      onRestoreFocus: () => void;
    },
  ) {
    this.tui = tui;
    this.theme = theme;
    this.callbacks = callbacks;
    const ui = {
      theme,
      notify: (msg: string, level: "info" | "warning" | "error" = "info") => {
        this.showToast(msg, level);
      },
      setStatus: (key: string, text: string | undefined) => {
        if (text) this.statuses.set(key, text);
        else this.statuses.delete(key);
        this.callbacks.onChanged();
      },
      setWidget: (
        key: string,
        content: string[] | ((tui: TUI, theme: Theme) => Component) | undefined,
        opts?: { placement?: "aboveEditor" | "belowEditor" },
      ) => {
        if (!content) {
          this.widgets.delete(key);
        } else {
          const component = typeof content === "function"
            ? content(this.tui, this.theme)
            : (() => {
                const box = new Container();
                for (const line of content) box.addChild(new Text(this.theme.fg("warning", line), 1, 0));
                return box;
              })();
          this.widgets.set(key, { component, placement: opts?.placement ?? "aboveEditor" });
        }
        this.callbacks.onChanged();
      },
      custom: <T>(
        factory: (
          tui: TUI,
          theme: Theme,
          keybindings: unknown,
          done: (result: T) => void,
        ) => (Component & { dispose?: () => void }) | Promise<Component & { dispose?: () => void }>,
        options?: { overlay?: boolean; overlayOptions?: OverlayOptions },
      ): Promise<T> => this.openCustomOverlay(factory, options?.overlayOptions),
      select: (title: string, items: string[]): Promise<string | undefined> => {
        if (!items.length) return Promise.resolve(undefined);
        return this.openCustomOverlay<string | undefined>(
          (t, th, _kb, done) => new SelectModal(title, items, th, done, () => t.requestRender()),
          { anchor: "center", width: "68%", minWidth: 36, maxHeight: "70%", margin: 1 },
        );
      },
      input: (title: string, placeholder?: string): Promise<string | undefined> =>
        this.openCustomOverlay<string | undefined>(
          (t, th, _kb, done) => new InputModal(title, placeholder, th, done, () => t.requestRender()),
          { anchor: "center", width: "68%", minWidth: 40, maxHeight: "40%", margin: 1 },
        ),
      confirm: (title: string, message: string): Promise<boolean> =>
        this.openCustomOverlay<boolean>(
          (t, th, _kb, done) => new ConfirmModal(title, message, th, done, () => t.requestRender()),
          { anchor: "center", width: "64%", minWidth: 36, maxHeight: "50%", margin: 1 },
        ),
    };

    this.ctx = {
      hasUI: true,
      ui,
    } as unknown as ExtensionContext;
  }

  mountExtensions(extensions: readonly InlineExtension[]): void {
    const api = {
      registerCommand: (name: string, def: { description?: string; handler: RegisteredCommand["handler"] }) => {
        this.commands.set(name, { name, description: def.description, handler: def.handler });
      },
      registerShortcut: (key: KeyId, def: { description?: string; handler: RegisteredShortcut["handler"] }) => {
        this.shortcuts.push({ key, description: def.description, handler: def.handler });
      },
      on: (event: string, handler: (...args: unknown[]) => unknown) => {
        if (event === "session_start") this.startHandlers.push(handler as (event: unknown, ctx: ExtensionContext) => unknown);
        else if (event === "session_shutdown") this.shutdownHandlers.push(handler as (event: { reason?: string }, ctx: ExtensionContext) => unknown);
      },
    } as unknown as ExtensionAPI;

    for (const ext of extensions) {
      if (typeof ext === "function") ext(api);
      else ext.factory(api);
    }
  }

  async emitStart(): Promise<void> {
    for (const fn of this.startHandlers) {
      await fn({ reason: "startup" }, this.ctx);
    }
    this.callbacks.onChanged();
  }

  async emitShutdown(reason: "quit" | "switch" = "quit"): Promise<void> {
    this.closeAllOverlays();
    for (const fn of this.shutdownHandlers) {
      await fn({ reason }, this.ctx);
    }
    if (reason === "quit") {
      clearTimeout(this.toastTimer);
      this.toastTimer = undefined;
      this.toast = undefined;
    }
    this.callbacks.onChanged();
  }

  showToast(text: string, level: "info" | "warning" | "error" = "info"): void {
    this.toast = { text, level };
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toast = undefined;
      this.toastTimer = undefined;
      this.callbacks.onChanged();
    }, 4_500);
    this.toastTimer.unref();
    this.callbacks.onChanged();
  }

  currentToast(): ToastNotice | undefined {
    return this.toast;
  }

  getWidgets(placement: "aboveEditor" | "belowEditor"): Component[] {
    const out: Component[] = [];
    for (const entry of this.widgets.values()) {
      if (entry.placement === placement) out.push(entry.component);
    }
    return out;
  }

  hasOverlay(): boolean {
    return this.activeOverlays.size > 0 || this.tui.hasOverlay();
  }

  private closeAllOverlays(): void {
    for (const entry of [...this.activeOverlays]) {
      this.activeOverlays.delete(entry);
      try {
        entry.dispose?.();
      } catch {
        // 清理阶段忽略单个浮层回调异常。
      }
      entry.handle.hide();
    }
  }

  private openCustomOverlay<T>(
    factory: (
      tui: TUI,
      theme: Theme,
      keybindings: unknown,
      done: (result: T) => void,
    ) => (Component & { dispose?: () => void }) | Promise<Component & { dispose?: () => void }>,
    overlayOptions?: OverlayOptions,
  ): Promise<T> {
    return new Promise<T>((resolvePromise) => {
      let settled = false;
      let entry: { handle: OverlayHandle; dispose?: () => void } | undefined;

      const finish = (value: T) => {
        if (settled) return;
        settled = true;
        if (entry) {
          this.activeOverlays.delete(entry);
          try {
            entry.dispose?.();
          } catch {
            // 浮层已关闭，忽略清理异常。
          }
          entry.handle.hide();
          entry = undefined;
        }
        if (!this.hasOverlay()) {
          this.callbacks.onRestoreFocus();
        }
        this.tui.requestRender();
        resolvePromise(value);
      };

      void Promise.resolve(factory(this.tui, this.theme, undefined, finish)).then(
        (component) => {
          if (settled) {
            component.dispose?.();
            return;
          }
          const handle = this.tui.showOverlay(component, overlayOptions);
          entry = { handle, dispose: component.dispose };
          this.activeOverlays.add(entry);
          handle.focus();
          this.tui.requestRender();
        },
        () => {
          finish(undefined as T);
        },
      );
    });
  }
}
