import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  copyToClipboard,
  createAgentSession,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createMcpExtension,
  createWriteToolDefinition,
  DEFAULT_MAX_BYTES,
  DefaultResourceLoader,
  highlightCode,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  Theme,
  truncateHead,
  truncateLine,
  type AgentSession,
  type AgentSessionEvent,
  type AgentSessionServices,
  type CreateAgentSessionRuntimeResult,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  type ExtensionUIContext,
  type GrepToolInput,
  type InlineExtension,
  type McpServerConfig,
  type SessionStartEvent,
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
import type { ContextUsageView, SlashCommandView } from "./contract.ts";
export type { ContextUsageView, SlashCommandView } from "./contract.ts";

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
  backgroundAnsi,
  Box,
  CancellableLoader,
  colorToRgb,
  CombinedAutocompleteProvider,
  Container,
  copyToClipboard,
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
  SessionManager,
  SettingsList,
  Spacer,
  stripTerminalSequences,
  styleText,
  Text,
  Theme,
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

/** 构造纯内存 pi Theme（不依赖外部主题 JSON 文件，单文件编译产物同样可用）。 */
export function createTuiTheme(appearance: "dark" | "light" = "dark"): Theme {
  const mode = getTerminalColorMode();
  if (appearance === "light") {
    return new Theme(
      {
        accent: "#5b4fe0",
        border: "#5c6bc0",
        borderAccent: "#5b4fe0",
        borderMuted: "#9aa0b2",
        success: "#1b7f4b",
        error: "#c62828",
        warning: "#a86400",
        muted: "#5e6472",
        dim: "#7c8394",
        text: "#1c1f26",
        thinkingText: "#636a7a",
        scrollbarTrack: "#d8dce6",
        scrollbarThumb: "#8b92a6",
        searchMatchText: "#1c1f26",
        userMessageText: "#1c1f26",
        customMessageText: "#4c5261",
        customMessageLabel: "#5b4fe0",
        toolTitle: "#1c1f26",
        toolOutput: "#5e6472",
        mdHeading: "#8a5200",
        mdLink: "#2563eb",
        mdLinkUrl: "#5e6472",
        mdCode: "#5b4fe0",
        mdCodeBlock: "#1b7f4b",
        mdCodeBlockBorder: "#9aa0b2",
        mdQuote: "#5e6472",
        mdQuoteBorder: "#9aa0b2",
        mdHr: "#9aa0b2",
        mdListBullet: "#5b4fe0",
        toolDiffAdded: "#1b7f4b",
        toolDiffRemoved: "#c62828",
        toolDiffContext: "#5e6472",
        syntaxComment: "#7c8394",
        syntaxKeyword: "#5b4fe0",
        syntaxFunction: "#2563eb",
        syntaxVariable: "#1c1f26",
        syntaxString: "#1b7f4b",
        syntaxNumber: "#a86400",
        syntaxType: "#0f766e",
        syntaxOperator: "#5e6472",
        syntaxPunctuation: "#5e6472",
        thinkingOff: "#9aa0b2",
        thinkingMinimal: "#7c8394",
        thinkingLow: "#2563eb",
        thinkingMedium: "#5b4fe0",
        thinkingHigh: "#a86400",
        thinkingXhigh: "#c62828",
        thinkingMax: "#c62828",
        bashMode: "#1b7f4b",
      },
      {
        selectedBg: "#e3e8ff",
        searchMatchBg: "#fff0b3",
        userMessageBg: "#eef2ff",
        customMessageBg: "#f3eefe",
        toolPendingBg: "#f2f4f8",
        toolSuccessBg: "#e8f6ee",
        toolErrorBg: "#fdecec",
      },
      mode,
      { name: "pipa-light", appearance: "light", dim: ["dim"] },
    );
  }
  return new Theme(
    {
      accent: "#a98cf5",
      border: "#6f86d6",
      borderAccent: "#a98cf5",
      borderMuted: "#6c7388",
      success: "#5fd39c",
      error: "#f07178",
      warning: "#e5c07b",
      muted: "#9ca3b5",
      dim: "#777e91",
      text: "#e3e5eb",
      thinkingText: "#97a0b6",
      scrollbarTrack: "#434857",
      scrollbarThumb: "#8f96ab",
      searchMatchText: "#e3e5eb",
      userMessageText: "#e3e5eb",
      customMessageText: "#9ca3b5",
      customMessageLabel: "#a98cf5",
      toolTitle: "#e3e5eb",
      toolOutput: "#9ca3b5",
      mdHeading: "#e5c07b",
      mdLink: "#7aa2f7",
      mdLinkUrl: "#9ca3b5",
      mdCode: "#a98cf5",
      mdCodeBlock: "#5fd39c",
      mdCodeBlockBorder: "#6c7388",
      mdQuote: "#9ca3b5",
      mdQuoteBorder: "#6c7388",
      mdHr: "#6c7388",
      mdListBullet: "#a98cf5",
      toolDiffAdded: "#5fd39c",
      toolDiffRemoved: "#f07178",
      toolDiffContext: "#9ca3b5",
      syntaxComment: "#777e91",
      syntaxKeyword: "#a98cf5",
      syntaxFunction: "#7aa2f7",
      syntaxVariable: "#e3e5eb",
      syntaxString: "#5fd39c",
      syntaxNumber: "#e5c07b",
      syntaxType: "#56b6c2",
      syntaxOperator: "#9ca3b5",
      syntaxPunctuation: "#9ca3b5",
      thinkingOff: "#6c7388",
      thinkingMinimal: "#777e91",
      thinkingLow: "#7aa2f7",
      thinkingMedium: "#a98cf5",
      thinkingHigh: "#e5c07b",
      thinkingXhigh: "#f07178",
      thinkingMax: "#f07178",
      bashMode: "#5fd39c",
    },
    {
      selectedBg: "#2b3252",
      searchMatchBg: "#524921",
      userMessageBg: "#252c47",
      customMessageBg: "#33264d",
      toolPendingBg: "#282c37",
      toolSuccessBg: "#1f3d33",
      toolErrorBg: "#452328",
    },
    mode,
    { name: "pipa-dark", appearance: "dark", dim: ["dim"] },
  );
}

