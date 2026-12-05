import { spawn } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentSessionRuntime,
  copyToClipboard,
  createAgentSession,
  createAgentSessionRuntime,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createMcpExtension,
  createWriteToolDefinition,
  DEFAULT_MAX_BYTES,
  DefaultResourceLoader,
  getPackageDir,
  highlightCode,
  initTheme,
  InteractiveMode,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  truncateHead,
  truncateLine,
  type AgentSession,
  type AgentSessionEvent,
  type AgentSessionServices,
  type CreateAgentSessionRuntimeFactory,
  type CreateAgentSessionRuntimeResult,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  type ExtensionUIContext,
  type GrepToolInput,
  type InlineExtension,
  type InteractiveModeOptions,
  type McpServerConfig,
  type SessionStartEvent,
  type Theme,
  type ToolCallEventResult,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { bedrockProviderModule } from "@earendil-works/pi-ai/bedrock-provider";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import { setBedrockProviderModule } from "@earendil-works/pi-ai/compat";
import type { Api, AuthOperationOptions, Credential, CredentialInfo, CredentialStore, Model } from "@earendil-works/pi-ai";
import {
  backgroundAnsi,
  Box,
  CancellableLoader,
  colorToRgb,
  CombinedAutocompleteProvider,
  Container,
  CURSOR_MARKER,
  Editor,
  foregroundAnsi,
  fuzzyFilter,
  getKeybindings,
  getSelectPageIndex,
  getTerminalColorMode,
  HStack,
  hyperlink,
  Input,
  isKeyRelease,
  Key,
  Loader,
  Markdown,
  matchesKey,
  mixColors,
  MouseRegion,
  okhslColor,
  oklchColor,
  parseColor,
  parseKey,
  ProcessTerminal,
  rgbColor,
  ScrollView,
  SelectList,
  SettingsList,
  Spacer,
  stripTerminalSequences,
  styleText,
  Text,
  TruncatedText,
  truncateToWidth,
  TuiAltScreen,
  TuiMainScreen,
  visibleWidth,
  VStack,
  wrapTextWithAnsi,
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
  type Color,
  type Component,
  type DefaultTextStyle,
  type EditorOptions,
  type EditorTheme,
  type Focusable,
  type KeyId,
  type MarkdownOptions,
  type MarkdownTheme,
  type OverlayAnchor,
  type OverlayHandle,
  type OverlayOptions,
  type ProgramStatus,
  type RgbColor,
  type SelectItem,
  type SelectListTheme,
  type SettingItem,
  type SettingsListTheme,
  type SlashCommand,
  type StackChild,
  type Terminal,
  type TerminalColorMode,
  type TerminalColors,
  type TerminalColorScheme,
  type TUI,
  type TuiAltScreenOptions,
  type TuiInputListener,
  type TuiInputListenerResult,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { CompiledRole, McpDef } from "./roles.ts";
import { containsPath, findPackageRoot, scopedPath } from "./paths.ts";
import { atomicWrite } from "./vault.ts";

/** 安全打开外部链接（仅允许 http / https / obsidian 协议，不经由 shell）。 */
export function openExternalUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!["http:", "https:", "obsidian:"].includes(parsed.protocol)) return false;
  const [cmd, args] = process.platform === "darwin"
    ? ["open", [url]]
    : process.platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true, cwd: "/" }).on("error", () => {}).unref();
    return true;
  } catch {
    return false;
  }
}

/** 统一从 host.ts 导出 pi SDK 与 pi-tui 类型及原语，保证其余业务文件不直接依赖 @earendil-works/pi-*。 */
export {
  AgentSessionRuntime,
  backgroundAnsi,
  Box,
  CancellableLoader,
  colorToRgb,
  CombinedAutocompleteProvider,
  Container,
  copyToClipboard,
  createAgentSessionRuntime,
  CURSOR_MARKER,
  Editor,
  foregroundAnsi,
  fuzzyFilter,
  getKeybindings,
  getSelectPageIndex,
  getTerminalColorMode,
  highlightCode,
  HStack,
  hyperlink,
  initTheme,
  Input,
  InteractiveMode,
  isKeyRelease,
  Key,
  Loader,
  Markdown,
  matchesKey,
  mixColors,
  MouseRegion,
  okhslColor,
  oklchColor,
  parseColor,
  parseKey,
  ProcessTerminal,
  rgbColor,
  ScrollView,
  SelectList,
  SessionManager,
  SettingsList,
  Spacer,
  stripTerminalSequences,
  styleText,
  Text,
  TruncatedText,
  truncateToWidth,
  TuiAltScreen,
  TuiMainScreen,
  visibleWidth,
  VStack,
  wrapTextWithAnsi,
  type AgentSession,
  type AgentSessionEvent,
  type AgentSessionServices,
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
  type Color,
  type Component,
  type CreateAgentSessionRuntimeFactory,
  type CreateAgentSessionRuntimeResult,
  type DefaultTextStyle,
  type EditorOptions,
  type EditorTheme,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  type ExtensionUIContext,
  type Focusable,
  type InlineExtension,
  type InteractiveModeOptions,
  type KeyId,
  type MarkdownOptions,
  type MarkdownTheme,
  type OverlayAnchor,
  type OverlayHandle,
  type OverlayOptions,
  type ProgramStatus,
  type RgbColor,
  type SelectItem,
  type SelectListTheme,
  type SessionStartEvent,
  type SettingItem,
  type SettingsListTheme,
  type SlashCommand,
  type StackChild,
  type Terminal,
  type TerminalColorMode,
  type TerminalColors,
  type TerminalColorScheme,
  type Theme,
  type ToolDefinition,
  type TUI,
  type TuiAltScreenOptions,
  type TuiInputListener,
  type TuiInputListenerResult,
  type TuiMouseEvent,
  type TuiMouseEventResult,
};

