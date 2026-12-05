import type { AnimatedValue, Tokens, ViewStyle } from "nsh";
import { colorScheme, createAnimatedValue, Easing, effect, platform, reduceMotion, token } from "nsh";
import finishes from "../finishes.json";

export const isDark = () => colorScheme() !== "light";

function themed<T extends object>(dark: T, light: T): T {
  const out = {} as T;
  for (const key of Object.keys(dark) as (keyof T)[]) {
    Object.defineProperty(out, key, { enumerable: true, get: () => (isDark() ? dark : light)[key] });
  }
  return out;
}

export interface Palette {
  background: string;
  surface: string;
  inset: string;
  raised: string;
  field: string;
  fieldBorder: string;
  border: string;
  line: string;
  text: string;
  muted: string;
  faint: string;
  accent: string;
  accentFill: string;
  onAccent: string;
  light: string;
  onLight: string;
  sidebar: string;
  sidebarSelected: string;
  sidebarBorder: string;
  track: string;
  knob: string;
  code: string;
  info: string;
  warn: string;
  danger: string;
  up: string;
  down: string;
}

function tokens<K extends string>(names: Record<K, keyof Tokens>): Record<K, string> {
  const out = {} as Record<K, string>;
  for (const key of Object.keys(names) as K[]) {
    Object.defineProperty(out, key, { enumerable: true, get: () => token(names[key]) });
  }
  return out;
}

export const colors: Palette = tokens<keyof Palette>({
  background: "background",
  surface: "card",
  inset: "inset",
  raised: "raised",
  field: "field",
  fieldBorder: "input",
  border: "border",
  line: "line",
  text: "foreground",
  muted: "muted-foreground",
  faint: "faint",
  accent: "brand",
  accentFill: "brand-fill",
  onAccent: "on-brand",
  light: "primary",
  onLight: "primary-foreground",
  sidebar: "sidebar",
  sidebarSelected: "sidebar-accent",
  sidebarBorder: "sidebar-border",
  track: "track",
  knob: "knob",
  code: "code",
  info: "info",
  warn: "warn",
  danger: "destructive",
  up: "up",
  down: "down",
});

export function alpha(color: string, a: number) {
  return `color-mix(in srgb, ${color} ${a * 100}%, transparent)`;
}

export const tints = tokens({
  accent: "brand-tint",
  info: "info-tint",
  warn: "warn-tint",
  danger: "destructive-tint",
  up: "up-tint",
  down: "down-tint",
});

export interface Finish {
  backgroundColor?: string;
  backgroundImage?: string;
  boxShadow: string;
  borderColor?: string;
  backdropFilter?: string;
}

export const finish = themed<
  Record<
    | "card"
    | "inset"
    | "field"
    | "raised"
    | "hover"
    | "pressed"
    | "light"
    | "accent"
    | "track"
    | "fill"
    | "knob"
    | "knobOn"
    | "pill"
    | "thumb"
    | "on"
    | "chip"
    | "glass"
    | "menu"
    | "groove",
    Finish
  >
>(finishes.dark, finishes.light);

export type Tone = "neutral" | "accent" | "info" | "warn" | "danger" | "up" | "down";

export const toneColor = (tone: Tone) => (tone === "neutral" ? colors.muted : colors[tone]);
export const toneTint = (tone: Tone) => (tone === "neutral" ? colors.raised : tints[tone]);

export const mono = "monospace";

export const radius = {
  get card() {
    return token("radius-card");
  },
  get inset() {
    return token("radius");
  },
  get control() {
    return token("radius-control");
  },
};

export const motion = {
  press: { stiffness: 520, damping: 34 },
  settle: { stiffness: 320, damping: 30 },
  control: { stiffness: 1218, damping: 70 },
  move: { stiffness: 504, damping: 38 },
  enter: { duration: 420, easing: Easing.out(Easing.cubic) },
} as const;

export function follow(target: () => number, spring: { stiffness: number; damping: number } = motion.control): AnimatedValue {
  const v = createAnimatedValue(target());
  let shown = target();
  effect(() => {
    const next = target();
    if (next === shown) return;
    shown = next;
    if (reduceMotion()) v.set(next);
    else v.spring(next, spring);
  });
  return v;
}

export const hovered = (): ViewStyle => ({ backgroundColor: alpha(colors.text, 0.05) });

export const ghostFill = () => "transparent";

export const focusRing = (offset = 0): ViewStyle => ({
  borderColor: token("ring"),
  outlineStyle: "solid",
  outlineWidth: 3,
  outlineColor: isDark() ? "rgba(160,170,190,0.14)" : "rgba(100,110,130,0.14)",
  outlineOffset: offset,
});

export const pointer = platform.desktop;

export const density = { title: 13, note: 12, body: 13, row: 36, pad: 14, gap: 12, surface: 10 } as const;

export const scrollbarTheme = {
  minThumbLength: 28,
  vertical: {
    style: { width: 6, backgroundColor: "transparent" },
    get thumbStyle() {
      return { backgroundColor: token("scrollbar-thumb"), borderRadius: 3 };
    },
  },
} satisfies NonNullable<import("nsh").ScrollProps["scrollbar"]>;
