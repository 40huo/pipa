import type { PipaClientApi } from "../../../client-api.ts";
import { truncateToWidth, visibleWidth, type ExtensionContext, type Theme } from "../../../host.ts";
import { STATUS_LABEL, type StateSnapshot } from "../../../web/contract.ts";

export type SidebarTabId = "overview" | "tasks" | "workers";

export interface ClickRegion {
  row: number;
  startX?: number;
  endX?: number;
  action: () => void;
}

export interface SidebarTabContext {
  client: PipaClientApi;
  getSnapshot: () => StateSnapshot | undefined;
  getTheme: () => Theme | undefined;
  requestRender: () => void;
  refreshSnapshot: () => Promise<void>;
  notify: (msg: string, level?: "info" | "warning" | "error") => void;
  openAsk: (decisionId?: string) => Promise<void>;
  switchTab: (tab: SidebarTabId) => void;
  openTask: (taskId: string) => void;
  openWorker: (taskId: string) => void;
  focusSidebar: () => void;
  getUiContext: () => ExtensionContext | undefined;
}

export interface SidebarTabView {
  readonly id: SidebarTabId;
  readonly label: string;
  badge?(snapshot: StateSnapshot | undefined): string | undefined;
  renderBody(width: number): readonly string[];
  renderFooter?(width: number): readonly string[];
  handleInput(data: string): boolean;
  handleBodyClick?(row: number, x: number): boolean;
  /** 返回 true 表示当前正在接收文本输入（如插话框），壳层不应拦截 1/2/3/Tab/Esc。 */
  isCapturingInput?(): boolean;
  /** 返回需要自动滚动到的行号（用于键盘上下选中跟踪视口）。 */
  getSelectedRow?(): number | undefined;
  onActivate?(): void;
  onSnapshot?(snapshot: StateSnapshot): void;
  suspend?(): void;
  resume?(): void;
  dispose?(): void;
}

/** 将单行按列宽截断并补足尾部空白，确保侧边栏内部对齐无残影。 */
export function fitLine(text: string, width: number): string {
  const safe = Math.max(1, width);
  const clipped = truncateToWidth(text, safe, "…");
  const pad = Math.max(0, safe - visibleWidth(clipped));
  return pad > 0 ? `${clipped}${" ".repeat(pad)}` : clipped;
}

/** 主题安全着色工具（测试或 session_start 前 theme 尚未注入时安全退化为原文本）。 */
export const uiColor = {
  fg(theme: Theme | undefined, color: Parameters<Theme["fg"]>[0], text: string): string {
    return theme ? theme.fg(color, text) : text;
  },
  bg(theme: Theme | undefined, color: Parameters<Theme["bg"]>[0], text: string): string {
    return theme ? theme.bg(color, text) : text;
  },
  bold(theme: Theme | undefined, text: string): string {
    return theme ? theme.bold(text) : text;
  },
};

/** 为任务状态渲染简短彩色标签与符号。 */
export function formatStatusTag(status: string, theme: Theme | undefined): string {
  const label = STATUS_LABEL[status] ?? (status || "未知");
  switch (status) {
    case "running":
      return uiColor.fg(theme, "accent", `● ${label}`);
    case "review":
      return uiColor.fg(theme, "warning", `◆ ${label}`);
    case "blocked":
    case "waiting":
      return uiColor.fg(theme, "warning", `▲ ${label}`);
    case "failed":
      return uiColor.fg(theme, "error", `✕ ${label}`);
    case "done":
      return uiColor.fg(theme, "success", `✓ ${label}`);
    case "ready":
      return uiColor.fg(theme, "text", `○ ${label}`);
    default:
      return uiColor.fg(theme, "muted", `· ${label}`);
  }
}

/** 根据状态返回单字符紧凑图标。 */
export function statusGlyph(status: string, theme: Theme | undefined): string {
  switch (status) {
    case "running":
      return uiColor.fg(theme, "accent", "●");
    case "review":
      return uiColor.fg(theme, "warning", "◆");
    case "blocked":
    case "waiting":
      return uiColor.fg(theme, "warning", "▲");
    case "failed":
      return uiColor.fg(theme, "error", "✕");
    case "done":
      return uiColor.fg(theme, "success", "✓");
    case "ready":
      return uiColor.fg(theme, "text", "○");
    default:
      return uiColor.fg(theme, "muted", "·");
  }
}

/** 粗略格式化已耗时（接受本地墙钟 YYYY-MM-DDTHH:MM(:SS)）。 */
export function formatElapsedSince(startedAt: string | undefined, nowMs = Date.now()): string {
  if (!startedAt) return "";
  const ms = Date.parse(startedAt);
  if (!Number.isFinite(ms)) return "";
  const sec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  return `${hr}h${min % 60}m`;
}

/** 构造侧边栏内统一的节标题行（左标题 + 右侧小计数）。 */
export function renderSectionHeader(
  title: string,
  count: string | undefined,
  width: number,
  theme: Theme | undefined,
): string {
  const left = uiColor.bold(theme, uiColor.fg(theme, "muted", title));
  if (!count) return fitLine(` ${left}`, width);
  const right = uiColor.fg(theme, "dim", count);
  const gap = Math.max(1, width - 2 - visibleWidth(left) - visibleWidth(right));
  return fitLine(` ${left}${" ".repeat(gap)}${right} `, width);
}
