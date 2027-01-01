// 亮/暗主题切换按钮（仅切换 <html>.dark 与 color-scheme）
import { Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button.tsx";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip.tsx";

export type ThemeMode = "light" | "dark";

interface ThemeToggleProps {
  theme: ThemeMode;
  onChange: (next: ThemeMode) => void;
  size?: "icon-xs" | "icon-sm";
  side?: "top" | "right" | "bottom" | "left";
}

export function ThemeToggle({
  theme,
  onChange,
  size = "icon-xs",
  side = "top",
}: ThemeToggleProps) {
  const next: ThemeMode = theme === "dark" ? "light" : "dark";
  const label = theme === "dark" ? "切换为亮色主题" : "切换为暗色主题";

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size={size}
            aria-label={label}
            onClick={() => onChange(next)}
          />
        }
      >
        {theme === "dark" ? <Sun /> : <Moon />}
      </TooltipTrigger>
      <TooltipPopup side={side}>{label}</TooltipPopup>
    </Tooltip>
  );
}
