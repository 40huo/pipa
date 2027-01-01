// 轻量复制按钮（复用 Coss @/hooks/use-copy-to-clipboard + Button + Tooltip）
import { Check, Copy } from "lucide-react";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard.ts";
import { Button } from "@/components/ui/button.tsx";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip.tsx";

interface CopyButtonProps {
  value: string;
  label?: string;
  size?: "xs" | "icon-xs" | "sm" | "icon-sm";
  className?: string;
}

export function CopyButton({
  value,
  label = "复制",
  size = "icon-xs",
  className,
}: CopyButtonProps) {
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const isIconOnly = size === "icon-xs" || size === "icon-sm";

  const button = (
    <Button
      variant="ghost"
      size={size}
      className={className}
      aria-label={isCopied ? "已复制" : label}
      onClick={(e) => {
        e.stopPropagation();
        copyToClipboard(value);
      }}
    >
      {isCopied ? <Check className="text-success-foreground" /> : <Copy />}
      {!isIconOnly ? <span>{isCopied ? "已复制" : label}</span> : null}
    </Button>
  );

  if (!isIconOnly) return button;

  return (
    <Tooltip>
      <TooltipTrigger render={button} />
      <TooltipPopup>{isCopied ? "已复制" : label}</TooltipPopup>
    </Tooltip>
  );
}
