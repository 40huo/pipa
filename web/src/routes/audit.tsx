import { useMemo, useRef, useState } from "react"
import { createFileRoute } from "@tanstack/react-router"
import { ChevronRight, RefreshCw } from "lucide-react"
import type { AuditEvent } from "@server/web/contract.ts"
import { Alert } from "@/components/arc/alert/alert"
import { Badge, type BadgeColor } from "@/components/arc/badge/badge"
import { Button } from "@/components/arc/button/button"
import { Dialog, DialogContent } from "@/components/arc/dialog/dialog"
import { SearchField } from "@/components/arc/search-field/search-field"
import { Select } from "@/components/arc/select/select"
import { SortableDataTable, type DataColumn } from "@/components/arc/sortable-data-table/sortable-data-table"
import { useAudit } from "@/lib/queries.ts"
import { ACTOR_LABEL, describeEvent } from "@/lib/audit-text.ts"
import { PageContainer, PageHeader, PageSkeleton } from "@/components/Page.tsx"
import styles from "./audit.module.css"

export const Route = createFileRoute("/audit")({ component: AuditPage })

const limit = 100
const actorColors: Partial<Record<string, BadgeColor>> = { router: "violet", worker: "sky", kernel: "teal" }
const displayTime = (stamp: string) => stamp.replace("T", " ")

interface AuditRow extends Record<string, unknown> {
  key: string
  t: string
  actor: string
  actorId: string
  what: string
  target: string
  detail: string
}

function auditRows(events: AuditEvent[]): AuditRow[] {
  const occurrences = new Map<string, number>()
  return events.map((event) => {
    const { t, actor, action } = event
    const formatted = describeEvent(event)
    const group = JSON.stringify([t, actor, action, formatted.target])
    const index = occurrences.get(group) ?? 0
    occurrences.set(group, index + 1)
    return { ...formatted, key: group + ":" + index, t, actor: ACTOR_LABEL[actor] ?? actor, actorId: actor }
  }).reverse()
}

function AuditPage() {
  const audit = useAudit(limit)
  const [query, setQuery] = useState("")
  const [actor, setActor] = useState("all")
  const [selected, setSelected] = useState<AuditRow | null>(null)
  const detailTrigger = useRef<HTMLButtonElement>(null)
  const searchField = useRef<HTMLInputElement>(null)
  const rows = useMemo(() => auditRows(audit.data?.events ?? []), [audit.data])
  const actors = useMemo(() => [
    { value: "all", label: "全部执行者" },
    ...Array.from(new Map(rows.map((row) => [row.actorId, row.actor])).entries(), ([value, label]) => ({ value, label })),
  ], [rows])
  const activeActor = actors.some((option) => option.value === actor) ? actor : "all"
  const keyword = query.trim().toLocaleLowerCase()
  const filtered = useMemo(() => rows.filter((row) =>
    (activeActor === "all" || activeActor === row.actorId) && (!keyword || [row.actor, row.what, row.target, row.detail].some((value) =>
      value.toLocaleLowerCase().includes(keyword),
    )),
  ), [rows, activeActor, keyword])

  if (audit.isPending) return <PageSkeleton label="正在加载审计记录" panels={1} />

  const columns: DataColumn<AuditRow>[] = [
    {
      key: "t",
      label: "时间",
      width: 196,
      render: (_, row) => <time className={styles.time} dateTime={row.t}>{displayTime(row.t)}</time>,
    },
    {
      key: "actor",
      label: "执行者",
      width: 94,
      render: (_, row) => <Badge size="sm" color={actorColors[row.actorId]}>{row.actor}</Badge>,
    },
    { key: "what", label: "操作", width: 126 },
    {
      key: "target",
      label: "对象",
      width: 140,
      render: (_, row) => row.target
        ? <span className="font-mono-code text-[length:var(--text-xs)]">{row.target}</span>
        : <span className={styles.emptyVal}>无</span>,
    },
    {
      key: "detail",
      label: "详情",
      sortable: false,
      render: (_, row) => row.detail ? (
        <button
          type="button"
          className={styles.detailButton}
          aria-label={"查看详情：" + row.what}
          onClick={(event) => { detailTrigger.current = event.currentTarget; setSelected(row) }}
        >
          <span>{row.detail}</span><ChevronRight size={14} aria-hidden="true" />
        </button>
      ) : <span className={styles.emptyVal}>无</span>,
    },
  ]

  return (
    <PageContainer>
      <PageHeader
        title="审计记录"
        description={`最近最多 ${limit} 条记录，完整日志存于 Vault 的 .pipa/audit/。`}
        actions={
          <Button size="sm" variant="secondary" loading={audit.isFetching} disabled={audit.isFetching} onClick={() => void audit.refetch()}>
            <RefreshCw size={14} aria-hidden="true" />刷新
          </Button>
        }
      />
      <div className={styles.body}>
        <div className={styles.filters}>
          <SearchField ref={searchField} label="搜索记录" placeholder="搜索操作、对象或详情" value={query} onValueChange={setQuery} />
          <Select label="执行者" value={activeActor} options={actors} onValueChange={setActor} />
        </div>
        {audit.isError && <Alert tone="danger" title="无法读取审计记录">{audit.error.message}</Alert>}
        {audit.data && (
          <>
            <p role="status" className={styles.status}>显示 {filtered.length} / {rows.length} 条</p>
            <div className={styles.table}>
              <SortableDataTable
                rows={filtered}
                columns={columns}
                rowKey="key"
                caption="审计记录"
                defaultSort={{ key: "t", direction: "desc" }}
                emptyMessage={rows.length ? "没有符合筛选条件的记录。" : "还没有审计记录。"}
              />
            </div>
          </>
        )}
      </div>

      <Dialog open={selected !== null} onOpenChange={(open) => { if (!open) setSelected(null) }}>
        <DialogContent
          title={selected?.what ?? "审计详情"}
          description="审计记录"
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (detailTrigger.current?.isConnected) detailTrigger.current.focus()
            else searchField.current?.focus()
            detailTrigger.current = null
          }}
        >
          {selected && (
            <>
              <dl className={styles.details}>
                <dt>时间</dt><dd><time className="font-mono-code" dateTime={selected.t}>{displayTime(selected.t)}</time></dd>
                <dt>执行者</dt><dd>{selected.actor}</dd>
                {selected.target && <><dt>对象</dt><dd className="font-mono-code">{selected.target}</dd></>}
              </dl>
              <p className={styles.fullDetail}>{selected.detail}</p>
            </>
          )}
        </DialogContent>
      </Dialog>
    </PageContainer>
  )
}
