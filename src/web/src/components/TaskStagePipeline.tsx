// 主/子任务分阶段流水线组件（对标 Multica Sub-issues & Stages · 支持拖拽与下拉换阶段、快速内联新增子任务）
import type { AgentRole, DispatchMode, RequiredCheck, Task } from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  AlertCircle,
  ArrowRight,
  Bot,
  CheckCircle2,
  GripVertical,
  Link2,
  Lock,
  MoreHorizontal,
  Plus,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Frame, FrameHeader, FramePanel } from "@/components/ui/frame.tsx";
import { Input } from "@/components/ui/input.tsx";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@/components/ui/menu.tsx";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { toastManager } from "@/components/ui/toast.tsx";
import { cn, errorMessage, indexById } from "@/lib/utils.ts";
import { formatRelativeTime, getTaskStatusMeta } from "../lib/format.ts";
import { api, qk } from "../lib/query.ts";
import { rpcCall } from "../lib/rpc.ts";
import { clearsStage, getStageGroupMeta, summarizeTaskBlockers } from "../lib/workflows-view.ts";
import { CheckPicker } from "./task/TaskChecks.tsx";
import { AutonomyPicker } from "./task/TaskAutonomy.tsx";

interface TaskStagePipelineProps {
  parentTask: Task;
  hasRepo: boolean;
  roles: AgentRole[];
  onSelectTask?: (taskId: string) => void;
}

const DISPATCH_ITEMS: Array<{ value: DispatchMode; label: string }> = [
  { value: "auto_lead", label: "主管自动派活" },
  { value: "direct_worker", label: "直派角色" },
  { value: "backlog_only", label: "仅建待办" },
];

