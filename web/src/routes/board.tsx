import { createFileRoute } from "@tanstack/react-router"
import { STATUSES, STATUS_LABEL } from "@server/web/contract.ts"
import { useSnapshot } from "@/lib/queries.ts"
import { TaskCard } from "@/components/TaskCard.tsx"
import { Badge } from "@/components/ui/badge"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"

export const Route = createFileRoute("/board")({ component: BoardPage })

function BoardPage() {
  const { data: snap } = useSnapshot()
  if (!snap) return null

  const columns = STATUSES.map((status) => ({
    status,
    items: snap.tasks.filter((t) => t.status === status),
  })).filter((col) => col.items.length > 0)

  if (snap.tasks.length === 0) {
    return (
      <div className="p-8">
        <Empty className="mx-auto max-w-sm">
          <EmptyHeader>
            <EmptyTitle>看板还是空的</EmptyTitle>
            <EmptyDescription>任务由采集与你的输入而来，都会出现在这里。</EmptyDescription>
          </EmptyHeader>
          <EmptyContent />
        </Empty>
      </div>
    )
  }

  return (
    <div className="flex h-full gap-3 overflow-x-auto p-6">
      {columns.map((col) => (
        <section key={col.status} className="flex w-64 shrink-0 flex-col gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{STATUS_LABEL[col.status]}</h2>
            <Badge variant="outline" className="text-[10px]">
              {col.items.length}
            </Badge>
          </div>
          <div className="flex flex-col gap-2">
            {col.items.map((t) => (
              <TaskCard key={t.id} t={t} />
            ))}
          </div>
        </section>
      ))}
    </div>
  )
}
