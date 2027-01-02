import { errorMessage, indexById } from "@/lib/utils.ts";
import type { AgentRole, Project, RunnerJob, TaskDetail, TaskRerunLaunchResult } from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { toastManager } from "@/components/ui/toast.tsx";
import { api, qk } from "../../lib/query.ts";
import { rpcCall } from "../../lib/rpc.ts";
import { inspectLiveTaskRuns } from "../../lib/stream-reconcile.ts";
import { useRealtime } from "../../lib/realtime-context.tsx";

export interface TaskDetailViewProps {
  taskId: string;
  projects: Project[];
  roles: AgentRole[];
  highlightRunId?: string;
  inDrawer?: boolean;
  onOpenDoc: (uri: string) => void;
  onSelectTask?: (taskId: string) => void;
}

export function useTaskDetail({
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
  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);
  const [steeringRunId, setSteeringRunId] = useState<string | null>(null);
  const [depPopoverOpen, setDepPopoverOpen] = useState(false);
  const [inboxContextOpen, setInboxContextOpen] = useState(false);

  const { data: detail, isLoading, error } = useQuery({
    queryKey: qk.taskDetail(taskId),
    queryFn: () => api.taskDetail(taskId),
    enabled: Boolean(taskId),
  });
  const runnerJobsQuery = useQuery({
    queryKey: qk.runnerJobs(taskId),
    queryFn: () => api.runnerJobs(taskId),
    enabled: Boolean(taskId),
  });
  const allTasksQuery = useQuery({
    queryKey: qk.tasks(),
    queryFn: () => api.tasks(),
  });
  const runtimesQuery = useQuery({
    queryKey: qk.runtimes(),
    queryFn: api.runtimes,
  });

  useEffect(() => {
    if (detail?.task) {
      setNoteDraft(detail.task.note ?? "");
    }
  }, [detail?.task?.id, detail?.task?.note]);

  const liveTaskRuns = useMemo(
    () => inspectLiveTaskRuns(taskStreams, taskId, detail?.runs ?? []),
    [taskStreams, taskId, detail?.runs],
  );

  useEffect(() => {
    for (const staleKey of liveTaskRuns.staleRunIds) {
      clearTaskStream(staleKey);
    }
  }, [liveTaskRuns.staleRunIds, clearTaskStream]);

  const jobMap = useMemo(() => {
    const map = new Map<string, RunnerJob>();
    for (const job of runnerJobsQuery.data ?? []) {
      map.set(job.runId, job);
    }
    return map;
  }, [runnerJobsQuery.data]);

  const roleMap = useMemo(() => indexById(roles), [roles]);

  const projectMap = useMemo(() => indexById(projects), [projects]);

  const roleOptions = useMemo(
    () =>
      roles
        .filter((r) => r.enabled && r.kind === "worker")
        .map((r) => ({ value: r.id, label: r.name })),
    [roles],
  );
  const defaultWorker = roleOptions.find(option => option.value === detail?.task.roleId)?.value ??
    roleOptions.find(option => option.value === "researcher")?.value ?? "";
  useEffect(() => setRerunRoleId(defaultWorker), [detail?.task.id, defaultWorker]);

  const invalidateTask = () => {
    void qc.invalidateQueries({ queryKey: qk.taskDetail(taskId) });
    void qc.invalidateQueries({ queryKey: qk.runnerJobs(taskId) });
    void qc.invalidateQueries({ queryKey: qk.tasksAll() });
    void qc.invalidateQueries({ queryKey: qk.now() });
  };
  const onError = (err: unknown) => setActionError(errorMessage(err));

  const addDepMutation = useMutation({
    mutationFn: (blockedByTaskId: string) =>
      rpcCall("tasks.dependencies.add", { taskId, blockedByTaskId }, { mutate: true }),
    onSuccess: () => {
      setActionError(null);
      setDepPopoverOpen(false);
      invalidateTask();
      toastManager.add({ title: "已添加手动前置依赖", type: "success" });
    },
    onError,
  });

  const removeDepMutation = useMutation({
    mutationFn: (blockedByTaskId: string) =>
      rpcCall("tasks.dependencies.remove", { taskId, blockedByTaskId }, { mutate: true }),
    onSuccess: () => {
      setActionError(null);
      invalidateTask();
      toastManager.add({ title: "已移除手动依赖", type: "info" });
    },
    onError,
  });

  const completeMutation = useMutation({
    mutationFn: () =>
      rpcCall("tasks.complete", { id: taskId, actor: "human" }, { mutate: true }),
    onSuccess: () => {
      setActionError(null);
      invalidateTask();
      void qc.invalidateQueries({ queryKey: qk.now() });
      if (detail?.task.parentTaskId) {
        void qc.invalidateQueries({ queryKey: qk.taskChildren(detail.task.parentTaskId) });
      }
      toastManager.add({ title: "已确认完成任务", type: "success" });
    },
    onError,
  });

  const saveNoteMutation = useMutation({
    mutationFn: () =>
      rpcCall(
        "tasks.update",
        { id: taskId, note: noteDraft, actor: "human" },
        { mutate: true },
      ),
    onSuccess: () => {
      invalidateTask();
      toastManager.add({ title: "备注已保存", type: "success" });
    },
    onError,
  });

  const rerunMutation = useMutation({
    mutationFn: () =>
      rpcCall<TaskRerunLaunchResult | TaskDetail>(
        "tasks.rerun",
        {
          id: taskId,
          roleId: rerunRoleId || undefined,
          instruction: rerunInstruction.trim() || undefined,
        },
        { mutate: true },
      ),
    onSuccess: (res) => {
      setActionError(null);
      setRerunInstruction("");
      invalidateTask();
      const isQueued = "queued" in res && res.queued;
      toastManager.add({
        title: isQueued ? "已加入执行队列（等待当前写者释放）" : "已发起后台执行",
        type: "info",
      });
    },
    onError,
  });

  const cancelRunMutation = useMutation({
    mutationFn: (runId: string) => {
      setCancellingRunId(runId);
      return rpcCall("task_runs.cancel", { runId }, { mutate: true });
    },
    onSuccess: (res) => {
      setActionError(null);
      invalidateTask();
      void qc.invalidateQueries({ queryKey: qk.runnerJobLogs(res.runId) });
      toastManager.add({
        title: res.cancelled ? "已取消指定运行" : (res.message ?? "当前运行不可取消"),
        type: res.cancelled ? "info" : "warning",
      });
    },
    onError,
    onSettled: () => setCancellingRunId(null),
  });

  const steerRunMutation = useMutation({
    mutationFn: ({ runId, text }: { runId: string; text: string }) => {
      setSteeringRunId(runId);
      return rpcCall("task_runs.steer", { runId, text: text.trim() }, { mutate: true });
    },
    onSuccess: (res) => {
      setActionError(null);
      invalidateTask();
      void qc.invalidateQueries({ queryKey: qk.traceByRun(res.runId) });
      toastManager.add({
        title: "已向运行中的 Worker 发送纠偏指令",
        description: res.text.length > 60 ? `${res.text.slice(0, 60)}…` : res.text,
        type: "success",
      });
    },
    onError,
    onSettled: () => setSteeringRunId(null),
  });

  return {
    taskId, inDrawer, onOpenDoc, qc, noteDraft, setNoteDraft, rerunRoleId, setRerunRoleId,
    rerunInstruction, setRerunInstruction, actionError, inboxContextOpen, setInboxContextOpen,
    detail, isLoading, error, roleMap, projectMap, roleOptions, completeMutation, saveNoteMutation,
    rerunMutation,
    dependencies: {
      projects, roles, onSelectTask, depPopoverOpen, setDepPopoverOpen, allTasksQuery,
      addDepMutation, removeDepMutation,
    },
    history: {
      highlightRunId,
      onOpenDoc,
      taskStreams,
      liveTaskRuns,
      roleMap,
      jobMap,
      runtimes: runtimesQuery.data,
      cancellingRunId,
      steeringRunId,
      onCancelRun: (runId: string) => cancelRunMutation.mutate(runId),
      onSteerRun: (runId: string, text: string) => steerRunMutation.mutateAsync({ runId, text }),
    },
  };
}
