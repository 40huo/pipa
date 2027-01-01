// 统一任务详情视图（供 /tasks/$taskId 独立页 与 Tasks 右侧 Sheet 共享）
// 嵌入 Multica 风格 Flush-Left <AgentTraceTimeline /> 实时与历史回放轨迹
import type { AgentRole, Project, TaskRun, TraceStep } from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  GitBranch,
  Link2,
  Lock,
  Maximize2,
  Play,
  Plus,
  Radio,
  ShieldCheck,
  UserCheck,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx";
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
import { Field, FieldLabel } from "@/components/ui/field.tsx";
import { Frame, FrameHeader, FramePanel, FrameTitle } from "@/components/ui/frame.tsx";
import { Popover, PopoverPopup, PopoverTrigger } from "@/components/ui/popover.tsx";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { Spinner } from "@/components/ui/spinner.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { toastManager } from "@/components/ui/toast.tsx";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip.tsx";
import {
  formatCountdown,
  formatDateTime,
  formatDuration,
  getTaskStatusMeta,
  ORIGIN_CHANNEL_LABEL,
  RUN_STATUS_META,
  WATCH_STATUS_META,
} from "../lib/format.ts";
import { api, qk } from "../lib/query.ts";
import { rpcCall } from "../lib/rpc.ts";
import { inspectLiveTaskStream } from "../lib/stream-reconcile.ts";
import { mergeTraceSteps } from "../lib/trace-adapter.ts";
import {
  describeTaskPermission,
  parseInboxContextFromRequestText,
  summarizeTaskBlockers,
} from "../lib/workflows-view.ts";
import { useRealtime } from "../lib/realtime-context.tsx";
import { AgentTraceTimeline } from "./AgentTraceTimeline.tsx";
import { MarkdownRenderer } from "./MarkdownRenderer.tsx";
import { TaskStagePipeline } from "./TaskStagePipeline.tsx";
import { WakeupList } from "./WakeupList.tsx";

interface TaskDetailViewProps {
  taskId: string;
  projects: Project[];
  roles: AgentRole[];
  highlightRunId?: string;
  inDrawer?: boolean;
  onOpenDoc: (uri: string) => void;
  onCloseDrawer?: () => void;
  onSelectTask?: (taskId: string) => void;
}

