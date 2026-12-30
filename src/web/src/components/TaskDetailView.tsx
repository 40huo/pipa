// 统一任务详情视图（供 /tasks/$taskId 独立页 与 Tasks 列表右侧 Drawer 共享）
// 核心亮点：实时订阅 Worker task.stream + 历史 TaskRuns 按时间线可展开 ADE 级 Trace
import type { AgentRole, Project, TaskRun } from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  Maximize2,
  Play,
  Radio,
  ShieldCheck,
  UserCheck,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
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
import { mergeTraceSteps } from "../lib/trace-adapter.ts";
import { useWs } from "../lib/ws-context.tsx";
import { AgentTraceTimeline } from "./AgentTraceTimeline.tsx";
import { ActionButton } from "./arc/action-button/action-button.tsx";
import { AgentStatus } from "./arc/agent-status/agent-status.tsx";
import { Alert } from "./arc/alert/alert.tsx";
import { Badge } from "./arc/badge/badge.tsx";
import { Button } from "./arc/button/button.tsx";
import { Combobox } from "./arc/combobox/combobox.tsx";
import { ConfirmPopover } from "./arc/confirm-popover/confirm-popover.tsx";
import { ExpandableCard } from "./arc/expandable-card/expandable-card.tsx";
import { FormField } from "./arc/form-field/form-field.tsx";
import { Skeleton } from "./arc/skeleton/skeleton.tsx";
import { Textarea } from "./arc/textarea/textarea.tsx";
import { MarkdownRenderer } from "./MarkdownRenderer.tsx";

