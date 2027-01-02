import type { CheckEvidence, CheckPause, ProjectRepoConfig, RequiredCheck, Task } from "@pipa/protocol";
import { ulid } from "ulid";
import { resolveRestrictedJobCommand } from "./runner-jobs.ts";
import type { WorkflowStore } from "./workflow-store.ts";
import { required } from "./workflow-values.ts";
import { assertTrustedRunner, readDeliveryHead } from "./worktree.ts";
import { WakeupService } from "./wakeups.ts";

export function requiredChecks(value: unknown = []): RequiredCheck[] {
  if (!Array.isArray(value) || value.some(k => k !== "check" && k !== "test" && k !== "build"))
    throw new Error("必需检查必须是 check、test、build 组成的数组");
  return [...new Set<RequiredCheck>(value)];
}

export function commitRefs(base?: string | null, head?: string | null) {
  return { diffRef: base && head ? `${base}..${head}` : null, rollbackRef: base ?? null };
}

// 按入队顺序选每项最后一次尝试，不能按结束时间、时间戳或只筛绿灯。
// 先写入的 Run 即使尚无作业回执，也必须挡住上一轮成功记录。
export function checkResults(db: WorkflowStore, task: Task): CheckEvidence[] {
  const rows: CheckEvidence[] = [];
  for (const kind of task.requiredChecks ?? []) {
    const row = db.get<CheckEvidence>(`SELECT r.id runId,r.delivery_run_id deliveryRunId,
        j.head_sha checkedSha,j.exit_code exitCode,'job-log://'||r.id logRef,
        CASE WHEN r.status IN ('queued','running','cancelled','failed') THEN r.status
          WHEN r.status='done' AND r.ended_at IS NOT NULL AND j.ended_at IS NOT NULL
            AND j.command_summary=? AND r.head_sha=j.head_sha AND r.worktree_path=j.cwd
            AND r.node_id=j.node_id AND j.node_id='server' THEN j.status
          ELSE 'failed' END status
      FROM task_runs r LEFT JOIN runner_jobs j ON j.run_id=r.id AND j.task_id=r.task_id
        AND j.project_id=r.project_id AND j.kind=?
      WHERE r.task_id=? AND r.focus_id=? AND r.delivery_run_id IS NOT NULL
      ORDER BY r.rowid DESC LIMIT 1`, resolveRestrictedJobCommand(kind).summary, kind, task.id, `job:${kind}`);
    if (row) rows.push({ ...row, kind });
  }
  return rows;
}

export function assertDeliverySource(db: WorkflowStore, task: Task, purpose: "required" | "optional" = "required") {
  if (task.checkPause) throw new Error("CHECK_PAUSED：重复检查失败，请先由人确认前提或补充指令重新派发");
  if (task.disconnectSnapshot && !task.disconnectSnapshot.reconciled)
    throw new Error("UNRECONCILED_DISCONNECT：请先对账断连现场再交付或验收");
  if ((purpose === "required" && !task.requiredChecks?.length) || !task.worktreePath || !task.repoRef || !task.baseSha ||
      !task.branch || task.nodeId !== "server")
    throw new Error("CHECK_REQUIRED：缺少可信的本机任务工作树和基线，请先在登记仓库的隔离分支上集成");
  const project = db.get<{ config: string | null }>("SELECT repo_config_json config FROM projects WHERE id=?", task.projectId);
  const repo: ProjectRepoConfig | null = project?.config ? JSON.parse(project.config) : null;
  if (repo?.repoRef !== task.repoRef) throw new Error("CHECK_REQUIRED：项目仓库与交付仓库不一致");
  assertTrustedRunner(repo, "server");
  if (db.get(`SELECT 1 FROM write_leases WHERE status='active' AND (task_id=? OR worktree_path=?)
      UNION ALL SELECT 1 FROM task_runs WHERE task_id=? AND status IN ('queued','running')
      AND focus_id NOT LIKE 'job:%' LIMIT 1`, task.id, task.worktreePath, task.id))
    throw new Error("CHECK_REQUIRED：任务仍有排队或运行中的写者，请稍后重新检查");
  return { path: task.worktreePath, branch: task.branch, repoRef: task.repoRef, baseSha: task.baseSha };
}

export function assertNotRollingBack(db: WorkflowStore, id: string, path?: string | null) {
  if (db.get(`SELECT 1 FROM write_leases WHERE status='active' AND owner_run_id LIKE 'rollback:%'
      AND (task_id=? OR worktree_path=?) LIMIT 1`, id, path ?? null))
    throw new Error("LEASE_BUSY：任务工作树正在回退，请稍后再试");
}

