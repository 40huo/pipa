import { useState } from "react"
import { createFileRoute } from "@tanstack/react-router"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { RefreshCw } from "lucide-react"
import type { ConnectorHealth } from "@server/web/contract.ts"
import { Alert } from "@/components/arc/alert/alert"
import { AgentRoutines } from "@/components/arc/blocks/agent-routines/agent-routines"
import { Badge } from "@/components/arc/badge/badge"
import { Button } from "@/components/arc/button/button"
import { CopyButton } from "@/components/arc/copy-button/copy-button"
import SegmentedControl from "@/components/arc/segmented-control/segmented-control"
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/arc/tabs/tabs"
import { SortableDataTable, type DataColumn } from "@/components/arc/sortable-data-table/sortable-data-table"
import { toast } from "@/lib/toast.ts"
import { post } from "@/lib/api.ts"
import { accentOptions, appearanceModes, setAccent, setAppearanceMode, useAccent, useAppearanceMode } from "@/lib/appearance.ts"
import { qk, useSnapshot } from "@/lib/queries.ts"
import { PageContainer, PageHeader, PageSkeleton } from "@/components/Page.tsx"
import styles from "./settings.module.css"

export const Route = createFileRoute("/settings")({ component: SettingsPage })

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

  if (!snap) return <PageSkeleton label="正在加载设置" panels={1} />

  const routines = snap.schedules.map(({ def, lastRun, nextRun, disabled }) => ({
    id: def.id,
    schedule: def.cron ?? (def.every ? "每 " + def.every : "闲时运行"),
    lastRun,
    nextRun,
    enabled: !disabled,
    wake: def.wake,
    windows: def.idle?.windows ?? (def.window ? [def.window] : []),
    modes: [def.idle && "闲时", def.intake && "采集", def.reconcile && "对账", def.wake && "唤醒 Router"].filter((m): m is string => Boolean(m)),
  }))

  const connectorRows: ConnectorRow[] = snap.connectors.map((c) => ({ id: c.id, run: c.run, health: c.health }))
  const connectorColumns: DataColumn<ConnectorRow>[] = [
    {
      key: "id",
      label: "来源",
      sortable: true,
      render: (_, row) => <span className="font-mono-code text-[length:var(--text-xs)]">{row.id}</span>,
    },
    {
      key: "run",
      label: "命令",
      render: (_, row) => <code className="font-mono-code text-[length:var(--text-xs)] text-[color:var(--text-secondary)]">{row.run}</code>,
    },
    {
      key: "health",
      label: "健康",
      sortable: false,
      render: (_, row) => {
        const health = row.health
        if (health?.skipped) return <Badge size="sm" tone="neutral">{health.skipped}</Badge>
        if (health?.fails) return <Badge size="sm" tone="danger" dot>失败 {health.fails}：{health.lastError}</Badge>
        if (health?.lastOk) return <Badge size="sm" tone="success" dot>{fmt(health.lastOk)}</Badge>
        return <span className="text-[length:var(--text-xs)] text-[color:var(--text-muted)]">未运行</span>
      },
    },
    {
      key: "actions",
      label: "操作",
      sortable: false,
      width: 116,
      render: (_, row) => (
        <span className="flex justify-end">
          <Button
            size="sm"
            variant="ghost"
            disabled={act.isPending}
            onClick={() => act.mutate(() => post(`/api/connectors/${encodeURIComponent(row.id)}/run`))}
          >
            <RefreshCw size={13} aria-hidden="true" />立即采集
          </Button>
        </span>
      ),
    },
  ]

  const runningCount = snap.assignments.filter((a) => a.status === "running").length

  return (
    <PageContainer narrow>
      <PageHeader
        title="设置"
        description="外观保存在本机浏览器，日程、采集与角色规则由 Obsidian 的 90-Meta 驱动。"
      />
      <Tabs defaultValue="appearance">
        <TabsList>
          <TabsTrigger value="appearance">外观</TabsTrigger>
          <TabsTrigger value="schedules">日程</TabsTrigger>
          <TabsTrigger value="connectors">采集来源</TabsTrigger>
          <TabsTrigger value="notifications">通知</TabsTrigger>
          <TabsTrigger value="system">系统</TabsTrigger>
        </TabsList>

        <TabsContent value="appearance">
          <div className={styles.section}>
            <p className={styles.sectionDesc}>设置立即应用到当前浏览器。</p>
            <div className={styles.fields}>
              <div className={styles.field}>
                <span className={styles.fieldLabel}>外观模式</span>
                <SegmentedControl label="外观模式" fullWidth value={mode} options={[...appearanceModes]} onValueChange={setAppearanceMode} />
              </div>
              <div className={styles.field}>
                <span className={styles.fieldLabel}>强调色</span>
                <div className={styles.swatches} role="radiogroup" aria-label="强调色">
                  {accentOptions.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={accent === option.value}
                      data-active={accent === option.value ? "" : undefined}
                      className={styles.swatch}
                      onClick={() => setAccent(option.value)}
                    >
                      <span className={styles.swatchDot} data-accent-swatch={option.value} aria-hidden="true" />
                      <span>{option.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </TabsContent>

        <TabsContent value="schedules">
          <div className={styles.section}>
            <p className={styles.sectionDesc}>在 Obsidian 的 90-Meta/schedules.yaml 编辑调度规则。</p>
            {(scheduleAction.isError || snap.system.scheduleError) && (
              <div className={styles.feedback}>
                {scheduleAction.isError && <Alert tone="danger" title="日程操作失败">{scheduleAction.error.message}</Alert>}
                {snap.system.scheduleError && <Alert tone="danger" title="无法读取日程">{snap.system.scheduleError}</Alert>}
              </div>
            )}
            <AgentRoutines
              routines={routines}
              nowStamp={snap.now}
              pending={scheduleAction.isPending ? scheduleAction.variables : undefined}
              onRun={(id) => scheduleAction.mutate({ kind: "run", id })}
              onToggle={(id, enabled) => scheduleAction.mutate({ kind: "toggle", id, enabled })}
            />
          </div>
        </TabsContent>

        <TabsContent value="connectors">
          <div className={styles.section}>
            <p className={styles.sectionDesc}>在 Obsidian 的 90-Meta/connectors.yaml 编辑采集来源。</p>
            {(act.isError || snap.system.connectorError) && (
              <div className={styles.feedback}>
                {act.isError && <Alert tone="danger" title="采集操作失败">{act.error.message}</Alert>}
                {snap.system.connectorError && <Alert tone="danger" title="无法读取采集来源">{snap.system.connectorError}</Alert>}
              </div>
            )}
            <SortableDataTable
              rows={connectorRows}
              columns={connectorColumns}
              rowKey="id"
              caption="采集来源"
              emptyMessage="暂无采集来源。"
            />
          </div>
        </TabsContent>

        <TabsContent value="notifications">
          <div className={styles.section}>
            <p className={styles.sectionDesc}>浏览器通知只发送到打开的页面。待决事项也可在收件箱和今日页处理。</p>
            <div className={styles.settingRow}>
              <div>
                <h2>浏览器通知</h2>
                <p>{notificationLabels[notifyState]}</p>
              </div>
              {notifyState === "default" && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void Notification.requestPermission().then(setNotifyState).catch(() => {
                    toast.add({ title: "无法开启浏览器通知", type: "error" })
                  })}
                >
                  开启通知
                </Button>
              )}
            </div>
          </div>
        </TabsContent>

        <TabsContent value="system">
          <div className={styles.section}>
            <dl className={styles.system}>
              <div>
                <dt>知识库</dt>
                <dd>
                  <div className={styles.copyRow}>
                    <span className="font-mono-code min-w-0 flex-1 truncate" title={snap.vault}>{snap.vault ?? "未设置"}</span>
                    {snap.vault && <CopyButton value={snap.vault} label="复制知识库路径" variant="plain" iconOnly />}
                  </div>
                </dd>
              </div>
              <div>
                <dt>默认模型</dt>
                <dd>
                  <div className={styles.copyRow}>
                    <span className="font-mono-code min-w-0 flex-1 truncate">{snap.system.model ?? "未设置"}</span>
                    {snap.system.model && <CopyButton value={snap.system.model} label="复制模型名" variant="plain" iconOnly />}
                  </div>
                </dd>
              </div>
              <div>
                <dt>运行环境</dt>
                <dd className="font-mono-code">{snap.system.pi} / Bun {snap.system.bun}</dd>
              </div>
              <div>
                <dt>Worker 槽</dt>
                <dd className="font-mono-code">{runningCount} / {snap.system.maxWorkers}</dd>
              </div>
              <div>
                <dt>可用角色</dt>
                <dd>
                  {snap.system.roles.length ? (
                    <div className={styles.roleList}>
                      {snap.system.roles.map((r) => (
                        <span key={r.name} className={styles.roleChip}>
                          <span className="font-mono-code font-medium">{r.name}</span>
                          {r.description && <span className={styles.roleDesc}>{r.description}</span>}
                        </span>
                      ))}
                    </div>
                  ) : "无"}
                </dd>
              </div>
              {snap.system.scheduleError && <div><dt>日程告警</dt><dd className={styles.danger}>{snap.system.scheduleError}</dd></div>}
              {snap.system.connectorError && <div><dt>采集告警</dt><dd className={styles.danger}>{snap.system.connectorError}</dd></div>}
            </dl>
          </div>
        </TabsContent>
      </Tabs>
    </PageContainer>
  )
}
