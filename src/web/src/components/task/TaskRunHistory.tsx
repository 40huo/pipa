import type { RunnerJob, TaskDetail, TaskRun, TraceStep } from "@pipa/protocol";
import { useQuery } from "@tanstack/react-query";
import {
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  FileText,
  ShieldCheck,
  Square,
  Terminal,
  UserCheck,
} from "lucide-react";
import { useMemo, useState } from "react";
import { errorMessage } from "@/lib/utils.ts";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { Spinner } from "@/components/ui/spinner.tsx";
import {
  formatCacheUsageSummary,
  formatDateTime,
  formatDuration,
  ORIGIN_CHANNEL_LABEL,
  RUN_STATUS_META,
} from "../../lib/format.ts";
import { api, qk } from "../../lib/query.ts";
import type { RuntimeHealthItem } from "../../lib/rpc.ts";
import { mergeTraceSteps } from "../../lib/trace-adapter.ts";
import { AgentTraceTimeline } from "../AgentTraceTimeline.tsx";
import { MarkdownRenderer } from "../MarkdownRenderer.tsx";
import type { useTaskDetail } from "./useTaskDetail.ts";

/** 判断某条执行记录当前是否支持人工中途 Steer（仅运行态且非受限作业，且底层运行时声明 supportsSteer） */
export function canSteerTaskRun(
  run: TaskRun | undefined,
  job: RunnerJob | undefined,
  runtimes?: readonly RuntimeHealthItem[],
): boolean {
  if (job || !run || run.status !== "running") return false;
  if (run.runtimeId === "git:integration") return false;
  const matched = runtimes?.find((rt) => rt.id === run.runtimeId);
  if (matched) {
    return Boolean(matched.capabilities.supportsSteer);
  }
  return run.runtimeId === "pi-durable";
}

