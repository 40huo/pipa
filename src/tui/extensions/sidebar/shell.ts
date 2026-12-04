import {
  Key,
  matchesKey,
  ScrollView,
  truncateToWidth,
  visibleWidth,
  VStack,
  type Component,
  type Focusable,
  type Theme,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "../../../host.ts";
import type { StateSnapshot } from "../../../web/contract.ts";
import { fitLine, uiColor, type ClickRegion, type SidebarTabId, type SidebarTabView } from "./types.ts";

export interface SidebarShellCallbacks {
  getTheme: () => Theme | undefined;
  getSnapshot: () => StateSnapshot | undefined;
  getError?: () => string | undefined;
  onReleaseFocus: () => void;
  onRequestRender: () => void;
}

class SidebarHeaderComponent implements Component {
  private readonly shell: SidebarShell;
  private tabRegions: ClickRegion[] = [];

  constructor(shell: SidebarShell) {
    this.shell = shell;
  }

  invalidate(): void {}

  render(width: number): readonly string[] {
    const safe = Math.max(16, width);
    const theme = this.shell.getTheme();
    const snap = this.shell.getSnapshot();
    const focused = this.shell.focused;
    const tabs = this.shell.getTabs();
    const active = this.shell.getActiveTabId();

    this.tabRegions = [];
    let cursor = 1;
    const parts: string[] = [];

    for (let i = 0; i < tabs.length; i++) {
      const tab = tabs[i];
      const badge = tab.badge?.(snap);
      const rawLabel = badge ? `${i + 1}:${tab.label}(${badge})` : `${i + 1}:${tab.label}`;
      const isActive = tab.id === active;
      const styled = isActive
        ? uiColor.bold(theme, uiColor.fg(theme, focused ? "accent" : "text", rawLabel))
        : uiColor.fg(theme, "muted", rawLabel);
      const w = visibleWidth(rawLabel);
      this.tabRegions.push({
        row: 0,
        startX: cursor,
        endX: cursor + w - 1,
        action: () => {
          this.shell.setActiveTab(tab.id);
        },
      });
      parts.push(styled);
      cursor += w + 2;
    }

    const focusHint = focused
      ? uiColor.fg(theme, "accent", "●")
      : uiColor.fg(theme, "dim", "点击聚焦");
    const leftText = ` ${parts.join("  ")}`;
    const gap = Math.max(1, safe - visibleWidth(leftText) - visibleWidth(focusHint) - 1);
    const headerLine = fitLine(`${leftText}${" ".repeat(gap)}${focusHint} `, safe);

    const ruleChar = focused ? "━" : "─";
    const ruleColor = focused ? "borderAccent" : "borderMuted";
    const ruleLine = uiColor.fg(theme, ruleColor, ruleChar.repeat(safe));

    return [headerLine, ruleLine];
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "click" || event.button !== "left") return undefined;
    if (event.y === 0) {
      for (const r of this.tabRegions) {
        if (event.x >= (r.startX ?? 0) && event.x <= (r.endX ?? Number.MAX_SAFE_INTEGER)) {
          r.action();
          return { handled: true, render: true };
        }
      }
    }
    return { handled: true, render: true };
  }
}

class SidebarBodyComponent implements Component {
  private readonly shell: SidebarShell;

  constructor(shell: SidebarShell) {
    this.shell = shell;
  }

  invalidate(): void {}

  render(width: number): readonly string[] {
    const tab = this.shell.getActiveTab();
    if (!tab) return [fitLine(" 侧边栏未加载", width)];
    return tab.renderBody(Math.max(12, width));
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "click" && event.button === "left") {
      const logicalRow = event.y + this.shell.scrollView.scrollTop;
      const tab = this.shell.getActiveTab();
      tab?.handleBodyClick?.(logicalRow, event.x);
      return { handled: true, render: true };
    }
    return undefined;
  }
}

class SidebarFooterComponent implements Component {
  private readonly shell: SidebarShell;

  constructor(shell: SidebarShell) {
    this.shell = shell;
  }

  invalidate(): void {}