/** 宽屏下常驻右侧分栏的最小终端列宽；窄于此宽度时自动退化为右侧抽屉。 */
export const SIDEBAR_SPLIT_MIN_WIDTH = 110;

export interface InteractiveSidebarBridge {
  /** 当前终端是否处于可常驻真分栏状态（fullscreen 模式且宽度达标）。 */
  canDock(): boolean;
  /** 当前常驻分栏是否处于展开态（由用户开关与终端宽度共同决定）。 */
  isDockedVisible(): boolean;
  /** 用户显式设置常驻分栏开关（仅影响宽屏分栏，窄屏由抽屉接管）。 */
  setDockedOpen(open: boolean): void;
  /** 读取用户开关状态（默认 true：宽屏自动展开）。 */
  isDockedOpen(): boolean;
  /** 把键盘焦点切到侧边栏。 */
  focusSidebar(): void;
  /** 把键盘焦点交还给原生主聊天输入框。 */
  focusEditor(): void;
  /** 侧边栏当前是否持有键盘焦点。 */
  isSidebarFocused(): boolean;
  /** 触发原生 TUI 重绘。 */
  requestRender(): void;
}

export interface AttachSidebarOptions {
  /** 宽屏触发常驻分栏的最小终端列宽，默认 110。 */
  minSplitWidth?: number;
  /** 侧边栏推荐宽度（列数），默认 38。 */
  width?: number;
  /** 侧边栏最小列宽，默认 32。 */
  minWidth?: number;
  /** 侧边栏最大列宽，默认 46。 */
  maxWidth?: number;
  /** 初始是否开启常驻分栏，默认 true（宽屏自动展开）。 */
  initialOpen?: boolean;
  /** 分隔线样式回调（按当前聚焦态返回 1 列宽的竖线字符）。 */
  dividerChar?: (focused: boolean) => string;
}

/** pi 的编译版从可执行文件旁读取主题、导出模板和交互资源。 */
export function copyPiTerminalAssets(target: string): void {
  const pkg = getPackageDir();
  const dist = join(pkg, "dist");
  for (const [source, name] of [
    ["modes/interactive/theme", "theme"],
    ["modes/interactive/assets", "assets"],
    ["core/export-html", "export-html"],
  ]) {
    cpSync(join(dist, source), join(target, name), {
      recursive: true,
      // 编译产物自带实现，App 资源只需要运行时读取的主题、图片和导出模板。
      filter: (path) => !path.endsWith(".d.ts") && !path.endsWith(".map"),
    });
  }
}

/** pi 默认在 /quit、Ctrl+D 后退出进程。daemon 托管时仅断开前台终端，信号由 daemon 入口接管。 */
export function createDaemonInteractiveMode(runtime: AgentSessionRuntime, detach: () => void, options?: InteractiveModeOptions): InteractiveMode {
  const mode = new InteractiveMode(runtime, options);
  const lifecycle = mode as unknown as {
    shutdownRequested: boolean;
    registerSignalHandlers(): void;
    shutdown(): Promise<void>;
    handleCtrlZ(): void;
  };
  lifecycle.registerSignalHandlers = () => {};
  lifecycle.shutdown = async () => {
    lifecycle.shutdownRequested = false;
    detach();
  };
  lifecycle.handleCtrlZ = detach;
  return mode;
}

interface InteractiveModeInternals {
  renderer?: TUI & {
    mode?: string;
    terminal?: { columns?: number; rows?: number };
    setLayoutRoot?: (component: Component | undefined) => void;
    getFocusedComponent?: () => Component | null;
    setFocus?: (component: Component | null) => void;
    requestRender?: (force?: boolean) => void;
  };
  fullscreenLayoutRoot?: Component;
  editor?: Component;
}

interface FullscreenLayoutBox {
  component: Component;
  rect: { x: number; y: number; width: number; height: number };
}

interface FullscreenMouseInternals {
  currentLayout?: { root: FullscreenLayoutBox & { children: FullscreenLayoutBox[] } };
  handleMouseEvent(event: { x: number; y: number; button: number; release: boolean }): void;
}

/** 竖直分隔线组件：在 HStack 中占 1 列，填满当前视口高度。 */
class VerticalDivider implements Component {
  private readonly getHeight: () => number;
  private readonly renderChar: () => string;

