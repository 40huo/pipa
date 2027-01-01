// 收件箱工作台（/inbox · 左栏 Triage Queue + 右栏总管家今日规划 + 内嵌待决拍板 + 采集源抽屉）
import type {
  AgentRole,
  DispatchMode,
  InboxItem,
  InboxPlan,
  InboxSource,
  InboxStatus,
  PlanAction,
  Project,
  Task,
} from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  ArchiveX,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  FolderKanban,
  Inbox,
  MessageSquare,
  Plus,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Webhook,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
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
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group.tsx";
import { Kbd } from "@/components/ui/kbd.tsx";
import { Popover, PopoverPopup, PopoverTrigger } from "@/components/ui/popover.tsx";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control.tsx";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Sheet, SheetHeader, SheetPanel, SheetPopup, SheetTitle } from "@/components/ui/sheet.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { Spinner } from "@/components/ui/spinner.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { toastManager } from "@/components/ui/toast.tsx";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip.tsx";
import { cn } from "@/lib/utils.ts";
import { CodeBlock } from "../components/CodeBlock.tsx";
import { CreateTaskDialog } from "../components/CreateTaskDialog.tsx";
import { InboxCollectorsPanel } from "../components/InboxCollectorsPanel.tsx";
import { InlineTitleEdit } from "../components/InlineTitleEdit.tsx";
import { formatDateTime, formatRelativeTime } from "../lib/format.ts";
import { api, qk } from "../lib/query.ts";
import { rpcCall } from "../lib/rpc.ts";
import {
  buildPlanPromotionPayload,
  buildSnoozePresetTs,
  computeDecisionCount,
  computePlanSelectionStats,
  countEnabledCollectors,
  createPlanActionDraft,
  extractFirstHttpUrl,
  getEligiblePlanActions,
  INBOX_SOURCE_LABEL,
  type PlanActionDraft,
  type SnoozePreset,
  TASK_PRIORITY_META,
} from "../lib/workflows-view.ts";
import { NowDecisionsPanel } from "../components/NowDecisionsPanel.tsx";

interface InboxPageProps {
  view?: "plan" | "decisions";
  initialItemId?: string;
  initialPlanId?: string;
  initialCollectorsOpen?: boolean;
}

const STATUS_ITEMS: Array<{ value: InboxStatus | "__all__"; label: string }> = [
  { value: "new", label: "待处理" },
  { value: "planned", label: "已进规划" },
  { value: "snoozed", label: "已延后" },
  { value: "promoted", label: "已转化" },
  { value: "dismissed", label: "已忽略" },
  { value: "__all__", label: "全部状态" },
];

const SOURCE_ITEMS: Array<{ value: InboxSource | "__all__"; label: string }> = [
  { value: "__all__", label: "全部来源" },
  { value: "scheduled_agent", label: "定时采集" },
  { value: "webhook", label: "Webhook" },
  { value: "im_channel", label: "IM 通道" },
  { value: "email", label: "邮件" },
  { value: "manual", label: "手动" },
];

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

const SNOOZE_PRESETS: Array<{ key: SnoozePreset; label: string }> = [
  { key: "2h", label: "2 小时后" },
  { key: "today18", label: "今天 18:00" },
  { key: "tomorrow09", label: "明早 09:00" },
  { key: "nextMonday09", label: "下周一 09:00" },
];

