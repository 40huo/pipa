import type { ThreadContextUsage } from "@pipa/protocol";
import { useState } from "react";
import { Layers, Minimize2 } from "lucide-react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Popover, PopoverPopup, PopoverTrigger } from "@/components/ui/popover.tsx";
import { cn } from "@/lib/utils.ts";
import {
  COMPACTION_TRIGGER_LABEL,
  formatCompactTokens,
  formatContextUsagePercent,
  formatContextWindow,
} from "../../lib/format.ts";

export interface ContextUsageIndicatorProps {
  usage: ThreadContextUsage | null | undefined;
  isRunning?: boolean;
  compacting?: boolean;
  onCompact: (focus?: string) => void;
}

export function ContextUsageIndicator({
  usage,
  isRunning = false,
  compacting = false,
  onCompact,
}: ContextUsageIndicatorProps) {
  const [open, setOpen] = useState(false);
  const [focus, setFocus] = useState("");

  if (!usage || usage.contextWindow <= 0) return null;

  const pctLabel = formatContextUsagePercent(usage.ratio);
  const barWidth = Math.min(100, Math.max(0, Math.round(usage.ratio * 100)));
  const softPct = Math.round(usage.softThresholdRatio * 100);
  const hardPct = Math.round(usage.hardThresholdRatio * 100);
  const isWarn = usage.level === "soft_warn";
  const isHard = usage.level === "hard_limit";

  const triggerLabel = isHard
    ? `${pctLabel} · 即将压缩`
    : isWarn
      ? `${pctLabel} · 建议压缩`
      : pctLabel;

  const handleRunCompact = () => {
    onCompact(focus.trim() || undefined);
    setFocus("");
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="xs"
            aria-label={`上下文占用 ${pctLabel}`}
            title={`上下文占用 ${formatCompactTokens(usage.contextTokens)} / ${formatContextWindow(usage.contextWindow)}（${pctLabel}）`}
            className={cn(
              "h-6 gap-1.5 rounded-full border px-2 font-mono text-[11px] tabular-nums transition-colors",
              isHard
                ? "border-destructive/40 bg-destructive/10 text-destructive-foreground hover:bg-destructive/15"
                : isWarn
                  ? "border-amber-500/40 bg-amber-500/10 text-amber-700 hover:bg-amber-500/15 dark:text-amber-300"
                  : "border-border/70 bg-muted/40 text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          />
        }
      >
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            isHard
              ? "bg-destructive"
              : isWarn
                ? "bg-amber-500"
                : "bg-emerald-500/70",
          )}
        />
        <span>{triggerLabel}</span>
      </PopoverTrigger>

      <PopoverPopup align="end" className="w-80 p-3">
        <div className="flex flex-col gap-3">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <Layers className="size-3.5 text-muted-foreground" />
                <span>上下文窗口占用</span>
              </div>
              <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground" title={usage.modelRef}>
                {usage.modelRef}
              </div>
            </div>
            <Badge
              size="sm"
              variant={isHard ? "error" : isWarn ? "warning" : "secondary"}
            >
              {usage.source === "measured" ? "实测" : "估算"}
            </Badge>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-baseline justify-between font-mono text-xs tabular-nums">
              <span className="font-medium text-foreground">
                {formatCompactTokens(usage.contextTokens)}{" "}
                <span className="text-muted-foreground">/ {formatContextWindow(usage.contextWindow)}</span>
              </span>
              <span
                className={cn(
                  "font-semibold",
                  isHard
                    ? "text-destructive-foreground"
                    : isWarn
                      ? "text-amber-600 dark:text-amber-300"
                      : "text-muted-foreground",
                )}
              >
                {pctLabel}
              </span>
            </div>

            <div className="relative h-2 w-full overflow-hidden rounded-full bg-muted">
              <div
                className={cn(
                  "h-full rounded-full transition-all",
                  isHard
                    ? "bg-destructive"
                    : isWarn
                      ? "bg-amber-500"
                      : "bg-primary/70",
                )}
                style={{ width: `${barWidth}%` }}
              />
              <div
                aria-hidden="true"
                title={`软阈值 ${softPct}%`}
                className="absolute top-0 bottom-0 w-px bg-amber-500/60"
                style={{ left: `${softPct}%` }}
              />
              <div
                aria-hidden="true"
                title={`硬阈值 ${hardPct}%`}
                className="absolute top-0 bottom-0 w-px bg-destructive/70"
                style={{ left: `${hardPct}%` }}
              />
            </div>

            <div className="flex items-center justify-between text-[11px] text-muted-foreground">
              <span>软阈值 {softPct}% · 硬阈值 {hardPct}% 自动压缩</span>
              <span className="font-mono tabular-nums">{usage.activeMessageCount} 条入模</span>
            </div>
          </div>

          {usage.lastCompaction ? (
            <div className="rounded-lg border border-border/70 bg-muted/40 px-2.5 py-2 text-[11px] text-muted-foreground">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-foreground">
                  已阶段交接 {usage.compactionCount} 次
                </span>
                <span className="font-mono tabular-nums">
                  {formatCompactTokens(usage.lastCompaction.preTokens)} →{" "}
                  {formatCompactTokens(usage.lastCompaction.postTokens)}
                </span>
              </div>
              <div className="mt-0.5 truncate">
                最近：{COMPACTION_TRIGGER_LABEL[usage.lastCompaction.trigger]}
                {usage.lastCompaction.focus ? ` · 焦点：${usage.lastCompaction.focus}` : ""}
              </div>
            </div>
          ) : null}

          <div className="flex flex-col gap-2 border-t border-border/70 pt-2.5">
            <Input
              value={focus}
              onChange={(e) => setFocus(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && !isRunning && !compacting) {
                  e.preventDefault();
                  handleRunCompact();
                }
              }}
              placeholder="可选：关注焦点（等价 /compact <焦点>）"
              aria-label="压缩关注焦点"
              className="h-7 text-xs"
            />
            <Button
              size="xs"
              variant={isWarn || isHard ? "default" : "outline"}
              disabled={isRunning || compacting}
              loading={compacting}
              onClick={handleRunCompact}
              className="w-full"
            >
              <Minimize2 className="size-3.5" />
              <span>一键阶段交接（/compact）</span>
            </Button>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              将早期回合压为结构化 Handoff 摘要；原始对话与轨迹完整保留，绝不删除。
            </p>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