export function buildSelectListTheme(theme: Theme): SelectListTheme {
  return {
    selectedPrefix: (s) => theme.fg("accent", s),
    selectedText: (s) => theme.bold(theme.fg("accent", s)),
    description: (s) => theme.fg("muted", s),
    scrollInfo: (s) => theme.fg("dim", s),
    noMatch: (s) => theme.fg("dim", s),
  };
}

export function buildEditorTheme(theme: Theme): EditorTheme {
  return {
    borderColor: (s) => theme.fg("borderMuted", s),
    selectList: buildSelectListTheme(theme),
  };
}

export function buildMarkdownTheme(theme: Theme): MarkdownTheme {
  return {
    heading: (s) => theme.bold(theme.fg("mdHeading", s)),
    link: (s) => theme.fg("mdLink", s),
    linkUrl: (s) => theme.fg("mdLinkUrl", s),
    code: (s) => theme.fg("mdCode", s),
    codeBlock: (s) => theme.fg("mdCodeBlock", s),
    codeBlockBorder: (s) => theme.fg("mdCodeBlockBorder", s),
    quote: (s) => theme.fg("mdQuote", s),
    quoteBorder: (s) => theme.fg("mdQuoteBorder", s),
    hr: (s) => theme.fg("mdHr", s),
    listBullet: (s) => theme.fg("mdListBullet", s),
    bold: (s) => theme.bold(s),
    italic: (s) => theme.italic(s),
    strikethrough: (s) => theme.strikethrough(s),
    underline: (s) => theme.underline(s),
    highlightCode: (code, lang) => highlightCode(code, lang),
  };
}

/** 返回当前锁定的 pi SDK 版本号，供系统信息展示。 */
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

  /** "provider/model"，给界面显示。 */
  async modelLabel(ref?: string): Promise<string> {
    const model = await this.resolveModel(ref);
    const provider = (model as unknown as { provider?: { id?: string } | string }).provider;
    const providerId = typeof provider === "string" ? provider : (provider?.id ?? "unknown");
    return `${providerId}/${model.id}`;
  }
}

/** 会话页 `/` 浮层的命令视图：来自 pi SDK 自动发现的文件模板与 skill，前端零硬编码。 */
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