export interface TaskDetailViewProps {
  taskId: string;
  projects: Project[];
  roles: AgentRole[];
  highlightRunId?: string;
  /** 是否在抽屉内渲染（显示右上角“全屏打开”按钮） */
  inDrawer?: boolean;
  onOpenDoc: (uri: string) => void;
  onCloseDrawer?: () => void;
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
  liveSteps?: import("@pipa/protocol").TraceStep[];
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
    <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)]">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full cursor-pointer flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-left hover:bg-[var(--surface-muted)]/60 rounded-xl"
      >
        <div className="flex min-w-0 items-center gap-2">
          {expanded ? (
            <ChevronDown className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
          ) : (
            <ChevronRight className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
          )}
          <Badge size="sm" tone={meta.tone} dot>
            {meta.label}
          </Badge>
          <span className="truncate text-sm font-medium text-[var(--foreground)]">
            {roleName}
          </span>
          <span className="pipa-mono hidden text-xs text-[var(--text-muted)] sm:inline">
            {run.runtimeId}
          </span>
        </div>
        <div className="pipa-num flex shrink-0 items-center gap-2 text-xs text-[var(--text-muted)]">
          {tokenSummary ? <span>{tokenSummary}</span> : null}
          <span>{formatDuration(run.startedAt, run.endedAt)}</span>
          <span>{formatDateTime(run.startedAt)}</span>
        </div>
      </button>

      {expanded ? (
        <div className="space-y-3 border-t border-[var(--border-subtle)] px-3.5 py-3">
          {run.summary ? (
            <div className="text-sm text-[var(--text-secondary)]">
              <MarkdownRenderer content={run.summary} onOpenDoc={onOpenDoc} />
            </div>
          ) : null}

          {loadingTrace ? (
            <Skeleton lines={2} />
          ) : mergedSteps.length > 0 ? (
            <AgentTraceTimeline
              steps={mergedSteps}
              isLive={isLive}
              actorName={roleName}
              onOpenDoc={onOpenDoc}
              hideWhenEmpty={false}
            />
          ) : (
            <div className="text-xs text-[var(--text-muted)]">此条执行记录未包含详细轨迹数据。</div>
          )}

          {run.artifactUris.length > 0 ? (
            <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2.5">
              <div className="text-xs font-medium text-[var(--text-secondary)]">产出文档</div>
              <div className="flex flex-wrap gap-1.5">
                {run.artifactUris.map((uri) => (
                  <button
                    key={uri}
                    type="button"
                    onClick={() => onOpenDoc(uri)}
                    className="pipa-mono inline-flex cursor-pointer items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--surface-muted)] px-2 py-1 text-xs text-[var(--foreground)] hover:border-[var(--border-strong)]"
                  >
                    <FileText className="h-3 w-3 text-[var(--text-muted)]" />
                    <span className="truncate max-w-[260px]">{uri}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {run.evidenceRefs.length > 0 ? (
            <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2.5">
              <div className="text-xs font-medium text-[var(--text-secondary)]">证据链</div>
              <div className="flex flex-wrap gap-1.5">
                {run.evidenceRefs.map((ref) => (
                  <span
                    key={`${ref.uri}@${ref.rev}`}
                    className="pipa-mono inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-muted)] px-2 py-0.5 text-xs text-[var(--text-secondary)]"
                  >
                    <span>{ref.uri}</span>
                    <span>v{ref.rev}</span>
                    <span>#{ref.sha256.slice(0, 8)}</span>
                  </span>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function TaskDetailView({
  taskId,
  projects,
  roles,
  highlightRunId,
  inDrawer = false,
  onOpenDoc,
}: TaskDetailViewProps) {
  const qc = useQueryClient();
  const { taskStreams, subscribeTask } = useWs();
  const [noteDraft, setNoteDraft] = useState("");
  const [rerunRoleId, setRerunRoleId] = useState("");
  const [rerunInstruction, setRerunInstruction] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);

  const { data: detail, isLoading, error } = useQuery({
    queryKey: qk.taskDetail(taskId),
    queryFn: () => api.taskDetail(taskId),
    enabled: Boolean(taskId),
  });

  useEffect(() => {
    if (!taskId) return;
    return subscribeTask({ taskId });
  }, [taskId, subscribeTask]);

  useEffect(() => {
    if (detail?.task) {
      setNoteDraft(detail.task.note ?? "");
      setRerunRoleId(detail.task.roleId ?? "");
    }
  }, [detail?.task?.id, detail?.task?.note, detail?.task?.roleId]);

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
          keywords: [r.slug, r.description, r.kind],
        })),
    [roles],
  );

  const completeMutation = useMutation({
    mutationFn: () =>
      rpcCall("tasks.complete", { id: taskId, actor: "human" }, { mutate: true }),
    onSuccess: () => {
      setActionError(null);
      void qc.invalidateQueries({ queryKey: qk.taskDetail(taskId) });
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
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
    },
    onError: (err) => setActionError(err instanceof Error ? err.message : String(err)),
  });

  if (isLoading) {
    return (
      <div className="space-y-4 p-4">
        <Skeleton lines={2} />
        <Skeleton lines={4} />
        <Skeleton lines={3} />
      </div>
    );
  }

  if (error || !detail) {
    return (
      <div className="p-4">
        <Alert tone="danger" title="无法加载任务详情">
          {error instanceof Error ? error.message : "任务不存在或已被移除"}
        </Alert>
      </div>
    );
  }

  const { task, runs, originIntentRef, activeWatches } = detail;
  const statusMeta = getTaskStatusMeta(task);
  const project = projectMap.get(task.projectId);
  const assignedRole = task.roleId ? roleMap.get(task.roleId) : null;
  const liveEntry = taskStreams[task.id];
  const hasActiveLive = Boolean(liveEntry?.active && liveEntry.trace.steps.length > 0);
  const sortedRuns = [...runs].sort((a, b) => b.startedAt - a.startedAt);

  return (
    <div className="space-y-5 min-w-0">
      {/* 顶栏信息 */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--border-subtle)] pb-4">
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge size="sm" tone={statusMeta.tone} dot>
              {statusMeta.label}
            </Badge>
            {project ? (
              <Link
                to="/projects/$projectId/overview"
                params={{ projectId: project.id }}
                className="text-xs text-[var(--text-secondary)] hover:text-[var(--foreground)] hover:underline"
              >
                {project.title}
              </Link>
            ) : null}
            <Badge size="sm" tone="neutral">
              {assignedRole?.name ?? "总管家 / 待派"}
            </Badge>
          </div>
          <h2 className="text-lg font-medium text-[var(--foreground)] leading-snug">
            {task.title}
          </h2>
          {task.requestText ? (
            <div className="text-sm text-[var(--text-secondary)]">
              <MarkdownRenderer content={task.requestText} onOpenDoc={onOpenDoc} />
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {inDrawer ? (
            <Link
              to="/tasks/$taskId"
              params={{ taskId: task.id }}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--foreground)]"
              title="全屏打开任务详情"
              aria-label="全屏打开任务详情"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </Link>
          ) : null}
          {task.docUri ? (
            <Button variant="secondary" size="sm" onClick={() => onOpenDoc(task.docUri)}>
              <ExternalLink className="h-3.5 w-3.5" />
              <span>任务文档</span>
            </Button>
          ) : null}
          {task.status === "in_review" ? (
            <Button
              variant="primary"
              size="sm"
              loading={completeMutation.isPending}
              onClick={() => completeMutation.mutate()}
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              <span>确认完成</span>
            </Button>
          ) : null}
        </div>
      </div>

      {actionError ? (
        <Alert tone="danger" title="操作失败">
          {actionError}
        </Alert>
      ) : null}

      {/* 实时 Worker 执行流 */}
      {hasActiveLive || task.status === "doing" ? (
        <section className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-medium text-[var(--foreground)]">实时执行中</h3>
            <AgentStatus
              status="working"
              agent={{ name: assignedRole?.name ?? "Worker" }}
              activity={{ label: assignedRole?.name ? `${assignedRole.name} 正在执行` : "Worker 执行中" }}
              idleLabel="就绪"
              emptyText="暂无活动"
              openLabel="展开详情"
            />
          </div>
          {liveEntry && liveEntry.trace.steps.length > 0 ? (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3.5">
              <AgentTraceTimeline
                steps={liveEntry.trace.steps}
                isLive={liveEntry.active}
                actorName={assignedRole?.name ?? "Worker"}
                onOpenDoc={onOpenDoc}
                hideWhenEmpty={false}
              />
            </div>
          ) : (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-muted)] px-3.5 py-2.5 text-xs text-[var(--text-muted)]">
              已订阅实时执行流，等待下一条推理或工具调用事件…
            </div>
          )}
        </section>
      ) : null}

      {/* 历史执行轨迹（TaskRuns） */}
      <section className="space-y-2.5">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-medium text-[var(--foreground)]">
            执行历史（<span className="pipa-num">{sortedRuns.length}</span>）
          </h3>
        </div>
        {sortedRuns.length === 0 ? (
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-muted)] px-4 py-4 text-xs text-[var(--text-muted)]">
            暂无 Worker 执行记录。若任务交由总管家或项目主管处理，可前往对应对话线程查看主管推理轨迹。
          </div>
        ) : (
          <div className="space-y-2.5">
            {sortedRuns.map((run, idx) => {
              const rRole = run.roleId ? roleMap.get(run.roleId)?.name ?? run.roleId : "Worker";
              const isRunLive = Boolean(liveEntry?.active && liveEntry.runId === run.id);
              const liveSteps = liveEntry?.runId === run.id ? liveEntry.trace.steps : undefined;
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

      {/* 原意溯源（originIntentRef） */}
      {originIntentRef ? (
        <ExpandableCard
          title={`用户原话溯源 · 来自 ${ORIGIN_CHANNEL_LABEL[originIntentRef.channel] ?? originIntentRef.channel}`}
          description={formatDateTime(originIntentRef.createdAt)}
          defaultExpanded={false}
        >
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <Badge
                size="sm"
                tone={originIntentRef.actorKind === "human" ? "success" : "warning"}
                dot
              >
                {originIntentRef.actorKind === "human" ? (
                  <span className="inline-flex items-center gap-1">
                    <UserCheck className="h-3 w-3" />
                    人工原话
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1">
                    <ShieldCheck className="h-3 w-3" />
                    外部不可信来源
                  </span>
                )}
              </Badge>
            </div>
            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-muted)] p-3 text-sm whitespace-pre-wrap text-[var(--foreground)]">
              {originIntentRef.excerpt}
            </div>
          </div>
        </ExpandableCard>
      ) : null}

      {/* 外部事件订阅（urlWatches） */}
      {activeWatches && activeWatches.length > 0 ? (
        <section className="space-y-2.5">
          <h3 className="text-sm font-medium text-[var(--foreground)]">外部事件订阅</h3>
          <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border)] bg-[var(--surface)]">
            {activeWatches.map((w) => {
              const wm = WATCH_STATUS_META[w.status];
              return (
                <div key={w.id} className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-2">
                      <Radio className="h-3.5 w-3.5 shrink-0 text-[var(--info)]" />
                      <span className="pipa-mono truncate text-xs text-[var(--foreground)]">
                        {w.displayTarget}
                      </span>
                      <Badge size="sm" tone={wm.tone}>
                        {wm.label}
                      </Badge>
                    </div>
                    <div className="truncate text-xs text-[var(--text-secondary)]">
                      {w.conditionSummary}
                      {w.nextCheckAt ? ` · 下次检查：${formatCountdown(w.nextCheckAt)}` : ""}
                    </div>
                  </div>
                  {w.status === "active" ? (
                    <ConfirmPopover
                      title="取消此外部监听？"
                      description="取消后将不再自动轮询唤醒本任务。"
                      confirmLabel="取消监听"
                      tone="danger"
                      onConfirm={async () => {
                        await rpcCall(
                          "watches.cancel",
                          { id: w.id, taskId: task.id, actor: "human" },
                          { mutate: true },
                        );
                        await qc.invalidateQueries({ queryKey: qk.taskDetail(taskId) });
                      }}
                    >
                      <Button variant="ghost" size="sm">
                        退订
                      </Button>
                    </ConfirmPopover>
                  ) : null}
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* 人工备注与重新派发 */}
      <section className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
        <FormField label="人工备注">
          <Textarea
            label=""
            aria-label="人工备注"
            value={noteDraft}
            onChange={(e) => setNoteDraft(e.target.value)}
            rows={2}
            placeholder="记录跟进结论或验收说明"
          />
        </FormField>
        <div className="flex justify-end">
          <ActionButton
            label="保存备注"
            pendingLabel="保存中…"
            successLabel="已保存"
            onAction={async () => {
              await rpcCall(
                "tasks.update",
                { id: task.id, note: noteDraft, actor: "human" },
                { mutate: true },
              );
              await qc.invalidateQueries({ queryKey: qk.taskDetail(taskId) });
              await qc.invalidateQueries({ queryKey: qk.tasksAll() });
            }}
          />
        </div>

        <div className="border-t border-[var(--border-subtle)] pt-3 space-y-2.5">
          <div className="text-sm font-medium text-[var(--foreground)]">重新派发执行</div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <FormField label="目标角色">
              <Combobox
                label=""
                aria-label="目标角色"
                options={roleOptions}
                value={rerunRoleId}
                onValueChange={setRerunRoleId}
                placeholder="默认沿用当前角色"
                emptyMessage="未找到匹配角色"
              />
            </FormField>
            <FormField label="补充指令" optional>
              <Textarea
                label=""
                aria-label="补充指令"
                value={rerunInstruction}
                onChange={(e) => setRerunInstruction(e.target.value)}
                rows={1}
                placeholder="例如：请重点检查边界条件"
              />
            </FormField>
          </div>
          <div className="flex justify-end">
            <Button
              variant="secondary"
              size="sm"
              loading={rerunMutation.isPending}
              onClick={() => rerunMutation.mutate()}
            >
              <Play className="h-3.5 w-3.5" />
              <span>重新派发</span>
            </Button>
          </div>
        </div>
      </section>
    </div>
  );
}
