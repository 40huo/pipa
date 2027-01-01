import type { DispatchMode, InboxPlan } from "@pipa/protocol";
import { Link } from "@tanstack/react-router";
import {
  CheckCircle2,
  ChevronDown,
  FolderKanban,
  MessageSquare,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Checkbox } from "@/components/ui/checkbox.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty.tsx";
import { Frame, FrameHeader, FramePanel, FrameTitle } from "@/components/ui/frame.tsx";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { Spinner } from "@/components/ui/spinner.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { cn } from "@/lib/utils.ts";
import { InlineTitleEdit } from "../../components/InlineTitleEdit.tsx";
import { formatDateTime } from "../../lib/format.ts";
import { TASK_PRIORITY_META } from "../../lib/workflows-view.ts";
import type { useInbox } from "./useInbox.ts";

const PLAN_STATUS_META: Record<
  InboxPlan["status"],
  { label: string; variant: "warning" | "info" | "success" | "secondary" }
> = {
  draft: { label: "待确认草案", variant: "warning" },
  partially_promoted: { label: "部分已派发", variant: "info" },
  approved: { label: "已全部转化", variant: "success" },
  archived: { label: "已归档", variant: "secondary" },
};

const DISPATCH_ITEMS: Array<{ value: DispatchMode; label: string }> = [
  { value: "auto_lead", label: "主管自动派活" },
  { value: "direct_worker", label: "直派角色" },
  { value: "backlog_only", label: "仅建待办" },
];