  render(width: number): readonly string[] {
    const safe = Math.max(16, width);
    const theme = this.shell.getTheme();
    const tab = this.shell.getActiveTab();
    const custom = tab?.renderFooter?.(safe) ?? [];
    const rule = uiColor.fg(theme, "borderMuted", "─".repeat(safe));
    const help = this.shell.focused
      ? "1-3 切页 · ↑↓ 滚动 · Esc 返回输入 · Alt+B 收起"
      : "点击侧栏聚焦 · Alt+B 收起";
    const followHint = tab?.id === "workers"
      ? [fitLine(` ${uiColor.fg(theme, "dim", this.shell.scrollView.isFollowingEnd ? "跟随输出 · PgUp 暂停" : "跟随已暂停 · End 查看最新输出")}`, safe)]
      : [];
    const error = this.shell.getError();
    const errorLines = error ? [fitLine(` ${uiColor.fg(theme, "warning", `${error} · r 重试`)}`, safe)] : [];
    return [rule, ...errorLines, ...custom, ...followHint, fitLine(` ${uiColor.fg(theme, "dim", help)}`, safe)];
  }
}

// 原生滚动状态由分栏与抽屉共用，滚轮、滚动条和键盘都能暂停跟随。
class SidebarScrollView extends ScrollView {
  private readonly isWorkerTab: () => boolean;
  private readonly onLayout: () => void;

  constructor(component: Component, isWorkerTab: () => boolean, onLayout: () => void) {
    super(component, { follow: "end", primary: false, overscroll: "contain", scrollbar: "auto" });
    this.isWorkerTab = isWorkerTab;
    this.onLayout = onLayout;
    this.scrollTo(0, { disableFollow: true });
  }

  override updateLayout(contentHeight: number, viewportHeight: number, requestRender: () => void): void {
    if (!this.isWorkerTab()) this.scrollTo(this.scrollTop, { disableFollow: true });
    super.updateLayout(contentHeight, viewportHeight, requestRender);
    if (!this.isWorkerTab()) this.scrollTo(this.scrollTop, { disableFollow: true });
    this.onLayout();
  }
}

/**
 * pipa 控制室右侧边栏壳层（继承 VStack，原生接入 TuiAltScreen HStack 真分栏，也可被抽屉容器复用）。
 */
export class SidebarShell extends VStack implements Focusable {
  readonly capturesViewportInput = true;
  focused = false;
  readonly scrollView: ScrollView;
  private readonly callbacks: SidebarShellCallbacks;
  private readonly headerComp: SidebarHeaderComponent;
  private readonly bodyComp: SidebarBodyComponent;
  private readonly footerComp: SidebarFooterComponent;
  private readonly tabs: SidebarTabView[] = [];
  private activeTabId: SidebarTabId = "overview";
  private revealSelection = false;

  constructor(callbacks: SidebarShellCallbacks) {
    super([], { align: "stretch" });
    this.callbacks = callbacks;
    this.headerComp = new SidebarHeaderComponent(this);
    this.bodyComp = new SidebarBodyComponent(this);
    this.footerComp = new SidebarFooterComponent(this);
    this.scrollView = new SidebarScrollView(
      this.bodyComp,
      () => this.activeTabId === "workers",
      () => {
        if (!this.revealSelection) return;
        this.revealSelection = false;
        this.ensureSelectedVisible();
      },
    );

    this.addChild(this.headerComp, { basis: "auto", grow: 0, shrink: 0, minSize: 2 });
    this.addChild(this.scrollView, { basis: 0, grow: 1, shrink: 1, minSize: 1 });
    this.addChild(this.footerComp, { basis: "auto", grow: 0, shrink: 0, minSize: 2 });
  }

  setTabs(tabs: SidebarTabView[]): void {
    this.tabs.splice(0, this.tabs.length, ...tabs);
    if (tabs.length && !tabs.some((t) => t.id === this.activeTabId)) {
      this.activeTabId = tabs[0].id;
    }
    this.getActiveTab()?.onActivate?.();
    this.callbacks.onRequestRender();
  }

  getTabs(): readonly SidebarTabView[] {
    return this.tabs;
  }

  getActiveTabId(): SidebarTabId {
    return this.activeTabId;
  }

  getActiveTab(): SidebarTabView | undefined {
    return this.tabs.find((t) => t.id === this.activeTabId) ?? this.tabs[0];
  }

  setActiveTab(id: SidebarTabId): void {
    if (!this.tabs.some((t) => t.id === id)) return;
    const changed = this.activeTabId !== id;
    this.activeTabId = id;
    if (changed) {
      if (id === "workers") this.scrollView.scrollToEnd();
      else this.scrollView.scrollTo(0, { disableFollow: true });
      this.revealSelection = true;
      this.getActiveTab()?.onActivate?.();
    }
    this.callbacks.onRequestRender();
  }

  getTheme(): Theme | undefined {
    return this.callbacks.getTheme();
  }

