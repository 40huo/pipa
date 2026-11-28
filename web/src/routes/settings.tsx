import { useState } from "react"
import { createFileRoute, Link } from "@tanstack/react-router"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Bell, CalendarClock, Monitor, Palette, Plug, RefreshCw } from "lucide-react"
import { LayoutGroup, motion, useReducedMotion } from "motion/react"
import type { ConnectorHealth } from "@server/web/contract.ts"
import { Alert } from "@/components/arc/alert/alert"
import { AgentRoutines } from "@/components/arc/blocks/agent-routines/agent-routines"
import { Button } from "@/components/arc/button/button"
import { Select } from "@/components/arc/select/select"
import { SortableDataTable, type DataColumn } from "@/components/arc/sortable-data-table/sortable-data-table"
import { toast } from "@/lib/toast.ts"
import { post } from "@/lib/api.ts"
import { accentOptions, appearanceModes, setAccent, setAppearanceMode, useAccent, useAppearanceMode } from "@/lib/appearance.ts"
import { qk, useSnapshot } from "@/lib/queries.ts"

import { motionTokens } from "@/components/arc/lib/motion-tokens"
import styles from "./settings.module.css"

const sections = [
  { id: "appearance", label: "外观", Icon: Palette, description: "设置立即应用到当前浏览器。" },
  { id: "schedules", label: "日程", Icon: CalendarClock, description: "在 Obsidian 的 90-Meta/schedules.yaml 编辑调度规则。" },
  { id: "connectors", label: "采集来源", Icon: Plug, description: "在 Obsidian 的 90-Meta/connectors.yaml 编辑采集来源。" },
  { id: "notifications", label: "通知", Icon: Bell, description: "浏览器通知只发送到打开的页面。待决事项也可在收件箱和今日页处理。" },
  { id: "system", label: "系统", Icon: Monitor, description: "" },
] as const

export const Route = createFileRoute("/settings")({
  validateSearch: (search: Record<string, unknown>) => ({
    section: sections.find((item) => item.id === search.section)?.id,
  }),
  component: SettingsPage,
})

const notificationLabels = {
  granted: "已开启",
  denied: "已被浏览器阻止，请在站点权限中开启。",
  default: "尚未开启",
  unsupported: "当前浏览器不支持通知。",
}

const fmt = (ts?: string) => (ts ? ts.slice(5, 16).replace("T", " ") : "")

type ScheduleAction = { id: string; kind: "run" } | { id: string; kind: "toggle"; enabled: boolean }

interface ConnectorRow extends Record<string, unknown> {
  id: string
  run: string
  health: ConnectorHealth | undefined
}