export function InboxPlanPanel({
  setMobilePane, setExpandedItemId, setHoveredItemIds, highlightedActionId, setSelectedPlanId,
  selectedActionIds, setSelectedActionIds, actionDrafts, plansQuery, plans, newItemsCount, roleMap,
  itemMap, projectOptions, enabledRoleOptions, activePlan, planHistoryItems, generatePlanMutation,
  promoteMutation, eligibleActions, selectionStats, allEligibleSelected, groupedPlanActions,
  updateActionDraft,
}: ReturnType<typeof useInbox>["plan"]) {
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
      {plansQuery.isLoading ? (
        <div className="flex flex-col gap-3 p-5">
          <Skeleton className="h-8 w-1/2" />
          <Skeleton className="h-20 w-full rounded-xl" />
          <Skeleton className="h-40 w-full rounded-xl" />
        </div>
      ) : !activePlan ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Sparkles />
              </EmptyMedia>
              <EmptyTitle>今日尚未生成规划</EmptyTitle>
              <EmptyDescription>
                点击按钮让总管家汇总当前{" "}
                <span className="font-mono tabular-nums">{newItemsCount}</span>{" "}
                条待处理线索，自动去重并提出分项目与分阶段派发建议。
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button
                loading={generatePlanMutation.isPending}
                onClick={() => generatePlanMutation.mutate()}
              >
                <Sparkles />
                <span>生成今日规划</span>
              </Button>
            </EmptyContent>
          </Empty>
        </div>
      ) : (
        <>
          {/* 规划顶栏条 */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5 sm:px-5">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h2 className="truncate text-sm font-semibold text-foreground">
                {activePlan.title || `今日任务规划 · ${activePlan.planDate}`}
              </h2>
              <Badge variant={PLAN_STATUS_META[activePlan.status].variant} size="sm">
                {PLAN_STATUS_META[activePlan.status].label}
              </Badge>
              {plans.length > 1 ? (
                <div className="w-48 shrink-0">
                  <Select
                    items={planHistoryItems}
                    value={activePlan.id}
                    onValueChange={(v) => {
                      if (v) setSelectedPlanId(v);
                    }}
                  >
                    <SelectTrigger size="sm" aria-label="切换历史规划" className="min-w-0">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {planHistoryItems.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}
            </div>
            {activePlan.createdByThreadId ? (
              <Button
                variant="ghost"
                size="xs"
                render={
                  <Link
                    to="/chat/$threadId"
                    params={{ threadId: activePlan.createdByThreadId }}
                  />
                }
              >
                <MessageSquare />
                <span>查看总管家推理</span>
              </Button>
            ) : null}
          </div>

          {/* 规划正文 */}
          <div className="pipa-scroll-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
            <div className="flex flex-col gap-4">
              {generatePlanMutation.isPending ? (
                <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3.5 py-2.5 text-xs text-muted-foreground">
                  <Spinner className="size-3.5" />
                  <span>正在唤醒总管家整理新线索，完成后自动刷新规划列表…</span>
                </div>
              ) : null}

              {/* 总管家摘要块 */}
              <div className="rounded-lg border border-border bg-muted/40 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground">
                <div className="mb-1 font-mono text-[11px] tabular-nums text-foreground">
                  总管家归纳 · 规划日期 {activePlan.planDate} · 共{" "}
                  {activePlan.proposedActions.length} 项执行建议 · 更新于{" "}
                  {formatDateTime(activePlan.updatedAt)}
                </div>
                {activePlan.summaryMd ? (
                  <p className="whitespace-pre-wrap">{activePlan.summaryMd}</p>
                ) : null}
              </div>

              {/* 按项目聚类的规划建议 */}
              {groupedPlanActions.map((group) => (
                <Frame key={group.projectId}>
                  <FrameHeader className="flex-row items-center justify-between gap-2 px-3.5 py-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <FolderKanban className="size-3.5 shrink-0 text-muted-foreground" />
                      <FrameTitle className="truncate text-[13px]">{group.projectTitle}</FrameTitle>
                      <span className="text-[11px] text-muted-foreground">
                        主管：{group.leadName}
                      </span>
                    </div>
                    <Badge variant="secondary" size="sm" className="font-mono tabular-nums">
                      {group.actions.length} 项
                    </Badge>
                  </FrameHeader>
                  <FramePanel className="divide-y divide-border p-0">
                    {group.actions.map((action) => {
                      const draft = actionDrafts[action.id];
                      const isPromoted = Boolean(action.promotedTaskId);
                      const isSelected = !isPromoted && selectedActionIds.has(action.id);
                      const isHighlighted = highlightedActionId === action.id;
                      const prioMeta =
                        TASK_PRIORITY_META[draft?.priority ?? action.priority ?? "none"];
                      const stageCount = draft?.stages.length ?? action.stages?.length ?? 0;
                      const subtaskTotal = (draft?.stages ?? action.stages ?? []).reduce(
                        (acc, s) => acc + s.tasks.length,
                        0,
                      );

                      return (
                        <div
                          key={action.id}
                          id={`plan-action-${action.id}`}
                          onMouseEnter={() => setHoveredItemIds(new Set(action.inboxItemIds))}
                          onMouseLeave={() => setHoveredItemIds(new Set())}
                          className={cn(
                            "flex items-start gap-3 px-3.5 py-3 transition-colors",
                            isHighlighted && "bg-info/6",
                            isPromoted && "opacity-75",
                          )}
                        >
                          <div className="pt-0.5">
                            <Checkbox
                              checked={isSelected}
                              disabled={isPromoted}
                              aria-label={`勾选建议 ${action.title}`}
                              onCheckedChange={(checked) => {
                                setSelectedActionIds((prev) => {
                                  const next = new Set(prev);
                                  if (checked) next.add(action.id);
                                  else next.delete(action.id);
                                  return next;
                                });
                              }}
                            />
                          </div>

                          <div className="flex min-w-0 flex-1 flex-col gap-2">
                            {/* 行 1：标题 + 优先级 + 需拍板 / 已派发 */}
                            <div className="flex flex-wrap items-center gap-1.5">
                              {isPromoted ? (
                                <span className="text-[13px] font-medium text-foreground">
                                  {action.title}
                                </span>
                              ) : (
                                <InlineTitleEdit
                                  value={draft?.title ?? action.title}
                                  ariaLabel="编辑建议标题"
                                  className="px-1 py-0 text-[13px]"
                                  onSave={(next) =>
                                    updateActionDraft(action.id, (prev) => ({
                                      ...prev,
                                      title: next,
                                    }))
                                  }
                                />
                              )}
                              {prioMeta.label !== "无" ? (
                                <Badge variant={prioMeta.variant} size="sm">
                                  {prioMeta.label}
                                </Badge>
                              ) : null}
                              {action.needsHumanDecision && !isPromoted ? (
                                <Badge variant="warning" size="sm">
                                  需拍板
                                </Badge>
                              ) : null}
                              {isPromoted && action.promotedTaskId ? (
                                <Link
                                  to="/tasks/$taskId"
                                  params={{ taskId: action.promotedTaskId }}
                                  className="ms-auto inline-flex items-center gap-1 no-underline"
                                >
                                  <Badge variant="success" size="sm">
                                    <CheckCircle2 className="size-3" />
                                    <span>已派发 · 查看任务</span>
                                  </Badge>
                                </Link>
                              ) : null}
                            </div>

                            {/* 行 2：关联线索芯片 */}
                            {action.inboxItemIds.length > 0 ? (
                              <div className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                                <span>来自 {action.inboxItemIds.length} 条线索：</span>
                                {action.inboxItemIds.map((itemId) => {
                                  const srcItem = itemMap.get(itemId);
                                  const chipText = srcItem?.sourceRef || srcItem?.title || itemId.slice(0, 8);
                                  return (
                                    <button
                                      key={itemId}
                                      type="button"
                                      onClick={() => {
                                        setExpandedItemId(itemId);
                                        setMobilePane("queue");
                                        const el = document.getElementById(`inbox-item-${itemId}`);
                                        el?.scrollIntoView({ behavior: "smooth", block: "center" });
                                      }}
                                      className="inline-flex max-w-[180px] cursor-pointer items-center truncate rounded border border-border bg-muted/50 px-1.5 py-0.5 font-mono text-[10px] text-foreground hover:bg-accent"
                                    >
                                      {chipText}
                                    </button>
                                  );
                                })}
                              </div>
                            ) : null}

                            {/* 行 3：推荐理由 */}
                            {action.reason ? (
                              <p className="text-xs text-muted-foreground">
                                理由：{action.reason}
                              </p>
                            ) : null}

                            {/* 行 4：可就地调整的派发参数 */}
                            {!isPromoted && draft ? (
                              <div className="flex flex-wrap items-center gap-1.5">
                                <div className="w-36 shrink-0">
                                  <Select
                                    items={projectOptions}
                                    value={draft.projectId}
                                    onValueChange={(v) => {
                                      if (v) {
                                        updateActionDraft(action.id, (prev) => ({
                                          ...prev,
                                          projectId: v,
                                        }));
                                      }
                                    }}
                                  >
                                    <SelectTrigger size="sm" aria-label="归属项目" className="min-w-0">
                                      <SelectValue />
                                    </SelectTrigger>
                                    <SelectPopup>
                                      {projectOptions.map((opt) => (
                                        <SelectItem key={opt.value} value={opt.value}>
                                          {opt.label}
                                        </SelectItem>
                                      ))}
                                    </SelectPopup>
                                  </Select>
                                </div>

                                <div className="w-36 shrink-0">
                                  <Select
                                    items={DISPATCH_ITEMS}
                                    value={draft.dispatchMode}
                                    onValueChange={(v) => {
                                      if (v) {
                                        updateActionDraft(action.id, (prev) => ({
                                          ...prev,
                                          dispatchMode: v,
                                        }));
                                      }
                                    }}
                                  >
                                    <SelectTrigger size="sm" aria-label="派发方式" className="min-w-0">
                                      <SelectValue />
                                    </SelectTrigger>
                                    <SelectPopup>
                                      {DISPATCH_ITEMS.map((opt) => (
                                        <SelectItem key={opt.value} value={opt.value}>
                                          {opt.label}
                                        </SelectItem>
                                      ))}
                                    </SelectPopup>
                                  </Select>
                                </div>

                                {draft.dispatchMode === "direct_worker" ? (
                                  <div className="w-36 shrink-0">
                                    <Select
                                      items={enabledRoleOptions}
                                      value={draft.roleId ?? ""}
                                      onValueChange={(v) => {
                                        if (v) {
                                          updateActionDraft(action.id, (prev) => ({
                                            ...prev,
                                            roleId: v,
                                          }));
                                        }
                                      }}
                                    >
                                      <SelectTrigger size="sm" aria-label="指定角色" className="min-w-0">
                                        <SelectValue placeholder="选择角色…" />
                                      </SelectTrigger>
                                      <SelectPopup>
                                        {enabledRoleOptions.map((opt) => (
                                          <SelectItem key={opt.value} value={opt.value}>
                                            {opt.label}
                                          </SelectItem>
                                        ))}
                                      </SelectPopup>
                                    </Select>
                                  </div>
                                ) : null}
                              </div>
                            ) : null}

                            {/* 行 5：主/子任务分阶段拆分预览 */}
                            {stageCount > 0 && draft ? (
                              <Collapsible defaultOpen className="rounded-lg border border-border bg-muted/25">
                                <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5">
                                  <CollapsibleTrigger className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-foreground">
                                    <ChevronDown className="size-3.5 text-muted-foreground" />
                                    <span className="font-mono tabular-nums">
                                      含 {subtaskTotal} 个子任务 · {stageCount} 个阶段
                                    </span>
                                  </CollapsibleTrigger>
                                  {!isPromoted ? (
                                    <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                                      <span>保留拆分</span>
                                      <Switch
                                        checked={draft.keepStages}
                                        aria-label="保留分阶段拆分"
                                        onCheckedChange={(checked) =>
                                          updateActionDraft(action.id, (prev) => ({
                                            ...prev,
                                            keepStages: checked,
                                          }))
                                        }
                                      />
                                    </label>
                                  ) : null}
                                </div>
                                <CollapsiblePanel className="border-t border-border px-2.5 py-2">
                                  <div
                                    className={cn(
                                      "flex flex-col gap-1.5",
                                      !draft.keepStages && "opacity-45",
                                    )}
                                  >
                                    {draft.stages.map((st, sIdx) => (
                                      <div key={`${action.id}-s-${st.stage}-${sIdx}`} className="flex flex-col gap-1">
                                        {st.tasks.map((sub, tIdx) => (
                                          <div
                                            key={`${action.id}-s-${st.stage}-t-${tIdx}`}
                                            className="flex flex-wrap items-center justify-between gap-2 text-xs"
                                          >
                                            <div className="flex min-w-0 items-center gap-1.5">
                                              <Badge
                                                variant="outline"
                                                size="sm"
                                                className="font-mono shrink-0"
                                              >
                                                S{st.stage}
                                              </Badge>
                                              <span className="truncate text-foreground">
                                                {sub.title}
                                              </span>
                                              {sub.roleId ? (
                                                <span className="shrink-0 text-[11px] text-muted-foreground">
                                                  · {roleMap.get(sub.roleId)?.name ?? sub.roleId}
                                                </span>
                                              ) : null}
                                            </div>
                                            {!isPromoted ? (
                                              <button
                                                type="button"
                                                onClick={() =>
                                                  updateActionDraft(action.id, (prev) => ({
                                                    ...prev,
                                                    stages: prev.stages.map((sg, idx1) =>
                                                      idx1 !== sIdx
                                                        ? sg
                                                        : {
                                                            ...sg,
                                                            tasks: sg.tasks.map((tk, idx2) =>
                                                              idx2 !== tIdx
                                                                ? tk
                                                                : {
                                                                    ...tk,
                                                                    requiresHumanReview:
                                                                      !tk.requiresHumanReview,
                                                                  },
                                                            ),
                                                          },
                                                    ),
                                                  }))
                                                }
                                                className="cursor-pointer"
                                                title="点击切换人工终审卡点"
                                              >
                                                <Badge
                                                  variant={sub.requiresHumanReview ? "warning" : "secondary"}
                                                  size="sm"
                                                >
                                                  <ShieldCheck className="size-3" />
                                                  <span>
                                                    {sub.requiresHumanReview
                                                      ? "需人工终审"
                                                      : "主管可验收"}
                                                  </span>
                                                </Badge>
                                              </button>
                                            ) : sub.requiresHumanReview ? (
                                              <Badge variant="warning" size="sm">
                                                需人工终审
                                              </Badge>
                                            ) : null}
                                          </div>
                                        ))}
                                      </div>
                                    ))}
                                  </div>
                                </CollapsiblePanel>
                              </Collapsible>
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                  </FramePanel>
                </Frame>
              ))}
            </div>
          </div>

          {/* 底部固定批量转化操作栏 */}
          {eligibleActions.length > 0 ? (
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-border bg-card px-4 py-2.5 sm:px-5">
              <div className="flex items-center gap-2.5 text-xs">
                <Checkbox
                  checked={allEligibleSelected}
                  aria-label="全选待转化建议"
                  onCheckedChange={(checked) => {
                    if (checked) {
                      setSelectedActionIds(new Set(eligibleActions.map((a) => a.id)));
                    } else {
                      setSelectedActionIds(new Set());
                    }
                  }}
                />
                <span className="font-mono tabular-nums text-muted-foreground">
                  已选 {selectionStats.selectedCount}/{selectionStats.totalEligible} 项（将创建{" "}
                  {selectionStats.mainTaskCount} 个主任务
                  {selectionStats.subtaskCount > 0 ? `、${selectionStats.subtaskCount} 个子任务` : ""}
                  ，涉及 {selectionStats.itemCount} 条线索）
                </span>
              </div>
              <Button
                size="sm"
                disabled={selectionStats.selectedCount === 0}
                loading={promoteMutation.isPending}
                onClick={() => promoteMutation.mutate()}
              >
                <span>一键转化并派发 ({selectionStats.selectedCount})</span>
              </Button>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
