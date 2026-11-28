import { useSyncExternalStore } from "react"

export const appearanceModes = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
] as const

export const accentOptions = [
  { value: "neutral", label: "中性" },
  { value: "blue", label: "蓝色" },
  { value: "violet", label: "紫色" },
  { value: "green", label: "绿色" },
  { value: "amber", label: "琥珀" },
  { value: "orange", label: "橙色" },
  { value: "coral", label: "珊瑚" },
  { value: "rose", label: "玫瑰" },
] as const

type AppearanceMode = (typeof appearanceModes)[number]["value"]
type Accent = (typeof accentOptions)[number]["value"]
const defaultMode: AppearanceMode = "system"
const defaultAccent: Accent = "blue"
const modeKey = "pipa-theme"
const accentKey = "pipa-accent"
const darkQuery = "(prefers-color-scheme: dark)"

// 首帧先恢复偏好；配置和值域与设置页共用，原有亮暗偏好可直接沿用。
export const appearanceScript = `(() => {
  let mode = ${JSON.stringify(defaultMode)}, accent = ${JSON.stringify(defaultAccent)};
  try {
    const savedMode = localStorage.getItem(${JSON.stringify(modeKey)});
    const savedAccent = localStorage.getItem(${JSON.stringify(accentKey)});
    if (${JSON.stringify(appearanceModes.map(({ value }) => value))}.includes(savedMode)) mode = savedMode;
    if (${JSON.stringify(accentOptions.map(({ value }) => value))}.includes(savedAccent)) accent = savedAccent;
  } catch {}
  const root = document.documentElement;
  const dark = mode === "dark" || (mode === "system" && matchMedia(${JSON.stringify(darkQuery)}).matches);
  root.dataset.themeMode = mode;
  root.dataset.theme = dark ? "dark" : "light";
  root.dataset.accent = accent;
  root.classList.toggle("dark", dark);
})();`

const listeners = new Set<() => void>()
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

const readMode = () => document.documentElement.dataset.themeMode as AppearanceMode | undefined ?? defaultMode
const readAccent = () => document.documentElement.dataset.accent as Accent | undefined ?? defaultAccent
const readTheme = () => document.documentElement.dataset.theme === "dark" ? "dark" as const : "light" as const
const publish = () => { for (const listener of listeners) listener() }

function applyTheme(dark: boolean) {
  const root = document.documentElement
  root.dataset.theme = dark ? "dark" : "light"
  root.classList.toggle("dark", dark)
  publish()
}

function remember(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // 浏览器禁用本地存储时，本页仍可立即应用偏好。
  }
}

export function setAppearanceMode(value: string) {
  if (!appearanceModes.some((option) => option.value === value)) return
  document.documentElement.dataset.themeMode = value
  remember(modeKey, value)
  applyTheme(value === "dark" || (value === "system" && matchMedia(darkQuery).matches))
}

export function setAccent(value: string) {
  if (!accentOptions.some((option) => option.value === value)) return
  document.documentElement.dataset.accent = value
  remember(accentKey, value)
  publish()
}

export function watchSystemTheme() {
  const media = matchMedia(darkQuery)
  const update = () => { if (readMode() === "system") applyTheme(media.matches) }
  update()
  media.addEventListener("change", update)
  return () => media.removeEventListener("change", update)
}

export const useAppearanceMode = () => useSyncExternalStore(subscribe, readMode, () => defaultMode)
export const useAccent = () => useSyncExternalStore(subscribe, readAccent, () => defaultAccent)
export const useResolvedTheme = () => useSyncExternalStore(subscribe, readTheme, () => "light" as const)