  getError(): string | undefined {
    return this.callbacks.getError?.();
  }

  getSnapshot(): StateSnapshot | undefined {
    return this.callbacks.getSnapshot();
  }

  notifySnapshot(snapshot: StateSnapshot): void {
    for (const tab of this.tabs) tab.onSnapshot?.(snapshot);
    this.callbacks.onRequestRender();
  }

  /** 将当前 Tab 的选中行滚动到可见视口内。 */
  ensureSelectedVisible(): void {
    const row = this.getActiveTab()?.getSelectedRow?.();
    if (row === undefined) return;
    const vh = Math.max(1, this.scrollView.viewportHeight || 16);
    const top = this.scrollView.scrollTop;
    if (row < top) {
      this.scrollView.scrollTo(row, { disableFollow: true });
    } else if (row >= top + vh) {
      this.scrollView.scrollTo(Math.max(0, row - vh + 1), { disableFollow: true });
    }
  }

  handleInput(data: string): void {
    const tab = this.getActiveTab();
    // 内联输入态下优先让 Tab 消费全部按键，避免误触 1/2/3/Tab/Esc。
    if (tab?.isCapturingInput?.()) {
      if (tab.handleInput(data)) {
        this.callbacks.onRequestRender();
        return;
      }
    }

    if (tab?.handleInput(data)) {
      // 新行号在布局后才可用，只有导航追选，刷新和手动滚动不抢视口。
      this.revealSelection = matchesKey(data, Key.up) || matchesKey(data, Key.down) || data === "j" || data === "k" || data === "f";
      this.callbacks.onRequestRender();
      return;
    }

    if (matchesKey(data, Key.escape)) {
      this.callbacks.onReleaseFocus();
      return;
    }

    if (matchesKey(data, Key.tab)) {
      const idx = this.tabs.findIndex((t) => t.id === this.activeTabId);
      if (idx >= 0 && this.tabs.length > 1) {
        this.setActiveTab(this.tabs[(idx + 1) % this.tabs.length].id);
      }
      return;
    }
    if (matchesKey(data, Key.shift("tab"))) {
      const idx = this.tabs.findIndex((t) => t.id === this.activeTabId);
      if (idx >= 0 && this.tabs.length > 1) {
        this.setActiveTab(this.tabs[(idx - 1 + this.tabs.length) % this.tabs.length].id);
      }
      return;
    }

    if (data === "1" && this.tabs[0]) {
      this.setActiveTab(this.tabs[0].id);
      return;
    }
    if (data === "2" && this.tabs[1]) {
      this.setActiveTab(this.tabs[1].id);
      return;
    }
    if (data === "3" && this.tabs[2]) {
      this.setActiveTab(this.tabs[2].id);
      return;
    }

    if (matchesKey(data, Key.end)) {
      this.revealSelection = false;
      this.scrollView.scrollToEnd();
      this.callbacks.onRequestRender();
      return;
    }
    if (matchesKey(data, Key.home)) {
      this.revealSelection = false;
      this.scrollView.scrollTo(0, { disableFollow: true });
      this.callbacks.onRequestRender();
      return;
    }

    if (matchesKey(data, Key.pageUp)) {
      this.revealSelection = false;
      this.scrollView.scrollBy(-Math.max(4, Math.floor((this.scrollView.viewportHeight || 12) / 2)));
      this.callbacks.onRequestRender();
      return;
    }
    if (matchesKey(data, Key.pageDown)) {
      this.revealSelection = false;
      this.scrollView.scrollBy(Math.max(4, Math.floor((this.scrollView.viewportHeight || 12) / 2)));
      this.callbacks.onRequestRender();
      return;
    }
  }

  /** 供抽屉退化模式直接渲染 header/body/footer 三段行。 */
  renderDrawerSections(innerWidth: number): {
    header: readonly string[];
    body: readonly string[];
    footer: readonly string[];
  } {
    return {
      header: this.headerComp.render(innerWidth),
      body: this.bodyComp.render(innerWidth),
      footer: this.footerComp.render(innerWidth),
    };
  }

  handleDrawerClick(section: "header" | "body" | "footer", localRow: number, localX: number): void {
    if (section === "header") {
      this.headerComp.handleMouse({
        type: "click",
        button: "left",
        x: localX,
        y: localRow,
        screenX: localX,
        screenY: localRow,
        width: 40,
        height: 2,
        shift: false,
        alt: false,
        ctrl: false,
      });
    } else if (section === "body") {
      this.getActiveTab()?.handleBodyClick?.(localRow, localX);
    }
  }

