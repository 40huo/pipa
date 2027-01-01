import type { TaskDetail, TaskRun, TraceStep } from "@pipa/protocol";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, FileText, ShieldCheck, UserCheck } from "lucide-react";
import { useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { Spinner } from "@/components/ui/spinner.tsx";
import {
  formatDateTime,
  formatDuration,
  ORIGIN_CHANNEL_LABEL,
  RUN_STATUS_META,
} from "../../lib/format.ts";
import { api, qk } from "../../lib/query.ts";
import { mergeTraceSteps } from "../../lib/trace-adapter.ts";
import { AgentTraceTimeline } from "../AgentTraceTimeline.tsx";
import { MarkdownRenderer } from "../MarkdownRenderer.tsx";
import type { useTaskDetail } from "./useTaskDetail.ts";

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

export function TaskRunHistory({
  highlightRunId, onOpenDoc, liveEntry, liveTaskInspection, roleMap, detail,
}: ReturnType<typeof useTaskDetail>["history"] & { detail: TaskDetail }) {
  const { task, runs, originIntentRef } = detail;
  const assignedRole = task.roleId ? roleMap.get(task.roleId) : null;
  const hasActiveLive = liveTaskInspection.showLiveBlock;
  const sortedRuns = [...runs].sort((a, b) => b.startedAt - a.startedAt);

  return (
    <>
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
    </>
  );
}