  constructor(getHeight: () => number, renderChar: () => string) {
    this.getHeight = getHeight;
    this.renderChar = renderChar;
  }

  invalidate(): void {}

  render(_width: number): readonly string[] {
    const rows = Math.max(1, this.getHeight());
    const ch = this.renderChar();
    return Array.from({ length: rows }, () => ch);
  }
}

/**
 * 为已初始化的原生 pi InteractiveMode 挂载真左右分栏侧边栏（全仓库唯一触碰 InteractiveMode 布局根的适配点）。
 *
 * - 仅在 fullscreen（TuiAltScreen）模式下将布局根包为 HStack([聊天视口, 分隔线, 侧边栏])；
 * - 替换 mode.fullscreenLayoutRoot，使 pi 内部切换/重挂载全屏布局时自动保留侧边栏；
 * - 终端宽度低于 minSplitWidth 或用户关闭时，HStack 自动把 100% 宽度归还给主聊天视口，并安全释放侧边栏焦点。
 */
export function attachInteractiveSidebar(
  mode: InteractiveMode,
  sidebar: Component,
  options: AttachSidebarOptions = {},
): InteractiveSidebarBridge {
  const internal = mode as unknown as InteractiveModeInternals;
  const minSplitWidth = options.minSplitWidth ?? SIDEBAR_SPLIT_MIN_WIDTH;
  const basis = options.width ?? 38;
  const minWidth = options.minWidth ?? 32;
  const maxWidth = options.maxWidth ?? 46;
  let dockedOpen = options.initialOpen ?? true;

  const getRenderer = () => internal.renderer;
  const getTermWidth = () => getRenderer()?.terminal?.columns ?? 0;
  const getTermHeight = () => getRenderer()?.terminal?.rows ?? 24;
  const isFullscreen = () => getRenderer()?.mode === "fullscreen";
  const canDock = () => isFullscreen() && getTermWidth() >= minSplitWidth;
  const isDockedVisible = () => dockedOpen && canDock();
  const isSidebarFocused = () => getRenderer()?.getFocusedComponent?.() === sidebar;

  const focusEditor = () => {
    const r = getRenderer();
    if (!r || !internal.editor) return;
    r.setFocus?.(internal.editor);
    r.requestRender?.();
  };

  const focusSidebar = () => {
    const r = getRenderer();
    if (!r || !isDockedVisible()) return;
    r.setFocus?.(sidebar);
    r.requestRender?.();
  };

  const requestRender = () => {
    getRenderer()?.requestRender?.();
  };

  const originalRoot = internal.fullscreenLayoutRoot;
  if (originalRoot) {
    let mouseRenderer: TUI | undefined;
    const bindMouseFocus = () => {
      const renderer = getRenderer();
      if (renderer?.mode !== "fullscreen" || renderer === mouseRenderer) return;
      mouseRenderer = renderer;
      const mouse = renderer as unknown as FullscreenMouseInternals;
      const handleMouseEvent = mouse.handleMouseEvent.bind(mouse);
      // 滚动条会先于组件收到事件。先按实际分栏边界聚焦，再交还原生分发处理点击和拖选。
      mouse.handleMouseEvent = (event) => {
        const editor = internal.editor;
        const layout = mouse.currentLayout?.root;
        if (event.button === 0 && !event.release && editor && layout?.component === splitRoot &&
            isDockedVisible() && !renderer.hasOverlay()) {
          const focused = renderer.getFocusedComponent?.();
          const [chat, , panel] = layout.children;
          const destination = focused === sidebar ? chat : focused === editor ? panel : undefined;
          if (panel && destination) {
            const { x, y, width, height } = destination.rect;
            if (event.x >= x && event.x < x + width && event.y >= y && event.y < y + height) {
              renderer.setFocus(focused === sidebar ? editor : sidebar);
              renderer.requestRender();
            }
          }
        }
        handleMouseEvent(event);
      };
    };

    const showSplit = (viewport: { width: number }) => {
      const visible = dockedOpen && viewport.width >= minSplitWidth;
      // 切换全屏模式会重建渲染器，布局挂载时需为当前实例绑定鼠标焦点。
      if (visible) bindMouseFocus();
      // 终端变窄导致常驻侧边栏隐藏时，自动把焦点还给主输入框，防止按键打空。
      if (!visible && isSidebarFocused() && internal.editor) {
        getRenderer()?.setFocus?.(internal.editor);
      }
      return visible;
    };

    const divider = new VerticalDivider(
      getTermHeight,
      () => options.dividerChar?.(isSidebarFocused()) ?? "│",
    );

    const splitRoot = new HStack(
      [
        { component: originalRoot, basis: 0, grow: 1, shrink: 1, minSize: 52 },
        { component: divider, basis: 1, grow: 0, shrink: 0, minSize: 1, maxSize: 1, visible: showSplit },
        { component: sidebar, basis, grow: 0, shrink: 1, minSize: minWidth, maxSize: maxWidth, visible: showSplit },
      ],
      { align: "stretch" },
    );

    internal.fullscreenLayoutRoot = splitRoot;
    const renderer = getRenderer();
    if (renderer?.mode === "fullscreen" && typeof renderer.setLayoutRoot === "function") {
      renderer.setLayoutRoot(splitRoot);
      renderer.requestRender?.(true);
    }
  }

  return {
    canDock,
    isDockedVisible,
    isDockedOpen: () => dockedOpen,
    setDockedOpen(open: boolean) {
      dockedOpen = open;
      if (!open && isSidebarFocused()) focusEditor();
      requestRender();
    },
    focusSidebar,
    focusEditor,
    isSidebarFocused,
    requestRender,
  };
}

