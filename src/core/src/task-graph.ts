import type {
  ActorKind, AutonomyMode, DispatchMode, RequiredCheck, Task, TaskBlocker, TaskChildren, TaskDisconnectSnapshot,
  TaskGraphInput, TaskListFilter, TaskStatus, TaskStatusInput, TaskWaitReason,
} from "@pipa/protocol";
import { ulid } from "ulid";
import { normalizeBbUri } from "./blackboard.ts";
import {
  assertChecksPassed, assertDeliverySource, checkResults, commitRefs, inspectDelivery, recordIntegration, requiredChecks,
  assertNotRollingBack, resetCheckFailures, type InspectedDelivery,
} from "./commit-delivery.ts";
import { readDeliveryHead } from "./worktree.ts";
import type { MutationReceipt } from "./idempotency.ts";
import { originInsert, type OriginMessageRecordInput } from "./origin-messages.ts";
import { parseStoredJson } from "./stored-json.ts";
import { retireRetries } from "./task-runs.ts";
import type { WorkflowStore } from "./workflow-store.ts";
import { flag, positive, priority, required, roleRef } from "./workflow-values.ts";

export interface TaskPatch extends TaskGraphInput {
  title?: string;
  status?: TaskStatusInput;
  roleId?: string | null;
  dispatchMode?: DispatchMode;
  note?: string;
  docUri?: string;
  requestText?: string;
  originMessageId?: string | null;
  waitReason?: TaskWaitReason | null;
  waitSummary?: string | null;
  lastFailureSummary?: string | null;
  outcomeAt?: number | null;
}
export interface NewTask extends TaskPatch {
  requiredChecks?: RequiredCheck[];
  prRef?: string;
  id?: string;
  projectId: string;
  title: string;
  actor?: ActorKind;
  updatedBy?: string;
  briefMd?: string;
  origin?: OriginMessageRecordInput;
  collectorId?: string;
  receipt?: MutationReceipt;
}

function status(value: TaskStatusInput): TaskStatus {
  if (value === "open") return "todo";
  if (value === "running") return "doing";
  if (!["todo", "doing", "waiting", "in_review", "done", "cancelled"].includes(value))
    throw new Error("无效任务状态");
  return value;
}

function autonomy(value: AutonomyMode | null | undefined, actor: ActorKind = "human") {
  if (value === undefined) return null;
  if (actor !== "human") throw new Error("FORBIDDEN_AUTONOMY：只有人可以设置任务自主度");
  if (value !== null && value !== "manual" && value !== "supervised") throw new Error("无效的任务自主度");
  return value;
}

const projection = `SELECT t.id,t.project_id projectId,t.title,t.status,t.role_id roleId,t.note,
  t.doc_uri docUri,t.request_text requestText,t.origin_message_id originMessageId,t.wait_reason waitReason,
  t.wait_summary waitSummary,t.last_failure_summary lastFailureSummary,t.outcome_at outcomeAt,
  t.created_at createdAt,t.updated_at updatedAt,t.parent_task_id parentTaskId,t.stage,
  t.requires_human_review requiresHumanReview,t.priority,t.dispatch_mode dispatchMode,
  t.autonomy_mode autonomyMode,t.check_pause_json checkPauseJson,
  CASE WHEN EXISTS (SELECT 1 FROM manual_tasks m WHERE m.id=t.id) THEN 'manual' ELSE 'supervised' END effectiveAutonomyMode,
  t.node_id nodeId,t.repo_ref repoRef,t.worktree_path worktreePath,t.branch,t.base_sha baseSha,
  t.required_checks_json checksJson,t.pr_ref prRef,t.delivery_run_id deliveryRunId,
  (SELECT head_sha FROM task_runs WHERE id=t.delivery_run_id AND task_id=t.id AND status='done') headSha,
  t.owner_run_id ownerRunId,t.disconnect_snapshot_json disconnectSnapshotJson,
  (SELECT json_group_array(json_object('taskId',taskId,'title',title,'status',status,'stage',stage,'via',via))
   FROM task_blockers b WHERE b.task_id=t.id) blockers`;
