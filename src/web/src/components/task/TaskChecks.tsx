import type { RequiredCheck, Task } from "@pipa/protocol";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Checkbox } from "@/components/ui/checkbox.tsx";
import { Frame, FrameHeader, FramePanel, FrameTitle } from "@/components/ui/frame.tsx";
import { Input } from "@/components/ui/input.tsx";
import { RUN_STATUS_META } from "@/lib/format.ts";
import { qk } from "@/lib/query.ts";
import { rpcCall } from "@/lib/rpc.ts";
import { errorMessage } from "@/lib/utils.ts";

const labels = { check: "类型检查", test: "测试", build: "Web 构建" };

export function CheckPicker({ value, onChange }: { value: RequiredCheck[]; onChange: (v: RequiredCheck[]) => void }) {
  return (
    <fieldset className="grid gap-2 text-xs">
      <legend className="mb-2 font-medium">必需检查（可选）</legend>
      <div className="flex flex-wrap gap-4">
        {(["check", "test", "build"] as const).map(kind => (
          <label key={kind} className="flex items-center gap-1.5">
            <Checkbox checked={value.includes(kind)} onCheckedChange={on =>
              onChange(on ? [...value, kind] : value.filter(k => k !== kind))} />
            {labels[kind]}
          </label>
        ))}
      </div>
      <span className="text-muted-foreground">创建后清单固定。所选检查须在本机任务分支的同一次交付上全部通过。</span>
    </fieldset>
  );
}

export function TaskChecks({ task }: { task: Task }) {
  const qc = useQueryClient();
  const [pr, setPr] = useState("");
  const closed = task.status === "done" || task.status === "cancelled";
  const mutation = useMutation({
    mutationFn: async (action: RequiredCheck | "deliver" | "reopen" | "confirm") => {
      const id = task.id;
      if (action === "confirm") {
        await rpcCall("tasks.confirmRetry", { id, failedRunId: task.checkPause!.attempts[1].runId, actor: "human" }, { mutate: true });
      } else if (action === "deliver") {
        await rpcCall("tasks.deliver", { id, prRef: pr.trim() || undefined }, { mutate: true });
      } else if (action === "reopen") {
        await rpcCall("tasks.update", { id, status: "todo" }, { mutate: true });
      } else {
        await rpcCall("runner.jobs.run", { taskId: id, projectId: task.projectId, kind: action }, { mutate: true });
      }
    },
    onSuccess: (_, action) => {
      if (action === "deliver") setPr("");
      void qc.invalidateQueries({ queryKey: qk.taskDetail(task.id) });
      void qc.invalidateQueries({ queryKey: qk.runnerJobs(task.id) });
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
    },
  });
  return (
    <Frame>
      <FrameHeader><FrameTitle>{task.requiredChecks?.length ? "交付与必需检查" : "检查记录"}</FrameTitle></FrameHeader>
      <FramePanel className="grid min-w-0 gap-3 text-xs">
        {task.checkPause ? (
          <section role="alert" className="grid min-w-0 gap-2 rounded-lg border border-warning/40 bg-warning/5 p-3">
            <strong>重复检查失败，已暂停重试</strong>
            <p>{task.waitSummary}</p>
            {task.checkPause.attempts.map((attempt, index) => (
              <div key={attempt.runId} className="min-w-0 font-mono text-[11px] break-all">
                <div>第 {index + 1} 次 · HEAD {attempt.headSha}</div>
                <div className="text-muted-foreground">{attempt.logRef}</div>
                <pre className="mt-1 whitespace-pre-wrap">{attempt.summary}</pre>
              </div>
            ))}
            <div>
              <Button size="xs" variant="outline" disabled={mutation.isPending} onClick={() => mutation.mutate("confirm")}>
                已核实前提，允许重试
              </Button>
            </div>
          </section>
        ) : null}
        <div className="grid gap-1 font-mono text-[11px] break-all text-muted-foreground">
          {task.headSha ? <span className="text-foreground">候选 {task.headSha}</span> :
            <span>请在本机任务分支解决冲突、提交改动后登记 HEAD。</span>}
          {task.diffRef ? <span>差异 {task.diffRef}</span> : null}
          {task.rollbackRef ? <span>回退点 {task.rollbackRef}</span> : null}
          {task.prRef ? <span>PR {task.prRef}</span> : null}
        </div>
        {task.requiredChecks?.map(kind => {
          const result = task.checkResults?.find(c => c.kind === kind);
          const stale = result && (result.deliveryRunId !== task.deliveryRunId || result.checkedSha !== task.headSha);
          const busy = !stale && (result?.status === "queued" || result?.status === "running");
          const meta = !result ? null : stale ? { label: "旧交付，需重测", variant: "warning" as const }
            : RUN_STATUS_META[result.status === "done" && result.exitCode !== 0 ? "failed" : result.status];
          return (
            <div key={kind} className="flex flex-wrap items-center gap-2">
              <span className="w-14">{labels[kind]}</span>
              <Badge size="sm" variant={meta?.variant ?? "outline"}>{meta?.label ?? "缺少证据"}</Badge>
              {result ? (
                <span className="font-mono text-[11px] text-muted-foreground" title={result.logRef}>
                  {result.checkedSha?.slice(0, 10)} · Run {result.runId.slice(0, 8)}
                  {result.exitCode !== null ? ` · exit ${result.exitCode}` : ""}
                </span>
              ) : null}
              {!closed ? (
                <Button size="xs" variant="outline" className="ms-auto"
                  disabled={mutation.isPending || busy || !task.headSha || !!task.checkPause} onClick={() => mutation.mutate(kind)}>
                  {result ? "重测" : "运行"}
                </Button>
              ) : null}
            </div>
          );
        })}
        {task.status === "cancelled" ? (
          <div className="flex flex-wrap items-center gap-2">
            <span>取消后仍阻塞后续任务。重开后沿用原派发方式，需重新交付并检查。</span>
            <Button size="xs" variant="outline" disabled={mutation.isPending} onClick={() => mutation.mutate("reopen")}>重开任务</Button>
          </div>
        ) : null}
        {!closed && !task.checkPause && task.worktreePath ? (
          <div className="flex flex-wrap items-center gap-2">
            <Input className="min-w-32 flex-1" aria-label="关联 PR" value={pr}
              onChange={e => setPr(e.target.value)} placeholder="关联 PR（选填）" />
            <Button size="sm" variant="outline" disabled={mutation.isPending} onClick={() => mutation.mutate("deliver")}>
              登记当前 HEAD
            </Button>
            <span className="w-full text-muted-foreground">每次登记都会开始新一轮验收，已有检查需重跑。</span>
          </div>
        ) : null}
        {mutation.error ? <p role="alert" className="text-destructive">{errorMessage(mutation.error)}</p> : null}
      </FramePanel>
    </Frame>
  );
}
