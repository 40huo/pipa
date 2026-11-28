import { createFileRoute } from "@tanstack/react-router"
import { useQueryClient } from "@tanstack/react-query"
import { RefreshCw } from "lucide-react"
import { Button } from "@/components/arc/button/button"
import { Card } from "@/components/arc/card/card"
import { EmptyState } from "@/components/arc/empty-state/empty-state"
import { SortableDataTable, type DataColumn } from "@/components/arc/sortable-data-table/sortable-data-table"
import { useAudit } from "@/lib/queries.ts"
import { ACTOR_LABEL, describeEvent } from "@/lib/audit-text.ts"

export const Route = createFileRoute("/audit")({ component: AuditPage })

const fmt = (ts: string) => ts.slice(5, 19).replace("T", " ")

interface AuditRow extends Record<string, unknown> {
  key: string
  t: string
  actor: string
  what: string
  target: string
  detail: string
}

function AuditPage() {
  const audit = useAudit(100)
  const qc = useQueryClient()
  const events = (audit.data?.events ?? []).slice().reverse()
  const rows: AuditRow[] = events.map((e, i) => {
    const d = describeEvent(e)
    return { key: `${e.t}-${i}`, t: fmt(e.t), actor: ACTOR_LABEL[e.actor] ?? e.actor, what: d.what, target: d.target, detail: d.detail }
  })
  const columns: DataColumn<AuditRow>[] = [
    { key: "t", label: "时间", sortable: true, width: 130 },
    { key: "actor", label: "谁", sortable: true, width: 90 },
    { key: "what", label: "做了什么", sortable: true },
    { key: "target", label: "对象" },
    { key: "detail", label: "细节", render: (_, row) => (
      <span className="block max-w-56 truncate text-[color:var(--text-muted)]" title={row.detail}>{row.detail}</span>
    ) },
  ]

  return (
    <div className="mx-auto grid max-w-3xl gap-4 p-5 sm:p-6">
      <Card
        title="审计记录"
        description="谁在何时改了哪个任务、跑了什么命令、问过什么。完整记录在 ~/.pipa/audit/。"
        action={
          <Button size="sm" variant="ghost" disabled={audit.isFetching}
            onClick={() => void qc.invalidateQueries({ queryKey: ["audit"] })}>
            <RefreshCw size={13} />刷新
          </Button>
        }
      >
        {rows.length === 0 ? (
          <EmptyState title="还没有记录" description="内核有动作后，这里会按时间列出。" />
        ) : (
          <SortableDataTable rows={rows} columns={columns} rowKey="key" caption="审计记录"
            defaultSort={{ key: "t", direction: "desc" }} itemName={{ one: "条记录", other: "条记录" }} />
        )}
      </Card>
    </div>
  )
}