type Row = Task & { blockers: string; disconnectSnapshotJson: string | null; checksJson: string; checkPauseJson: string | null };
function project({ blockers, disconnectSnapshotJson, checksJson, checkPauseJson, ...task }: Row): Task {
  const blockedBy: TaskBlocker[] = JSON.parse(blockers);
  const disconnectSnapshot = disconnectSnapshotJson
    ? parseStoredJson<TaskDisconnectSnapshot | null>(disconnectSnapshotJson, null)
    : null;
  return { ...task, ...commitRefs(task.baseSha, task.headSha), requiredChecks: requiredChecks(JSON.parse(checksJson)),
    checkPause: checkPauseJson ? JSON.parse(checkPauseJson) : null,
    status: status(task.status), requiresHumanReview: !!task.requiresHumanReview,
    blockedBy, blockedCount: new Set(blockedBy.map(b => b.taskId)).size, disconnectSnapshot };
}

function dispatch(db: WorkflowStore, projectId: string, mode: DispatchMode, ref?: string | null) {
  if (!["auto_lead", "direct_worker", "backlog_only"].includes(mode)) throw new Error("派发方式无效");
  const selected = ref ? roleRef(db, required(ref, "角色")) : null;
  if (mode === "direct_worker" && !selected) throw new Error("直派需要指定一个已启用的 Worker 角色");
  if (mode === "direct_worker" && selected?.kind === "concierge") mode = "auto_lead";
  const project = db.get<{ lead: string | null }>("SELECT lead_role_id lead FROM projects WHERE id=?", projectId);
  if (!project) throw new Error("任务所属项目不存在");
  const lead = mode === "auto_lead"
    ? selected?.kind === "concierge" ? selected : roleRef(db, project.lead ?? "concierge") : null;
  return { mode, role: selected?.id ?? lead?.id ?? null, thread: lead?.kind === "worker" ? `project:${projectId}` : "concierge" };
}

export class TaskGraph {
  readonly db: WorkflowStore;
  constructor(db: WorkflowStore) { this.db = db; }

  isCurrentDispatch(id: string, key: string) {
    // v3.4 已入队但尚未送达的旧单没有派发键，仍要支持升级补送。
    return !!this.db.get(`SELECT 1 FROM tasks t WHERE id=? AND t.check_pause_json IS NULL AND
      NOT EXISTS (SELECT 1 FROM manual_tasks m WHERE m.id=t.id) AND
      (dispatch_key=? OR (dispatch_key IS NULL AND dispatch_thread_id IS NULL AND ?='task.dispatch:'||id))`, id, key, key);
  }

  get(id: string): Task | null {
    const row = this.db.get<Row>(`${projection} FROM tasks t WHERE t.id=?`, id);
    if (!row) return null;
    const task = project(row);
    if (task.requiredChecks?.length) task.checkResults = checkResults(this.db, task);
    return task;
  }

