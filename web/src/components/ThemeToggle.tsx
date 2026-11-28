import { ThemeSwitch } from "@/components/arc/theme-switch/theme-switch"
import { setAppearanceMode, useResolvedTheme } from "@/lib/appearance.ts"

export function ThemeToggle() {
  const theme = useResolvedTheme()
  return <ThemeSwitch theme={theme} onThemeChange={setAppearanceMode} label="切换主题" iconOnly />
}
