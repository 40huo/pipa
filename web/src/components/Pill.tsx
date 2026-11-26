import { Badge, badgeVariants } from "@/components/ui/badge"
import type { VariantProps } from "class-variance-authority"
import { STATUS_LABEL } from "@server/web/contract.ts"

/** 九种任务状态 → 语义色。Nova 是单色系，靠变体与前景色区分。 */
const STATUS_STYLE: Record<string, { variant?: VariantProps<typeof badgeVariants>["variant"]; className?: string }> = {
  candidate: { variant: "outline", className: "text-muted-foreground" },
  ready: { variant: "secondary" },
  running: { variant: "default" },
  review: { variant: "secondary", className: "border-border" },
  waiting: { variant: "outline", className: "text-foreground" },
  done: { variant: "ghost", className: "text-muted-foreground" },
  blocked: { variant: "destructive" },
  failed: { variant: "destructive" },
  dropped: { variant: "ghost", className: "text-muted-foreground line-through" },
}

export function Pill({ status }: { status: string }) {
  const style = STATUS_STYLE[status] ?? {}
  return (
    <Badge variant={style.variant ?? "secondary"} className={style.className}>
      {STATUS_LABEL[status] ?? status}
    </Badge>
  )
}
