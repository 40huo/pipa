// 跨任务/项目/自动化页复用的通用条件与时间唤醒规则列表（Coss UI）
import type { AgentRole, Project, Task, Wakeup, WakeupCondition, WakeupEvent, WakeupTarget } from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  AlertTriangle,
  Bell,
  ChevronDown,
  ChevronRight,
  Plus,
  Search,
  Zap,
} from "lucide-react";
import { useMemo, useState } from "react";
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
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty.tsx";
import { Frame, FramePanel } from "@/components/ui/frame.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group.tsx";
import { Popover, PopoverClose, PopoverPopup, PopoverTrigger } from "@/components/ui/popover.tsx";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control.tsx";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { toastManager } from "@/components/ui/toast.tsx";
import { cn } from "@/lib/utils.ts";
import { formatDateTime } from "../lib/format.ts";
import { api, qk } from "../lib/query.ts";
import { rpcCall } from "../lib/rpc.ts";
import {
  formatExpiryCountdown,
  formatRemainingDuration,
  getWakeupTypeLabel,
  summarizeWakeupConditionProgress,
  WAKEUP_STATUS_META,
} from "../lib/workflows-view.ts";
import { CodeBlock } from "./CodeBlock.tsx";
import { CreateWakeupDialog } from "./CreateWakeupDialog.tsx";

interface WakeupListProps {
  scope?: {
    taskId?: string;
    projectId?: string;
  };
  compact?: boolean;
  projects: Project[];
  roles: AgentRole[];
  tasks: Task[];
  defaultParentTaskId?: string;
  hasChildren?: boolean;
  availableWatchIds?: Array<{ id: string; label: string }>;
  hideCreateButton?: boolean;
  externalCreateOpen?: boolean;
  onExternalCreateOpenChange?: (open: boolean) => void;
}

const TYPE_FILTER_ITEMS = [
  { value: "__all__", label: "全部类型" },
  { value: "until_tasks", label: "等待任务" },
  { value: "until_children_done", label: "等待子任务阶段" },
  { value: "one_shot", label: "定时一次" },
  { value: "recurring", label: "周期循环" },
  { value: "until_url_watch", label: "外部 URL" },
];

const EVENT_KIND_META: Record<WakeupEvent["kind"], { label: string; variant: "success" | "secondary" | "warning" }> = {
  fired: { label: "已触发", variant: "success" },
  cancelled: { label: "已取消", variant: "secondary" },
  expired: { label: "已过期", variant: "warning" },
};

function WakeupEventsPanel({ wakeupId }: { wakeupId: string }) {
  const eventsQuery = useQuery({
    queryKey: qk.wakeupEvents(wakeupId),
    queryFn: () => api.wakeupEvents(wakeupId),
  });

  if (eventsQuery.isLoading) {
    return <Skeleton className="h-10 w-full" />;
  }
  const events = eventsQuery.data ?? [];
  if (events.length === 0) {
    return <p className="text-xs text-muted-foreground">暂无触发或状态变更事件。</p>;
  }
  return (
    <div className="flex flex-col gap-2">
      {events.map((ev) => (
        <div key={ev.id} className="flex flex-col gap-1.5 rounded-md border border-border bg-background p-2.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <Badge variant={EVENT_KIND_META[ev.kind].variant} size="sm">
              {EVENT_KIND_META[ev.kind].label}
            </Badge>
            <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
              {formatDateTime(ev.createdAt)}
            </span>
          </div>
          {ev.facts && Object.keys(ev.facts).length > 0 ? (
            <CodeBlock code={JSON.stringify(ev.facts, null, 2)} language="json" maxLines={8} />
          ) : null}
        </div>
      ))}
    </div>
  );
}

