import { Link } from "@tanstack/react-router";
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Maximize2,
  Play,
  Radio,
  ShieldCheck,
} from "lucide-react";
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
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { toastManager } from "@/components/ui/toast.tsx";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip.tsx";
import { formatCountdown, getTaskStatusMeta, WATCH_STATUS_META } from "../lib/format.ts";
import { qk } from "../lib/query.ts";
import { rpcCall } from "../lib/rpc.ts";
import { describeTaskPermission, parseInboxContextFromRequestText } from "../lib/workflows-view.ts";
import { MarkdownRenderer } from "./MarkdownRenderer.tsx";
import { useTaskDetail, type TaskDetailViewProps } from "./task/useTaskDetail.ts";
import { TaskDependencies } from "./task/TaskDependencies.tsx";
import { TaskRunHistory } from "./task/TaskRunHistory.tsx";
import { TaskChecks } from "./task/TaskChecks.tsx";
import { TaskAutonomy } from "./task/TaskAutonomy.tsx";
import { TaskRollback } from "./task/TaskRollback.tsx";

export function TaskDetailView(props: TaskDetailViewProps) {
  const {
    taskId, inDrawer, onOpenDoc, qc, noteDraft, setNoteDraft, rerunRoleId, setRerunRoleId,
    rerunInstruction, setRerunInstruction, actionError, inboxContextOpen, setInboxContextOpen,
    detail, isLoading, error, roleMap, projectMap, roleOptions, completeMutation, saveNoteMutation,
    rerunMutation, dependencies, history,
  } = useTaskDetail(props);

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

  const { task, activeWatches } = detail;
  const statusMeta = getTaskStatusMeta(task);
  const project = projectMap.get(task.projectId);
  const assignedRole = task.roleId ? roleMap.get(task.roleId) : null;
  const permissionMeta = describeTaskPermission(task);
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
                {task.effectiveAutonomyMode === "manual" ? "人工确认完成" : permissionMeta.kind === "human_gate"
                  ? "确认完成并放行下一阶段"
                  : permissionMeta.kind === "lead_approvable"
                    ? "人工确认完成"
                    : "确认完成"}
              </span>
            </Button>
          ) : null}
        </div>
      </div>

      <TaskAutonomy key={task.id} task={task} />
      {actionError ? (
        <Alert variant="error">
          <AlertCircle />
          <AlertTitle>操作失败</AlertTitle>
          <AlertDescription>{actionError}</AlertDescription>
        </Alert>
      ) : null}

      {task.disconnectSnapshot && !task.disconnectSnapshot.reconciled ? (
        <Alert variant="warning">
          <AlertCircle />
          <AlertTitle>执行器断连 · 现场待对账（已禁止自动换机续写）</AlertTitle>
          <AlertDescription className="flex flex-col gap-2 text-xs">
            <div className="font-mono">
              节点：{task.disconnectSnapshot.nodeId}
              {task.disconnectSnapshot.branch ? ` · 分支：${task.disconnectSnapshot.branch}` : ""}
              {task.disconnectSnapshot.worktreePath ? ` · 目录：${task.disconnectSnapshot.worktreePath}` : ""}
            </div>
            {task.disconnectSnapshot.dirtyFiles.length > 0 ? (
              <div className="font-mono">
                未提交改动：{task.disconnectSnapshot.dirtyFiles.join("、")}
              </div>
            ) : (
              <div>断连原因：{task.disconnectSnapshot.reason}</div>
            )}
            <div>
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  void rpcCall(
                    "tasks.reconcile",
                    { id: task.id, note: "已在任务详情确认现场" },
                    { mutate: true },
                  )
                    .then(() => {
                      void qc.invalidateQueries({ queryKey: qk.taskDetail(taskId) });
                      toastManager.add({ title: "已标记断连现场完成对账", type: "success" });
                    })
                    .catch((err) => {
                      toastManager.add({
                        title: "对账失败",
                        description: err instanceof Error ? err.message : String(err),
                        type: "error",
                      });
                    });
                }}
              >
                确认已对账
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : null}

      {task.repoRef || task.worktreePath || task.branch || task.baseSha ? (
        <Frame>
          <FrameHeader>
            <FrameTitle>隔离工作树与版本</FrameTitle>
          </FrameHeader>
          <FramePanel className="grid gap-1.5 font-mono text-[11px] text-muted-foreground">
            {task.repoRef ? <div>仓库：{task.repoRef}</div> : null}
            {task.nodeId ? <div>节点：{task.nodeId}</div> : null}
            {task.branch ? <div>分支：{task.branch}</div> : null}
            {task.baseSha ? <div>基线 SHA：{task.baseSha}</div> : null}
            {task.worktreePath ? <div className="break-all">目录：{task.worktreePath}</div> : null}
            {task.ownerRunId ? <div>写者 Run：{task.ownerRunId}</div> : null}
            <TaskRollback key={task.id} task={task} busy={detail.runs.some(run =>
              run.status === "running" || run.status === "queued")} />
          </FramePanel>
        </Frame>
      ) : null}

      {task.requiredChecks?.length || task.checkPause ? <TaskChecks key={task.id} task={task} /> : null}
      <TaskDependencies {...dependencies} detail={detail} />
      <TaskRunHistory {...history} detail={detail} />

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

          {task.status !== "done" && task.status !== "cancelled" ? <div className="flex flex-col gap-2.5 border-t border-border pt-3">
            <div className="text-xs font-medium text-foreground">
              {task.effectiveAutonomyMode === "manual" ? "人工派发执行" : "重新派发执行"}
            </div>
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
                    <SelectValue placeholder="选择执行角色" />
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
                disabled={!!task.blockedCount || !rerunRoleId ||
                  (!!task.checkPause && !rerunInstruction.trim() && rerunRoleId === task.roleId)}
                onClick={() => rerunMutation.mutate()}
              >
                <Play />
                <span>{task.effectiveAutonomyMode === "manual" ? "确认派发" : "重新派发"}</span>
              </Button>
            </div>
          </div> : null}
        </FramePanel>
      </Frame>
    </div>
  );
}
