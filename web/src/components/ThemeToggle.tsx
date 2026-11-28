import { useSyncExternalStore } from "react"
import { ThemeSwitch, type Theme } from "@/components/arc/theme-switch/theme-switch"

const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
const readTheme = (): Theme => document.documentElement.dataset.theme === "dark" ? "dark" : "light"

function setTheme(theme: Theme) {
  localStorage.setItem("pipa-theme", theme)
  document.documentElement.dataset.theme = theme
  document.documentElement.classList.toggle("dark", theme === "dark")
  for (const listener of listeners) listener()
}

export function ThemeToggle() {
  const theme = useSyncExternalStore(subscribe, readTheme, () => "light" as const)
  return <ThemeSwitch theme={theme} onThemeChange={setTheme} label="切换主题" iconOnly />
}
