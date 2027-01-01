import type { Task } from "@pipa/protocol";
import { Sparkles, Webhook } from "lucide-react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control.tsx";
import { Sheet, SheetHeader, SheetPanel, SheetPopup, SheetTitle } from "@/components/ui/sheet.tsx";
import { cn } from "@/lib/utils.ts";
import { CreateTaskDialog } from "../components/CreateTaskDialog.tsx";
import { InboxCollectorsPanel } from "../components/InboxCollectorsPanel.tsx";
import { qk } from "../lib/query.ts";
import { rpcCall } from "../lib/rpc.ts";
import { NowDecisionsPanel } from "../components/NowDecisionsPanel.tsx";
import { useInbox, type InboxPageProps } from "./inbox/useInbox.ts";
import { InboxQueue } from "./inbox/InboxQueue.tsx";
import { InboxPlanPanel } from "./inbox/InboxPlanPanel.tsx";

export function InboxPage(props: InboxPageProps) {
  const {
    view, navigate, qc, mobilePane, setMobilePane, collectorsOpen, setCollectorsOpen,
    convertingItem, setConvertingItem, projects, roles, enabledCollectorsCount, decisionCount,
    filteredItems, generatePlanMutation, setView, hasDraftPlan, queue, plan,
  } = useInbox(props);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* 顶栏 44px 齐平 */}
      <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-3 sm:px-5">
        <div className="flex min-w-0 items-center gap-2 sm:gap-2.5">
          <h1 className="hidden shrink-0 text-sm font-semibold tracking-tight text-foreground sm:block">
            收件箱
          </h1>
          <SegmentedControl size="sm" className="min-w-0">
            <SegmentedControlItem
              className="whitespace-nowrap"
              aria-pressed={view === "plan"}
              data-pressed={view === "plan" ? "" : undefined}
              onClick={() => setView("plan")}
            >
              <span className="hidden sm:inline">线索与规划</span>
              <span className="sm:hidden">规划</span>
            </SegmentedControlItem>
            <SegmentedControlItem
              className="whitespace-nowrap"
              aria-pressed={view === "decisions"}
              data-pressed={view === "decisions" ? "" : undefined}
              onClick={() => setView("decisions")}
            >
              <span className="hidden sm:inline">待决拍板</span>
              <span className="sm:hidden">待决</span>
              {decisionCount > 0 ? (
                <Badge variant="destructive" size="sm" className="ms-1 font-mono tabular-nums">
                  {decisionCount}
                </Badge>
              ) : null}
            </SegmentedControlItem>
          </SegmentedControl>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Button variant="outline" size="sm" onClick={() => setCollectorsOpen(true)}>
            <Webhook />
            <span className="hidden sm:inline">采集源</span>
            <Badge variant="secondary" size="sm" className="font-mono tabular-nums">
              {enabledCollectorsCount}
            </Badge>
          </Button>
          {view === "plan" ? (
            <Button
              size="sm"
              loading={generatePlanMutation.isPending}
              onClick={() => generatePlanMutation.mutate()}
            >
              <Sparkles />
              <span className="hidden sm:inline">
                {hasDraftPlan ? "重新生成今日规划" : "生成今日规划"}
              </span>
              <span className="sm:hidden">规划</span>
            </Button>
          ) : null}
        </div>
      </header>

      {/* 待决提示薄条（仅 decisionCount > 0 且处于 plan 视图时展示） */}
      {view === "plan" && decisionCount > 0 ? (
        <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border bg-destructive/6 px-4 text-xs sm:px-5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="size-1.5 shrink-0 rounded-full bg-destructive" />
            <span className="truncate text-foreground">
              当前有 <span className="font-mono tabular-nums font-medium">{decisionCount}</span>{" "}
              项待决审批、受阻或待验收任务等待拍板
            </span>
          </div>
          <Button variant="ghost" size="xs" onClick={() => setView("decisions")}>
            前往待决 →
          </Button>
        </div>
      ) : null}

      {view === "decisions" ? (
        <NowDecisionsPanel onOpenInboxPlan={() => setView("plan")} />
      ) : (
        <>
          {/* 中小屏次级切换 */}
          <div className="flex shrink-0 items-center border-b border-border px-4 py-1.5 lg:hidden">
            <SegmentedControl size="sm" className="w-full">
              <SegmentedControlItem
                className="flex-1"
                aria-pressed={mobilePane === "queue"}
                data-pressed={mobilePane === "queue" ? "" : undefined}
                onClick={() => setMobilePane("queue")}
              >
                待处理队列 ({filteredItems.length})
              </SegmentedControlItem>
              <SegmentedControlItem
                className="flex-1"
                aria-pressed={mobilePane === "plan"}
                data-pressed={mobilePane === "plan" ? "" : undefined}
                onClick={() => setMobilePane("plan")}
              >
                今日规划
              </SegmentedControlItem>
            </SegmentedControl>
          </div>

          {/* 桌面双栏联动 / 小屏单栏切换 */}
          <div className="flex min-h-0 flex-1 overflow-hidden">
            <div className={cn("flex min-h-0 flex-1 lg:flex-none", mobilePane !== "queue" && "hidden lg:flex")}>
              <InboxQueue {...queue} />
            </div>
            <div className={cn("flex min-h-0 min-w-0 flex-1", mobilePane !== "plan" && "hidden lg:flex")}>
              <InboxPlanPanel {...plan} />
            </div>
          </div>
        </>
      )}

      {/* 采集源配置抽屉 */}
      <Sheet open={collectorsOpen} onOpenChange={setCollectorsOpen}>
        <SheetPopup side="right" className="w-full sm:max-w-xl">
          <SheetHeader className="border-b border-border pb-3">
            <SheetTitle>采集源与定时规划配置</SheetTitle>
          </SheetHeader>
          <SheetPanel className="pt-4">
            <InboxCollectorsPanel projects={projects} roles={roles} />
          </SheetPanel>
        </SheetPopup>
      </Sheet>

      {/* 单条线索直转任务弹窗 */}
      <CreateTaskDialog
        open={Boolean(convertingItem)}
        onOpenChange={(o) => {
          if (!o) setConvertingItem(null);
        }}
        projects={projects}
        roles={roles}
        defaultProjectId={convertingItem?.suggestedProjectId ?? undefined}
        initialTitle={convertingItem?.title}
        initialRequestText={
          convertingItem
            ? [
                convertingItem.bodyMd,
                convertingItem.externalUrl ? `\n来源链接：${convertingItem.externalUrl}` : "",
              ]
                .filter(Boolean)
                .join("\n")
                .trim()
            : undefined
        }
        initialPriority={convertingItem?.suggestedPriority}
        onCreated={async (task: Task) => {
          if (convertingItem && convertingItem.status !== "promoted") {
            try {
              await rpcCall("inbox.items.dismiss", { id: convertingItem.id }, { mutate: true });
              void qc.invalidateQueries({ queryKey: qk.inboxItemsAll() });
            } catch {
              // 任务已创建，不阻断用户跳转
            }
          }
          setConvertingItem(null);
          void navigate({ to: "/tasks/$taskId", params: { taskId: task.id } });
        }}
      />
    </div>
  );
}
