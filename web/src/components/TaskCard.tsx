import { Link } from "@tanstack/react-router"
import type { TaskView as TaskT } from "@server/web/contract.ts"
import { Card, CardContent } from "@/components/ui/card"
import { Pill } from "./Pill.tsx"

export function TaskCard({ t }: { t: TaskT }) {
  return (
    <Link to="/tasks/$id" params={{ id: t.id }} className="group block">
      <Card className="gap-2 py-3 transition-colors group-hover:border-ring/50 group-hover:bg-muted/40">
        <CardContent className="flex flex-col gap-1.5 px-3">
          <div className="line-clamp-2 text-sm font-medium">{t.title}</div>
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span className="font-mono text-[11px]">{t.id}</span>
            <Pill status={t.status} />
            {t.role && <span>{t.role}</span>}
            {t.blockedBy && t.blockedBy.length > 0 && <span>等 {t.blockedBy.join("、")}</span>}
            {t.source && <span>{t.source}</span>}
            {t.url && (
              <a
                href={t.url}
                target="_blank"
                rel="noreferrer"
                className="text-primary underline-offset-2 hover:underline"
                onClick={(e) => e.stopPropagation()}
              >
                来源
              </a>
            )}
          </div>
        </CardContent>
      </Card>
    </Link>
  )
}