function SettingsPage() {
  const { section } = Route.useSearch()
  const active = sections.find((item) => item.id === section) ?? sections[0]
  const reduce = useReducedMotion()
  const { data: snap } = useSnapshot()
  const qc = useQueryClient()
  const mode = useAppearanceMode()
  const accent = useAccent()
  const [notifyState, setNotifyState] = useState<NotificationPermission | "unsupported">(() =>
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

  const scheduleAction = useMutation({
    mutationFn: (action: ScheduleAction) => {
      const base = "/api/schedules/" + encodeURIComponent(action.id)
      return action.kind === "run" ? post(base + "/run") : post(base + "/toggle", { disabled: !action.enabled })
    },
    onSuccess: (_, action) => {
      toast.add({ title: action.kind === "run" ? "已触发日程" : action.enabled ? "已启用日程" : "已停用日程" })
      return qc.invalidateQueries({ queryKey: qk.state })
    },
  })

  if (!snap) return null

  const routines = snap.schedules.map(({ def, lastRun, nextRun, disabled }) => ({
    id: def.id,
    schedule: def.cron ?? (def.every ? "每 " + def.every : "闲时运行"),
    lastRun,
    nextRun,
    enabled: !disabled,
    wake: def.wake,
    windows: def.idle?.windows ?? (def.window ? [def.window] : []),
    modes: [def.idle && "闲时", def.intake && "采集", def.reconcile && "对账", def.wake && "唤醒 Router"].filter((mode): mode is string => Boolean(mode)),
  }))

  const connectorRows: ConnectorRow[] = snap.connectors.map((c) => ({ id: c.id, run: c.run, health: c.health }))
  const connectorColumns: DataColumn<ConnectorRow>[] = [
    { key: "id", label: "id", sortable: true },
    { key: "run", label: "命令" },
    { key: "health", label: "健康", sortable: false, render: (_, row) => {
      const health = row.health
      if (health?.skipped) return <span className="text-xs text-[color:var(--text-muted)]">{health.skipped}</span>
      if (health?.fails) return <span className="text-xs text-[color:var(--danger)]">失败 {health.fails}：{health.lastError}</span>
      if (health?.lastOk) return <span className="text-xs text-[color:var(--success)]">● {fmt(health.lastOk)}</span>
      return <span className="text-xs text-[color:var(--text-muted)]">未运行</span>
    } },
    { key: "actions", label: "操作", sortable: false, width: 116, render: (_, row) => (
      <span className="flex justify-end">
        <Button size="sm" variant="ghost" disabled={act.isPending}
          onClick={() => act.mutate(() => post(`/api/connectors/${encodeURIComponent(row.id)}/run`))}>
          <RefreshCw size={13} />立即采集
        </Button>
      </span>
    ) },
  ]

  return (
    <main className={styles.page}>
      <LayoutGroup>
        <div className={styles.layout}>
          <nav className={styles.sidebar} aria-label="设置分区">
            <ul className={styles.navList}>
              {sections.map(({ id, label, Icon }) => <li key={id}>
                <Link to="/settings" search={{ section: id === "appearance" ? undefined : id }}
                  activeOptions={{ exact: true, includeSearch: true }} className={styles.navItem}
                  aria-current={active.id === id ? "page" : undefined}>
                  {active.id === id && <motion.span className={styles.highlight} layoutId="settings-section"
                    transition={reduce ? { duration: 0 } : motionTokens.spring.smooth} aria-hidden="true" />}
                  <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
                  <span className={styles.navLabel}>{label}</span>
                </Link>
              </li>)}
            </ul>
          </nav>

          <motion.section key={active.id} className={styles.pane} aria-labelledby="settings-section-heading"
            initial={reduce ? false : { opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }}
            transition={{ duration: reduce ? 0 : motionTokens.duration.fast }}>
            <header className={styles.paneHead}>
              <h1 id="settings-section-heading">{active.label}</h1>
              {active.description && <p>{active.description}</p>}
            </header>

            {active.id === "appearance" && <div className={styles.fields}>
              <Select label="外观模式" value={mode} options={[...appearanceModes]} onValueChange={setAppearanceMode} />
              <Select label="强调色" value={accent} options={[...accentOptions]} onValueChange={setAccent} />
            </div>}

            {active.id === "schedules" && <>
              {(scheduleAction.isError || snap.system.scheduleError) && <div className={styles.feedback}>
                {scheduleAction.isError && <Alert tone="danger" title="日程操作失败">{scheduleAction.error.message}</Alert>}
                {snap.system.scheduleError && <Alert tone="danger" title="无法读取日程">{snap.system.scheduleError}</Alert>}
              </div>}
              <AgentRoutines routines={routines} pending={scheduleAction.isPending ? scheduleAction.variables : undefined}
                onRun={(id) => scheduleAction.mutate({ kind: "run", id })}
                onToggle={(id, enabled) => scheduleAction.mutate({ kind: "toggle", id, enabled })} />
            </>}

            {active.id === "connectors" && <>
              {(act.isError || snap.system.connectorError) && <div className={styles.feedback}>
                {act.isError && <Alert tone="danger" title="采集操作失败">{act.error.message}</Alert>}
                {snap.system.connectorError && <Alert tone="danger" title="无法读取采集来源">{snap.system.connectorError}</Alert>}
              </div>}
              <SortableDataTable rows={connectorRows} columns={connectorColumns} rowKey="id"
                caption="采集来源" emptyMessage="暂无采集来源。" />
            </>}

            {active.id === "notifications" && <div className={styles.settingRow}>
              <div>
                <h2>浏览器通知</h2>
                <p>{notificationLabels[notifyState]}</p>
              </div>
              {notifyState === "default" && <Button size="sm" variant="secondary"
                onClick={() => void Notification.requestPermission().then(setNotifyState).catch(() => {
                  toast.add({ title: "无法开启浏览器通知", type: "error" })
                })}>
                开启通知
              </Button>}
            </div>}

            {active.id === "system" && <dl className={styles.system}>
              <div><dt>知识库</dt><dd>{snap.vault ?? "—"}</dd></div>
              <div><dt>模型</dt><dd>{snap.system.model ?? "—"}</dd></div>
              <div><dt>pi / Bun</dt><dd>{snap.system.pi} / Bun {snap.system.bun}</dd></div>
              <div><dt>Worker 槽</dt><dd>{snap.assignments.filter((a) => a.status === "running").length} / {snap.system.maxWorkers}</dd></div>
              <div><dt>角色</dt><dd>{snap.system.roles.map((r) => r.name + (r.description ? "（" + r.description + "）" : "")).join("、") || "—"}</dd></div>
              {snap.system.scheduleError && <div><dt>日程</dt><dd className={styles.danger}>{snap.system.scheduleError}</dd></div>}
              {snap.system.connectorError && <div><dt>采集来源</dt><dd className={styles.danger}>{snap.system.connectorError}</dd></div>}
            </dl>}
          </motion.section>
        </div>
      </LayoutGroup>
    </main>
  )
}