// 只移动计数起点，保留全部检查和失败回执。标记使用 Run ID，重启、同毫秒提交都不会串轮。
export function resetCheckFailures(db: WorkflowStore, taskId: string, reason: "confirmed" | "rerun" | "cancelled" | "rollback") {
  const ts = db.now();
  const result = db.run(`UPDATE tasks SET check_reset_run_id=(
      SELECT id FROM task_runs WHERE task_id=tasks.id AND delivery_run_id IS NOT NULL ORDER BY rowid DESC LIMIT 1),
      status=CASE WHEN check_pause_json IS NOT NULL AND status='waiting' THEN 'in_review' ELSE status END,
      wait_reason=CASE WHEN check_pause_json IS NOT NULL THEN NULL ELSE wait_reason END,
      wait_summary=CASE WHEN check_pause_json IS NOT NULL THEN NULL ELSE wait_summary END,
      check_pause_json=NULL,updated_at=?
    WHERE id=? AND EXISTS (SELECT 1 FROM task_runs WHERE task_id=tasks.id AND delivery_run_id IS NOT NULL)`, ts, taskId);
  if (result.changes) db.run(`INSERT INTO events(id,type,target,payload,created_at)
    SELECT ?,'task.check_reset','project:'||project_id,json_object('taskId',id,'reason',?,'throughRunId',check_reset_run_id),?
    FROM tasks WHERE id=?`, ulid(), reason, ts, taskId);
}

type Attempt = {
  runId: string; deliveryRunId: string; current: string; baseSha: string; headSha: string;
  kind: RequiredCheck; exitCode: number; validFailure: number; projectId: string;
};

// 先取最近两次入队，再判定失败。不能先筛失败，否则中间的成功、取消或更换检查会被跳过。
export function pauseRepeatedCheck(db: WorkflowStore, taskId: string, runId: string) {
  const [last, prior] = db.all<Attempt>(`SELECT r.id runId,r.project_id projectId,r.delivery_run_id deliveryRunId,
      t.delivery_run_id current,r.base_sha baseSha,r.head_sha headSha,j.kind,j.exit_code exitCode,
      (r.status='failed' AND j.status='failed' AND j.exit_code IS NOT NULL AND j.ended_at IS NOT NULL
        AND r.base_sha=t.base_sha AND r.node_id='server' AND j.node_id=r.node_id
        AND r.head_sha=j.head_sha AND r.worktree_path=j.cwd AND r.focus_id='job:'||j.kind) validFailure
    FROM tasks t JOIN task_runs r ON r.task_id=t.id
    LEFT JOIN runner_jobs j ON j.run_id=r.id AND j.task_id=t.id AND j.project_id=t.project_id
    WHERE t.id=? AND t.status NOT IN ('done','cancelled') AND t.check_pause_json IS NULL
      AND r.delivery_run_id IS NOT NULL
      AND r.rowid>coalesce((SELECT rowid FROM task_runs WHERE id=t.check_reset_run_id),0)
    ORDER BY r.rowid DESC LIMIT 2`, taskId);
  if (!last?.validFailure || !prior?.validFailure || last.current !== last.deliveryRunId ||
      (last.runId !== runId && (prior.runId !== runId || prior.deliveryRunId !== last.current)) ||
      last.kind !== prior.kind || last.exitCode !== prior.exitCode) return;
  const attempt = ({ runId, headSha }: Attempt) => {
    // 末块常常只有脚本退出码，连同前几块截尾才能看到实际检查输出。
    const tail = db.all<{ text: string }>(`SELECT substr(text,-360) text FROM runner_job_logs
      WHERE run_id=? ORDER BY chunk_index DESC LIMIT 6`, runId).reverse().map(r => r.text).join("").trim();
    const summary = tail.slice(-360) || db.get<{ error: string }>(
      "SELECT substr(error_text,-360) error FROM runner_jobs WHERE run_id=?", runId)?.error || "未输出日志";
    return { runId, headSha, logRef: `job-log://${runId}`, summary };
  };
  const { kind, exitCode, baseSha, projectId } = last;
  const pause: CheckPause = { kind, exitCode, baseSha, attempts: [attempt(prior), attempt(last)] };
  const question = `${kind} 在同一基线 ${baseSha.slice(0, 10)} 连续失败 2 次（退出码 ${exitCode}）。请核对前置假设，确认后重试或补充指令重新派发。`;
  const ts = db.now();
  db.run(`UPDATE tasks SET status='waiting',wait_reason='needs_human',wait_summary=?,last_failure_summary=?,
    check_pause_json=?,updated_at=? WHERE id=?`, question, question, JSON.stringify(pause), ts, taskId);
  // 检查日志只在任务详情按纯文本展示，不把仓库输出拼进主管的指令。
  const facts = { taskId, baseSha, kind, exitCode, attempts: pause.attempts.map(({ runId, headSha, logRef }) =>
    ({ runId, headSha, logRef })) };
  db.run(`INSERT INTO events(id,type,target,payload,created_at) VALUES(?,'task.check_paused',?,?,?)`,
    ulid(), `project:${projectId}`, JSON.stringify(facts), ts);
  new WakeupService(db).insert({
    kind: "one_shot", fireAt: ts, targetKind: "task_lead", targetId: taskId, title: "重复检查失败，待人工确认",
    instructionMd: `请提醒人审视任务前提，暂停自动派发。\n${question}\n${JSON.stringify(facts)}`,
  }, "system");
}