export function InboxPage({
  view = "plan",
  initialItemId,
  initialPlanId,
  initialCollectorsOpen = false,
}: InboxPageProps) {
  const navigate = useNavigate();
  const qc = useQueryClient();

  const [mobilePane, setMobilePane] = useState<"queue" | "plan">("queue");
  const [collectorsOpen, setCollectorsOpen] = useState(initialCollectorsOpen);
  const [statusFilter, setStatusFilter] = useState<InboxStatus | "__all__">("new");
  const [sourceFilter, setSourceFilter] = useState<InboxSource | "__all__">("__all__");
  const [quickInput, setQuickInput] = useState("");
  const [expandedItemId, setExpandedItemId] = useState<string | null>(initialItemId ?? null);
  const [hoveredItemIds, setHoveredItemIds] = useState<Set<string>>(new Set());
  const [highlightedActionId, setHighlightedActionId] = useState<string | null>(null);
  const [selectedPlanId, setSelectedPlanId] = useState<string>(initialPlanId ?? "");
  const [selectedActionIds, setSelectedActionIds] = useState<Set<string>>(new Set());
  const [actionDrafts, setActionDrafts] = useState<Record<string, PlanActionDraft>>({});
  const [convertingItem, setConvertingItem] = useState<InboxItem | null>(null);

  useEffect(() => {
    if (initialCollectorsOpen) setCollectorsOpen(true);
  }, [initialCollectorsOpen]);

  useEffect(() => {
    if (initialItemId) setExpandedItemId(initialItemId);
  }, [initialItemId]);

  useEffect(() => {
    if (initialPlanId) setSelectedPlanId(initialPlanId);
  }, [initialPlanId]);

  const nowQuery = useQuery({ queryKey: qk.now(), queryFn: api.now });
  const projectsQuery = useQuery({ queryKey: qk.projects(), queryFn: api.projects });
  const rolesQuery = useQuery({ queryKey: qk.roles(), queryFn: api.roles });
  const collectorsQuery = useQuery({
    queryKey: qk.inboxCollectors(),
    queryFn: api.inboxCollectors,
  });
  const itemsAllQuery = useQuery({
    queryKey: qk.inboxItems(),
    queryFn: () => api.inboxItems(),
  });
  const plansQuery = useQuery({
    queryKey: qk.inboxPlans(),
    queryFn: () => api.inboxPlans(),
  });

  const projects: Project[] = projectsQuery.data ?? [];
  const roles: AgentRole[] = rolesQuery.data ?? [];
  const allItems: InboxItem[] = itemsAllQuery.data ?? [];
  const plans: InboxPlan[] = plansQuery.data ?? [];
  const collectors = collectorsQuery.data ?? [];

  const enabledCollectorsCount = useMemo(
    () => countEnabledCollectors(collectors),
    [collectors],
  );
  const decisionCount = useMemo(() => computeDecisionCount(nowQuery.data), [nowQuery.data]);
  const newItemsCount = useMemo(
    () => allItems.filter((i) => i.status === "new").length,
    [allItems],
  );

  const projectMap = useMemo(() => {
    const map = new Map<string, Project>();
    for (const p of projects) map.set(p.id, p);
    return map;
  }, [projects]);

  const roleMap = useMemo(() => {
    const map = new Map<string, AgentRole>();
    for (const r of roles) map.set(r.id, r);
    return map;
  }, [roles]);

  const itemMap = useMemo(() => {
    const map = new Map<string, InboxItem>();
    for (const i of allItems) map.set(i.id, i);
    return map;
  }, [allItems]);

  const projectOptions = useMemo(
    () => projects.map((p) => ({ value: p.id, label: p.title })),
    [projects],
  );

  const enabledRoleOptions = useMemo(
    () =>
      roles
        .filter((r) => r.enabled)
        .map((r) => ({
          value: r.id,
          label: r.kind === "concierge" ? `${r.name}（总管家）` : r.name,
        })),
    [roles],
  );

  // 当前选中的规划（默认最新一条）
  const activePlan = useMemo<InboxPlan | null>(() => {
    if (plans.length === 0) return null;
    if (selectedPlanId) {
      const found = plans.find((p) => p.id === selectedPlanId);
      if (found) return found;
    }
    return plans[0] ?? null;
  }, [plans, selectedPlanId]);

  const planHistoryItems = useMemo(
    () =>
      plans.map((p) => ({
        value: p.id,
        label: `${p.planDate} · ${p.title}`,
      })),
    [plans],
  );

  // 构建条目 → 所属当前规划建议编号映射
  const itemToActionMeta = useMemo(() => {
    const map = new Map<string, { actionId: string; index: number }>();
    if (!activePlan) return map;
    activePlan.proposedActions.forEach((act, idx) => {
      for (const itemId of act.inboxItemIds) {
        map.set(itemId, { actionId: act.id, index: idx + 1 });
      }
    });
    return map;
  }, [activePlan]);

  // 切换规划或规划数据更新时，初始化未转化建议的草稿与默认全选
  useEffect(() => {
    if (!activePlan) {
      setActionDrafts({});
      setSelectedActionIds(new Set());
      return;
    }
    const nextDrafts: Record<string, PlanActionDraft> = {};
    const eligibleIds = new Set<string>();
    const fallbackProject = projects.find((p) => p.status === "active")?.id ?? "personal-ops";
    for (const action of activePlan.proposedActions) {
      nextDrafts[action.id] = createPlanActionDraft(action, itemMap, fallbackProject);
      if (!action.promotedTaskId) {
        eligibleIds.add(action.id);
      }
    }
    setActionDrafts(nextDrafts);
    setSelectedActionIds(eligibleIds);
  }, [activePlan?.id, activePlan?.updatedAt, projects.length]);

  const filteredItems = useMemo(() => {
    return allItems.filter((item) => {
      if (statusFilter !== "__all__" && item.status !== statusFilter) return false;
      if (sourceFilter !== "__all__" && item.sourceKind !== sourceFilter) return false;
      return true;
    });
  }, [allItems, statusFilter, sourceFilter]);

  const quickCreateMutation = useMutation({
    mutationFn: (rawText: string) => {
      const text = rawText.trim();
      const url = extractFirstHttpUrl(text);
      return rpcCall(
        "inbox.items.create",
        {
          title: text.slice(0, 120),
          bodyMd: text.length > 120 ? text : "",
          ...(url ? { externalUrl: url } : {}),
        },
        { mutate: true },
      );
    },
    onSuccess: () => {
      setQuickInput("");
      void qc.invalidateQueries({ queryKey: qk.inboxItemsAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      toastManager.add({ title: "已投入收件箱", type: "success" });
    },
    onError: (err) =>
      toastManager.add({
        title: err instanceof Error ? err.message : String(err),
        type: "error",
      }),
  });

  const snoozeMutation = useMutation({
    mutationFn: (input: { id: string; snoozeUntil: number }) =>
      rpcCall("inbox.items.snooze", input, { mutate: true }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.inboxItemsAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      toastManager.add({ title: "已延后处理", type: "info" });
    },
  });

  const dismissMutation = useMutation({
    mutationFn: (id: string) => rpcCall("inbox.items.dismiss", { id }, { mutate: true }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.inboxItemsAll() });
      void qc.invalidateQueries({ queryKey: qk.inboxPlansAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      toastManager.add({ title: "已忽略该条线索（记录已保留）", type: "info" });
    },
  });

  const restoreMutation = useMutation({
    mutationFn: (id: string) =>
      rpcCall("inbox.items.updateStatus", { id, status: "new" }, { mutate: true }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.inboxItemsAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      toastManager.add({ title: "已恢复为待处理", type: "success" });
    },
  });

  const generatePlanMutation = useMutation({
    mutationFn: () => rpcCall("inbox.plans.generate", {}, { mutate: true }),
    onSuccess: (job) => {
      void qc.invalidateQueries({ queryKey: qk.inboxPlansAll() });
      if (!job.queued) {
        toastManager.add({ title: "当前暂无新的待处理线索可规划", type: "info" });
        return;
      }
      toastManager.add({
        title: "已唤醒总管家生成今日规划",
        description: `正在整理 ${job.itemIds?.length ?? 0} 条线索，完成后自动更新`,
        type: "success",
      });
      setMobilePane("plan");
    },
    onError: (err) =>
      toastManager.add({
        title: err instanceof Error ? err.message : String(err),
        type: "error",
      }),
  });

  const promoteMutation = useMutation({
    mutationFn: () => {
      if (!activePlan) throw new Error("暂无可转化的规划草案");
      const payload = buildPlanPromotionPayload(activePlan, actionDrafts, selectedActionIds);
      if (payload.actions.length === 0) throw new Error("请至少勾选一项建议");
      return rpcCall("inbox.plans.promote", payload, { mutate: true });
    },
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: qk.inboxPlansAll() });
      void qc.invalidateQueries({ queryKey: qk.inboxItemsAll() });
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      toastManager.add({
        title: `已转化并派发 ${res.tasks.length} 个任务`,
        description: "左侧对应线索已更新状态",
        type: "success",
      });
    },
    onError: (err) =>
      toastManager.add({
        title: "转化失败",
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      }),
  });

  const eligibleActions = useMemo(() => getEligiblePlanActions(activePlan), [activePlan]);
  const selectionStats = useMemo(
    () => computePlanSelectionStats(activePlan, actionDrafts, selectedActionIds),
    [activePlan, actionDrafts, selectedActionIds],
  );
  const allEligibleSelected =
    eligibleActions.length > 0 && selectionStats.selectedCount === eligibleActions.length;

  // 按项目聚类展示规划建议
  const groupedPlanActions = useMemo(() => {
    if (!activePlan) return [];
    const groups = new Map<string, PlanAction[]>();
    for (const action of activePlan.proposedActions) {
      const draftProj = actionDrafts[action.id]?.projectId;
      const pid = draftProj || action.projectId || "personal-ops";
      const arr = groups.get(pid) ?? [];
      arr.push(action);
      groups.set(pid, arr);
    }
    return [...groups.entries()].map(([projectId, actions]) => {
      const proj = projectMap.get(projectId);
      const lead = proj?.leadRoleId && proj.leadRoleId !== "concierge"
        ? (roleMap.get(proj.leadRoleId)?.name ?? proj.leadRoleId)
        : "总管家";
      return {
        projectId,
        projectTitle: proj?.title ?? projectId,
        leadName: lead,
        actions,
      };
    });
  }, [activePlan, actionDrafts, projectMap, roleMap]);

  const updateActionDraft = (actionId: string, updater: (prev: PlanActionDraft) => PlanActionDraft) => {
    setActionDrafts((prev) => {
      const cur = prev[actionId];
      if (!cur) return prev;
      return { ...prev, [actionId]: updater(cur) };
    });
  };

  const setView = (next: "plan" | "decisions") => {
    void navigate({ to: "/inbox", search: { view: next } });
  };

  const hasDraftPlan = activePlan?.status === "draft" || activePlan?.status === "partially_promoted";

  const renderQueuePane = () => (
    <section className="flex min-h-0 flex-1 flex-col bg-background lg:w-[400px] lg:flex-none lg:shrink-0 lg:border-r lg:border-border xl:w-[448px]">
      {/* 快速投入输入框 */}
      <div className="shrink-0 border-b border-border p-2.5">
        <InputGroup className="h-8">
          <InputGroupAddon align="inline-start">
            <Plus className="size-3.5 text-muted-foreground" />
          </InputGroupAddon>
          <InputGroupInput
            value={quickInput}
            onChange={(e) => setQuickInput(e.target.value)}
            placeholder="快速投入线索、贴入链接或想法，回车入箱…"
            aria-label="快速投入线索"
            className="h-8 text-xs"
            disabled={quickCreateMutation.isPending}
            onKeyDown={(e) => {
              if (e.key === "Enter" && quickInput.trim()) {
                e.preventDefault();
                quickCreateMutation.mutate(quickInput);
              }
            }}
          />
          <InputGroupAddon align="inline-end">
            <Kbd>↵</Kbd>
          </InputGroupAddon>
        </InputGroup>
      </div>

      {/* 紧凑筛选栏 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-2.5 py-2">
        <div className="w-28 shrink-0">
          <Select
            items={STATUS_ITEMS}
            value={statusFilter}
            onValueChange={(v) => {
              if (v) setStatusFilter(v as InboxStatus | "__all__");
            }}
          >
            <SelectTrigger size="sm" aria-label="按状态筛选线索" className="min-w-0">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {STATUS_ITEMS.map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>

        <div className="flex items-center gap-1.5">
          <div className="w-28 shrink-0">
            <Select
              items={SOURCE_ITEMS}
              value={sourceFilter}
              onValueChange={(v) => {
                if (v) setSourceFilter(v as InboxSource | "__all__");
              }}
            >
              <SelectTrigger size="sm" aria-label="按来源筛选线索" className="min-w-0">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {SOURCE_ITEMS.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          <Badge variant="secondary" size="sm" className="font-mono tabular-nums">
            {filteredItems.length}
          </Badge>
        </div>
      </div>

      {/* 线索列表 */}
      <div className="pipa-scroll-thin min-h-0 flex-1 overflow-y-auto">
        {itemsAllQuery.isLoading ? (
          <div className="flex flex-col gap-2 p-3">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : filteredItems.length === 0 ? (
          <Empty className="py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Inbox />
              </EmptyMedia>
              <EmptyTitle>
                {statusFilter === "new" ? "收件箱已清空" : "当前筛选下暂无线索"}
              </EmptyTitle>
              <EmptyDescription>
                新采集或手动投入的线索会出现在这里。
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="outline" size="sm" onClick={() => setCollectorsOpen(true)}>
                <Webhook />
                <span>配置采集源</span>
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <div className="divide-y divide-border">
            {filteredItems.map((item) => {
              const isExpanded = expandedItemId === item.id;
              const isHovered = hoveredItemIds.has(item.id);
              const linkedAction = itemToActionMeta.get(item.id);
              const projTitle = item.suggestedProjectId
                ? (projectMap.get(item.suggestedProjectId)?.title ?? item.suggestedProjectId)
                : null;

              return (
                <div
                  key={item.id}
                  id={`inbox-item-${item.id}`}
                  className={cn(
                    "px-3 py-2.5 transition-colors hover:bg-accent/40",
                    isHovered && "border-l-2 border-l-info bg-info/6 pl-2.5",
                  )}
                >
                  {/* 行 1：来源 + 引用 + 信任边界 + 时间 */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="outline" size="sm">
                      {INBOX_SOURCE_LABEL[item.sourceKind]}
                    </Badge>
                    {item.sourceRef ? (
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {item.sourceRef}
                      </span>
                    ) : null}
                    {item.trustLevel === "human" ? (
                      <Badge variant="secondary" size="sm">
                        人工
                      </Badge>
                    ) : (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Badge variant="warning" size="sm">
                              <ShieldAlert className="size-3" />
                              <span>外部来源</span>
                            </Badge>
                          }
                        />
                        <TooltipPopup>
                          外部入站数据仅作参考，不可直接绕过审批触发高危操作
                        </TooltipPopup>
                      </Tooltip>
                    )}
                    <span className="ms-auto font-mono text-[11px] tabular-nums text-muted-foreground">
                      {item.status === "snoozed" && item.snoozeUntil
                        ? `延后至 ${formatDateTime(item.snoozeUntil)}`
                        : formatRelativeTime(item.createdAt)}
                    </span>
                  </div>

                  {/* 行 2：标题与摘要 */}
                  <button
                    type="button"
                    onClick={() => setExpandedItemId(isExpanded ? null : item.id)}
                    className="mt-1 flex w-full cursor-pointer flex-col gap-0.5 text-left"
                  >
                    <div className="flex items-start gap-1">
                      {isExpanded ? (
                        <ChevronDown className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <ChevronRight className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span className="line-clamp-1 text-[13px] font-medium leading-snug text-foreground">
                        {item.title}
                      </span>
                    </div>
                    {!isExpanded && item.bodyMd ? (
                      <span className="line-clamp-2 pl-4.5 text-xs text-muted-foreground">
                        {item.bodyMd}
                      </span>
                    ) : null}
                  </button>

                  {/* 展开详情 */}
                  {isExpanded ? (
                    <div className="mt-2 flex flex-col gap-2 pl-4.5">
                      {item.bodyMd ? (
                        <div className="whitespace-pre-wrap rounded-md border border-border bg-muted/35 p-2.5 text-xs text-foreground">
                          {item.bodyMd}
                        </div>
                      ) : null}
                      {item.externalUrl ? (
                        <a
                          href={item.externalUrl}
                          title={item.externalUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex w-fit items-center gap-1 font-mono text-[11px] text-info-foreground hover:underline"
                        >
                          <ExternalLink className="size-3 shrink-0" />
                          <span className="max-w-[280px] truncate">{item.externalUrl}</span>
                        </a>
                      ) : null}
                      {item.rawPayload !== null && item.rawPayload !== undefined ? (
                        <CodeBlock
                          code={
                            typeof item.rawPayload === "string"
                              ? item.rawPayload
                              : JSON.stringify(item.rawPayload, null, 2)
                          }
                          language="json"
                          maxLines={10}
                        />
                      ) : null}
                    </div>
                  ) : null}

                  {/* 行 3：归属与快捷动作 */}
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 pl-4.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {projTitle ? (
                        <Badge variant="secondary" size="sm">
                          {projTitle}
                        </Badge>
                      ) : null}
                      {linkedAction ? (
                        <button
                          type="button"
                          onClick={() => {
                            setHighlightedActionId(linkedAction.actionId);
                            setMobilePane("plan");
                            const el = document.getElementById(
                              `plan-action-${linkedAction.actionId}`,
                            );
                            el?.scrollIntoView({ behavior: "smooth", block: "center" });
                          }}
                          className="cursor-pointer font-mono text-[11px] text-info-foreground hover:underline"
                        >
                          #已归入建议 {linkedAction.index}
                        </button>
                      ) : null}
                      {item.promotedTaskId ? (
                        <Link
                          to="/tasks/$taskId"
                          params={{ taskId: item.promotedTaskId }}
                          className="inline-flex items-center gap-0.5 font-mono text-[11px] text-success-foreground no-underline hover:underline"
                        >
                          <span>已转任务</span>
                          <ArrowRight className="size-3" />
                        </Link>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 items-center gap-0.5">
                      {item.status !== "promoted" && (
                        <>
                          <Button
                            variant="outline"
                            size="xs"
                            onClick={() => setConvertingItem(item)}
                          >
                            直转任务
                          </Button>
                          {item.status === "new" || item.status === "planned" ? (
                            <Popover>
                              <PopoverTrigger
                                render={
                                  <Button variant="ghost" size="icon-xs" aria-label="延后处理" />
                                }
                              >
                                <Clock />
                              </PopoverTrigger>
                              <PopoverPopup align="end" className="w-40 p-1">
                                <div className="flex flex-col gap-0.5">
                                  {SNOOZE_PRESETS.map((preset) => (
                                    <button
                                      key={preset.key}
                                      type="button"
                                      onClick={() =>
                                        snoozeMutation.mutate({
                                          id: item.id,
                                          snoozeUntil: buildSnoozePresetTs(preset.key),
                                        })
                                      }
                                      className="flex cursor-pointer items-center rounded-md px-2.5 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
                                    >
                                      {preset.label}
                                    </button>
                                  ))}
                                </div>
                              </PopoverPopup>
                            </Popover>
                          ) : null}
                          {item.status === "dismissed" || item.status === "snoozed" ? (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    aria-label="恢复待处理"
                                    onClick={() => restoreMutation.mutate(item.id)}
                                  />
                                }
                              >
                                <RotateCcw />
                              </TooltipTrigger>
                              <TooltipPopup>恢复待处理</TooltipPopup>
                            </Tooltip>
                          ) : (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    aria-label="忽略线索"
                                    onClick={() => dismissMutation.mutate(item.id)}
                                  />
                                }
                              >
                                <ArchiveX />
                              </TooltipTrigger>
                              <TooltipPopup>忽略（保留历史记录）</TooltipPopup>
                            </Tooltip>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );

  const renderPlanPane = () => (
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
                                          dispatchMode: v as DispatchMode,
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
              {renderQueuePane()}
            </div>
            <div className={cn("flex min-h-0 min-w-0 flex-1", mobilePane !== "plan" && "hidden lg:flex")}>
              {renderPlanPane()}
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