/** 返回当前锁定的 pi SDK 版本号，供 Web 系统信息展示。 */
export function piVersion(): string {
  try {
    const resolved = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
    const pkg = join(findPackageRoot(resolved), "package.json");
    return String(JSON.parse(String(readFileSync(pkg))).version ?? "unknown");
  } catch {
    return "unknown";
  }
}

/** 从 pi 会话文件读取当前分支消息，文件损坏或不存在时返回空数组。 */
export function readSessionMessages(file: string | undefined): unknown[] {
  if (!file || !existsSync(file)) return [];
  try {
    return SessionManager.open(file).getBranch().flatMap((e) => (e.type === "message" ? [(e as { message: unknown }).message] : []));
  } catch {
    return [];
  }
}

/** 一次工具调用的守卫入参。 */
export type GuardEvent = { toolName: string; input: Record<string, unknown> };
export type Guard = (event: GuardEvent) => Promise<ToolCallEventResult | undefined>;

export interface SessionSpec {
  role: CompiledRole;
  cwd: string;
  /** 接在角色指令之后的系统提示词，例如 runbook 与 memory。 */
  extraSystem?: string[];
  /** 额外的文件型 Prompt Template 目录（如 vault 的 90-Meta/prompts）；绝不加载用户全局目录。 */
  promptTemplatePaths?: string[];
  /** 显式注入的内联 pi 扩展（例如 TUI 扩展）；绝不自动发现用户全局扩展。 */
  extensions?: InlineExtension[];
  /** 交互式 TUI 模式允许在尚未配置任何模型凭证时先进入默认 pi，供用户直接运行 /login。 */
  allowMissingModel?: boolean;
  /** 交互式 TUI 模式将 pi 自身设置持久化到 <VAULT>/.pipa/pi-agent/settings.json（绝不碰 ~/.pi/agent）。 */
  persistSettings?: boolean;
  sessionStartEvent?: SessionStartEvent;
  tools: ToolDefinition[];
  guard: Guard;
  files?: { vault: string; validateWrite: (path: string, content: string) => void };
  sessionManager: SessionManager;
  onEvent: (event: AgentSessionEvent) => void;
}

