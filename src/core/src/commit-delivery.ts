import type { CheckEvidence, ProjectRepoConfig, RequiredCheck, Task } from "@pipa/protocol";
import { ulid } from "ulid";
import { resolveRestrictedJobCommand } from "./runner-jobs.ts";
import type { WorkflowStore } from "./workflow-store.ts";
import { required } from "./workflow-values.ts";
import { assertTrustedRunner, readDeliveryHead } from "./worktree.ts";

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

export function assertDeliverySource(db: WorkflowStore, task: Task) {
  if (task.disconnectSnapshot && !task.disconnectSnapshot.reconciled)
    throw new Error("UNRECONCILED_DISCONNECT：请先对账断连现场再交付或验收");
  if (!task.requiredChecks?.length || !task.worktreePath || !task.repoRef || !task.baseSha ||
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

// Git 探测不能占着 SQLite 写锁。提交事务内重新核对交付编号、写者和所有作业事实。
export async function inspectDelivery(db: WorkflowStore, task: Task) {
  const source = assertDeliverySource(db, task);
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