// Git 探测不能占着 SQLite 写锁。提交事务内重新核对交付编号、写者和所有作业事实。
export async function inspectDelivery(db: WorkflowStore, task: Task, purpose: "required" | "optional" = "required") {
  const source = assertDeliverySource(db, task, purpose);
  if (!task.headSha || !task.deliveryRunId)
    throw new Error("CHECK_REQUIRED：尚无候选提交，请提交干净工作树并登记交付后再运行必需检查");
  await readDeliveryHead(source.path, source.branch, task.headSha);
  return { ...source, runId: task.deliveryRunId, headSha: task.headSha };
}

export type InspectedDelivery = Awaited<ReturnType<typeof inspectDelivery>>;

export function assertChecksPassed(db: WorkflowStore, task: Task, inspected?: InspectedDelivery) {
  if (!task.requiredChecks?.length) return;
  assertDeliverySource(db, task);
  if (!inspected || task.headSha !== inspected.headSha || task.deliveryRunId !== inspected.runId)
    throw new Error("CHECK_REQUIRED：候选提交缺失或交付已变更，请刷新后重新验收");
  for (const kind of task.requiredChecks) {
    const check = task.checkResults?.find(c => c.kind === kind);
    if (!check) throw new Error(`CHECK_REQUIRED：缺少必需检查 ${kind} 的证据，请检查 ${task.headSha}`);
    if (check.checkedSha !== task.headSha || check.deliveryRunId !== task.deliveryRunId)
      throw new Error(`CHECK_REQUIRED：${kind} 证据不属于本次交付（checkedSha=${check.checkedSha ?? "未知"}，headSha=${task.headSha}），请重新检查`);
    if (check.status !== "done" || check.exitCode !== 0)
      throw new Error(`CHECK_REQUIRED：必需检查 ${kind} 未通过（${check.status}，退出码 ${check.exitCode ?? "未知"}），请重新检查`);
  }
}

// 人工整理、解决冲突后登记同一隔离分支的新候选。保留原写者和历史提交，不执行 Git 合并。
export function recordIntegration(db: WorkflowStore, task: Task, headSha: string, prRef?: string) {
  assertDeliverySource(db, task);
  if (task.status === "done" || task.status === "cancelled")
    throw new Error("CHECK_REQUIRED：任务已结束，请先重开任务再登记交付");
  const pr = prRef === undefined ? task.prRef ?? null : required(prRef, "PR 引用", 1024);
  const id = ulid();
  const ts = db.now();
  db.run(`INSERT INTO task_runs(id,task_id,project_id,focus_id,runtime_id,node_id,repo_ref,worktree_path,
      branch,base_sha,owner_run_id,head_sha,required_checks_json,pr_ref,status,summary,outcome_at,started_at,ended_at)
    SELECT ?,id,project_id,'delivery','git:integration',node_id,repo_ref,worktree_path,branch,base_sha,owner_run_id,
      ?,required_checks_json,?,'done','人工登记集成提交',?,?,? FROM tasks WHERE id=?`,
    id, headSha, pr, ts, ts, ts, task.id);
  db.run(`UPDATE tasks SET delivery_run_id=?,pr_ref=?,status='in_review',wait_reason=NULL,wait_summary=NULL,
    updated_at=? WHERE id=?`, id, pr, ts, task.id);
}