export function WakeupList({
  scope,
  compact = false,
  projects,
  roles,
  tasks,
  defaultParentTaskId,
  hasChildren = false,
  availableWatchIds = [],
  hideCreateButton = false,
  externalCreateOpen,
  onExternalCreateOpenChange,
}: WakeupListProps) {
  const qc = useQueryClient();
  const [statusTab, setStatusTab] = useState<"active" | "fired" | "ended" | "all">(
    compact ? "all" : "active",
  );
  const [typeFilter, setTypeFilter] = useState("__all__");
  const [search, setSearch] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [internalCreateOpen, setInternalCreateOpen] = useState(false);

  const createOpen = externalCreateOpen ?? internalCreateOpen;
  const setCreateOpen = (next: boolean) => {
    if (onExternalCreateOpenChange) onExternalCreateOpenChange(next);
    setInternalCreateOpen(next);
  };

  const wakeupsQuery = useQuery({
    queryKey: qk.wakeups(),
    queryFn: () => api.wakeups(),
  });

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

  const taskMap = useMemo(() => {
    const map = new Map<string, Task>();
    for (const t of tasks) map.set(t.id, t);
    return map;
  }, [tasks]);

  const projectTaskIds = useMemo(() => {
    if (!scope?.projectId) return null;
    return new Set(tasks.filter((t) => t.projectId === scope.projectId).map((t) => t.id));
  }, [scope?.projectId, tasks]);

  const scopedWakeups = useMemo(() => {
    const list = wakeupsQuery.data ?? [];
    if (!scope?.taskId && !scope?.projectId) return list;
    return list.filter((w) => {
      if (scope.taskId) {
        const cfg = w.conditionConfig ?? {};
        if (w.targetKind === "task_lead" && w.targetId === scope.taskId) return true;
        if (cfg.taskId === scope.taskId) return true;
        if (cfg.taskIds?.includes(scope.taskId)) return true;
        if (cfg.parentTaskId === scope.taskId) return true;
        return false;
      }
      if (scope.projectId) {
        if (w.targetKind === "project_chat" && w.targetId === scope.projectId) return true;
        if (w.targetKind === "task_lead" && projectTaskIds?.has(w.targetId)) return true;
        const cfg = w.conditionConfig ?? {};
        if (cfg.parentTaskId && projectTaskIds?.has(cfg.parentTaskId)) return true;
        if (cfg.taskId && projectTaskIds?.has(cfg.taskId)) return true;
        if (cfg.taskIds?.some((id) => projectTaskIds?.has(id))) return true;
        return false;
      }
      return true;
    });
  }, [wakeupsQuery.data, scope?.taskId, scope?.projectId, projectTaskIds]);

  const filteredWakeups = useMemo(() => {
    const q = search.trim().toLowerCase();
    return scopedWakeups.filter((w) => {
      if (!compact) {
        if (statusTab === "active" && w.status !== "active") return false;
        if (statusTab === "fired" && w.status !== "fired") return false;
        if (statusTab === "ended" && w.status !== "expired" && w.status !== "cancelled") {
          return false;
        }
      }
      if (typeFilter !== "__all__") {
        if (typeFilter === "one_shot" && w.kind !== "one_shot") return false;
        if (typeFilter === "recurring" && w.kind !== "recurring") return false;
        if (typeFilter === "until_tasks") {
          if (w.conditionType !== "until_task" && w.conditionType !== "until_tasks") return false;
        }
        if (typeFilter === "until_children_done" && w.conditionType !== "until_children_done") {
          return false;
        }
        if (typeFilter === "until_url_watch" && w.conditionType !== "until_url_watch") {
          return false;
        }
      }
      if (q) {
        const hit =
          w.title.toLowerCase().includes(q) ||
          w.instructionMd.toLowerCase().includes(q) ||
          w.targetId.toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  }, [scopedWakeups, compact, statusTab, typeFilter, search]);

  const triggerNowMutation = useMutation({
    mutationFn: (id: string) => rpcCall("wakeups.triggerNow", { id }, { mutate: true }),
    onSuccess: (updated) => {
      void qc.invalidateQueries({ queryKey: qk.wakeupsAll() });
      void qc.invalidateQueries({ queryKey: qk.wakeupEventsAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      toastManager.add({ title: `已手动触发「${updated.title}」`, type: "success" });
    },
    onError: (err) =>
      toastManager.add({
        title: err instanceof Error ? err.message : String(err),
        type: "error",
      }),
  });

  const cancelMutation = useMutation({
    mutationFn: (id: string) => rpcCall("wakeups.cancel", { id }, { mutate: true }),
    onSuccess: (updated) => {
      void qc.invalidateQueries({ queryKey: qk.wakeupsAll() });
      void qc.invalidateQueries({ queryKey: qk.wakeupEventsAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      toastManager.add({ title: `已取消唤醒规则「${updated.title}」`, type: "info" });
    },
    onError: (err) =>
      toastManager.add({
        title: err instanceof Error ? err.message : String(err),
        type: "error",
      }),
  });

  const getTargetLabel = (w: Wakeup): string => {
    if (w.targetKind === "global_chat") return "→ 总管家";
    if (w.targetKind === "project_chat") {
      const proj = projectMap.get(w.targetId);
      return `→ 项目对话 · ${proj?.title ?? w.targetId}`;
    }
    if (w.targetKind === "task_lead") {
      const t = taskMap.get(w.targetId);
      return `→ 任务主管${t ? ` · ${t.title.slice(0, 14)}` : ""}`;
    }
    const r = roleMap.get(w.targetId);
    return `→ 角色 · ${r?.name ?? w.targetId}`;
  };

  const defaultTargetKind: WakeupTarget = scope?.taskId
    ? "task_lead"
    : scope?.projectId
      ? "project_chat"
      : "global_chat";
  const defaultTargetId = scope?.taskId ?? scope?.projectId ?? "concierge";
  const defaultConditionType: WakeupCondition = scope?.taskId
    ? hasChildren
      ? "until_children_done"
      : "until_task"
    : "until_tasks";

  return (
    <div className="flex flex-col gap-3">
      {/* 工具栏 */}
      {compact ? (
        !hideCreateButton ? (
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">
              关联条件唤醒（
              <span className="font-mono tabular-nums">{scopedWakeups.length}</span>）
            </span>
            <Button variant="outline" size="xs" onClick={() => setCreateOpen(true)}>
              <Plus />
              <span>新增唤醒</span>
            </Button>
          </div>
        ) : null
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <SegmentedControl size="sm">
            <SegmentedControlItem
              aria-pressed={statusTab === "active"}
              data-pressed={statusTab === "active" ? "" : undefined}
              onClick={() => setStatusTab("active")}
            >
              监听中
            </SegmentedControlItem>
            <SegmentedControlItem
              aria-pressed={statusTab === "fired"}
              data-pressed={statusTab === "fired" ? "" : undefined}
              onClick={() => setStatusTab("fired")}
            >
              已触发
            </SegmentedControlItem>
            <SegmentedControlItem
              aria-pressed={statusTab === "ended"}
              data-pressed={statusTab === "ended" ? "" : undefined}
              onClick={() => setStatusTab("ended")}
            >
              已过期与取消
            </SegmentedControlItem>
            <SegmentedControlItem
              aria-pressed={statusTab === "all"}
              data-pressed={statusTab === "all" ? "" : undefined}
              onClick={() => setStatusTab("all")}
            >
              全部
            </SegmentedControlItem>
          </SegmentedControl>

          <div className="flex flex-wrap items-center gap-2">
            <div className="w-36 shrink-0">
              <Select
                items={TYPE_FILTER_ITEMS}
                value={typeFilter}
                onValueChange={(v) => {
                  if (v) setTypeFilter(v);
                }}
              >
                <SelectTrigger size="sm" aria-label="按触发类型筛选" className="min-w-0">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {TYPE_FILTER_ITEMS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <div className="w-48 shrink-0">
              <InputGroup className="h-7">
                <InputGroupAddon align="inline-start">
                  <Search className="size-3.5 text-muted-foreground" />
                </InputGroupAddon>
                <InputGroupInput
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="搜索唤醒规则…"
                  aria-label="搜索唤醒规则"
                  className="h-7 text-xs"
                />
              </InputGroup>
            </div>
          </div>
        </div>
      )}

      {/* 规则列表 */}
      {wakeupsQuery.isLoading ? (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-16 w-full rounded-xl" />
          <Skeleton className="h-16 w-full rounded-xl" />
        </div>
      ) : filteredWakeups.length === 0 ? (
        compact ? (
          <div className="rounded-lg border border-border bg-muted/35 px-3.5 py-2.5 text-xs text-muted-foreground">
            暂未配置关联唤醒规则。
          </div>
        ) : (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Bell />
              </EmptyMedia>
              <EmptyTitle>当前筛选下暂无唤醒规则</EmptyTitle>
              <EmptyDescription>
                可创建等待任务/子任务阶段的条件唤醒，或一次性与周期时间唤醒。
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="outline" size="sm" onClick={() => setCreateOpen(true)}>
                <Plus />
                <span>新建唤醒规则</span>
              </Button>
            </EmptyContent>
          </Empty>
        )
      ) : (
        <Frame>
          <FramePanel className="divide-y divide-border p-0">
            {filteredWakeups.map((w) => {
              const sm = WAKEUP_STATUS_META[w.status];
              const isExpanded = expandedId === w.id;
              const progress = summarizeWakeupConditionProgress(w, taskMap, tasks);
              const expiry = formatExpiryCountdown(w.expiresAt);
              const watchedTaskIds =
                w.conditionConfig?.taskIds && w.conditionConfig.taskIds.length > 0
                  ? w.conditionConfig.taskIds
                  : w.conditionConfig?.taskId
                    ? [w.conditionConfig.taskId]
                    : [];

              return (
                <Collapsible
                  key={w.id}
                  open={isExpanded}
                  onOpenChange={(o) => setExpandedId(o ? w.id : null)}
                >
                  <div className="flex flex-col gap-1.5 px-3.5 py-2.5">
                    {/* 行 1 */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                        <CollapsibleTrigger className="inline-flex cursor-pointer items-center gap-1 text-left">
                          {isExpanded ? (
                            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                          ) : (
                            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                          )}
                          <Badge size="sm" variant={sm.variant}>
                            {w.status === "active" ? (
                              <span className="size-1.5 rounded-full bg-info" />
                            ) : null}
                            <span>{sm.label}</span>
                          </Badge>
                          <span className="truncate text-[13px] font-medium text-foreground">
                            {w.title}
                          </span>
                        </CollapsibleTrigger>
                        <Badge variant="outline" size="sm">
                          {getWakeupTypeLabel(w)}
                        </Badge>
                        <Badge variant="secondary" size="sm">
                          {getTargetLabel(w)}
                        </Badge>
                        {w.lastError ? (
                          <Badge variant="error" size="sm" title={w.lastError}>
                            最近异常
                          </Badge>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        {w.status === "active" ? (
                          <>
                            <Popover>
                              <PopoverTrigger
                                render={
                                  <Button variant="outline" size="xs">
                                    <Zap />
                                    <span>手动触发</span>
                                  </Button>
                                }
                              />
                              <PopoverPopup align="end" className="w-64 p-3">
                                <div className="flex flex-col gap-2.5">
                                  <div className="text-xs text-foreground">
                                    立即触发此唤醒并向目标注入指令？
                                  </div>
                                  <div className="flex justify-end gap-1.5">
                                    <PopoverClose render={<Button variant="outline" size="xs" />}>
                                      取消
                                    </PopoverClose>
                                    <PopoverClose
                                      render={
                                        <Button
                                          size="xs"
                                          loading={
                                            triggerNowMutation.isPending &&
                                            triggerNowMutation.variables === w.id
                                          }
                                          onClick={() => triggerNowMutation.mutate(w.id)}
                                        />
                                      }
                                    >
                                      确认触发
                                    </PopoverClose>
                                  </div>
                                </div>
                              </PopoverPopup>
                            </Popover>

                            <AlertDialog>
                              <AlertDialogTrigger render={<Button variant="ghost" size="xs" />}>
                                取消
                              </AlertDialogTrigger>
                              <AlertDialogPopup>
                                <AlertDialogHeader>
                                  <AlertDialogTitle>取消唤醒规则「{w.title}」？</AlertDialogTitle>
                                  <AlertDialogDescription>
                                    取消后将停止后续求值与触发，历史审计记录仍会保留。
                                  </AlertDialogDescription>
                                </AlertDialogHeader>
                                <AlertDialogFooter>
                                  <AlertDialogClose render={<Button variant="outline" />}>
                                    保留
                                  </AlertDialogClose>
                                  <AlertDialogClose
                                    render={
                                      <Button
                                        variant="destructive"
                                        onClick={() => cancelMutation.mutate(w.id)}
                                      />
                                    }
                                  >
                                    取消规则
                                  </AlertDialogClose>
                                </AlertDialogFooter>
                              </AlertDialogPopup>
                            </AlertDialog>
                          </>
                        ) : (
                          <Button
                            variant="ghost"
                            size="xs"
                            onClick={() => setExpandedId(isExpanded ? null : w.id)}
                          >
                            {isExpanded ? "收起事件" : "查看事件"}
                          </Button>
                        )}
                      </div>
                    </div>

                    {/* 行 2：进度、防阻塞标识与倒计时 */}
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pl-4.5 font-mono text-[11px] tabular-nums text-muted-foreground">
                      {progress ? (
                        <Badge variant="secondary" size="sm" className="font-mono tabular-nums">
                          {progress.text}
                        </Badge>
                      ) : null}
                      {w.kind === "condition" && w.conditionConfig?.wakeOnBlocked ? (
                        <Badge variant="warning" size="sm">
                          <AlertTriangle className="size-3" />
                          <span>遇阻塞提前唤醒</span>
                        </Badge>
                      ) : null}
                      {w.kind === "one_shot" && w.fireAt ? (
                        <span>
                          定于 {formatDateTime(w.fireAt)} · {formatRemainingDuration(w.fireAt)}
                        </span>
                      ) : null}
                      {w.kind === "recurring" ? (
                        <span>
                          {w.cronExpr ? `cron ${w.cronExpr}` : `每 ${w.intervalSec}s`} · 已触发{" "}
                          {w.firedCount}
                          {w.maxFires ? `/${w.maxFires}` : ""} 次
                          {w.fireAt ? ` · 下次 ${formatDateTime(w.fireAt)}` : ""}
                        </span>
                      ) : null}
                      <span
                        className={cn(
                          w.status === "active" && expiry.urgent && "text-warning-foreground",
                        )}
                      >
                        {w.status === "expired"
                          ? `已于 ${formatDateTime(w.expiresAt)} 过期`
                          : expiry.text}
                      </span>
                    </div>

                    {/* 行 3：指令预览 */}
                    <div className="truncate pl-4.5 text-xs text-muted-foreground">
                      指令：{w.instructionMd}
                    </div>
                  </div>

                  {/* 展开详情区 */}
                  <CollapsiblePanel className="border-t border-border bg-muted/25 px-4 py-3">
                    <div className="flex flex-col gap-3">
                      <div>
                        <div className="mb-1 text-[11px] font-medium text-muted-foreground">
                          完整唤醒指令
                        </div>
                        <div className="whitespace-pre-wrap rounded-md border border-border bg-background p-2.5 text-xs text-foreground">
                          {w.instructionMd}
                        </div>
                      </div>

                      {watchedTaskIds.length > 0 ? (
                        <div>
                          <div className="mb-1 text-[11px] font-medium text-muted-foreground">
                            监听任务列表
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {watchedTaskIds.map((tid) => {
                              const t = taskMap.get(tid);
                              return (
                                <Link
                                  key={tid}
                                  to="/tasks/$taskId"
                                  params={{ taskId: tid }}
                                  className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-xs text-foreground no-underline hover:bg-accent"
                                >
                                  <span className="max-w-[200px] truncate">
                                    {t?.title ?? tid}
                                  </span>
                                  {t ? (
                                    <span className="font-mono text-[10px] text-muted-foreground">
                                      [{t.status}]
                                    </span>
                                  ) : null}
                                </Link>
                              );
                            })}
                          </div>
                        </div>
                      ) : null}

                      <div>
                        <div className="mb-1 text-[11px] font-medium text-muted-foreground">
                          审计事件历史
                        </div>
                        <WakeupEventsPanel wakeupId={w.id} />
                      </div>
                    </div>
                  </CollapsiblePanel>
                </Collapsible>
              );
            })}
          </FramePanel>
        </Frame>
      )}

      <CreateWakeupDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        projects={projects}
        roles={roles}
        tasks={tasks}
        defaultTargetKind={defaultTargetKind}
        defaultTargetId={defaultTargetId}
        defaultKind="condition"
        defaultConditionType={defaultConditionType}
        defaultTaskId={scope?.taskId && !hasChildren ? scope.taskId : undefined}
        defaultParentTaskId={defaultParentTaskId ?? (scope?.taskId && hasChildren ? scope.taskId : undefined)}
        availableWatchIds={availableWatchIds}
      />
    </div>
  );
}
