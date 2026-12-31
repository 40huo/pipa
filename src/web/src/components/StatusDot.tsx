// 极薄语义状态点封装（替代 UIArc StatusDot，仅走 Coss 语义 Token）
import { cn } from "@/lib/utils";

export type StatusDotState = "online" | "degraded" | "offline" | "running" | "idle";

export interface StatusDotProps {
  status: StatusDotState;
  label?: string;
  showLabel?: boolean;
  pulse?: boolean;
  className?: string;
}

const DOT_CLASS: Record<StatusDotState, string> = {
  online: "bg-success",
  degraded: "bg-warning",
  offline: "bg-destructive",
  running: "bg-info",
  idle: "bg-muted-foreground",
};

export function StatusDot({
  status,
  label,
  showLabel = true,
  pulse = false,
  className,
}: StatusDotProps) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5", className)}>
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          DOT_CLASS[status],
          pulse && "animate-pulse",
        )}
        aria-hidden="true"
      />
      {showLabel && label ? (
        <span className="truncate text-xs text-muted-foreground">{label}</span>
      ) : null}
    </span>
  );
}
