import type { TaskDetail } from "@pipa/protocol";
import { Link } from "@tanstack/react-router";
import { GitBranch, Link2, Lock, Plus, X } from "lucide-react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Frame, FramePanel } from "@/components/ui/frame.tsx";
import { Popover, PopoverPopup, PopoverTrigger } from "@/components/ui/popover.tsx";
import { summarizeTaskBlockers } from "../../lib/workflows-view.ts";
import { TaskStagePipeline } from "../TaskStagePipeline.tsx";
import { WakeupList } from "../WakeupList.tsx";
import type { useTaskDetail } from "./useTaskDetail.ts";

export function TaskDependencies({
  projects, roles, onSelectTask, depPopoverOpen, setDepPopoverOpen, allTasksQuery, addDepMutation,
  removeDepMutation, detail,
}: ReturnType<typeof useTaskDetail>["dependencies"] & { detail: TaskDetail }) {
  const { task, activeWatches } = detail;
  const allTasks = allTasksQuery.data ?? [];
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

  return (
    <>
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
          hasRepo={!!projects.find(p => p.id === task.projectId)?.repoConfig}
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
    </>
  );
}