function RunSteerBar({
  runId,
  isSteering,
  onSteerRun,
}: {
  runId: string;
  isSteering: boolean;
  onSteerRun: (runId: string, text: string) => Promise<unknown>;
}) {
  const [draft, setDraft] = useState("");
  const [feedback, setFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const submit = async () => {
    const trimmed = draft.trim();
    if (!trimmed || isSteering) return;
    setFeedback(null);
    try {
      await onSteerRun(runId, trimmed);
      setDraft("");
      setFeedback({ kind: "ok", text: "已注入纠偏指令，Worker 将在下一检查点立即响应" });
    } catch (err) {
      setFeedback({ kind: "error", text: errorMessage(err) });
    }
  };

  return (
    <div data-steer-bar-for={runId} className="flex flex-col gap-1.5 border-t border-border pt-2.5">
      <form
        className="flex items-center gap-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Input
          size="sm"
          value={draft}
          disabled={isSteering}
          onChange={(e) => {
            setDraft(e.target.value);
            if (feedback) setFeedback(null);
          }}
          placeholder="发现跑偏？输入中途纠偏指令，Enter 立即插话…"
          aria-label="向运行中的 Worker 发送中途纠偏指令"
          className="flex-1 text-xs"
        />
        <Button
          type="submit"
          variant="default"
          size="xs"
          loading={isSteering}
          disabled={!draft.trim() || isSteering}
        >
          <CornerDownRight className="size-3" />
          <span>中途纠偏</span>
        </Button>
      </form>
      {feedback ? (
        <div
          role={feedback.kind === "error" ? "alert" : "status"}
          className={
            feedback.kind === "error"
              ? "text-[11px] text-destructive-foreground"
              : "text-[11px] text-muted-foreground"
          }
        >
          {feedback.text}
        </div>
      ) : null}
    </div>
  );
}

function RunJobLogs({ runId, isLive }: { runId: string; isLive: boolean }) {
  const { data: chunks, isLoading } = useQuery({
    queryKey: qk.runnerJobLogs(runId),
    queryFn: () => api.runnerJobLogs(runId),
    refetchInterval: isLive ? 1500 : false,
  });

  if (isLoading) return <Skeleton className="h-14 w-full" />;
  if (!chunks?.length) return null;

  return (
    <div className="flex flex-col gap-1 border-t border-border pt-2.5">
      <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
        <Terminal className="size-3" />
        <span>分段作业日志（{chunks.length} 段）</span>
      </div>
      <pre className="max-h-60 overflow-auto rounded-lg border border-border bg-muted/40 p-2.5 font-mono text-[11px] leading-relaxed text-foreground whitespace-pre-wrap">
        {chunks.map((c) => (
          <span
            key={c.chunkIndex}
            className={c.stream === "stderr" ? "text-destructive-foreground" : undefined}
          >
            {c.text}
          </span>
        ))}
      </pre>
    </div>
  );
}

function RunTraceCard({
  run,
  job,
  roleName,
  defaultExpanded,
  liveSteps,
  isLive,
  canSteer,
  isCancelling,
  isSteering,
  onCancelRun,
  onSteerRun,
  onOpenDoc,
}: {
  run: TaskRun;
  job?: RunnerJob;
  roleName: string;
  defaultExpanded: boolean;
  liveSteps?: TraceStep[];
  isLive: boolean;
  canSteer: boolean;
  isCancelling: boolean;
  isSteering: boolean;
  onCancelRun: (runId: string) => void;
  onSteerRun: (runId: string, text: string) => Promise<unknown>;
  onOpenDoc: (uri: string) => void;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const meta = RUN_STATUS_META[run.status] ?? { label: run.status, variant: "outline" as const };
  const canCancel = run.status === "running" || run.status === "queued";

  const { data: fetchedTrace, isLoading: loadingTrace } = useQuery({
    queryKey: qk.traceByRun(run.id),
    queryFn: () => api.traceByRun(run.id),
    enabled: expanded && !run.traceSteps?.length && !isLive,
  });

  const mergedSteps = useMemo(() => {
    const base = run.traceSteps?.length ? run.traceSteps : (fetchedTrace ?? []);
    return mergeTraceSteps(base, liveSteps);
  }, [run.traceSteps, fetchedTrace, liveSteps]);

  const cacheSummary = useMemo(() => formatCacheUsageSummary(run.usage), [run.usage]);

  const tokenSummary = useMemo(() => {
    const input = run.usage?.inputTokens ?? 0;
    const output = run.usage?.outputTokens ?? 0;
    const cost = run.usage?.costUsd;
    const parts: string[] = [];
    if (input || output || cacheSummary) parts.push(`${input}/${output} tok`);
    if (cacheSummary) parts.push(cacheSummary.label);
    if (typeof cost === "number" && cost > 0) parts.push(`$${cost.toFixed(4)}`);
    return parts.join(" · ");
  }, [run.usage, cacheSummary]);

  return (
    <Collapsible
      open={expanded}
      onOpenChange={setExpanded}
      data-run-id={run.id}
      className="rounded-xl border border-border bg-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-2.5">
        <CollapsibleTrigger className="flex min-w-0 flex-1 cursor-pointer flex-wrap items-center justify-between gap-2 text-left transition-colors hover:opacity-85">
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
            <span className="font-mono text-[10px] text-muted-foreground">
              {run.id.slice(0, 8)}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2 font-mono text-[11px] tabular-nums text-muted-foreground">
            {job && job.exitCode !== null ? (
              <span>exit={job.exitCode}</span>
            ) : null}
            {tokenSummary ? (
              <span title={cacheSummary?.title}>{tokenSummary}</span>
            ) : null}
            <span>{run.status === "queued" ? "排队中" : formatDuration(run.startedAt, run.endedAt)}</span>
            <span>{formatDateTime(run.startedAt)}</span>
          </div>
        </CollapsibleTrigger>

        {canCancel ? (
          <Button
            variant="outline"
            size="xs"
            loading={isCancelling}
            onClick={() => onCancelRun(run.id)}
          >
            <Square className="size-3" />
            <span>{run.status === "queued" ? "取消排队" : "取消运行"}</span>
          </Button>
        ) : null}
      </div>

      <CollapsiblePanel className="border-t border-border px-3.5 py-3">
        <div className="flex flex-col gap-3">
          {run.headSha ? (
            <div className="break-all font-mono text-[11px] text-muted-foreground">
              {job ? "检查提交" : "候选提交"} {run.headSha}
              {run.rollbackRef ? <div>回退点 {run.rollbackRef}</div> : null}
              {run.prRef ? <div>PR {run.prRef}</div> : null}
            </div>
          ) : null}
          {job ? (
            <div className="grid gap-1 rounded-lg border border-border bg-muted/30 px-3 py-2 font-mono text-[11px] text-muted-foreground">
              <div className="text-foreground">{job.commandSummary}</div>
              <div>
                目录：{job.cwd}
                {job.headSha ? ` · HEAD: ${job.headSha.slice(0, 12)}` : ""}
                {job.exitCode !== null ? ` · exitCode=${job.exitCode}` : ""}
              </div>
              {job.preview ? (
                <div>
                  隔离实例：{job.preview.url}（端口 {job.preview.port}）
                </div>
              ) : null}
            </div>
          ) : null}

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
              {run.status === "queued"
                ? "正在等待同任务上一轮运行释放写租约…"
                : "此条执行记录未包含详细轨迹数据。"}
            </div>
          )}

          {job ? <RunJobLogs runId={run.id} isLive={run.status === "running"} /> : null}

          {canSteer ? (
            <RunSteerBar runId={run.id} isSteering={isSteering} onSteerRun={onSteerRun} />
          ) : null}

          {run.summary ? (
            <div className="border-t border-border pt-2.5 text-xs text-foreground">
              <MarkdownRenderer content={run.summary} onOpenDoc={onOpenDoc} />
            </div>
          ) : null}

          {run.artifactUris.length > 0 ? (
            <div className="flex flex-col gap-1.5 border-t border-border pt-2.5">
              <div className="text-[11px] font-medium text-muted-foreground">产出与引用</div>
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

export function TaskRunHistory({
  highlightRunId,
  onOpenDoc,
  taskStreams,
  liveTaskRuns,
  roleMap,
  jobMap,
  runtimes,
  cancellingRunId,
  steeringRunId,
  onCancelRun,
  onSteerRun,
  detail,
}: ReturnType<typeof useTaskDetail>["history"] & { detail: TaskDetail }) {
  const { task, runs, originIntentRef } = detail;
  const assignedRole = task.roleId ? roleMap.get(task.roleId) : null;
  const activeRunIdSet = new Set(liveTaskRuns.activeRunIds);
  const sortedRuns = [...runs].sort((a, b) => b.startedAt - a.startedAt);
  const hasRunningOrQueued =
    liveTaskRuns.liveEntries.length > 0 ||
    runs.some((r) => r.status === "running" || r.status === "queued") ||
    task.status === "doing";

  return (
    <>
      {/* 实时执行流（按 runId 独立渲染，杜绝多 Run 互相覆盖） */}
      {hasRunningOrQueued ? (
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-medium text-foreground">
              实时执行中
              {liveTaskRuns.liveEntries.length > 1 ? (
                <span className="ms-1 font-mono tabular-nums text-muted-foreground">
                  （{liveTaskRuns.liveEntries.length} 条并行）
                </span>
              ) : null}
            </h3>
            <Badge variant="info" size="sm">
              <Spinner className="size-2.5" />
              <span>{assignedRole?.name ?? "Worker"} 活跃中</span>
            </Badge>
          </div>
          {liveTaskRuns.liveEntries.length > 0 ? (
            <div className="flex flex-col gap-2">
              {liveTaskRuns.liveEntries.map((entry) => {
                const runId = entry.runId ?? entry.key;
                const matchedRun = runs.find((r) => r.id === runId);
                const matchedJob = jobMap.get(runId);
                const actor = matchedRun?.roleId
                  ? (roleMap.get(matchedRun.roleId)?.name ?? matchedRun.roleId)
                  : (assignedRole?.name ?? "Worker");
                const canSteerLive = canSteerTaskRun(matchedRun, matchedJob, runtimes);
                return (
                  <div
                    key={runId}
                    data-live-run-id={runId}
                    className="flex flex-col gap-2.5 rounded-xl border border-border bg-card p-3.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-[11px] text-muted-foreground">
                        Run {runId.slice(0, 8)}
                      </span>
                      <Button
                        variant="outline"
                        size="xs"
                        loading={cancellingRunId === runId}
                        onClick={() => onCancelRun(runId)}
                      >
                        <Square className="size-3" />
                        <span>取消此 Run</span>
                      </Button>
                    </div>
                    <AgentTraceTimeline
                      steps={entry.trace.steps}
                      isLive={entry.active}
                      actorName={actor}
                      onOpenDoc={onOpenDoc}
                      hideWhenEmpty={false}
                    />
                    {canSteerLive ? (
                      <RunSteerBar
                        runId={runId}
                        isSteering={steeringRunId === runId}
                        onSteerRun={onSteerRun}
                      />
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="rounded-lg border border-border bg-muted/40 px-3.5 py-2.5 text-xs text-muted-foreground">
              等待下一条推理或工具调用事件…
            </div>
          )}
        </section>
      ) : null}

      {/* 历史与排队执行轨迹（TaskRuns） */}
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
              const job = jobMap.get(run.id);
              const rRole = job
                ? `受限作业 · ${job.kind}`
                : run.runtimeId === "git:integration" ? "人工登记集成提交" : run.roleId
                  ? (roleMap.get(run.roleId)?.name ?? run.roleId)
                  : "Worker";
              const isRunLive = activeRunIdSet.has(run.id) || run.status === "running";
              const liveSteps = taskStreams[run.id]?.trace.steps;
              const expandedByDefault = highlightRunId
                ? run.id === highlightRunId
                : idx === 0 || run.status === "running" || run.status === "queued";
              return (
                <RunTraceCard
                  key={run.id}
                  run={run}
                  job={job}
                  roleName={rRole}
                  defaultExpanded={expandedByDefault}
                  liveSteps={liveSteps}
                  isLive={isRunLive}
                  canSteer={canSteerTaskRun(run, job, runtimes)}
                  isCancelling={cancellingRunId === run.id}
                  isSteering={steeringRunId === run.id}
                  onCancelRun={onCancelRun}
                  onSteerRun={onSteerRun}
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
    </>
  );
}
