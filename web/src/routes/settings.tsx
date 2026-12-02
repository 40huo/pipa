import { useEffect, useState } from "react"
import { createFileRoute } from "@tanstack/react-router"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Archive, Check, Plus, RefreshCw, RotateCw, Send, ShieldCheck, ShieldOff, Trash2, X } from "lucide-react"
import type { ConnectorHealth, MetaTarget } from "@server/web/contract.ts"
import { Alert } from "@/components/arc/alert/alert"
import { AgentRoutines } from "@/components/arc/blocks/agent-routines/agent-routines"
import { Badge } from "@/components/arc/badge/badge"
import { Button } from "@/components/arc/button/button"
import { Checkbox } from "@/components/arc/checkbox/checkbox"
import { CopyButton } from "@/components/arc/copy-button/copy-button"
import { Input } from "@/components/arc/input/input"
import SegmentedControl from "@/components/arc/segmented-control/segmented-control"
import { Switch } from "@/components/arc/switch/switch"
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/arc/tabs/tabs"
import { SortableDataTable, type DataColumn } from "@/components/arc/sortable-data-table/sortable-data-table"
import { toast } from "@/lib/toast.ts"
import { del, post, put } from "@/lib/api.ts"
import { accentOptions, appearanceModes, setAccent, setAppearanceMode, useAccent, useAppearanceMode } from "@/lib/appearance.ts"
import { qk, useNotifyConfig, useProposals, useSnapshot } from "@/lib/queries.ts"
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
  authorized: boolean
  health: ConnectorHealth | undefined
}

const META_DOC_OPTIONS = [
  { value: "runbook", label: "行为手册 (runbook.md)" },
  { value: "memory", label: "长期记忆 (memory.md)" },
]