/** 上下文占用的只读投影：pi SDK 的 ContextUsage 原样转出，null 表示模型还没给出可用估算。 */
export interface ContextUsageView {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

/** 从已打开的会话读取上下文占用；不发请求、不改状态。测试用假会话时允许缺这个方法。 */
export function sessionContextUsage(session: AgentSession): ContextUsageView | undefined {
  const read = (session as { getContextUsage?: () => { tokens: number | null; contextWindow: number; percent: number | null } | undefined }).getContextUsage;
  if (typeof read !== "function") return undefined;
  const usage = read.call(session);
  if (!usage) return undefined;
  return { tokens: usage.tokens, contextWindow: usage.contextWindow, percent: usage.percent };
}

function toMcpConfig(def: McpDef): McpServerConfig {
  const { name: _name, ...rest } = def;
  return rest as McpServerConfig;
}

const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_GREP_LIMIT = 100;

function hasHiddenSegment(rel: string): boolean {
  return rel !== "" && rel.split("/").some((part) => part.startsWith("."));
}

/** 将 pi 的 glob 契约转为路径匹配器：不含 `/` 时按文件名任意深度匹配，支持 `!` 取反。 */
function compileGlob(pattern: string): (relPosix: string) => boolean {
  const trimmed = pattern.trim().replaceAll("\\", "/");
  const negated = trimmed.startsWith("!");
  const core = (negated ? trimmed.slice(1) : trimmed).replace(/^(?:\.\/)+/, "");
  const matcher = new Bun.Glob(core);
  const matchBase = !core.includes("/");
  return (relPosix: string) => {
    const matched = matcher.match(matchBase ? basename(relPosix) : relPosix);
    return negated ? !matched : matched;
  };
}

/** 在 vault 边界内枚举普通文件：严格跳过隐藏路径、符号链接与硬链接。 */
function walkVaultFiles(
  root: string,
  checked: (path: string) => string,
  searchPath: string,
  filter?: (relPosix: string) => boolean,
  limit?: number,
): { safeRoot: string; isDir: boolean; files: { abs: string; rel: string }[] } {
  const safeRoot = checked(searchPath);
  const relToVault = relative(root, safeRoot).split(sep).join("/");
  if (hasHiddenSegment(relToVault)) throw new Error("不访问隐藏路径");
  if (!existsSync(safeRoot)) throw new Error(`找不到路径：${searchPath}`);
  const st = lstatSync(safeRoot);
  if (st.isFile()) {
    if (st.nlink !== 1) throw new Error("目标不是独立的普通文件");
    const rel = basename(safeRoot);
    return { safeRoot, isDir: false, files: !filter || filter(rel) ? [{ abs: safeRoot, rel }] : [] };
  }
  if (!st.isDirectory()) return { safeRoot, isDir: false, files: [] };

  const files: { abs: string; rel: string }[] = [];
  const visit = (dir: string) => {
    if (limit !== undefined && files.length >= limit) return;
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (limit !== undefined && files.length >= limit) return;
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const abs = join(dir, entry.name);
      let stat;
      try {
        stat = lstatSync(abs);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        visit(abs);
      } else if (stat.isFile() && stat.nlink === 1) {
        const rel = relative(safeRoot, abs).split(sep).join("/");
        if (!filter || filter(rel)) files.push({ abs, rel });
      }
    }
  };
  visit(safeRoot);
  return { safeRoot, isDir: true, files };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 用 vault 边界内的安全遍历替代原生 rg --hidden，避免泄露 .obsidian/.git 或跟随外部链接。 */
function createVaultGrepTool(cwd: string, root: string, checked: (path: string) => string): ToolDefinition {
  const base = createGrepToolDefinition(cwd);
  return {
    ...base,
    execute: async (
      _toolCallId: string,
      rawInput: GrepToolInput,
      signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: { cwd?: string } | undefined,
    ) => {
      if (signal?.aborted) throw new Error("操作已中止");
      const input = rawInput;
      const baseDir = ctx?.cwd || cwd;
      const searchPath = resolve(baseDir, input.path || ".");
      const effectiveLimit = Math.max(1, Math.floor(input.limit ?? DEFAULT_GREP_LIMIT));
      const contextLines = input.context && input.context > 0 ? Math.min(Math.floor(input.context), 20) : 0;
      const flags = input.ignoreCase ? "i" : "";
      let regex: RegExp;
      try {
        regex = new RegExp(input.literal ? escapeRegExp(input.pattern) : input.pattern, flags);
      } catch (error) {
        throw new Error(`正则表达式不合法：${(error as Error).message}`);
      }
      const globFilter = input.glob ? compileGlob(input.glob) : undefined;
      const { files } = walkVaultFiles(root, checked, searchPath, globFilter);

      const outputLines: string[] = [];
      let outputBytes = 0;
      let outputLineCount = 0;
      let matchCount = 0;
      let matchLimitReached = false;
      let linesTruncated = false;

      for (const file of files) {
        if (signal?.aborted) throw new Error("操作已中止");
        if (matchLimitReached) break;
        let buf: Buffer;
        try {
          const st = lstatSync(file.abs);
          if (st.size > MAX_GREP_FILE_BYTES) continue;
          buf = readFileSync(file.abs);
        } catch {
          continue;
        }
        // 跳过二进制文件（前 4KB 含 NUL 字节）。
        if (buf.subarray(0, 4096).includes(0)) continue;
        const lines = buf.toString("utf8").split(/\r?\n/);
        const matchedIdx: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          if (regex.test(lines[i])) {
            if (matchCount >= effectiveLimit) {
              matchLimitReached = true;
              break;
            }
            matchedIdx.push(i);
            matchCount++;
          }
        }
        if (!matchedIdx.length) continue;
        const matchSet = new Set(matchedIdx);
        const includeSet = new Set<number>();
        for (const idx of matchedIdx) {
          const from = Math.max(0, idx - contextLines);
          const to = Math.min(lines.length - 1, idx + contextLines);
          for (let j = from; j <= to; j++) includeSet.add(j);
        }
        const sorted = [...includeSet].sort((a, b) => a - b);
        for (const idx of sorted) {
          const { text: truncated, wasTruncated } = truncateLine(lines[idx]);
          if (wasTruncated) linesTruncated = true;
          const sepChar = matchSet.has(idx) ? ":" : "-";
          const formatted = `${file.rel}${sepChar}${idx + 1}${sepChar} ${truncated}`;
          if (outputBytes - 1 <= DEFAULT_MAX_BYTES) outputLines.push(formatted);
          outputBytes += Buffer.byteLength(formatted, "utf8") + 1;
          outputLineCount++;
        }
      }

      if (matchCount === 0) {
        return { content: [{ type: "text" as const, text: "No matches found" }], details: undefined };
      }
      const truncation = truncateHead(outputLines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
      truncation.totalLines = outputLineCount;
      truncation.totalBytes = Math.max(0, outputBytes - 1);
      let output = truncation.content;
      const notices: string[] = [];
      if (matchLimitReached) notices.push(`${effectiveLimit} matches limit reached`);
      if (truncation.truncated) notices.push(`${Math.round(DEFAULT_MAX_BYTES / 1024)}KB limit reached`);
      if (linesTruncated) notices.push("Some lines truncated");
      if (notices.length) output += `\n\n[${notices.join(". ")}]`;
      return { content: [{ type: "text" as const, text: output }], details: undefined };
    },
  } as unknown as ToolDefinition;
}

/**
 * 零污染凭证存储：优先读写 pipa 专属目录（<runtimeDir>/pi-agent/auth.json），
 * 未命中时严格只读回退用户的 ~/.pi/agent/auth.json，绝不创建或修改用户原有 Pi 目录。
 */
class LayeredCredentialStore implements CredentialStore {
  private readonly primaryPath: string;
  private readonly fallbackPath: string;
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(primaryPath: string, fallbackPath: string) {
    this.primaryPath = primaryPath;
    this.fallbackPath = fallbackPath;
  }