  list(f: TaskListFilter): Task[] {
    // 采集轮次复用 task_runs 的不可变执行账本，无需人再验收一个采集任务。
    const where = ["t.collector_id IS NULL"];
    const params: (string | null)[] = [];
    if (f.projectId) { where.push("t.project_id=?"); params.push(f.projectId); }
    if (f.roleId) { where.push("t.role_id=?"); params.push(f.roleId); }
    if (f.parentTaskId !== undefined) { where.push("t.parent_task_id IS ?"); params.push(f.parentTaskId); }
    if (f.status !== undefined) {
      const values = (Array.isArray(f.status) ? f.status : [f.status]).map(status);
      where.push("t.status IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(values));
    }
    const limit = f.limit != null && Number.isFinite(f.limit) ? Math.max(1, Math.min(1000, Math.trunc(f.limit))) : -1;
    return this.db.all<Row>(`${projection},coalesce(w.n,0) activeWatchCount,w.next nextWatchAt
      FROM tasks t LEFT JOIN (SELECT task_id,count(*) n,min(next_check_at) next FROM url_watches
      WHERE status='active' GROUP BY task_id) w ON w.task_id=t.id
      WHERE ${where.join(" AND ")} ORDER BY t.updated_at DESC,t.rowid DESC LIMIT ?`,
      ...params, limit).map(project);
  }

  children(parentTaskId: string): TaskChildren {
    if (!this.get(parentTaskId)) throw new Error("父任务不存在");
    const groups = new Map<number, Task[]>();
    const unstaged: Task[] = [];
    for (const child of this.list({ parentTaskId })) {
      if (child.stage == null) { unstaged.push(child); continue; }
      if (!groups.has(child.stage)) groups.set(child.stage, []);
      groups.get(child.stage)!.push(child);
    }
    return { unstaged, stages: [...groups].sort(([a], [b]) => a - b).map(([stage, tasks]) =>
      ({ stage, tasks, total: tasks.length, done: tasks.filter(t => t.status === "done").length })) };
  }

  private validateParent(id: string, projectId: string, parent: string | null, stage: number | null) {
    if (stage !== null) {
      positive(stage, "阶段");
      if (parent === null) throw new Error("只有子任务可以设置阶段");
    }
    if (parent === null) return;
    if (id === parent || !this.db.get("SELECT 1 FROM tasks WHERE id=? AND project_id=? AND parent_task_id IS NULL",
      required(parent, "父任务"), projectId) || this.db.get("SELECT 1 FROM tasks WHERE parent_task_id=?", id))
      throw new Error("父任务必须是同项目的顶层任务，禁止创建孙任务");
  }

  // 每次只改一个节点的入边或出边，新增的环必经该点。UNION 消除重复路径。
  private validateEdges(id: string, projectId: string, blockers: string[] | undefined, ts: number) {
    if (blockers !== undefined) {
      if (!Array.isArray(blockers)) throw new Error("blockedBy 必须是任务 ID 数组");
      this.db.run(`DELETE FROM task_dependencies WHERE task_id=?
        AND blocked_by_task_id NOT IN (SELECT value FROM json_each(?))`, id, JSON.stringify(blockers));
      for (const other of new Set(blockers)) {
        if (!this.db.get("SELECT 1 FROM tasks WHERE id=? AND project_id=?", required(other, "依赖任务"), projectId))
          throw new Error("依赖任务不存在或不属于本项目");
        this.db.run("INSERT OR IGNORE INTO task_dependencies VALUES(?,?,?)", id, other, ts);
      }
    }
    if (this.db.get(`WITH RECURSIVE upstream(id) AS (
         SELECT blocked_by_task_id FROM task_edges WHERE task_id=?
         UNION SELECT e.blocked_by_task_id FROM task_edges e JOIN upstream u ON e.task_id=u.id
       ) SELECT 1 FROM upstream WHERE id=? LIMIT 1`, id, id))
      throw new Error("DEPENDENCY_CYCLE：手动依赖与阶段屏障形成环路");
  }

  // 仅在工作流事务内调用，允许一份规划中的多项任务共享一次提交。
  insert(input: NewTask): Task {
    if (input.status === "done" && input.actor && input.actor !== "human")
      throw new Error("FORBIDDEN_AGENT_DONE：Agent 不可直接创建已完成任务");
    const id = input.id ?? ulid();
    const ts = this.db.now();
    const { projectId, parentTaskId: parent = null, stage = null } = input;
    const checks = requiredChecks(input.requiredChecks);
    const pr = input.prRef === undefined ? null : required(input.prRef, "PR 引用", 1024);
    if (checks.length && input.status === "done") throw new Error("CHECK_REQUIRED：必须先交付并通过必需检查");
    const proj = this.db.get<{ slug: string }>("SELECT slug FROM projects WHERE id=?", projectId);
    if (!proj) throw new Error("任务所属项目不存在");
    this.validateParent(id, projectId, parent, stage);
    const detailUri = `bb://projects/${proj.slug}/tasks/${id}.md`;
    const docUri = normalizeBbUri(input.docUri ?? detailUri);
    if (input.actor === "agent" && input.briefMd && docUri !== detailUri)
      throw new Error("FORBIDDEN_AGENT_WRITE：任务正文只能写入新任务的默认文档");
    const route = input.dispatchMode !== undefined ? dispatch(this.db, projectId, input.dispatchMode, input.roleId)
      : { mode: "backlog_only", role: input.roleId ?? null, thread: null };
    const originId = input.origin ? `msg_${ulid()}` : input.originMessageId ?? null;
    if (input.origin && originId) this.db.execute(originInsert({ ...input.origin, projectId }, originId, ts));
    this.db.run(`INSERT INTO tasks(id,project_id,title,status,role_id,note,doc_uri,request_text,origin_message_id,
      wait_reason,wait_summary,last_failure_summary,outcome_at,created_at,updated_at,parent_task_id,stage,
      requires_human_review,priority,dispatch_mode,dispatch_thread_id,dispatch_key,collector_id,required_checks_json,pr_ref,autonomy_mode)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, projectId, required(input.title, "任务标题", 1024), status(input.status ?? "todo"), route.role,
      input.note ?? "", docUri, input.requestText ?? "", originId, input.waitReason ?? null, input.waitSummary ?? null,
      input.lastFailureSummary ?? null, input.outcomeAt ?? null, ts, ts, parent, stage,
      Number(flag(input.requiresHumanReview ?? false)), priority(input.priority), route.mode, route.thread,
      route.mode === "backlog_only" ? null : `task.dispatch:${id}`, input.collectorId ?? null, JSON.stringify(checks), pr,
      autonomy(input.autonomyMode, input.actor));
    if (input.blockedBy !== undefined) this.validateEdges(id, projectId, input.blockedBy, ts);
    const task = this.get(id)!;
    if (task.effectiveAutonomyMode === "manual" && input.actor === "agent" && task.status !== "todo")
      throw new Error("FORBIDDEN_AUTONOMY：人工模式下只能创建待派发的子任务");
    if (task.status === "done") this.assertRequiredPredecessors(task);
    if (task.blockedCount && task.status === "doing") throw new Error("TASK_BLOCKED：前置任务尚未结束");
    return task;
  }

  dependency(taskId: string, blockedByTaskId: string, add: boolean, receipt?: MutationReceipt, actor: ActorKind = "human") {
    return this.db.write(() => {
      const cur = this.get(taskId);
      if (!cur || !this.get(blockedByTaskId)) throw new Error("任务不存在");
      const ids = new Set(this.db.all<{ id: string }>(
        "SELECT blocked_by_task_id id FROM task_dependencies WHERE task_id=?", taskId).map(r => r.id));
      if (add) ids.add(blockedByTaskId);
      else ids.delete(blockedByTaskId);
      return this.patch(cur, { blockedBy: [...ids] }, actor);
    }, receipt);
  }

  private reviewable(id: string, scope?: string) {
    const task = this.get(id);
    if (!task || (scope && scope !== task.projectId)) throw new Error("FORBIDDEN_PROJECT_SCOPE：只能验收本项目子任务");
    if (task.effectiveAutonomyMode === "manual")
      throw new Error("FORBIDDEN_AUTONOMY：人工模式的子任务须由人验收后才能推进阶段");
    if (!task.parentTaskId || task.requiresHumanReview || task.status !== "in_review" || task.blockedCount)
      throw new Error("FORBIDDEN_AGENT_DONE：仅可验收已交付且无阻塞的普通子任务，顶层和高风险任务须由人确认");
    return task;
  }

  async approveSubtask(id: string, scope?: string) {
    const task = this.reviewable(id, scope);
    const inspected = task.requiredChecks?.length ? await inspectDelivery(this.db, task) : undefined;
    return this.db.write(() => this.patch(this.reviewable(id, scope), { status: "done" }, "agent", true, inspected));
  }

  async deliver(id: string, expected?: string, prRef?: string, receipt?: MutationReceipt) {
    const before = this.get(id);
    if (!before) throw new Error("任务不存在");
    const { path, branch } = assertDeliverySource(this.db, before);
    const sha = await readDeliveryHead(path, branch, expected);
    return this.db.write(() => {
      const task = this.get(id);
      if (!task || before.ownerRunId !== task.ownerRunId || before.deliveryRunId !== task.deliveryRunId)
        throw new Error("CHECK_REQUIRED：工作树归属或交付已变化，请刷新后重试");
      recordIntegration(this.db, task, sha, prRef);
      return this.get(id)!;
    }, receipt);
  }

  confirmRetry(id: string, failedRunId: string, receipt?: MutationReceipt) {
    return this.db.write(() => {
      const task = this.get(id);
      if (!task?.checkPause || task.checkPause.attempts[1].runId !== failedRunId)
        throw new Error("CHECK_REQUIRED：暂停记录已变化，请刷新任务后重新确认");
      assertNotRollingBack(this.db, id);
      resetCheckFailures(this.db, id, "confirmed");
      return this.get(id)!;
    }, receipt);
  }

  async update(id: string, patch: TaskPatch, actor: ActorKind, receipt?: MutationReceipt) {
    const before = patch.status === "done" && actor === "human" ? this.get(id) : null;
    const inspected = before?.requiredChecks?.length ? await inspectDelivery(this.db, before) : undefined;
    return this.db.write(() => {
      const cur = this.get(id);
      return cur ? this.patch(cur, patch, actor, false, inspected) : null;
    }, receipt);
  }

  private assertRequiredPredecessors(task: Task) {
    const pending = this.db.get<{ title: string }>(`SELECT title FROM tasks
      WHERE required_checks_json!='[]' AND status!='done' AND (parent_task_id=? OR
        id IN (SELECT blocked_by_task_id FROM task_edges WHERE task_id=?)) LIMIT 1`, task.id, task.id);
    if (pending) throw new Error(`CHECK_REQUIRED：必需检查任务「${pending.title}」尚未通过验收，取消后须重开并重新检查`);
    if (task.requiredChecks?.length && task.blockedCount) throw new Error("TASK_BLOCKED：前置任务尚未结束");
  }

  /** 显式对账断连现场：仅人工或控制面明确确认后才允许任务切换到其他节点续写 */
  reconcileDisconnect(
    id: string,
    input: { note?: string; reconciledBy?: string; clearSnapshot?: boolean },
    receipt?: MutationReceipt,
  ): Task {
    return this.db.write(() => {
      const cur = this.get(id);
      if (!cur) throw new Error(`未找到任务：${id}`);
      const snap = cur.disconnectSnapshot;
      if (!snap) throw new Error("该任务当前没有待对账的断连现场");
      const ts = this.db.now();
      const updated: TaskDisconnectSnapshot = {
        ...snap,
        reconciled: true,
        reconciledAt: ts,
        reconciledBy: input.reconciledBy ?? "human",
        reconcileNote: input.note?.trim() || null,
      };
      this.db.run(
        `UPDATE tasks SET disconnect_snapshot_json = ?, updated_at = ? WHERE id = ?`,
        input.clearSnapshot ? null : JSON.stringify(updated),
        ts,
        id,
      );
      return this.get(id)!;
    }, receipt);
  }

  private patch(cur: Task, patch: TaskPatch, actor: ActorKind, approved = false, inspected?: InspectedDelivery) {
    const { id, projectId } = cur;
    assertNotRollingBack(this.db, id);
    const next = status(patch.status ?? cur.status);
    const policy = patch.autonomyMode === undefined ? cur.autonomyMode : autonomy(patch.autonomyMode, actor);
    if (cur.checkPause && !(actor === "human" && next === "cancelled") &&
        (next !== "waiting" || patch.waitReason !== undefined || patch.waitSummary !== undefined))
      throw new Error("CHECK_PAUSED：请先由人确认检查前提，或补充指令重新派发");
    if (next === "done" && actor !== "human" && !approved)
      throw new Error("FORBIDDEN_AGENT_DONE：普通更新最多推进到 in_review，done 需要人工确认");
    if (next === "done" && cur.status !== "done") assertChecksPassed(this.db, cur, inspected);
    const parent = patch.parentTaskId === undefined ? cur.parentTaskId ?? null : patch.parentTaskId;
    const stage = patch.stage === undefined ? parent ? cur.stage ?? null : null : patch.stage;
    const review = patch.requiresHumanReview === undefined ? !!cur.requiresHumanReview : flag(patch.requiresHumanReview);
    if (actor !== "human") {
      if (cur.effectiveAutonomyMode === "manual" &&
          (stage !== cur.stage || patch.blockedBy !== undefined || patch.dispatchMode !== undefined ||
            (patch.roleId !== undefined && patch.roleId !== cur.roleId) ||
            (next !== cur.status && !(cur.status === "doing" && (next === "in_review" || next === "waiting")))))
        throw new Error("FORBIDDEN_AUTONOMY：人工模式的派发、阶段调整和验收须由人确认");
      if (cur.requiredChecks?.length && stage !== cur.stage)
        throw new Error("FORBIDDEN_AGENT_DONE：仅人可调整必需检查任务的阶段");
      if (parent !== cur.parentTaskId || (cur.requiresHumanReview && (!review || next === "cancelled")))
        throw new Error("FORBIDDEN_AGENT_DONE：Agent 不可改变父任务或取消人工终审");
      if (patch.originMessageId !== undefined && cur.originMessageId && patch.originMessageId !== cur.originMessageId)
        throw new Error("FORBIDDEN_ORIGIN_MUTATION：禁止 Agent 篡改已绑定的原始意图");
    }
    this.validateParent(id, projectId, parent, stage);
    const ts = this.db.now();
    const closed = next === "done" || next === "cancelled";
    const mode = patch.dispatchMode ?? cur.dispatchMode!;
    const role = patch.roleId === undefined ? cur.roleId : patch.roleId;
    const reroute = mode !== cur.dispatchMode || role !== cur.roleId || (next === "todo" && cur.status !== next);
    const route = reroute && (mode !== "backlog_only" || patch.dispatchMode !== undefined)
      ? dispatch(this.db, projectId, mode, role) : null;
    const key = (route?.mode ?? mode) === "backlog_only" ? null : `task.dispatch:${id}:${ulid()}`;
    this.db.run(`UPDATE tasks SET title=?,status=?,role_id=?,note=?,doc_uri=?,request_text=?,origin_message_id=?,
      wait_reason=?,wait_summary=?,last_failure_summary=?,outcome_at=?,updated_at=?,parent_task_id=?,stage=?,
      requires_human_review=?,priority=?,autonomy_mode=?,dispatch_mode=?,dispatch_thread_id=coalesce(?,dispatch_thread_id),
      dispatch_key=CASE WHEN ? THEN ? ELSE dispatch_key END,
      delivery_run_id=CASE WHEN ? THEN NULL ELSE delivery_run_id END WHERE id=?`,
      patch.title === undefined ? cur.title : required(patch.title, "任务标题", 1024), next, route?.role ?? role,
      patch.note ?? cur.note, patch.docUri ?? cur.docUri, patch.requestText ?? cur.requestText,
      patch.originMessageId === undefined ? cur.originMessageId ?? null : patch.originMessageId,
      patch.waitReason !== undefined ? patch.waitReason : closed ? null : cur.waitReason ?? null,
      patch.waitSummary !== undefined ? patch.waitSummary : closed ? null : cur.waitSummary ?? null,
      patch.lastFailureSummary !== undefined ? patch.lastFailureSummary : cur.lastFailureSummary ?? null,
      patch.outcomeAt !== undefined ? patch.outcomeAt : cur.outcomeAt ?? (next === "done" ? ts : null),
      ts, parent, stage, Number(review), priority(patch.priority ?? cur.priority), policy ?? null, route?.mode ?? mode,
      route?.thread ?? null, Number(reroute), key, Number(next === "cancelled" || (cur.status === "done" && next !== "done")), id);
    if (patch.blockedBy !== undefined || parent !== cur.parentTaskId || stage !== cur.stage)
      this.validateEdges(id, projectId, patch.blockedBy, ts);
    if (closed || role !== cur.roleId) for (const sql of retireRetries(id, ts)) this.db.execute(sql);
    if (closed) {
      if (actor === "human" && next === "cancelled" && cur.status !== "cancelled")
        resetCheckFailures(this.db, id, "cancelled");
      this.db.run("UPDATE schedules SET status='completed',next_fire_at=NULL,updated_at=? WHERE task_id=? AND status='active'", ts, id);
      this.db.run(`UPDATE url_watches SET status='cancelled',next_check_at=NULL,last_check_outcome='task_closed',updated_at=?
        WHERE task_id=? AND status='active'`, ts, id);
      this.db.run(`UPDATE task_gate_grants SET status='expired',revoked_at=?
        WHERE task_id=? AND status='active'`, ts, id);
    }
    const task = this.get(id)!;
    if (next === "done") this.assertRequiredPredecessors(task);
    if (actor !== "human" && cur.blockedBy?.some(b => !task.blockedBy?.some(t => t.taskId === b.taskId) &&
      this.get(b.taskId)?.requiredChecks?.length))
      throw new Error("FORBIDDEN_AGENT_DONE：不可移除尚未通过的必需检查依赖");
    if (next === "doing" && task.blockedCount) throw new Error("TASK_BLOCKED：前置任务尚未结束");
    return task;
  }
}
