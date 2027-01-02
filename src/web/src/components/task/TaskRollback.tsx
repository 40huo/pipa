import type { Task } from "@pipa/protocol";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Undo2 } from "lucide-react";
import { useState } from "react";
import {
  AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader,
  AlertDialogPopup, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog.tsx";
import { Button } from "@/components/ui/button.tsx";
import { qk } from "@/lib/query.ts";
import { rpcCall } from "@/lib/rpc.ts";
import { errorMessage } from "@/lib/utils.ts";

export function TaskRollback({ task, busy }: { task: Task; busy: boolean }) {
  const qc = useQueryClient();
  // 二次确认期间 SSE 可刷新详情，提交时只允许回退人看到的那一轮。
  const [target, setTarget] = useState<Task | null>(null);
  const mutation = useMutation({
    mutationFn: (snapshot: Task) => rpcCall("tasks.rollback", {
      id: snapshot.id, actor: "human",
      expectedDeliveryRunId: snapshot.deliveryRunId ?? null, expectedOwnerRunId: snapshot.ownerRunId ?? null,
    }, { mutate: true }),
    onSuccess: () => setTarget(null),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.taskDetail(task.id) });
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      if (task.parentTaskId) void qc.invalidateQueries({ queryKey: qk.taskChildren(task.parentTaskId) });
    },
  });
  if (!task.rollbackRef || !task.worktreePath || !task.branch || task.nodeId !== "server") return null;
  const unreconciled = task.disconnectSnapshot && !task.disconnectSnapshot.reconciled;
  return (
    <div className="flex flex-wrap items-center gap-2 pt-1 font-sans text-xs">
      <AlertDialog open={!!target} onOpenChange={open => {
        if (mutation.isPending) return;
        if (open) mutation.reset();
        setTarget(open ? task : null);
      }}>
        <AlertDialogTrigger disabled={busy || !!unreconciled}
          render={<Button size="xs" variant="destructive-outline" />}>
          <Undo2 />回退改动
        </AlertDialogTrigger>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>确认回退任务分支？</AlertDialogTitle>
            <AlertDialogDescription className="break-all">
              将 {target?.branch} 重置至 {target?.rollbackRef}。会清除未提交的改动和未跟踪文件，撤销当前交付及检查资格。
              原提交会保留本地备份引用，运行记录和主分支保持不变。
              {target?.status !== "cancelled" ? "任务将转为等待人工处理。" : "任务保持已取消。"}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {mutation.error ? <p className="px-6 text-sm text-destructive" role="alert">{errorMessage(mutation.error)}</p> : null}
          <AlertDialogFooter>
            <AlertDialogClose disabled={mutation.isPending} render={<Button variant="outline" />}>取消</AlertDialogClose>
            <Button variant="destructive" loading={mutation.isPending} disabled={!target || busy}
              onClick={() => target && mutation.mutate(target)}>确认回退</Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      {busy || unreconciled ? <span>{busy ? "请先停止排队或运行中的作业" : "请先对账断连现场"}</span> : null}
      {mutation.data ? <span role="status" className="break-all">已回退，原提交保存在 {mutation.data.backupRef}</span> : null}
    </div>
  );
}
