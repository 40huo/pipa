// 轻量 Coss 风格代码块（仅走 --code / --border 语义 Token，支持折叠与复制）
import { ChevronDown, ChevronUp } from "lucide-react";
import { useMemo, useState } from "react";
import { cn } from "@/lib/utils.ts";
import { Button } from "@/components/ui/button.tsx";
import { CopyButton } from "./CopyButton.tsx";

interface CodeBlockProps {
  code: string;
  language?: string;
  maxLines?: number;
  maxHeightClassName?: string;
  className?: string;
}

export function CodeBlock({
  code,
  language = "text",
  maxLines = 24,
  maxHeightClassName,
  className,
}: CodeBlockProps) {
  const [expanded, setExpanded] = useState(false);

  const { lines, isLong, displayCode } = useMemo(() => {
    const split = code.split("\n");
    const exceeds = maxLines > 0 && split.length > maxLines;
    return {
      lines: split,
      isLong: exceeds,
      displayCode: exceeds && !expanded ? split.slice(0, maxLines).join("\n") : code,
    };
  }, [code, maxLines, expanded]);

  return (
    <div
      className={cn(
        "min-w-0 overflow-hidden rounded-lg border border-border bg-code text-code-foreground",
        className,
      )}
    >
      <div className="flex h-7 items-center justify-between gap-2 border-b border-border bg-muted/40 px-2.5">
        <span className="truncate font-mono text-[11px] text-muted-foreground">
          {language}
          {isLong ? (
            <span className="ms-1.5 tabular-nums opacity-80">{lines.length} 行</span>
          ) : null}
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          {isLong ? (
            <Button
              variant="ghost"
              size="xs"
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? <ChevronUp /> : <ChevronDown />}
              <span>{expanded ? "收起" : "展开全部"}</span>
            </Button>
          ) : null}
          <CopyButton value={code} label="复制代码" />
        </div>
      </div>
      <div className={cn("pipa-scroll-thin overflow-x-auto px-3 py-2", maxHeightClassName)}>
        <pre className="m-0 font-mono text-xs leading-relaxed text-code-foreground">
          <code>{displayCode}</code>
        </pre>
      </div>
    </div>
  );
}