  private readMap(filePath: string): Record<string, Credential> {
    if (!existsSync(filePath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      return parsed as Record<string, Credential>;
    } catch {
      // 凭证文件损坏或不可读时按空处理，避免阻断其余来源与启动。
      return {};
    }
  }

  private writePrimary(data: Record<string, Credential>): void {
    mkdirSync(dirname(this.primaryPath), { recursive: true, mode: 0o700 });
    atomicWrite(this.primaryPath, `${JSON.stringify(data, null, 2)}\n`);
  }

  private serialize<T>(providerId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(providerId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.then(
      () => {
        if (this.queues.get(providerId) === settled) this.queues.delete(providerId);
      },
      () => {
        if (this.queues.get(providerId) === settled) this.queues.delete(providerId);
      },
    );
    this.queues.set(providerId, settled);
    return next;
  }

  async read(providerId: string, _options?: AuthOperationOptions): Promise<Credential | undefined> {
    const primary = this.readMap(this.primaryPath);
    if (Object.hasOwn(primary, providerId)) return primary[providerId];
    const fallback = this.readMap(this.fallbackPath);
    return Object.hasOwn(fallback, providerId) ? fallback[providerId] : undefined;
  }

  async list(_options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    const merged = new Map<string, Credential>();
    for (const [id, cred] of Object.entries(this.readMap(this.fallbackPath))) merged.set(id, cred);
    for (const [id, cred] of Object.entries(this.readMap(this.primaryPath))) merged.set(id, cred);
    return [...merged.entries()].map(([providerId, cred]) => ({ providerId, type: cred.type }));
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    _options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    return this.serialize(providerId, async () => {
      const primary = this.readMap(this.primaryPath);
      const fallback = this.readMap(this.fallbackPath);
      const current = Object.hasOwn(primary, providerId) ? primary[providerId] : fallback[providerId];
      const next = await fn(current);
      if (next === undefined) return current;
      primary[providerId] = next;
      this.writePrimary(primary);
      return next;
    });
  }

  async delete(providerId: string, _options?: AuthOperationOptions): Promise<void> {
    await this.serialize(providerId, async () => {
      const primary = this.readMap(this.primaryPath);
      if (!Object.hasOwn(primary, providerId)) return;
      delete primary[providerId];
      this.writePrimary(primary);
    });
  }
}

/** 将单个提供商的 API Key 写入 pipa 专属 pi-agent/auth.json（0600），绝不写用户 ~/.pi/agent/。 */
export function saveProviderApiKey(runtimeDir: string, providerId: string, apiKey: string): string {
  const id = providerId.trim();
  const key = apiKey.trim();
  if (!id) throw new Error("请填写提供商名称（如 anthropic / openai）");
  if (!key) throw new Error("请填写 API Key");
  const authPath = join(runtimeDir, "pi-agent", "auth.json");
  let data: Record<string, Credential> = {};
  if (existsSync(authPath)) {
    try {
      const parsed = JSON.parse(readFileSync(authPath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, Credential>;
    } catch {
      // 原文件坏了时以空对象覆盖修复，避免首启配置卡死。
    }
  }
  data[id] = { type: "api_key", key };
  mkdirSync(dirname(authPath), { recursive: true, mode: 0o700 });
  atomicWrite(authPath, `${JSON.stringify(data, null, 2)}\n`);
  return authPath;
}

/**
 * pi SDK 的全部用法都在这个文件里：共享的 ModelRuntime，以及"一份配置 → 一个会话"。
 * 这是唯一 import pi 的地方；升级 pi 时只有这里会坏。
 */
export class Host {
  readonly modelRuntime: ModelRuntime;
  readonly agentDir: string;
  private readonly piDir: string;

  private constructor(modelRuntime: ModelRuntime, agentDir: string, piDir: string) {
    this.modelRuntime = modelRuntime;
    this.agentDir = agentDir;
    this.piDir = piDir;
  }

  static async create(home: string, modelDir = join(homedir(), ".pi", "agent")): Promise<Host> {
    // pi 给 Bun 准备的两步，见 pi 包内 dist/bun/runtime-setup.js。
    registerBunOAuthFlows();
    setBedrockProviderModule(bedrockProviderModule);
    const agentDir = join(home, "pi-agent");
    mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    const piDir = modelDir;
    const localModels = join(agentDir, "models.json");
    const fallbackModels = join(piDir, "models.json");
    const modelsPath = existsSync(localModels) ? localModels : existsSync(fallbackModels) ? fallbackModels : null;
    const credentials = new LayeredCredentialStore(join(agentDir, "auth.json"), join(piDir, "auth.json"));
    const modelRuntime = await ModelRuntime.create({
      credentials,
      modelsPath,
      // 缓存写在 pipa 自己的目录里，不动用户的 ~/.pi/agent。
      modelsStorePath: join(agentDir, "models-store.json"),
      allowModelNetwork: false,
    });
    return new Host(modelRuntime, agentDir, piDir);
  }

  /** 当前已配置凭证且可用的模型清单。 */
  async availableModels(): Promise<readonly Model<Api>[]> {
    return this.modelRuntime.getAvailable();
  }

  /** "provider/model" → Model。省略时优先取 pipa 专属设置，再只读回退用户 pi 设置，再不行取第一个可用的。 */
  async resolveModel(ref?: string): Promise<Model<Api>> {
    if (ref) {
      const [providerId, ...rest] = ref.split("/");
      const model = this.modelRuntime.getModel(providerId, rest.join("/"));
      if (!model) throw new Error(`找不到模型 ${ref}`);
      return model;
    }
    for (const dir of [this.agentDir, this.piDir]) {
      try {
        const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
        if (settings.defaultProvider && settings.defaultModel) {
          const model = this.modelRuntime.getModel(settings.defaultProvider, settings.defaultModel);
          if (model) return model;
        }
      } catch {
        // 没有设置文件或解析失败时继续回退。
      }
    }
    const first = (await this.modelRuntime.getAvailable())[0];
    if (!first) throw new Error("没有可用的模型：先在引导里填入 API Key，或用 `pi auth login <provider>` 登录");
    return first;
  }

  private async buildSession(
    spec: SessionSpec,
    opts: { skipBindExtensions?: boolean } = {},
  ): Promise<CreateAgentSessionRuntimeResult> {
    const { role, cwd } = spec;
    const toolNames = spec.tools.map((t) => t.name);
    const factories: InlineExtension[] = [];
    if (role.mcp.length) {
      factories.push({ name: "pipa-mcp-runtime", hidden: true, factory: createMcpExtension() as unknown as ExtensionFactory });
      factories.push({
        name: "pipa-mcp-servers",
        hidden: true,
        factory: (pi) => {
          for (const def of role.mcp) pi.registerMcpServer(def.name, toMcpConfig(def));
        },
      });
    }
    factories.push({
      name: "pipa-guard",
      hidden: true,
      factory: (pi) => {
        pi.on("tool_call", (event) => spec.guard(event as unknown as GuardEvent));
      },
    });
    if (spec.extensions?.length) factories.push(...spec.extensions);

    const settingsManager = spec.persistSettings
      ? SettingsManager.create(cwd, this.agentDir)
      : SettingsManager.inMemory();
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir: this.agentDir,
      settingsManager,
      // 资源全部显式给出：不带用户的全局扩展、skills、上下文文件、模板与主题。
      noExtensions: true,
      noSkills: true,
      noContextFiles: true,
      noPromptTemplates: true,
      noThemes: true,
      additionalSkillPaths: role.skills,
      additionalPromptTemplatePaths: spec.promptTemplatePaths,
      // Vault 模板也属于 pipa 命令；只改运行时名称，不重写人的文件或与原生命令混用。
      promptsOverride: (base) => ({
        ...base,
        prompts: base.prompts.map((prompt) => ({
          ...prompt,
          name: prompt.name.startsWith("pipa:") ? prompt.name : `pipa:${prompt.name}`,
        })),
      }),
      systemPrompt: role.prompt === "replace" ? [role.instructions, ...(spec.extraSystem ?? [])].join("\n\n") : undefined,
      appendSystemPrompt: role.prompt === "replace" ? undefined : [role.instructions, ...(spec.extraSystem ?? [])],
      extensionFactories: factories,
    });
    await loader.reload();

    const expected = [...role.tools, ...toolNames];
    const fsTools: ToolDefinition[] = [];
    const files = spec.files;
    if (files) {
      const root = scopedPath(files.vault, files.vault);
      const checked = (path: string) => scopedPath(containsPath(root, path) ? root : files.vault, path);
      const regular = (path: string) => {
        const st = lstatSync(path);
        if (!st.isFile() || st.nlink !== 1) throw new Error("目标不是独立的普通文件");
      };
      const writeFile = async (path: string, content: string) => {
        const safe = checked(path);
        const exists = existsSync(safe);
        if (exists) regular(safe);
        files.validateWrite(safe, content);
        atomicWrite(safe, content);
      };
      // SDK 的注册表接收异构 schema；抹去具体参数类型前，每个定义由原工具工厂完成类型校验。
      if (expected.includes("write")) fsTools.push(createWriteToolDefinition(cwd, { operations: { mkdir: async (dir) => { mkdirSync(checked(dir), { recursive: true }); }, writeFile } }) as unknown as ToolDefinition);
      if (expected.includes("edit")) fsTools.push(createEditToolDefinition(cwd, { operations: {
        access: async (path) => { regular(checked(path)); },
        readFile: async (path) => { const safe = checked(path); regular(safe); return readFileSync(safe); },
        writeFile,
      } }) as unknown as ToolDefinition);
      if (expected.includes("find")) fsTools.push(createFindToolDefinition(cwd, { operations: {
        exists: async (path) => {
          try {
            const safe = checked(path);
            return !hasHiddenSegment(relative(root, safe).split(sep).join("/")) && existsSync(safe);
          } catch {
            return false;
          }
        },
        glob: async (pattern, searchPath, opts) => walkVaultFiles(root, checked, searchPath, compileGlob(pattern), opts?.limit).files.map((f) => f.rel),
      } }) as unknown as ToolDefinition);
      if (expected.includes("grep")) fsTools.push(createVaultGrepTool(cwd, root, checked));
    }

    let model: Model<Api> | undefined;
    try {
      model = await this.resolveModel(role.model);
    } catch (error) {
      if (!spec.allowMissingModel) throw error;
    }

    const created = await createAgentSession({
      cwd,
      agentDir: this.agentDir,
      modelRuntime: this.modelRuntime,
      ...(model ? { model } : {}),
      thinkingLevel: role.thinking as never,
      resourceLoader: loader,
      tools: expected,
      customTools: [...spec.tools, ...fsTools],
      sessionManager: spec.sessionManager,
      settingsManager,
      sessionStartEvent: spec.sessionStartEvent,
    });
    const { session } = created;
    if (!opts.skipBindExtensions) {
      await session.bindExtensions({});
    }

    // 启动自检：实际生效的工具必须与编译结果完全一致，否则宁可不起。
    const active = session.getActiveToolNames();
    const mismatch = expected.filter((n) => !active.includes(n)).concat(active.filter((n) => !expected.includes(n)));
    const loadedSkills = loader.getSkills().skills.length;
    if (mismatch.length || loadedSkills !== role.skills.length) {
      session.dispose();
      throw new Error(`会话自检失败（角色 ${role.name}）：工具差异 ${JSON.stringify(mismatch)}，skill ${loadedSkills}/${role.skills.length}`);
    }
    session.subscribe(spec.onEvent);

    const services: AgentSessionServices = {
      cwd,
      agentDir: this.agentDir,
      modelRuntime: this.modelRuntime,
      settingsManager,
      resourceLoader: loader,
      diagnostics: [],
    };
    return {
      session,
      extensionsResult: created.extensionsResult,
      modelFallbackMessage: created.modelFallbackMessage,
      services,
      diagnostics: [],
    };
  }

  async open(spec: SessionSpec): Promise<AgentSession> {
    const result = await this.buildSession(spec, { skipBindExtensions: false });
    return result.session;
  }

  /**
   * 为原生 pi InteractiveMode 创建可替换会话的 AgentSessionRuntime。
   * 每次 /new、/resume、/fork 或 Kernel 轮换都会复用同一工厂重建带守卫与最新 runbook 的 Router 会话。
   */
  async openRuntime(
    cwd: string,
    sessionManager: SessionManager,
    createSpec: (opts: { sessionManager: SessionManager; sessionStartEvent?: SessionStartEvent }) => SessionSpec,
    onSessionReady?: (session: AgentSession, reason?: SessionStartEvent["reason"]) => void,
  ): Promise<AgentSessionRuntime> {
    const factory: CreateAgentSessionRuntimeFactory = async ({ sessionManager: nextSm, sessionStartEvent }) => {
      const spec = createSpec({ sessionManager: nextSm, sessionStartEvent });
      const result = await this.buildSession({ ...spec, sessionStartEvent }, { skipBindExtensions: true });
      onSessionReady?.(result.session, sessionStartEvent?.reason);
      return result;
    };
    return createAgentSessionRuntime(factory, {
      cwd,
      agentDir: this.agentDir,
      sessionManager,
    });
  }

  /** "provider/model"，给界面显示。 */
  async modelLabel(ref?: string): Promise<string> {
    const model = await this.resolveModel(ref);
    const provider = (model as unknown as { provider?: { id?: string } | string }).provider;
    const providerId = typeof provider === "string" ? provider : (provider?.id ?? "unknown");
    return `${providerId}/${model.id}`;
  }
}

/** 会话页 `/` 浮层的命令视图：来自 pi SDK 自动发现的文件模板与 skill，前端零硬编码。 */
export interface SlashCommandView {
  name: string;
  description?: string;
  argumentHint?: string;
  source: "prompt" | "skill";
}

/** 从一个已打开的会话纯读取可用命令；不发请求、不改状态。 */
export function sessionCommands(session: AgentSession): SlashCommandView[] {
  const commands: SlashCommandView[] = session.promptTemplates.map((t) => ({
    name: t.name,
    description: t.description || undefined,
    argumentHint: t.argumentHint,
    source: "prompt" as const,
  }));
  for (const skill of session.resourceLoader.getSkills().skills) {
    commands.push({ name: `skill:${skill.name}`, description: skill.description || undefined, source: "skill" });
  }
  return commands.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
