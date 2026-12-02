import {
  truncateToWidth,
  visibleWidth,
  type EditorTheme,
  type MarkdownTheme,
  type SelectListTheme,
} from "../host.ts";

export type TuiPaletteMode = "dark" | "light";

export interface TuiTheme {
  mode: TuiPaletteMode;
  brand: (s: string) => string;
  accent: (s: string) => string;
  text: (s: string) => string;
  muted: (s: string) => string;
  dim: (s: string) => string;
  success: (s: string) => string;
  warn: (s: string) => string;
  danger: (s: string) => string;
  think: (s: string) => string;
  headerBg: (s: string) => string;
  userBg: (s: string) => string;
  askBg: (s: string) => string;
  border: (s: string) => string;
  selectedBg: (s: string) => string;
}

const wrap = (open: string, close: string) => (s: string) => (s ? `${open}${s}${close}` : "");

export function createTuiTheme(mode: TuiPaletteMode = "dark"): TuiTheme {
  if (mode === "light") {
    return {
      mode,
      brand: wrap("\x1b[1;34m", "\x1b[22;39m"),
      accent: wrap("\x1b[34m", "\x1b[39m"),
      text: (s) => s,
      muted: wrap("\x1b[90m", "\x1b[39m"),
      dim: wrap("\x1b[2;90m", "\x1b[22;39m"),
      success: wrap("\x1b[32m", "\x1b[39m"),
      warn: wrap("\x1b[33m", "\x1b[39m"),
      danger: wrap("\x1b[31m", "\x1b[39m"),
      think: wrap("\x1b[2;35m", "\x1b[22;39m"),
      headerBg: wrap("\x1b[48;5;254m\x1b[30m", "\x1b[0m"),
      userBg: wrap("\x1b[48;5;255m", "\x1b[49m"),
      askBg: wrap("\x1b[48;5;254m", "\x1b[49m"),
      border: wrap("\x1b[90m", "\x1b[39m"),
      selectedBg: wrap("\x1b[44m\x1b[97m", "\x1b[0m"),
    };
  }
  return {
    mode,
    brand: wrap("\x1b[1;38;5;75m", "\x1b[22;39m"),
    accent: wrap("\x1b[38;5;111m", "\x1b[39m"),
    text: (s) => s,
    muted: wrap("\x1b[38;5;245m", "\x1b[39m"),
    dim: wrap("\x1b[2;38;5;242m", "\x1b[22;39m"),
    success: wrap("\x1b[38;5;114m", "\x1b[39m"),
    warn: wrap("\x1b[38;5;221m", "\x1b[39m"),
    danger: wrap("\x1b[38;5;203m", "\x1b[39m"),
    think: wrap("\x1b[2;38;5;141m", "\x1b[22;39m"),
    headerBg: wrap("\x1b[48;5;235m\x1b[38;5;252m", "\x1b[0m"),
    userBg: wrap("\x1b[48;5;236m", "\x1b[49m"),
    askBg: wrap("\x1b[48;5;235m", "\x1b[49m"),
    border: wrap("\x1b[38;5;240m", "\x1b[39m"),
    selectedBg: wrap("\x1b[48;5;24m\x1b[97m", "\x1b[0m"),
  };
}

export function createSelectListTheme(theme: TuiTheme): SelectListTheme {
  return {
    selectedPrefix: (text) => theme.accent(text),
    selectedText: (text) => theme.selectedBg(text),
    description: (text) => theme.muted(text),
    scrollInfo: (text) => theme.dim(text),
    noMatch: (text) => theme.muted(text),
  };
}

export function createEditorTheme(theme: TuiTheme): EditorTheme {
  return {
    borderColor: (str) => theme.border(str),
    selectList: createSelectListTheme(theme),
  };
}

export function createMarkdownTheme(theme: TuiTheme): MarkdownTheme {
  return {
    heading: (text) => theme.brand(text),
    link: (text) => theme.accent(text),
    linkUrl: (text) => theme.dim(text),
    code: (text) => theme.warn(text),
    codeBlock: (text) => theme.text(text),
    codeBlockBorder: (text) => theme.border(text),
    quote: (text) => theme.muted(text),
    quoteBorder: (text) => theme.border(text),
    hr: (text) => theme.border(text),
    listBullet: (text) => theme.accent(text),
    bold: wrap("\x1b[1m", "\x1b[22m"),
    italic: wrap("\x1b[3m", "\x1b[23m"),
    strikethrough: wrap("\x1b[9m", "\x1b[29m"),
    underline: wrap("\x1b[4m", "\x1b[24m"),
    codeBlockIndent: "  ",
  };
}

/** 填充右端空格使整行铺满给定宽度（先按可见宽度裁剪，绝不超宽）。 */
export function fitLine(line: string, width: number, bgFn?: (text: string) => string): string {
  const safeWidth = Math.max(1, width);
  const clipped = truncateToWidth(line, safeWidth, "…");
  const pad = Math.max(0, safeWidth - visibleWidth(clipped));
  const full = `${clipped}${" ".repeat(pad)}`;
  return bgFn ? bgFn(full) : full;
}