  suspend(): void {
    for (const tab of this.tabs) tab.suspend?.();
  }

  resume(): void {
    for (const tab of this.tabs) tab.resume?.();
  }

  dispose(): void {
    for (const tab of this.tabs) tab.dispose?.();
  }
}

/**
 * 窄屏（<110 列）或 regular 模式下的右侧抽屉包装器：
 * 复用同一个 SidebarShell 实例，保留状态与实时订阅，以带边框的右侧 overlay 呈现。
 */
export class SidebarDrawerComponent implements Component, Focusable {
  readonly capturesViewportInput = true;
  private _focused = true;
  private lastHeaderHeight = 2;
  private lastBodyHeight = 12;

  private readonly shell: SidebarShell;
  private readonly onClose: () => void;
  private readonly getMaxRows: () => number;
  private readonly onRequestRender: () => void;

  constructor(
    shell: SidebarShell,
    onClose: () => void,
    getMaxRows: () => number,
    onRequestRender: () => void,
  ) {
    this.shell = shell;
    this.onClose = onClose;
    this.getMaxRows = getMaxRows;
    this.onRequestRender = onRequestRender;
    this.shell.focused = true;
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.shell.focused = value;
  }

  invalidate(): void {}

  render(width: number): readonly string[] {
    const safeWidth = Math.max(24, width);
    const inner = safeWidth - 2;
    const theme = this.shell.getTheme();
    const { header, body, footer } = this.shell.renderDrawerSections(inner);
    this.lastHeaderHeight = header.length;

    const maxTotal = Math.max(10, this.getMaxRows());
    const bodyHeight = Math.max(4, maxTotal - header.length - footer.length - 2);
    this.lastBodyHeight = bodyHeight;

    this.shell.scrollView.updateLayout(body.length, bodyHeight, this.onRequestRender);
    const top = this.shell.scrollView.scrollTop;
    const visibleBody = body.slice(top, top + bodyHeight);
    while (visibleBody.length < bodyHeight) visibleBody.push(" ".repeat(inner));

    const border = (s: string) => uiColor.fg(theme, "borderAccent", s);
    const bgAnsi = theme?.getBgAnsi("toolPendingBg") ?? "";
    const wrapRow = (content: string) => {
      const clipped = truncateToWidth(content, inner, "…");
      const pad = " ".repeat(Math.max(0, inner - visibleWidth(clipped)));
      const line = `${border("│")}${clipped}${pad}${border("│")}`;
      const restored = bgAnsi ? line.replaceAll("\x1b[49m", bgAnsi) : line;
      return theme ? theme.bg("toolPendingBg", restored) : line;
    };

    const topBar = border(`╭${"─".repeat(inner)}╮`);
    const bottomBar = border(`╰${"─".repeat(inner)}╯`);
    const out: string[] = [
      theme ? theme.bg("toolPendingBg", topBar) : topBar,
      ...header.map(wrapRow),
      ...visibleBody.map(wrapRow),
      ...footer.map(wrapRow),
      theme ? theme.bg("toolPendingBg", bottomBar) : bottomBar,
    ];
    return out;
  }

  handleInput(data: string): void {
    const tab = this.shell.getActiveTab();
    if (tab?.isCapturingInput?.()) {
      this.shell.handleInput(data);
      this.onRequestRender();
      return;
    }
    if (matchesKey(data, Key.escape)) {
      // 若 Tab 自己需要处理 Esc（例如从任务详情返回列表），先给 Tab。
      if (tab?.handleInput(data)) {
        this.onRequestRender();
        return;
      }
      this.onClose();
      return;
    }
    this.shell.handleInput(data);
    this.onRequestRender();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "wheel" && event.wheelDelta) {
      this.shell.scrollView.scrollBy(event.wheelDelta);
      this.onRequestRender();
      return { handled: true, render: true };
    }
    if (event.type === "click" && event.button === "left") {
      const innerRow = event.y - 1;
      const innerX = Math.max(0, event.x - 1);
      if (innerRow >= 0 && innerRow < this.lastHeaderHeight) {
        this.shell.handleDrawerClick("header", innerRow, innerX);
      } else if (innerRow >= this.lastHeaderHeight && innerRow < this.lastHeaderHeight + this.lastBodyHeight) {
        this.shell.handleDrawerClick("body", innerRow - this.lastHeaderHeight + this.shell.scrollView.scrollTop, innerX);
      }
      this.onRequestRender();
      return { handled: true, render: true };
    }
    return undefined;
  }
}