function SettingsPage() {
  const { data: snap } = useSnapshot()
  const { data: proposalsInfo } = useProposals()
  const { data: notifyCfg } = useNotifyConfig()
  const qc = useQueryClient()
  const mode = useAppearanceMode()
  const accent = useAccent()
  const [notifyState, setNotifyState] = useState<NotificationPermission | "unsupported">(() =>
    typeof Notification !== "undefined" ? Notification.permission : "unsupported",
  )

  // 规则与提案状态
  const [selectedProposal, setSelectedProposal] = useState<string | null>(null)
  const [metaTarget, setMetaTarget] = useState<MetaTarget>("runbook")
  const [metaDraft, setMetaDraft] = useState("")
  const [metaDirty, setMetaDirty] = useState(false)

  // 新增连接器表单
  const [addingConnector, setAddingConnector] = useState(false)
  const [connId, setConnId] = useState("")
  const [connRun, setConnRun] = useState("")
  const [connItems, setConnItems] = useState("items")
  const [connIf, setConnIf] = useState("")
  const [connMapId, setConnMapId] = useState("id")
  const [connMapTitle, setConnMapTitle] = useState("title")
  const [connMapUrl, setConnMapUrl] = useState("")
  const [connMapTime, setConnMapTime] = useState("")
  const [connAuthorize, setConnAuthorize] = useState(true)

  // 推送通道表单
  const [webhookEnabled, setWebhookEnabled] = useState(false)
  const [webhookUrl, setWebhookUrl] = useState("")
  const [webhookLevels, setWebhookLevels] = useState<("info" | "ask" | "urgent")[]>(["ask", "urgent"])

  useEffect(() => {
    if (!proposalsInfo || metaDirty) return
    setMetaDraft(metaTarget === "runbook" ? proposalsInfo.runbook : proposalsInfo.memory)
  }, [proposalsInfo, metaTarget, metaDirty])

  useEffect(() => {
    if (!notifyCfg) return
    setWebhookEnabled(notifyCfg.enabled)
    setWebhookLevels(notifyCfg.levels)
  }, [notifyCfg])

  const act = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.state })
      void qc.invalidateQueries({ queryKey: qk.proposals })
      void qc.invalidateQueries({ queryKey: qk.notifyConfig })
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

  const proposals = proposalsInfo?.proposals ?? []
  const activeProposal = proposals.find((p) => p.name === selectedProposal) ?? proposals[0] ?? null

  const connectorRows: ConnectorRow[] = snap.connectors.map((c) => ({
    id: c.id,
    run: c.run,
    authorized: c.authorized,
    health: c.health,
  }))
  const connectorColumns: DataColumn<ConnectorRow>[] = [
    {
      key: "id",
      label: "来源",
      sortable: true,
      render: (_, row) => (
        <span className="flex items-center gap-2">
          <span className="font-mono-code text-[length:var(--text-xs)]">{row.id}</span>
          <Badge size="sm" tone={row.authorized ? "success" : "warning"}>{row.authorized ? "已授权" : "未授权"}</Badge>
        </span>
      ),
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
      width: 240,
      render: (_, row) => (
        <span className="flex justify-end gap-1">
          <Button
            size="sm"
            variant="ghost"
            disabled={act.isPending}
            onClick={() =>
              act.mutate(async () => {
                await post(`/api/connectors/${encodeURIComponent(row.id)}/authorize`, { authorized: !row.authorized })
                toast.add({ title: row.authorized ? `已取消 ${row.id} 授权` : `已授权来源 ${row.id}` })
              })
            }
          >
            {row.authorized ? <ShieldOff size={13} aria-hidden="true" /> : <ShieldCheck size={13} aria-hidden="true" />}
            {row.authorized ? "撤销授权" : "授权"}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={act.isPending || !row.authorized}
            onClick={() =>
              act.mutate(async () => {
                await post(`/api/connectors/${encodeURIComponent(row.id)}/run`)
                toast.add({ title: `已执行采集：${row.id}` })
              })
            }
          >
            <RefreshCw size={13} aria-hidden="true" />采集
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={act.isPending}
            onClick={() =>
              act.mutate(async () => {
                await del(`/api/connectors/${encodeURIComponent(row.id)}`)
                toast.add({ title: `已删除来源：${row.id}` })
              })
            }
          >
            <Trash2 size={13} aria-hidden="true" />
          </Button>
        </span>
      ),
    },
  ]

  const runningCount = snap.assignments.filter((a) => a.status === "running").length

  const toggleWebhookLevel = (level: "info" | "ask" | "urgent", checked: boolean) => {
    setWebhookLevels((prev) => {
      const next = checked ? [...new Set([...prev, level])] : prev.filter((item) => item !== level)
      return next.length ? next : ["urgent"]
    })
  }

  return (
    <PageContainer narrow>
      <PageHeader
        title="设置"
        description="常用规则、提案审阅、采集授权与推送通道均可直接在此配置，底层仍以 Vault 文件和本机 .pipa/local.json 为事实来源。"
      />
      <Tabs defaultValue="proposals">
        <TabsList>
          <TabsTrigger value="proposals">
            规则与提案{proposals.length > 0 ? ` (${proposals.length})` : ""}
          </TabsTrigger>
          <TabsTrigger value="connectors">采集来源</TabsTrigger>
          <TabsTrigger value="notifications">通知与推送</TabsTrigger>
          <TabsTrigger value="schedules">日程</TabsTrigger>
          <TabsTrigger value="appearance">外观</TabsTrigger>
          <TabsTrigger value="system">系统</TabsTrigger>
        </TabsList>

        <TabsContent value="proposals">
          <div className={styles.section}>
            <p className={styles.sectionDesc}>
              Router 在日报反思中提出的修改会落到 90-Meta/proposals/。你可以在此直接审阅并应用到 runbook.md 或 memory.md，保存后 Router 空闲时自动重载。
            </p>

            <div className={styles.panelCard}>
              <div className={styles.panelHeader}>
                <h2 className={styles.panelTitle}>待审阅提案（{proposals.length}）</h2>
                {activeProposal && (
                  <div className={styles.actionRow}>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={act.isPending}
                      onClick={() => {
                        if (activeProposal.target && activeProposal.target !== metaTarget) {
                          setMetaTarget(activeProposal.target)
                          const base = activeProposal.target === "runbook" ? (proposalsInfo?.runbook ?? "") : (proposalsInfo?.memory ?? "")
                          setMetaDraft(`${base.trimEnd()}\n\n${activeProposal.content.trim()}\n`)
                        } else {
                          setMetaDraft((cur) => `${cur.trimEnd()}\n\n${activeProposal.content.trim()}\n`)
                        }
                        setMetaDirty(true)
                        toast.add({ title: "已将提案内容追加到下方编辑区，确认后点击保存并应用" })
                      }}
                    >
                      追加到下方编辑区
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={act.isPending}
                      onClick={() =>
                        act.mutate(async () => {
                          await post(`/api/proposals/${encodeURIComponent(activeProposal.name)}/resolve`, { action: "dismiss" })
                          setSelectedProposal(null)
                          toast.add({ title: `已归档驳回提案：${activeProposal.title}` })
                        })
                      }
                    >
                      <X size={13} aria-hidden="true" />驳回提案
                    </Button>
                  </div>
                )}
              </div>

              {proposals.length === 0 ? (
                <p className={styles.sectionDesc}>当前没有待审阅提案。</p>
              ) : (
                <>
                  <div className={styles.proposalList}>
                    {proposals.map((p) => (
                      <button
                        key={p.name}
                        type="button"
                        className={styles.proposalItem}
                        data-active={activeProposal?.name === p.name ? "" : undefined}
                        onClick={() => {
                          setSelectedProposal(p.name)
                          if (p.target && !metaDirty) setMetaTarget(p.target)
                        }}
                      >
                        <span className="font-medium text-[length:var(--text-sm)]">{p.title}</span>
                        <span className="flex items-center gap-2">
                          {p.target && <Badge size="sm" tone="neutral">{p.target}.md</Badge>}
                          <span className="font-mono-code text-[length:var(--text-xs)] text-[color:var(--text-muted)]">{fmt(p.updatedAt)}</span>
                        </span>
                      </button>
                    ))}
                  </div>
                  {activeProposal && <pre className={styles.proposalPre}>{activeProposal.content}</pre>}
                </>
              )}
            </div>

            <div className={styles.panelCard}>
              <div className={styles.panelHeader}>
                <SegmentedControl
                  label="目标规则文档"
                  value={metaTarget}
                  options={META_DOC_OPTIONS}
                  onValueChange={(value) => {
                    const next = value as MetaTarget
                    setMetaTarget(next)
                    setMetaDirty(false)
                    if (proposalsInfo) setMetaDraft(next === "runbook" ? proposalsInfo.runbook : proposalsInfo.memory)
                  }}
                />
                <div className={styles.actionRow}>
                  {activeProposal && (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={act.isPending || !metaDraft.trim()}
                      onClick={() =>
                        act.mutate(async () => {
                          await post(`/api/proposals/${encodeURIComponent(activeProposal.name)}/resolve`, {
                            action: "apply",
                            target: metaTarget,
                            content: metaDraft,
                          })
                          setMetaDirty(false)
                          setSelectedProposal(null)
                          toast.add({ title: `已写入 ${metaTarget}.md 并归档提案` })
                        })
                      }
                    >
                      <Check size={13} aria-hidden="true" />保存并应用提案
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant={activeProposal ? "secondary" : "primary"}
                    disabled={act.isPending || !metaDirty}
                    onClick={() =>
                      act.mutate(async () => {
                        await put(`/api/meta/${metaTarget}`, { content: metaDraft })
                        setMetaDirty(false)
                        toast.add({ title: `已保存 ${metaTarget}.md` })
                      })
                    }
                  >
                    仅保存 {metaTarget}.md
                  </Button>
                </div>
              </div>
              <textarea
                className={styles.editorArea}
                value={metaDraft}
                onChange={(e) => {
                  setMetaDraft(e.target.value)
                  setMetaDirty(true)
                }}
                aria-label={`${metaTarget}.md 内容`}
                spellCheck={false}
              />
            </div>
          </div>
        </TabsContent>

        <TabsContent value="connectors">
          <div className={styles.section}>
            <div className={styles.panelHeader}>
              <p className={styles.sectionDesc}>管理 90-Meta/connectors.yaml 并在本机一键授权运行，保存后自动热重载。</p>
              <Button size="sm" variant="secondary" onClick={() => setAddingConnector((v) => !v)}>
                <Plus size={13} aria-hidden="true" />{addingConnector ? "收起表单" : "新增来源"}
              </Button>
            </div>
            {(act.isError || snap.system.connectorError) && (
              <div className={styles.feedback}>
                {act.isError && <Alert tone="danger" title="操作失败">{act.error.message}</Alert>}
                {snap.system.connectorError && <Alert tone="danger" title="无法读取采集来源">{snap.system.connectorError}</Alert>}
              </div>
            )}
            {addingConnector && (
              <form
                className={styles.panelCard}
                onSubmit={(e) => {
                  e.preventDefault()
                  act.mutate(async () => {
                    await put(`/api/connectors/${encodeURIComponent(connId.trim())}`, {
                      run: connRun.trim(),
                      items: connItems.trim() || undefined,
                      if: connIf.trim() || undefined,
                      map: {
                        id: connMapId.trim(),
                        title: connMapTitle.trim(),
                        url: connMapUrl.trim() || undefined,
                        time: connMapTime.trim() || undefined,
                      },
                      authorize: connAuthorize,
                    })
                    setConnId("")
                    setConnRun("")
                    setAddingConnector(false)
                    toast.add({ title: "已保存采集来源" })
                  })
                }}
              >
                <div className={styles.formGrid}>
                  <Input label="来源 ID" placeholder="如 github-issues" value={connId} onChange={(e) => setConnId(e.target.value)} required />
                  <Input label="前置命令（可选）" placeholder="如 gh / dws" value={connIf} onChange={(e) => setConnIf(e.target.value)} />
                </div>
                <Input label="采集命令 (输出 JSON)" placeholder="如 gh issue list --json number,title,url" value={connRun} onChange={(e) => setConnRun(e.target.value)} required />
                <div className={styles.formGrid}>
                  <Input label="数组路径（根数组留空）" placeholder="items" value={connItems} onChange={(e) => setConnItems(e.target.value)} />
                  <Input label="映射 id 字段" value={connMapId} onChange={(e) => setConnMapId(e.target.value)} required />
                  <Input label="映射 title 字段" value={connMapTitle} onChange={(e) => setConnMapTitle(e.target.value)} required />
                  <Input label="映射 url 字段（可选）" value={connMapUrl} onChange={(e) => setConnMapUrl(e.target.value)} />
                  <Input label="映射 time 字段（可选）" value={connMapTime} onChange={(e) => setConnMapTime(e.target.value)} />
                </div>
                <Checkbox label="保存并立刻在本机授权该命令" checked={connAuthorize} onCheckedChange={(v) => setConnAuthorize(v === true)} />
                <div className={styles.actionRow}>
                  <Button type="submit" size="sm" variant="primary" disabled={act.isPending || !connId.trim() || !connRun.trim()}>
                    保存来源
                  </Button>
                </div>
              </form>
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
            <p className={styles.sectionDesc}>浏览器通知只发送到打开的页面；如需关闭浏览器也能收到提醒，可在下方配置外部 Webhook 推送通道（仅存本机 .pipa/local.json，不进可同步目录）。</p>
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

            <div className={styles.panelCard}>
              <div className={styles.panelHeader}>
                <h2 className={styles.panelTitle}>外部推送通道（Webhook）</h2>
                <Badge size="sm" tone={notifyCfg?.enabled ? "success" : "neutral"}>
                  {notifyCfg?.enabled ? `已启用 · ${notifyCfg.webhookHost ?? ""}` : notifyCfg?.webhookConfigured ? `已配置未启用 · ${notifyCfg.webhookHost ?? ""}` : "未配置"}
                </Badge>
              </div>
              <Switch
                label="启用外部推送"
                checked={webhookEnabled}
                onCheckedChange={setWebhookEnabled}
              />
              <Input
                label="Webhook 地址（支持 ntfy / 飞书 / 钉钉 / 自定义 JSON 接收端）"
                type="url"
                placeholder={notifyCfg?.webhookConfigured ? `已配置（${notifyCfg.webhookHost ?? "已保存"}），留空保持不变或输入新地址覆盖` : "https://..."}
                value={webhookUrl}
                onChange={(e) => setWebhookUrl(e.target.value)}
              />
              <div className={styles.actionRow}>
                <Checkbox label="需要决策 (ask)" checked={webhookLevels.includes("ask")} onCheckedChange={(v) => toggleWebhookLevel("ask", v === true)} />
                <Checkbox label="紧急异常 (urgent)" checked={webhookLevels.includes("urgent")} onCheckedChange={(v) => toggleWebhookLevel("urgent", v === true)} />
                <Checkbox label="普通信息 (info)" checked={webhookLevels.includes("info")} onCheckedChange={(v) => toggleWebhookLevel("info", v === true)} />
              </div>
              <div className={styles.actionRow}>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={act.isPending}
                  onClick={() =>
                    act.mutate(async () => {
                      await put("/api/config/notify", {
                        enabled: webhookEnabled,
                        ...(webhookUrl.trim() ? { webhookUrl: webhookUrl.trim() } : {}),
                        levels: webhookLevels,
                      })
                      setWebhookUrl("")
                      toast.add({ title: "已保存推送通道配置" })
                    })
                  }
                >
                  保存通道设置
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={act.isPending || !notifyCfg?.webhookConfigured}
                  onClick={() =>
                    act.mutate(async () => {
                      await post("/api/config/notify/test")
                      toast.add({ title: "测试通知已发送" })
                    })
                  }
                >
                  <Send size={13} aria-hidden="true" />发送测试通知
                </Button>
                {notifyCfg?.webhookConfigured && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={act.isPending}
                    onClick={() =>
                      act.mutate(async () => {
                        await put("/api/config/notify", { enabled: false, webhookUrl: null })
                        setWebhookEnabled(false)
                        setWebhookUrl("")
                        toast.add({ title: "已清除 Webhook 配置" })
                      })
                    }
                  >
                    清除地址
                  </Button>
                )}
              </div>
            </div>
          </div>
        </TabsContent>

        <TabsContent value="schedules">
          <div className={styles.section}>
            <p className={styles.sectionDesc}>在 90-Meta/schedules.yaml 编辑调度规则，此处可随时启用/停用或立即运行。</p>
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

            <div className={styles.settingRow}>
              <div>
                <h2>维护操作</h2>
                <p>归档超过 30 天已结束的任务到 60-Archive/，或手动轮换 Router 会话。</p>
              </div>
              <div className={styles.actionRow}>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={act.isPending}
                  onClick={() =>
                    act.mutate(async () => {
                      const res = await post<{ count: number }>("/api/tasks/archive", { olderThanDays: 30 })
                      toast.add({ title: res.count > 0 ? `已归档 ${res.count} 个任务到 60-Archive/` : "没有超过 30 天可归档的任务" })
                    })
                  }
                >
                  <Archive size={13} aria-hidden="true" />归档旧任务
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={act.isPending || snap.system.routerBusy}
                  onClick={() =>
                    act.mutate(async () => {
                      await post("/api/router/rotate")
                      toast.add({ title: "Router 会话已轮换" })
                    })
                  }
                >
                  <RotateCw size={13} aria-hidden="true" />轮换 Router 会话
                </Button>
              </div>
            </div>
          </div>
        </TabsContent>
      </Tabs>
    </PageContainer>
  )
}
