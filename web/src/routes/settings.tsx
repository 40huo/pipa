import { useState } from "react"
import { createFileRoute } from "@tanstack/react-router"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { BellIcon, CircleCheckIcon, CircleAlertIcon, PlayIcon, RefreshCwIcon, DatabaseIcon, CogIcon, DatabaseZapIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { toast } from "@/components/ui/toast"
import { useSnapshot, qk } from "@/lib/queries.ts"
import { post } from "@/lib/api.ts"
import { AuditLog } from "@/components/AuditLog.tsx"

export const Route = createFileRoute("/settings")({ component: SettingsPage })

const fmt = (ts?: string) => (ts ? ts.slice(5, 16).replace("T", " ") : "")

type ActFn = () => Promise<unknown>

function useAct() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (fn: ActFn) => fn(),
    onSuccess: () => {
      toast.add({ title: "已执行" })
      void qc.invalidateQueries({ queryKey: qk.state })
    },
    onError: (e) => toast.add({ title: "失败", description: e instanceof Error ? e.message : String(e) }),
  })
}

function SettingsPage() {
  const { data: snap } = useSnapshot()
  const act = useAct()
  const [notifyState] = useState(() => (typeof Notification !== "undefined" ? Notification.permission : "unsupported"))
  if (!snap) return null

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6 p-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <CogIcon data-icon />
            日程
          </CardTitle>
          <CardDescription>改 cron 与唤醒语在 Obsidian 里编辑 90-Meta/schedules.yaml。</CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>id</TableHead>
                <TableHead>时间</TableHead>
                <TableHead>上次</TableHead>
                <TableHead>下次</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {snap.schedules.map((s) => (
                <TableRow key={s.def.id}>
                  <TableCell className="font-mono text-xs">
                    {s.def.id}
                    {!s.def.wake && <span className="text-muted-foreground">（只采集）</span>}
                  </TableCell>
                  <TableCell className="font-mono text-xs">{s.def.cron ?? `${s.def.every ?? ""}${s.def.idle ? "（闲时）" : ""}`}</TableCell>
                  <TableCell className="font-mono text-xs">{fmt(s.lastRun) || "—"}</TableCell>
                  <TableCell className="font-mono text-xs">{fmt(s.nextRun) || "—"}</TableCell>
                  <TableCell className="text-right">
                    <div className="flex justify-end gap-1.5">
                      <Button
                        variant="outline"
                        size="xs"
                        disabled={act.isPending}
                        onClick={() => act.mutate(() => post(`/api/schedules/${s.def.id}/run`))}
                      >
                        <PlayIcon data-icon="inline-start" />
                        立即运行
                      </Button>
                      <Button
                        variant="secondary"
                        size="xs"
                        disabled={act.isPending}
                        onClick={() => act.mutate(() => post(`/api/schedules/${s.def.id}/toggle`, { disabled: !s.disabled }))}
                      >
                        {s.disabled ? "启用" : "停用"}
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
              {snap.schedules.length === 0 && (
                <TableRow>
                  <TableCell colSpan={5} className="py-6 text-center text-sm text-muted-foreground">
                    没有日程（或解析失败）。
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <DatabaseIcon data-icon />
            采集来源
          </CardTitle>
          <CardDescription>加来源在 Obsidian 里编辑 90-Meta/connectors.yaml：一条输出 JSON 的命令就是一个来源。</CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>id</TableHead>
                <TableHead>命令</TableHead>
                <TableHead>健康</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {snap.connectors.map((c) => (
                <TableRow key={c.id}>
                  <TableCell className="font-mono text-xs">{c.id}</TableCell>
                  <TableCell className="max-w-64 truncate font-mono text-xs text-muted-foreground" title={c.run}>
                    {c.run}
                  </TableCell>
                  <TableCell className="text-xs">
                    {c.health?.skipped ? (
                      <span className="text-muted-foreground">{c.health.skipped}</span>
                    ) : c.health?.fails ? (
                      <span className="text-destructive">连续失败 {c.health.fails}：{c.health.lastError}</span>
                    ) : c.health?.lastOk ? (
                      <span className="text-muted-foreground">正常，上次 {fmt(c.health.lastOk)}</span>
                    ) : (
                      <span className="text-muted-foreground">还没跑过</span>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    <Button
                      variant="outline"
                      size="xs"
                      disabled={act.isPending}
                      onClick={() => act.mutate(() => post(`/api/connectors/${c.id}/run`))}
                    >
                      <RefreshCwIcon data-icon="inline-start" />
                      立即采集
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
              {snap.connectors.length === 0 && (
                <TableRow>
                  <TableCell colSpan={4} className="py-6 text-center text-sm text-muted-foreground">
                    没有来源（或解析失败）。
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <BellIcon data-icon />
            通知
          </CardTitle>
          <CardDescription>通知只发到打开着的页面；页面没开时，问题都留在「今日」页。</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center gap-3">
          {notifyState === "granted" ? (
            <span className="flex items-center gap-1.5 text-sm text-muted-foreground">
              <CircleCheckIcon className="size-4" />
              浏览器通知已开启
            </span>
          ) : notifyState === "denied" ? (
            <span className="flex items-center gap-1.5 text-sm text-muted-foreground">
              <CircleAlertIcon className="size-4" />
              浏览器通知被拒绝了，请在浏览器设置里恢复
            </span>
          ) : (
            <>
              <span className="text-sm text-muted-foreground">浏览器通知还没开启</span>
              <Button variant="secondary" size="sm" onClick={() => void Notification.requestPermission()}>
                开启通知
              </Button>
            </>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <DatabaseZapIcon data-icon />
            系统
          </CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-[7rem_1fr] items-baseline gap-x-3 gap-y-2 text-sm">
            <dt className="text-muted-foreground">知识库</dt>
            <dd className="truncate font-mono text-xs">{snap.vault}</dd>
            <dt className="text-muted-foreground">模型</dt>
            <dd className="font-mono text-xs">{snap.system.model ?? "—"}</dd>
            <dt className="text-muted-foreground">pi / Bun</dt>
            <dd className="font-mono text-xs">
              {snap.system.pi} / Bun {snap.system.bun}
            </dd>
            <dt className="text-muted-foreground">Worker 槽位</dt>
            <dd className="font-mono text-xs">
              {snap.assignments.filter((a) => a.status === "running").length} / {snap.system.maxWorkers}
            </dd>
            <dt className="text-muted-foreground">角色</dt>
            <dd className="text-xs">
              {snap.system.roles.map((r) => `${r.name}（${r.description ?? ""}）`).join("、") || "—"}
            </dd>
            {snap.system.scheduleError && (
              <>
                <dt className="text-muted-foreground">日程解析</dt>
                <dd className="text-xs text-destructive">{snap.system.scheduleError}</dd>
              </>
            )}
            {snap.system.connectorError && (
              <>
                <dt className="text-muted-foreground">来源解析</dt>
                <dd className="text-xs text-destructive">{snap.system.connectorError}</dd>
              </>
            )}
          </dl>
        </CardContent>
      </Card>

      <AuditLog />
    </div>
  )
}