function RunTraceCard({
  run,
  roleName,
  defaultExpanded,
  liveSteps,
  isLive,
  onOpenDoc,
}: {
  run: TaskRun;
  roleName: string;
  defaultExpanded: boolean;
  liveSteps?: TraceStep[];
  isLive: boolean;
  onOpenDoc: (uri: string) => void;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const meta = RUN_STATUS_META[run.status];

  const { data: fetchedTrace, isLoading: loadingTrace } = useQuery({
    queryKey: qk.traceByRun(run.id),
    queryFn: () => api.traceByRun(run.id),
    enabled: expanded && !run.traceSteps?.length && !isLive,
  });

  const mergedSteps = useMemo(() => {
    const base = run.traceSteps?.length ? run.traceSteps : (fetchedTrace ?? []);
    return mergeTraceSteps(base, liveSteps);
  }, [run.traceSteps, fetchedTrace, liveSteps]);

  const tokenSummary = useMemo(() => {
    const input = run.usage?.inputTokens ?? 0;
    const output = run.usage?.outputTokens ?? 0;
    const cost = run.usage?.costUsd;
    const parts: string[] = [];
    if (input || output) parts.push(`${input}/${output} tok`);
    if (typeof cost === "number" && cost > 0) parts.push(`$${cost.toFixed(4)}`);
    return parts.join(" · ");
  }, [run.usage]);

  return (
    <Collapsible
      open={expanded}
      onOpenChange={setExpanded}
      className="rounded-xl border border-border bg-card"
    >
      <CollapsibleTrigger className="flex w-full cursor-pointer flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-left transition-colors hover:bg-accent/40">
        <div className="flex min-w-0 items-center gap-2">
          {expanded ? (
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <Badge size="sm" variant={meta.variant}>
            {meta.label}
          </Badge>
          <span className="truncate text-xs font-medium text-foreground">{roleName}</span>
          <span className="hidden font-mono text-[11px] text-muted-foreground sm:inline">
            {run.runtimeId}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2 font-mono text-[11px] tabular-nums text-muted-foreground">
          {tokenSummary ? <span>{tokenSummary}</span> : null}
          <span>{formatDuration(run.startedAt, run.endedAt)}</span>
          <span>{formatDateTime(run.startedAt)}</span>
        </div>
      </CollapsibleTrigger>

      <CollapsiblePanel className="border-t border-border px-3.5 py-3">
        <div className="flex flex-col gap-3">
          {loadingTrace ? (
            <Skeleton className="h-12 w-full" />
          ) : mergedSteps.length > 0 ? (
            <AgentTraceTimeline
              steps={mergedSteps}
              isLive={isLive}
              actorName={roleName}
              onOpenDoc={onOpenDoc}
              hideWhenEmpty={false}
            />
          ) : (
            <div className="text-xs text-muted-foreground">
              此条执行记录未包含详细轨迹数据。
            </div>
          )}

          {run.summary ? (
            <div className="border-t border-border pt-2.5 text-xs text-foreground">
              <MarkdownRenderer content={run.summary} onOpenDoc={onOpenDoc} />
            </div>
          ) : null}

          {run.artifactUris.length > 0 ? (
            <div className="flex flex-col gap-1.5 border-t border-border pt-2.5">
              <div className="text-[11px] font-medium text-muted-foreground">产出文档</div>
              <div className="flex flex-wrap gap-1.5">
                {run.artifactUris.map((uri) => (
                  <button
                    key={uri}
                    type="button"
                    onClick={() => onOpenDoc(uri)}
                    className="inline-flex h-[22px] max-w-full cursor-pointer items-center gap-1 rounded-md border border-border bg-muted/60 px-2 font-mono text-[11px] text-foreground transition-colors hover:bg-accent"
                  >
                    <FileText className="size-3 shrink-0 text-muted-foreground" />
                    <span className="max-w-[260px] truncate">{uri}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {run.evidenceRefs.length > 0 ? (
            <div className="flex flex-col gap-1.5 border-t border-border pt-2.5">
              <div className="text-[11px] font-medium text-muted-foreground">证据链</div>
              <div className="flex flex-wrap gap-1.5">
                {run.evidenceRefs.map((ref) => (
                  <Badge
                    key={`${ref.uri}@${ref.rev}`}
                    size="sm"
                    variant="outline"
                    className="font-mono"
                  >
                    {ref.uri} v{ref.rev} #{ref.sha256.slice(0, 8)}
                  </Badge>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

export function TaskDetailView({
  taskId,
  projects,
  roles,
  highlightRunId,
  inDrawer = false,
  onOpenDoc,
  onSelectTask,
}: TaskDetailViewProps) {
  const qc = useQueryClient();
  const { taskStreams, clearTaskStream } = useRealtime();
  const [noteDraft, setNoteDraft] = useState("");
  const [rerunRoleId, setRerunRoleId] = useState("");
  const [rerunInstruction, setRerunInstruction] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [depPopoverOpen, setDepPopoverOpen] = useState(false);
  const [inboxContextOpen, setInboxContextOpen] = useState(false);

  const { data: detail, isLoading, error } = useQuery({
    queryKey: qk.taskDetail(taskId),
    queryFn: () => api.taskDetail(taskId),
    enabled: Boolean(taskId),
  });
  const allTasksQuery = useQuery({
    queryKey: qk.tasks(),
    queryFn: () => api.tasks(),
  });

  useEffect(() => {
    if (detail?.task) {
      setNoteDraft(detail.task.note ?? "");
      setRerunRoleId(detail.task.roleId ?? "");
    }
  }, [detail?.task?.id, detail?.task?.note, detail?.task?.roleId]);

  const liveEntry = taskStreams[taskId];
  const liveTaskInspection = useMemo(
    () => inspectLiveTaskStream(liveEntry, detail?.runs ?? []),
    [liveEntry, detail?.runs],
  );

  useEffect(() => {
    if (liveTaskInspection.shouldClear) {
      clearTaskStream(taskId);
    }
  }, [liveTaskInspection.shouldClear, clearTaskStream, taskId]);

  const roleMap = useMemo(() => {
    const map = new Map<string, AgentRole>();
    for (const r of roles) map.set(r.id, r);
    return map;
  }, [roles]);

  const projectMap = useMemo(() => {
    const map = new Map<string, Project>();
    for (const p of projects) map.set(p.id, p);
    return map;
  }, [projects]);

  const roleOptions = useMemo(
    () =>
      roles
        .filter((r) => r.enabled)
        .map((r) => ({
          value: r.id,
          label: r.kind === "concierge" ? `${r.name}（总管家）` : r.name,
        })),
    [roles],
  );

  const addDepMutation = useMutation({
    mutationFn: (blockedByTaskId: string) =>
      rpcCall("tasks.dependencies.add", { taskId, blockedByTaskId }, { mutate: true }),
    onSuccess: () => {
      setActionError(null);
      setDepPopoverOpen(false);
      void qc.invalidateQueries({ queryKey: qk.taskDetail(taskId) });
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      toastManager.add({ title: "已添加手动前置依赖", type: "success" });
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : String(err));
    },
  });

  const removeDepMutation = useMutation({
    mutationFn: (blockedByTaskId: string) =>
      rpcCall("tasks.dependencies.remove", { taskId, blockedByTaskId }, { mutate: true }),
    onSuccess: () => {
      setActionError(null);
      void qc.invalidateQueries({ queryKey: qk.taskDetail(taskId) });
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      toastManager.add({ title: "已移除手动依赖", type: "info" });
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : String(err));
    },
  });

  const completeMutation = useMutation({
    mutationFn: () =>
      rpcCall("tasks.complete", { id: taskId, actor: "human" }, { mutate: true }),
    onSuccess: () => {
      setActionError(null);
      void qc.invalidateQueries({ queryKey: qk.taskDetail(taskId) });
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      if (detail?.task.parentTaskId) {
        void qc.invalidateQueries({ queryKey: qk.taskChildren(detail.task.parentTaskId) });
      }
      toastManager.add({ title: "已确认完成任务", type: "success" });
    },
    onError: (err) => setActionError(err instanceof Error ? err.message : String(err)),
  });

  const saveNoteMutation = useMutation({
    mutationFn: () =>
      rpcCall(
        "tasks.update",
        { id: taskId, note: noteDraft, actor: "human" },
        { mutate: true },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.taskDetail(taskId) });
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      toastManager.add({ title: "备注已保存", type: "success" });
    },
    onError: (err) => setActionError(err instanceof Error ? err.message : String(err)),
  });

  const rerunMutation = useMutation({
    mutationFn: () =>
      rpcCall(
        "tasks.rerun",
        {
          id: taskId,
          roleId: rerunRoleId || undefined,
          instruction: rerunInstruction.trim() || undefined,
        },
        { mutate: true },
      ),
    onSuccess: () => {
      setActionError(null);
      setRerunInstruction("");
      void qc.invalidateQueries({ queryKey: qk.taskDetail(taskId) });
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      toastManager.add({ title: "已重新派发任务", type: "info" });
    },
    onError: (err) => setActionError(err instanceof Error ? err.message : String(err)),
  });

  if (isLoading) {
    return (
      <div className="flex flex-col gap-3 py-2">
        <Skeleton className="h-6 w-2/3" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-20 w-full" />
      </div>
    );
  }

  if (error || !detail) {
    return (
      <Alert variant="error">
        <AlertCircle />
        <AlertTitle>无法加载任务详情</AlertTitle>
        <AlertDescription>
          {error instanceof Error ? error.message : "任务不存在或已被移除"}
        </AlertDescription>
      </Alert>
    );
  }

  const { task, runs, originIntentRef, activeWatches } = detail;
  const allTasks = allTasksQuery.data ?? [];
  const statusMeta = getTaskStatusMeta(task);
  const project = projectMap.get(task.projectId);
  const assignedRole = task.roleId ? roleMap.get(task.roleId) : null;
  const permissionMeta = describeTaskPermission(task);
  const blockerSummary = summarizeTaskBlockers(task);
  const parentTask = task.parentTaskId
    ? (allTasks.find((t) => t.id === task.parentTaskId) ?? null)
    : null;
  const hasChildren = allTasks.some((t) => t.parentTaskId === task.id);
  const sameProjectCandidates = allTasks.filter(
    (t) =>
      t.projectId === task.projectId &&
      t.id !== task.id &&
      !blockerSummary.manualBlockers.some((b) => b.taskId === t.id),
  );
  const watchOptions = (activeWatches ?? []).map((w) => ({
    id: w.id,
    label: w.displayTarget,
  }));
  const hasActiveLive = liveTaskInspection.showLiveBlock;
  const sortedRuns = [...runs].sort((a, b) => b.startedAt - a.startedAt);
  const parsedRequest = parseInboxContextFromRequestText(task.requestText ?? "");

  return (
    <div className="flex min-w-0 flex-col gap-5">
      {/* 顶栏 */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge size="sm" variant={statusMeta.variant}>
              {statusMeta.label}
            </Badge>
            {typeof task.stage === "number" && task.stage > 0 ? (
              <Badge size="sm" variant="secondary" className="font-mono">
                Stage {task.stage}
              </Badge>
            ) : null}
            <Tooltip>
              <TooltipTrigger
                render={
                  <Badge size="sm" variant={permissionMeta.variant}>
                    {permissionMeta.kind === "lead_approvable" ? (
                      <Bot className="size-3" />
                    ) : (
                      <ShieldCheck className="size-3" />
                    )}
                    <span>{permissionMeta.label}</span>
                  </Badge>
                }
              />
              <TooltipPopup>{permissionMeta.description}</TooltipPopup>
            </Tooltip>
            {project ? (
              <Link
                to="/projects/$projectId/overview"
                params={{ projectId: project.id }}
                className="text-xs text-muted-foreground no-underline hover:text-foreground hover:underline"
              >
                {project.title}
              </Link>
            ) : null}
            <Badge size="sm" variant="outline">
              {assignedRole?.name ?? "总管家 / 待派"}
            </Badge>
          </div>
          <h2 className="text-base font-semibold leading-snug text-foreground">
            {task.title}
          </h2>
          {parsedRequest.bodyText ? (
            <div className="text-sm text-muted-foreground">
              <MarkdownRenderer content={parsedRequest.bodyText} onOpenDoc={onOpenDoc} />
            </div>
          ) : null}
          {parsedRequest.inboxEntries.length > 0 ? (
            <Collapsible
              open={inboxContextOpen}
              onOpenChange={setInboxContextOpen}
              className="rounded-lg border border-border bg-muted/30"
            >
              <CollapsibleTrigger className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-accent/40">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  {inboxContextOpen ? (
                    <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="font-medium text-foreground">
                    关联收件箱线索（
                    <span className="font-mono tabular-nums">
                      {parsedRequest.inboxEntries.length}
                    </span>{" "}
                    条）
                  </span>
                  {parsedRequest.isExternalUntrusted ? (
                    <Badge size="sm" variant="warning">
                      外部来源 · 仅供参考
                    </Badge>
                  ) : (
                    <Badge size="sm" variant="secondary">
                      收件箱原意
                    </Badge>
                  )}
                </div>
                <span className="shrink-0 text-[11px] text-muted-foreground">
                  {inboxContextOpen ? "收起" : "展开查看"}
                </span>
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="divide-y divide-border border-t border-border">
                  {parsedRequest.inboxEntries.map((entry, idx) => (
                    <div key={entry.id ?? idx} className="flex flex-col gap-1 px-3 py-2 text-xs">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {entry.sourceRef ? (
                          <Badge size="sm" variant="outline" className="font-mono">
                            {entry.sourceRef}
                          </Badge>
                        ) : null}
                        <span className="font-medium text-foreground">{entry.title}</span>
                        {entry.externalUrl ? (
                          <a
                            href={entry.externalUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="ms-auto inline-flex items-center gap-1 text-[11px] text-info-foreground hover:underline"
                          >
                            <ExternalLink className="size-3" />
                            <span>原文链接</span>
                          </a>
                        ) : null}
                      </div>
                      {entry.bodyMd ? (
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          {entry.bodyMd}
                        </p>
                      ) : null}
                    </div>
                  ))}
                </div>
              </CollapsiblePanel>
            </Collapsible>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {inDrawer ? (
            <Button
              variant="outline"
              size="icon-sm"
              aria-label="全屏打开任务详情"
              render={<Link to="/tasks/$taskId" params={{ taskId: task.id }} />}
            >
              <Maximize2 />
            </Button>
          ) : null}
          {task.docUri ? (
            <Button variant="outline" size="sm" onClick={() => onOpenDoc(task.docUri)}>
              <ExternalLink />
              <span>任务文档</span>
            </Button>
          ) : null}
          {task.status === "in_review" ? (
            <Button
              variant={permissionMeta.kind === "lead_approvable" ? "outline" : "default"}
              size="sm"
              loading={completeMutation.isPending}
              onClick={() => completeMutation.mutate()}
            >
              <CheckCircle2 />
              <span>
                {permissionMeta.kind === "human_gate"
                  ? "确认完成并放行下一阶段"
                  : permissionMeta.kind === "lead_approvable"
                    ? "人工确认完成"
                    : "确认完成"}
              </span>
            </Button>
          ) : null}
        </div>
      </div>

      {actionError ? (
        <Alert variant="error">
          <AlertCircle />
          <AlertTitle>操作失败</AlertTitle>
          <AlertDescription>{actionError}</AlertDescription>
        </Alert>
      ) : null}

      {/* 依赖链条带（blockedBy + 添加手动依赖） */}
      <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-muted/35 px-3 py-2 text-xs">
        {blockerSummary.stageBlockers.length > 0 ? (
          <Badge size="sm" variant="warning">
            <Lock className="size-3" />
            <span>
              阶段屏障：{blockerSummary.stageLabel}（{blockerSummary.stageBlockers.length} 项未完）
            </span>
          </Badge>
        ) : null}
        {blockerSummary.manualBlockers.map((b) => (
          <span
            key={`${b.taskId}-manual`}
            className="inline-flex items-center gap-1 rounded-sm border border-input bg-background px-1.5 py-0.5 text-[11px] text-foreground"
          >
            <Link2 className="size-3 shrink-0 text-muted-foreground" />
            {onSelectTask ? (
              <button
                type="button"
                onClick={() => onSelectTask(b.taskId)}
                className="max-w-[180px] cursor-pointer truncate hover:underline"
              >
                {b.title}
              </button>
            ) : (
              <Link
                to="/tasks/$taskId"
                params={{ taskId: b.taskId }}
                className="max-w-[180px] truncate text-foreground no-underline hover:underline"
              >
                {b.title}
              </Link>
            )}
            <span className="font-mono text-[10px] text-muted-foreground">[{b.status}]</span>
            <button
              type="button"
              aria-label={`移除依赖 ${b.title}`}
              onClick={() => removeDepMutation.mutate(b.taskId)}
              className="cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="size-2.5" />
            </button>
          </span>
        ))}
        {blockerSummary.stageBlockers.length === 0 && blockerSummary.manualBlockers.length === 0 ? (
          <span className="text-muted-foreground">无前置阻塞依赖</span>
        ) : null}

        <Popover open={depPopoverOpen} onOpenChange={setDepPopoverOpen}>
          <PopoverTrigger
            render={
              <Button variant="ghost" size="xs" className="ms-auto">
                <Plus />
                <span>添加依赖</span>
              </Button>
            }
          />
          <PopoverPopup align="end" className="w-72 p-1.5">
            <div className="mb-1 px-2 pt-1 text-[11px] font-medium text-muted-foreground">
              选择同项目前置任务
            </div>
            {sameProjectCandidates.length === 0 ? (
              <div className="px-2 py-2 text-xs text-muted-foreground">暂无可添加的同项目任务</div>
            ) : (
              <div className="pipa-scroll-thin flex max-h-56 flex-col gap-0.5 overflow-y-auto">
                {sameProjectCandidates.map((cand) => (
                  <button
                    key={cand.id}
                    type="button"
                    onClick={() => addDepMutation.mutate(cand.id)}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent"
                  >
                    <span className="truncate">{cand.title}</span>
                    <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                      {cand.status}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </PopoverPopup>
        </Popover>
      </div>

      {/* 子任务上下文条（子任务专属） OR 分阶段流水线（父任务专属） */}
      {task.parentTaskId ? (
        <Frame>
          <FramePanel className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs">
            <div className="flex min-w-0 items-center gap-2">
              <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="text-muted-foreground">隶属于父任务：</span>
              {onSelectTask ? (
                <button
                  type="button"
                  onClick={() => onSelectTask(task.parentTaskId!)}
                  className="cursor-pointer truncate font-medium text-foreground hover:underline"
                >
                  {parentTask?.title ?? task.parentTaskId}
                </button>
              ) : (
                <Link
                  to="/tasks/$taskId"
                  params={{ taskId: task.parentTaskId }}
                  className="truncate font-medium text-foreground no-underline hover:underline"
                >
                  {parentTask?.title ?? task.parentTaskId}
                </Link>
              )}
              {typeof task.stage === "number" ? (
                <Badge size="sm" variant="outline" className="font-mono">
                  Stage {task.stage}
                </Badge>
              ) : null}
            </div>
            <span className="text-[11px] text-muted-foreground">层级上限 2 层</span>
          </FramePanel>
        </Frame>
      ) : (
        <TaskStagePipeline
          parentTask={task}
          roles={roles}
          onSelectTask={onSelectTask}
        />
      )}

      {/* 关联条件唤醒 */}
      <WakeupList
        scope={{ taskId: task.id }}
        compact
        projects={projects}
        roles={roles}
        tasks={allTasks}
        hasChildren={hasChildren}
        defaultParentTaskId={!task.parentTaskId ? task.id : undefined}
        availableWatchIds={watchOptions}
      />

      {/* 实时 Worker 执行流 */}
      {hasActiveLive || task.status === "doing" ? (
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-medium text-foreground">实时执行中</h3>
            <Badge variant="info" size="sm">
              <Spinner className="size-2.5" />
              <span>{assignedRole?.name ?? "Worker"} 执行中</span>
            </Badge>
          </div>
          {hasActiveLive && liveEntry && liveEntry.trace.steps.length > 0 ? (
            <div className="rounded-xl border border-border bg-card p-3.5">
              <AgentTraceTimeline
                steps={liveEntry.trace.steps}
                isLive={liveEntry.active}
                actorName={assignedRole?.name ?? "Worker"}
                onOpenDoc={onOpenDoc}
                hideWhenEmpty={false}
              />
            </div>
          ) : (
            <div className="rounded-lg border border-border bg-muted/40 px-3.5 py-2.5 text-xs text-muted-foreground">
              等待下一条推理或工具调用事件…
            </div>
          )}
        </section>
      ) : null}

      {/* 历史执行轨迹（TaskRuns） */}
      <section className="flex flex-col gap-2">
        <h3 className="text-xs font-medium text-foreground">
          执行历史（<span className="font-mono tabular-nums">{sortedRuns.length}</span>）
        </h3>
        {sortedRuns.length === 0 ? (
          <div className="rounded-lg border border-border bg-muted/40 px-4 py-3 text-xs text-muted-foreground">
            暂无 Worker 执行记录。若任务交由总管家或项目主管处理，可前往对应对话线程查看主管推理轨迹。
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {sortedRuns.map((run, idx) => {
              const rRole = run.roleId
                ? (roleMap.get(run.roleId)?.name ?? run.roleId)
                : "Worker";
              const isRunLive = Boolean(
                liveTaskInspection.activeRunId && liveTaskInspection.activeRunId === run.id,
              );
              const liveSteps =
                liveTaskInspection.activeRunId && liveEntry?.runId === run.id
                  ? liveEntry.trace.steps
                  : undefined;
              return (
                <RunTraceCard
                  key={run.id}
                  run={run}
                  roleName={rRole}
                  defaultExpanded={highlightRunId ? run.id === highlightRunId : idx === 0}
                  liveSteps={liveSteps}
                  isLive={isRunLive}
                  onOpenDoc={onOpenDoc}
                />
              );
            })}
          </div>
        )}
      </section>

      {/* 原意溯源 */}
      {originIntentRef ? (
        <Collapsible className="rounded-xl border border-border bg-card">
          <CollapsibleTrigger className="flex w-full cursor-pointer items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs hover:bg-accent/40 rounded-xl">
            <span className="font-medium text-foreground">
              用户原话溯源 · {ORIGIN_CHANNEL_LABEL[originIntentRef.channel] ?? originIntentRef.channel}
            </span>
            <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
              {formatDateTime(originIntentRef.createdAt)}
            </span>
          </CollapsibleTrigger>
          <CollapsiblePanel className="border-t border-border px-3.5 py-3">
            <div className="flex flex-col gap-2">
              <div>
                <Badge
                  size="sm"
                  variant={originIntentRef.actorKind === "human" ? "success" : "warning"}
                >
                  {originIntentRef.actorKind === "human" ? (
                    <>
                      <UserCheck className="size-3" />
                      <span>人工原话</span>
                    </>
                  ) : (
                    <>
                      <ShieldCheck className="size-3" />
                      <span>外部不可信来源</span>
                    </>
                  )}
                </Badge>
              </div>
              <div className="rounded-lg border border-border bg-muted/40 p-3 text-sm whitespace-pre-wrap text-foreground">
                {originIntentRef.excerpt}
              </div>
            </div>
          </CollapsiblePanel>
        </Collapsible>
      ) : null}

      {/* 外部事件订阅 */}
      {activeWatches && activeWatches.length > 0 ? (
        <Frame>
          <FrameHeader>
            <FrameTitle>外部事件订阅</FrameTitle>
          </FrameHeader>
          <FramePanel className="divide-y divide-border p-0">
            {activeWatches.map((w) => {
              const wm = WATCH_STATUS_META[w.status];
              return (
                <div
                  key={w.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div className="flex items-center gap-2">
                      <Radio className="size-3.5 shrink-0 text-info-foreground" />
                      <span className="truncate font-mono text-xs text-foreground" title={w.displayTarget}>
                        {w.displayTarget}
                      </span>
                      <Badge size="sm" variant={wm.variant}>
                        {wm.label}
                      </Badge>
                    </div>
                    <div className="truncate text-xs text-muted-foreground">
                      {w.conditionSummary}
                      {w.nextCheckAt ? ` · 下次检查：${formatCountdown(w.nextCheckAt)}` : ""}
                    </div>
                  </div>
                  {w.status === "active" ? (
                    <AlertDialog>
                      <AlertDialogTrigger render={<Button variant="ghost" size="xs" />}>
                        退订
                      </AlertDialogTrigger>
                      <AlertDialogPopup>
                        <AlertDialogHeader>
                          <AlertDialogTitle>取消此外部监听？</AlertDialogTitle>
                          <AlertDialogDescription>
                            取消后将不再自动轮询唤醒本任务。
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
                                onClick={async () => {
                                  await rpcCall(
                                    "watches.cancel",
                                    { id: w.id, taskId: task.id, actor: "human" },
                                    { mutate: true },
                                  );
                                  await qc.invalidateQueries({ queryKey: qk.taskDetail(taskId) });
                                  toastManager.add({ title: "已退订外部监听", type: "info" });
                                }}
                              />
                            }
                          >
                            取消监听
                          </AlertDialogClose>
                        </AlertDialogFooter>
                      </AlertDialogPopup>
                    </AlertDialog>
                  ) : null}
                </div>
              );
            })}
          </FramePanel>
        </Frame>
      ) : null}

      {/* 人工备注与重新派发 */}
      <Frame>
        <FramePanel className="flex flex-col gap-3">
          <Field>
            <FieldLabel>人工备注</FieldLabel>
            <Textarea
              aria-label="人工备注"
              value={noteDraft}
              onChange={(e) => setNoteDraft(e.target.value)}
              rows={2}
              placeholder="记录跟进结论或验收说明"
            />
          </Field>
          <div className="flex justify-end">
            <Button
              variant="outline"
              size="sm"
              loading={saveNoteMutation.isPending}
              onClick={() => saveNoteMutation.mutate()}
            >
              保存备注
            </Button>
          </div>

          <div className="flex flex-col gap-2.5 border-t border-border pt-3">
            <div className="text-xs font-medium text-foreground">重新派发执行</div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <Field>
                <FieldLabel>目标角色</FieldLabel>
                <Select
                  items={roleOptions}
                  value={rerunRoleId}
                  onValueChange={(v) => {
                    if (v) setRerunRoleId(v);
                  }}
                >
                  <SelectTrigger size="sm" aria-label="目标角色">
                    <SelectValue placeholder="默认沿用当前角色" />
                  </SelectTrigger>
                  <SelectPopup>
                    {roleOptions.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>
              <Field>
                <FieldLabel>补充指令</FieldLabel>
                <Textarea
                  aria-label="补充指令"
                  value={rerunInstruction}
                  onChange={(e) => setRerunInstruction(e.target.value)}
                  rows={1}
                  placeholder="例如：请重点检查边界条件"
                />
              </Field>
            </div>
            <div className="flex justify-end">
              <Button
                variant="outline"
                size="sm"
                loading={rerunMutation.isPending}
                onClick={() => rerunMutation.mutate()}
              >
                <Play />
                <span>重新派发</span>
              </Button>
            </div>
          </div>
        </FramePanel>
      </Frame>
    </div>
  );
}
