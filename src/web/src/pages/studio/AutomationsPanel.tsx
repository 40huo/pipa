import { errorMessage } from "@/lib/utils.ts";
import { Link } from "@tanstack/react-router";
import { Check, Play, Plus, Trash2 } from "lucide-react";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  Card,
  CardDescription,
  CardFooter,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@/components/ui/card.tsx";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty.tsx";
import { Frame, FramePanel } from "@/components/ui/frame.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { InboxCollectorsPanel } from "../../components/InboxCollectorsPanel.tsx";
import { WakeupList } from "../../components/WakeupList.tsx";
import { formatDateTime } from "../../lib/format.ts";
import { qk } from "../../lib/query.ts";
import { rpcCall } from "../../lib/rpc.ts";
import type { useStudio } from "./useStudio.ts";

const PRESET_DESCRIPTIONS: Record<string, string> = {
  cascade: "内置双周包 → 季度报 → 年度总结三级级联汇总链，逐级锁版引用。",
  weekly: "每周生成一次工作周报，自动聚合本周执行记录与交付物。",
  daily: "每日定时汇总当日进展、待审成果与次日关注点。",
  custom: "插入一个停用的单周期模板草稿，方便按自定义规则修改。",
};

export function AutomationsPanel({
  qc, rolesQuery, projectsQuery, tasksQuery, cadencesQuery, presetsQuery, schedulesQuery,
  showNotice, wakeupCreateOpen, setWakeupCreateOpen, collectorCreateOpen, setCollectorCreateOpen,
  setSchedDialogOpen, wakeupStats, installedCadenceIds, installedSlugs,
}: ReturnType<typeof useStudio>["automations"]) {
  return (
    <div className="flex flex-col gap-6">
      {/* 区块一：条件与时间唤醒规则 */}
      <section className="flex flex-col gap-3">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {[
            { label: "监听中", value: wakeupStats.active },
            { label: "条件等待", value: wakeupStats.condition },
            { label: "定时/周期", value: wakeupStats.timed },
            { label: "已触发规则", value: wakeupStats.fired },
          ].map((stat) => (
            <div
              key={stat.label}
              className="flex items-center justify-between rounded-lg border border-border bg-card px-3 py-2"
            >
              <span className="text-xs text-muted-foreground">{stat.label}</span>
              <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
                {stat.value}
              </span>
            </div>
          ))}
        </div>
        <WakeupList
          projects={projectsQuery.data ?? []}
          roles={rolesQuery.data ?? []}
          tasks={tasksQuery.data ?? []}
          hideCreateButton
          externalCreateOpen={wakeupCreateOpen}
          onExternalCreateOpenChange={setWakeupCreateOpen}
        />
      </section>

      {/* 区块二：Inbox 定时采集器与入站源 */}
      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-col gap-0.5">
            <h2 className="text-sm font-semibold text-foreground">
              定时采集器与入站源（Inbox）
            </h2>
            <p className="text-xs text-muted-foreground">
              定时 Agent 拉取或 Webhook/IM/邮件入站线索，默认沉淀进收件箱待规划确认。
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              variant="outline"
              size="xs"
              onClick={() => setCollectorCreateOpen(true)}
            >
              <Plus />
              <span>新建采集源</span>
            </Button>
            <Button variant="ghost" size="xs" render={<Link to="/inbox" />}>
              前往收件箱 →
            </Button>
          </div>
        </div>
        <InboxCollectorsPanel
          projects={projectsQuery.data ?? []}
          roles={rolesQuery.data ?? []}
          hideCreateButton
          externalCreateOpen={collectorCreateOpen}
          onExternalCreateOpenChange={setCollectorCreateOpen}
        />
      </section>

      {/* 区块三：汇报与自动化模板库 */}
      <section className="flex flex-col gap-3">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-sm font-semibold text-foreground">
            汇报与自动化模板库（Presets）
          </h2>
          <p className="text-xs text-muted-foreground">
            默认工作区不预置任何强绑定个人汇报链，按需一键启用模板即可激活汇报档案。
          </p>
        </div>

        {presetsQuery.isLoading ? (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <Skeleton className="h-32 rounded-xl" />
            <Skeleton className="h-32 rounded-xl" />
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {(presetsQuery.data ?? []).map((preset) => {
              const alreadyInstalled =
                preset.cadences.length > 0 &&
                preset.cadences.every(
                  (c) => (c.id && installedCadenceIds.has(c.id)) || installedSlugs.has(c.slug),
                );
              return (
                <Card key={preset.id} className="justify-between gap-3 py-4">
                  <CardHeader className="py-0">
                    <div className="flex items-center justify-between gap-2">
                      <CardTitle className="text-sm">{preset.name}</CardTitle>
                      {alreadyInstalled ? (
                        <Badge size="sm" variant="success">
                          <Check className="size-3" />
                          <span>已启用</span>
                        </Badge>
                      ) : null}
                    </div>
                    <CardDescription className="text-xs">
                      {PRESET_DESCRIPTIONS[preset.id] ?? "按需安装并自定义汇报周期。"}
                    </CardDescription>
                  </CardHeader>
                  <CardPanel className="flex flex-wrap gap-1.5 py-0">
                    {preset.cadences.map((c) => (
                      <Badge key={c.slug} size="sm" variant="secondary">
                        {c.name}
                      </Badge>
                    ))}
                  </CardPanel>
                  <CardFooter className="justify-end border-t border-border pt-3 pb-0">
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={async () => {
                        try {
                          await rpcCall(
                            "cadences.presets.install",
                            { presetId: preset.id },
                            { mutate: true },
                          );
                          await qc.invalidateQueries({ queryKey: qk.cadences() });
                          showNotice("success", `已启用模板「${preset.name}」`);
                        } catch (err) {
                          showNotice(
                            "danger",
                            errorMessage(err),
                          );
                        }
                      }}
                    >
                      {alreadyInstalled ? "重新补齐缺项" : "一键启用"}
                    </Button>
                  </CardFooter>
                </Card>
              );
            })}
          </div>
        )}
      </section>

      {/* 已启用的汇报周期 */}
      <section className="flex flex-col gap-2.5">
        <h2 className="text-sm font-semibold text-foreground">
          已启用的汇报周期（
          <span className="font-mono tabular-nums">
            {(cadencesQuery.data ?? []).length}
          </span>
          ）
        </h2>
        {(cadencesQuery.data ?? []).length === 0 ? (
          <div className="rounded-xl border border-border bg-muted/40 px-4 py-5 text-center text-xs text-muted-foreground">
            当前未启用任何汇报周期，可从上方模板库按需安装。
          </div>
        ) : (
          <Frame>
            <FramePanel className="divide-y divide-border p-0">
              {(cadencesQuery.data ?? []).map((cad) => (
                <div
                  key={cad.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-foreground">{cad.name}</span>
                      <Badge size="sm" variant={cad.enabled ? "success" : "secondary"}>
                        {cad.enabled ? "启用" : "停用"}
                      </Badge>
                    </div>
                    <div className="font-mono text-xs text-muted-foreground">
                      {cad.slug} · {cad.schedule.kind}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Switch
                      checked={cad.enabled}
                      aria-label={`切换 ${cad.name}`}
                      onCheckedChange={async (enabled) => {
                        await rpcCall(
                          "cadences.upsert",
                          { ...cad, enabled },
                          { mutate: true },
                        );
                        await qc.invalidateQueries({ queryKey: qk.cadences() });
                      }}
                    />
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={async () => {
                        await rpcCall(
                          "reports.generate",
                          { cadenceId: cad.id, submitForReview: true },
                          { mutate: true },
                        );
                        await qc.invalidateQueries({ queryKey: qk.reports() });
                        await qc.invalidateQueries({ queryKey: qk.docsList() });
                        showNotice("success", `已生成「${cad.name}」草稿`);
                      }}
                    >
                      立即生成
                    </Button>
                    <AlertDialog>
                      <AlertDialogTrigger
                        render={<Button variant="ghost" size="icon-xs" aria-label="删除周期" />}
                      >
                        <Trash2 />
                      </AlertDialogTrigger>
                      <AlertDialogPopup>
                        <AlertDialogHeader>
                          <AlertDialogTitle>删除汇报周期「{cad.name}」？</AlertDialogTitle>
                          <AlertDialogDescription>
                            已生成的历史汇报文档不会被删除。
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogClose render={<Button variant="outline" />}>
                            取消
                          </AlertDialogClose>
                          <AlertDialogClose
                            render={
                              <Button
                                variant="destructive"
                                onClick={async () => {
                                  await rpcCall(
                                    "cadences.delete",
                                    { id: cad.id, actor: "human" },
                                    { mutate: true },
                                  );
                                  await qc.invalidateQueries({ queryKey: qk.cadences() });
                                }}
                              />
                            }
                          >
                            删除
                          </AlertDialogClose>
                        </AlertDialogFooter>
                      </AlertDialogPopup>
                    </AlertDialog>
                  </div>
                </div>
              ))}
            </FramePanel>
          </Frame>
        )}
      </section>

      {/* 定时日程 */}
      <section className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">定时日程</h2>
          <Button variant="outline" size="xs" onClick={() => setSchedDialogOpen(true)}>
            <Plus />
            <span>新建日程</span>
          </Button>
        </div>
        {(schedulesQuery.data ?? []).length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>暂无定时日程</EmptyTitle>
              <EmptyDescription>
                创建周期或 Cron 唤醒任务，自动唤醒总管家或指定 Worker。
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="outline" onClick={() => setSchedDialogOpen(true)}>
                新建日程
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <Frame>
            <FramePanel className="divide-y divide-border p-0">
              {(schedulesQuery.data ?? []).map((sc) => (
                <div
                  key={sc.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-foreground">{sc.title}</span>
                      <Badge size="sm" variant={sc.status === "active" ? "success" : "secondary"}>
                        {sc.status === "active" ? "运行中" : "已暂停"}
                      </Badge>
                    </div>
                    <div className="font-mono text-xs tabular-nums text-muted-foreground">
                      {sc.kind}: {sc.expr} · 下次：{formatDateTime(sc.nextFireAt)}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Switch
                      checked={sc.status === "active"}
                      aria-label={`切换日程 ${sc.title}`}
                      onCheckedChange={async (checked) => {
                        await rpcCall(
                          "schedules.toggle",
                          {
                            id: sc.id,
                            projectId: sc.target.startsWith("project:")
                              ? sc.target.slice(8)
                              : "personal-ops",
                            status: checked ? "active" : "paused",
                          },
                          { mutate: true },
                        );
                        await qc.invalidateQueries({ queryKey: qk.schedules() });
                      }}
                    />
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={async () => {
                        await rpcCall("schedules.runNow", {
                          projectId: sc.target.startsWith("project:")
                            ? sc.target.slice(8)
                            : "personal-ops",
                        });
                        showNotice("success", `已触发日程「${sc.title}」`);
                      }}
                    >
                      <Play />
                      <span>立即运行</span>
                    </Button>
                  </div>
                </div>
              ))}
            </FramePanel>
          </Frame>
        )}
      </section>
    </div>
  );
}