export function TaskStagePipeline({
  parentTask,
  hasRepo,
  roles,
  onSelectTask,
}: TaskStagePipelineProps) {
  const qc = useQueryClient();
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [draftStage, setDraftStage] = useState<string>("1");
  const [draftDispatch, setDraftDispatch] = useState<DispatchMode>("auto_lead");
  const [draftRoleId, setDraftRoleId] = useState<string>("");
  const [draftHumanReview, setDraftHumanReview] = useState(false);
  const [autonomyMode, setAutonomyMode] = useState<Task["autonomyMode"]>(null);
  const manual = parentTask.effectiveAutonomyMode === "manual" || autonomyMode === "manual";
  const [checks, setChecks] = useState<RequiredCheck[]>([]);
  const [draftRequestText, setDraftRequestText] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [dragTaskId, setDragTaskId] = useState<string | null>(null);
  const [dragOverStage, setDragOverStage] = useState<string | null>(null);

  const childrenQuery = useQuery({
    queryKey: qk.taskChildren(parentTask.id),
    queryFn: () => api.taskChildren(parentTask.id),
  });

  const roleMap = useMemo(() => indexById(roles), [roles]);

  const roleItems = useMemo(
    () =>
      roles
        .filter((r) => r.enabled)
        .map((r) => ({
          value: r.id,
          label: r.kind === "concierge" ? `${r.name}（总管家）` : r.name,
        })),
    [roles],
  );

  const stages = childrenQuery.data?.stages ?? [];
  const unstaged = childrenQuery.data?.unstaged ?? [];

  const maxStageNum = useMemo(() => {
    let max = 0;
    for (const s of stages) max = Math.max(max, s.stage);
    return max;
  }, [stages]);

  const stageSelectItems = useMemo(() => {
    const top = Math.max(3, maxStageNum + 1);
    const items: Array<{ value: string; label: string }> = [];
    for (let i = 1; i <= top; i += 1) {
      items.push({ value: String(i), label: `Stage ${i}` });
    }
    items.push({ value: "__unstaged__", label: "无阶段（自由并行）" });
    return items;
  }, [maxStageNum]);

  const totals = useMemo(() => {
    let total = unstaged.length;
    let done = unstaged.filter((t) => t.status === "done").length;
    for (const s of stages) {
      total += s.total;
      done += s.done;
    }
    return { total, done };
  }, [stages, unstaged]);

  // 计算最早未终结阶段，用来判断后续阶段是否处于自然屏障等待中
  const earliestUnfinishedStage = useMemo(() => {
    for (const s of stages) {
      const hasUnfinished = s.tasks.some(t => !clearsStage(t));
      if (hasUnfinished) return s.stage;
    }
    return null;
  }, [stages]);

  const invalidateTree = () => {
    void qc.invalidateQueries({ queryKey: qk.taskChildren(parentTask.id) });
    void qc.invalidateQueries({ queryKey: qk.taskDetail(parentTask.id) });
    void qc.invalidateQueries({ queryKey: qk.tasksAll() });
    void qc.invalidateQueries({ queryKey: qk.now() });
    void qc.invalidateQueries({ queryKey: qk.wakeupsAll() });
  };

  const createSubtaskMutation = useMutation({
    mutationFn: async () => {
      if (!draftTitle.trim()) throw new Error("请输入子任务标题");
      if (!manual && draftDispatch === "direct_worker" && !draftRoleId) {
        throw new Error("直派角色时请选择目标角色");
      }
      const parsedStage = draftStage === "__unstaged__" ? null : Number.parseInt(draftStage, 10);
      return rpcCall(
        "tasks.create",
        {
          title: draftTitle.trim(),
          projectId: parentTask.projectId,
          parentTaskId: parentTask.id,
          stage: parsedStage,
          autonomyMode: autonomyMode ?? undefined,
          dispatchMode: manual ? "backlog_only" : draftDispatch,
          roleId: !manual && draftDispatch === "direct_worker" ? draftRoleId : undefined,
          requiresHumanReview: draftHumanReview,
          requiredChecks: hasRepo && checks.length ? checks : undefined,
          requestText: draftRequestText.trim() || undefined,
        },
        { mutate: true },
      );
    },
    onSuccess: (created) => {
      setDraftTitle("");
      setDraftRequestText("");
      setDraftHumanReview(false);
      setAutonomyMode(null);
      setChecks([]);
      setFormError(null);
      setQuickAddOpen(false);
      invalidateTree();
      toastManager.add({ title: `已添加子任务「${created.title}」`, type: "success" });
    },
    onError: (err) => setFormError(errorMessage(err)),
  });

  const updateSubtaskMutation = useMutation({
    mutationFn: (input: {
      id: string;
      stage?: number | null;
      requiresHumanReview?: boolean;
      status?: "cancelled";
    }) =>
      rpcCall(
        "tasks.update",
        {
          id: input.id,
          ...(input.stage !== undefined ? { stage: input.stage } : {}),
          ...(input.requiresHumanReview !== undefined
            ? { requiresHumanReview: input.requiresHumanReview }
            : {}),
          ...(input.status ? { status: input.status } : {}),
          actor: "human",
        },
        { mutate: true },
      ),
    onSuccess: () => {
      invalidateTree();
    },
    onError: (err) => {
      setFormError(errorMessage(err));
      toastManager.add({
        title: errorMessage(err),
        type: "error",
      });
    },
  });

  const completeSubtaskMutation = useMutation({
    mutationFn: (id: string) => rpcCall("tasks.complete", { id }, { mutate: true }),
    onSuccess: () => {
      invalidateTree();
      toastManager.add({ title: "已确认子任务完成", type: "success" });
    },
    onError: (err) =>
      toastManager.add({
        title: errorMessage(err),
        type: "error",
      }),
  });

  const openQuickAdd = (stageValue?: string) => {
    setFormError(null);
    setDraftStage(stageValue ?? String(Math.max(1, maxStageNum || 1)));
    setQuickAddOpen(true);
  };

  const selectedStageBlockedHint = useMemo(() => {
    if (draftStage === "__unstaged__") return false;
    const n = Number.parseInt(draftStage, 10);
    if (!Number.isFinite(n) || earliestUnfinishedStage === null) return false;
    return n > earliestUnfinishedStage;
  }, [draftStage, earliestUnfinishedStage]);

  const renderSubtaskRow = (t: Task) => {
    const sm = getTaskStatusMeta(t);
    const role = t.roleId ? roleMap.get(t.roleId) : null;
    const blockerSummary = summarizeTaskBlockers(t);
    const currentStageVal = typeof t.stage === "number" ? String(t.stage) : "__unstaged__";

    return (
      <div
        key={t.id}
        draggable
        onDragStart={(e) => {
          setDragTaskId(t.id);
          e.dataTransfer.setData("text/plain", t.id);
          e.dataTransfer.effectAllowed = "move";
        }}
        onDragEnd={() => {
          setDragTaskId(null);
          setDragOverStage(null);
        }}
        className={cn(
          "flex flex-wrap items-center justify-between gap-2.5 px-3 py-2.5 transition-colors hover:bg-accent/35",
          dragTaskId === t.id && "opacity-50",
        )}
      >
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <GripVertical
            className="mt-1 size-3.5 shrink-0 cursor-grab text-muted-foreground/50 active:cursor-grabbing"
            aria-hidden="true"
          />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge size="sm" variant={sm.variant}>
                {sm.label}
              </Badge>
              {onSelectTask ? (
                <button
                  type="button"
                  onClick={() => onSelectTask(t.id)}
                  className="cursor-pointer truncate text-left text-[13px] font-medium text-foreground hover:underline"
                >
                  {t.title}
                </button>
              ) : (
                <Link
                  to="/tasks/$taskId"
                  params={{ taskId: t.id }}
                  className="truncate text-[13px] font-medium text-foreground no-underline hover:underline"
                >
                  {t.title}
                </Link>
              )}
              {blockerSummary.manualLabel ? (
                <Badge size="sm" variant="warning">
                  <Link2 className="size-3" />
                  <span>{blockerSummary.manualLabel}</span>
                </Badge>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
              <span>{role?.name ?? "待派"}</span>
              {t.requiresHumanReview || t.effectiveAutonomyMode === "manual" ? (
                <Badge size="sm" variant="warning">
                  <ShieldCheck className="size-3" />
                  <span>{t.effectiveAutonomyMode === "manual" ? "人工派发与验收" : "需人工终审卡点"}</span>
                </Badge>
              ) : (
                <span className="inline-flex items-center gap-1 text-info-foreground">
                  <Bot className="size-3" />
                  <span>主管可验收</span>
                </span>
              )}
              <span className="font-mono tabular-nums">{formatRelativeTime(t.updatedAt)}</span>
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <div className="w-28 shrink-0">
            <Select
              items={stageSelectItems}
              value={currentStageVal}
              onValueChange={(v) => {
                if (!v || v === currentStageVal) return;
                updateSubtaskMutation.mutate({
                  id: t.id,
                  stage: v === "__unstaged__" ? null : Number.parseInt(v, 10),
                });
              }}
            >
              <SelectTrigger size="sm" aria-label={`调整 ${t.title} 阶段`} className="min-w-0">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {stageSelectItems.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>

          {t.status === "in_review" ? (
            <Button
              variant={t.requiresHumanReview ? "default" : "outline"}
              size="xs"
              loading={
                completeSubtaskMutation.isPending && completeSubtaskMutation.variables === t.id
              }
              onClick={() => completeSubtaskMutation.mutate(t.id)}
            >
              <CheckCircle2 />
              <span>确认完成</span>
            </Button>
          ) : null}

          <Menu>
            <MenuTrigger
              render={<Button variant="ghost" size="icon-xs" aria-label="子任务操作" />}
            >
              <MoreHorizontal />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem
                onClick={() => {
                  if (onSelectTask) onSelectTask(t.id);
                }}
              >
                查看详情
              </MenuItem>
              <MenuItem
                onClick={() =>
                  updateSubtaskMutation.mutate({
                    id: t.id,
                    requiresHumanReview: !t.requiresHumanReview,
                  })
                }
              >
                <ShieldCheck />
                <span>{t.requiresHumanReview ? "解除人工终审卡点" : "设为人工终审卡点"}</span>
              </MenuItem>
              {t.status !== "done" && t.status !== "cancelled" ? (
                <>
                  <MenuSeparator />
                  <MenuItem
                    variant="destructive"
                    onClick={() =>
                      updateSubtaskMutation.mutate({ id: t.id, status: "cancelled" })
                    }
                  >
                    <Trash2 />
                    <span>取消子任务</span>
                  </MenuItem>
                </>
              ) : null}
            </MenuPopup>
          </Menu>
        </div>
      </div>
    );
  };

  const renderStageDropZone = (
    key: string,
    stageNum: number | null,
    title: string,
    tasksInStage: Task[],
    doneCount: number,
  ) => {
    const meta = getStageGroupMeta(stageNum, tasksInStage, earliestUnfinishedStage);
    const isDropTarget = dragOverStage === key;

    return (
      <div
        key={key}
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          if (dragOverStage !== key) setDragOverStage(key);
        }}
        onDragLeave={() => {
          if (dragOverStage === key) setDragOverStage(null);
        }}
        onDrop={(e) => {
          e.preventDefault();
          const droppedId = e.dataTransfer.getData("text/plain") || dragTaskId;
          setDragTaskId(null);
          setDragOverStage(null);
          if (droppedId) {
            updateSubtaskMutation.mutate({ id: droppedId, stage: stageNum });
          }
        }}
      >
        <Frame className={cn(isDropTarget && "ring-2 ring-info")}>
          <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2 px-3.5 py-2">
            <div className="flex items-center gap-2">
              <span className="font-mono text-xs font-semibold text-foreground">{title}</span>
              <Badge size="sm" variant={meta.variant}>
                {meta.status === "waiting" ? <Lock className="size-3" /> : null}
                <span>{meta.label}</span>
              </Badge>
            </div>
            <div className="flex items-center gap-2">
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                {doneCount}/{tasksInStage.length}
              </span>
              <Button
                variant="ghost"
                size="xs"
                onClick={() => openQuickAdd(stageNum === null ? "__unstaged__" : String(stageNum))}
              >
                <Plus />
                <span>子任务</span>
              </Button>
            </div>
          </FrameHeader>
          <FramePanel className="divide-y divide-border p-0">
            {tasksInStage.map(renderSubtaskRow)}
          </FramePanel>
        </Frame>
      </div>
    );
  };

  return (
    <section className="flex flex-col gap-3">
      {/* 分区头 + 微型阶段进度链 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-xs font-semibold text-foreground">子任务与阶段流水线</h3>
          {totals.total > 0 ? (
            <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
              {totals.done} / {totals.total} 已完成
            </span>
          ) : null}
          {stages.length > 0 ? (
            <div className="hidden flex-wrap items-center gap-1 sm:flex">
              {stages.map((s, idx) => {
                const meta = getStageGroupMeta(s.stage, s.tasks, earliestUnfinishedStage);
                return (
                  <div key={s.stage} className="inline-flex items-center gap-1">
                    {idx > 0 ? <ArrowRight className="size-3 text-muted-foreground/60" /> : null}
                    <Badge size="sm" variant={meta.variant} className="font-mono tabular-nums">
                      S{s.stage} · {s.done}/{s.total}
                    </Badge>
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
        <Button variant="outline" size="xs" onClick={() => openQuickAdd()}>
          <Plus />
          <span>新增子任务</span>
        </Button>
      </div>

      {formError ? (
        <Alert variant="error">
          <AlertCircle />
          <AlertTitle>阶段操作失败</AlertTitle>
          <AlertDescription>{formError}</AlertDescription>
        </Alert>
      ) : null}

      {/* 内联快速新增子任务面板 */}
      {quickAddOpen ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setFormError(null);
            createSubtaskMutation.mutate();
          }}
          className="flex flex-col gap-2.5 rounded-lg border border-input bg-card p-3"
        >
          <Input
            size="sm"
            autoFocus
            value={draftTitle}
            onChange={(e) => setDraftTitle(e.target.value)}
            placeholder="输入子任务标题，回车快速添加…"
            aria-label="子任务标题"
          />
          <div className="flex flex-wrap items-center gap-2">
            <div className="w-32 shrink-0">
              <Select
                items={stageSelectItems}
                value={draftStage}
                onValueChange={(v) => {
                  if (v) setDraftStage(v);
                }}
              >
                <SelectTrigger size="sm" aria-label="子任务阶段" className="min-w-0">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {stageSelectItems.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>

            {!manual ? <div className="w-32 shrink-0">
              <Select
                items={DISPATCH_ITEMS}
                value={draftDispatch}
                onValueChange={(v) => {
                  if (v) setDraftDispatch(v as DispatchMode);
                }}
              >
                <SelectTrigger size="sm" aria-label="派发策略" className="min-w-0">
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
            </div> : null}

            {!manual && draftDispatch === "direct_worker" ? (
              <div className="w-36 shrink-0">
                <Select
                  items={roleItems}
                  value={draftRoleId}
                  onValueChange={(v) => {
                    if (v) setDraftRoleId(v);
                  }}
                >
                  <SelectTrigger size="sm" aria-label="执行角色" className="min-w-0">
                    <SelectValue placeholder="选择角色…" />
                  </SelectTrigger>
                  <SelectPopup>
                    {roleItems.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}

            <label className="flex items-center gap-1.5 text-xs text-foreground">
              <Switch
                checked={draftHumanReview}
                aria-label="开启人工终审卡点"
                onCheckedChange={setDraftHumanReview}
              />
              <span>开启人工终审卡点</span>
            </label>
          </div>

          {hasRepo ? <CheckPicker value={checks} onChange={setChecks} /> : null}
          <AutonomyPicker value={autonomyMode} onChange={setAutonomyMode}
            inherited={parentTask.effectiveAutonomyMode === "manual"} />
          {selectedStageBlockedHint ? (
            <p className="text-[11px] text-warning-foreground">
              请等待阶段 {earliestUnfinishedStage} 完成。{manual ? "解锁后仍需人工派发。" : "解锁后按所选策略派发。"}
            </p>
          ) : null}

          <Textarea
            rows={2}
            value={draftRequestText}
            onChange={(e) => setDraftRequestText(e.target.value)}
            placeholder="补充子任务交付要求（选填）"
            aria-label="子任务交付要求"
          />

          <div className="flex justify-end gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => {
                setQuickAddOpen(false);
                setFormError(null);
              }}
            >
              取消
            </Button>
            <Button type="submit" size="xs" loading={createSubtaskMutation.isPending}>
              添加子任务
            </Button>
          </div>
        </form>
      ) : null}

      {/* 分组流水线 */}
      {childrenQuery.isLoading ? (
        <Skeleton className="h-24 w-full rounded-xl" />
      ) : stages.length === 0 && unstaged.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border bg-muted/25 px-4 py-3 text-xs text-muted-foreground">
          暂无子任务。可点击右上角「新增子任务」拆分 Stage 1 / Stage 2 并行与串行流水线。
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {stages.map((s) =>
            renderStageDropZone(`stage-${s.stage}`, s.stage, `Stage ${s.stage}`, s.tasks, s.done),
          )}
          {unstaged.length > 0
            ? renderStageDropZone(
                "unstaged",
                null,
                "无阶段（自由并行）",
                unstaged,
                unstaged.filter((t) => t.status === "done").length,
              )
            : null}
        </div>
      )}
    </section>
  );
}
