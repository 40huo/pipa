import { MoonIcon, SunIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useSyncExternalStore } from "react"

type Theme = "light" | "dark"

let current: Theme = "light"
const listeners = new Set<() => void>()

function readInitial(): Theme {
  if (typeof document === "undefined") return "light"
  if (document.documentElement.classList.contains("dark")) return "dark"
  if (typeof matchMedia !== "undefined" && matchMedia("(prefers-color-scheme: dark)").matches) return "dark"
  return "light"
}

/** 根 class 由首帧脚本先置好；这里读回真值并同步状态（预渲染时是 light）。 */
current = readInitial()

function setTheme(theme: Theme) {
  current = theme
  localStorage.setItem("pipa-theme", theme)
  document.documentElement.classList.toggle("dark", theme === "dark")
  for (const l of listeners) l()
}

function subscribe(l: () => void) {
  listeners.add(l)
  return () => listeners.delete(l)
}

export function ThemeToggle() {
  const theme = useSyncExternalStore(subscribe, () => current)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="ghost" size="icon" aria-label="切换主题">
            {theme === "dark" ? <MoonIcon /> : <SunIcon />}
          </Button>
        }
      />
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup
          value={theme}
          onValueChange={(v) => setTheme(v as Theme)}
        >
          <DropdownMenuRadioItem value="light">浅色</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="dark">深色</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
