import { useState } from "react"
import { createFileRoute } from "@tanstack/react-router"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { RefreshCw } from "lucide-react"
import type { ConnectorHealth } from "@server/web/contract.ts"
import { Alert } from "@/components/arc/alert/alert"
import { Badge } from "@/components/arc/badge/badge"
import { Button } from "@/components/arc/button/button"
import { Card } from "@/components/arc/card/card"
import { SortableDataTable, type DataColumn } from "@/components/arc/sortable-data-table/sortable-data-table"
import { toast } from "@/lib/toast.ts"
import { post } from "@/lib/api.ts"
import { qk, useSnapshot } from "@/lib/queries.ts"

export const Route = createFileRoute("/settings")({ component: SettingsPage })

const fmt = (ts?: string) => (ts ? ts.slice(5, 16).replace("T", " ") : "")

interface ScheduleRow extends Record<string, unknown> {
  key: string
  id: string
  time: string
  last: string
  next: string
  disabled: boolean
}

interface ConnectorRow extends Record<string, unknown> {
  id: string
  run: string
  health: ConnectorHealth | undefined
}

/** 设置页：官方 Card 与 SortableDataTable 承载全部区块。 */
function SettingsPage() {
  const { data: snap } = useSnapshot()
  const qc = useQueryClient()
  const [notifyState, setNotifyState] = useState(() =>
    typeof Notification !== "undefined" ? Notification.permission : "unsupported",
  )

  const act = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => {
      toast.add({ title: "已执行" })
      void qc.invalidateQueries({ queryKey: qk.state })
    },
    onError: (e) => toast.add({ title: "失败", description: e instanceof Error ? e.message : String(e), type: "error" }),
  })

  if (!snap) return null

  const scheduleRows: ScheduleRow[] = snap.schedules.map((s) => ({
    key: s.def.id,
    id: s.def.id + (!s.def.wake ? " · 只采集" : ""),
    time: s.def.cron ?? `${s.def.every ?? ""}${s.def.idle ? " 闲时" : ""}`,
    last: fmt(s.lastRun) || "—",
    next: fmt(s.nextRun) || "—",
    disabled: !!s.disabled,
  }))
  const scheduleColumns: DataColumn<ScheduleRow>[] = [
    { key: "id", label: "id", sortable: true },
    { key: "time", label: "时间" },
    { key: "last", label: "上次" },
    { key: "next", label: "下次" },
    { key: "disabled", label: "状态", sortable: true, render: (_, row) => (
      <Badge size="sm">{row.disabled ? "已停用" : "启用中"}</Badge>
    ) },
    { key: "actions", label: "操作", width: 190, render: (_, row) => (
      <span className="flex justify-end gap-1.5">
        <Button size="sm" variant="ghost" disabled={row.disabled || act.isPending}
          onClick={() => act.mutate(() => post(`/api/schedules/${row.key}/run`))}>
          <RefreshCw size={13} />立即运行
        </Button>
        <Button size="sm" variant="secondary" disabled={act.isPending}
          onClick={() => act.mutate(() => post(`/api/schedules/${row.key}/toggle`, { disabled: !row.disabled }))}>
          {row.disabled ? "启用" : "停用"}
        </Button>
      </span>
    ) },
  ]

  const connectorRows: ConnectorRow[] = snap.connectors.map((c) => ({ id: c.id, run: c.run, health: c.health }))
  const connectorColumns: DataColumn<ConnectorRow>[] = [
    { key: "id", label: "id", sortable: true },
    { key: "run", label: "命令" },
    { key: "health", label: "健康", render: (_, row) => {
      const health = row.health
      if (health?.skipped) return <span className="text-xs text-[color:var(--text-muted)]">{health.skipped}</span>
      if (health?.fails) return <span className="text-xs text-[color:var(--danger)]">失败 {health.fails}：{health.lastError}</span>
      if (health?.lastOk) return <span className="text-xs text-[color:var(--success)]">● {fmt(health.lastOk)}</span>
      return <span className="text-xs text-[color:var(--text-muted)]">未运行</span>
    } },
    { key: "actions", label: "操作", width: 130, render: (_, row) => (
      <span className="flex justify-end">
        <Button size="sm" variant="ghost" disabled={act.isPending}
          onClick={() => act.mutate(() => post(`/api/connectors/${row.id}/run`))}>
          <RefreshCw size={13} />立即采集
        </Button>
      </span>
    ) },
  ]

  return (
    <div className="mx-auto grid max-w-3xl gap-5 p-5 sm:p-6">
      {act.isError && <Alert tone="danger" title="操作失败">{act.error.message}</Alert>}

      <Card title="日程" description="改 cron 与唤醒语在 Obsidian 里编辑 90-Meta/schedules.yaml。">
        <SortableDataTable rows={scheduleRows} columns={scheduleColumns} rowKey="key"
          caption="日程" emptyMessage="没有日程（或解析失败）。" itemName={{ one: "条日程", other: "条日程" }} />
      </Card>

      <Card title="采集来源" description="加来源在 Obsidian 里编辑 90-Meta/connectors.yaml。">
        <SortableDataTable rows={connectorRows} columns={connectorColumns} rowKey="id"
          caption="采集来源" emptyMessage="没有来源（或解析失败）。" itemName={{ one: "个来源", other: "个来源" }} />
      </Card>

      <Card title="通知" description="通知只发到打开着的页面；页面没开时，问题都留在「今日」页。">
        <div className="flex flex-wrap items-center gap-3">
          {notifyState === "granted" ? (
            <span className="text-xs text-[color:var(--success)]">● 浏览器通知已开启</span>
          ) : notifyState === "denied" ? (
            <span className="text-xs text-[color:var(--danger)]">通知被拒绝，请在浏览器设置里恢复</span>
          ) : (
            <>
              <span className="text-xs text-[color:var(--text-muted)]">浏览器通知还没开启</span>
              <Button size="sm" variant="secondary" onClick={() => void Notification.requestPermission().then(setNotifyState)}>
                开启通知
              </Button>
            </>
          )}
        </div>
      </Card>

      <Card title="系统">
        <dl className="grid grid-cols-[6rem_1fr] items-baseline gap-x-4 gap-y-2 text-[13px]">
          <dt className="text-[color:var(--text-muted)]">知识库</dt>
          <dd className="m-0 min-w-0 truncate">{snap.vault}</dd>
          <dt className="text-[color:var(--text-muted)]">模型</dt>
          <dd className="m-0">{snap.system.model ?? "—"}</dd>
          <dt className="text-[color:var(--text-muted)]">pi / Bun</dt>
          <dd className="m-0">{snap.system.pi} / Bun {snap.system.bun}</dd>
          <dt className="text-[color:var(--text-muted)]">Worker 槽</dt>
          <dd className="m-0">
            {snap.assignments.filter((a) => a.status === "running").length} / {snap.system.maxWorkers}
          </dd>
          <dt className="text-[color:var(--text-muted)]">角色</dt>
          <dd className="m-0">
            {snap.system.roles.map((r) => r.name + (r.description ? `（${r.description}）` : "")).join("、") || "—"}
          </dd>
          {snap.system.scheduleError && (
            <><dt className="text-[color:var(--text-muted)]">日程</dt><dd className="m-0 text-[color:var(--danger)]">{snap.system.scheduleError}</dd></>
          )}
          {snap.system.connectorError && (
            <><dt className="text-[color:var(--text-muted)]">来源</dt><dd className="m-0 text-[color:var(--danger)]">{snap.system.connectorError}</dd></>
          )}
        </dl>
      </Card>
    </div>
  )
}
