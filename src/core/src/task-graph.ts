import type {
  ActorKind, DispatchMode, Task, TaskBlocker, TaskChildren, TaskDisconnectSnapshot,
  TaskGraphInput, TaskListFilter, TaskStatus, TaskStatusInput, TaskWaitReason,
} from "@pipa/protocol";
import { ulid } from "ulid";
import { normalizeBbUri } from "./blackboard.ts";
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

const projection = `SELECT t.id,t.project_id projectId,t.title,t.status,t.role_id roleId,t.note,
  t.doc_uri docUri,t.request_text requestText,t.origin_message_id originMessageId,t.wait_reason waitReason,
  t.wait_summary waitSummary,t.last_failure_summary lastFailureSummary,t.outcome_at outcomeAt,
  t.created_at createdAt,t.updated_at updatedAt,t.parent_task_id parentTaskId,t.stage,
  t.requires_human_review requiresHumanReview,t.priority,t.dispatch_mode dispatchMode,
  t.node_id nodeId,t.repo_ref repoRef,t.worktree_path worktreePath,t.branch,t.base_sha baseSha,
  t.owner_run_id ownerRunId,t.disconnect_snapshot_json disconnectSnapshotJson,
  (SELECT json_group_array(json_object('taskId',taskId,'title',title,'status',status,'stage',stage,'via',via))
   FROM task_blockers b WHERE b.task_id=t.id) blockers`;
type Row = Task & { blockers: string; disconnectSnapshotJson: string | null };
function project({ blockers, disconnectSnapshotJson, ...task }: Row): Task {
  const blockedBy: TaskBlocker[] = JSON.parse(blockers);
  const disconnectSnapshot = disconnectSnapshotJson
    ? parseStoredJson<TaskDisconnectSnapshot | null>(disconnectSnapshotJson, null)
    : null;
  return { ...task, status: status(task.status), requiresHumanReview: !!task.requiresHumanReview,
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
    return !!this.db.get(`SELECT 1 FROM tasks WHERE id=? AND
      (dispatch_key=? OR (dispatch_key IS NULL AND dispatch_thread_id IS NULL AND ?='task.dispatch:'||id))`, id, key, key);
  }

  get(id: string) {
    const row = this.db.get<Row>(`${projection} FROM tasks t WHERE t.id=?`, id);
    return row ? project(row) : null;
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
      requires_human_review,priority,dispatch_mode,dispatch_thread_id,dispatch_key,collector_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, projectId, required(input.title, "任务标题", 1024), status(input.status ?? "todo"), route.role,
      input.note ?? "", docUri, input.requestText ?? "", originId, input.waitReason ?? null, input.waitSummary ?? null,
      input.lastFailureSummary ?? null, input.outcomeAt ?? null, ts, ts, parent, stage,
      Number(flag(input.requiresHumanReview ?? false)), priority(input.priority), route.mode, route.thread,
      route.mode === "backlog_only" ? null : `task.dispatch:${id}`, input.collectorId ?? null);
    if (input.blockedBy !== undefined) this.validateEdges(id, projectId, input.blockedBy, ts);
    const task = this.get(id)!;
    if (task.blockedCount && task.status === "doing") throw new Error("TASK_BLOCKED：前置任务尚未结束");
    return task;
  }

  dependency(taskId: string, blockedByTaskId: string, add: boolean, receipt?: MutationReceipt) {
    return this.db.write(() => {
      const cur = this.get(taskId);
      if (!cur || !this.get(blockedByTaskId)) throw new Error("任务不存在");
      const ids = new Set(this.db.all<{ id: string }>(
        "SELECT blocked_by_task_id id FROM task_dependencies WHERE task_id=?", taskId).map(r => r.id));
      if (add) ids.add(blockedByTaskId);
      else ids.delete(blockedByTaskId);
      return this.patch(cur, { blockedBy: [...ids] }, "human");
    }, receipt);
  }

  approveSubtask(id: string, scope?: string) {
    return this.db.write(() => {
      const task = this.get(id);
      if (!task || (scope && scope !== task.projectId)) throw new Error("FORBIDDEN_PROJECT_SCOPE：只能验收本项目子任务");
      if (!task.parentTaskId || task.requiresHumanReview || task.status !== "in_review" || task.blockedCount)
        throw new Error("FORBIDDEN_AGENT_DONE：仅可验收已交付且无阻塞的普通子任务，顶层和高风险任务须由人确认");
      return this.patch(task, { status: "done" }, "agent", true);
    });
  }

  update(id: string, patch: TaskPatch, actor: ActorKind, receipt?: MutationReceipt) {
    return this.db.write(() => {
      const cur = this.get(id);
      return cur ? this.patch(cur, patch, actor) : null;
    }, receipt);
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

  private patch(cur: Task, patch: TaskPatch, actor: ActorKind, approved = false) {
    const { id, projectId } = cur;
    const next = status(patch.status ?? cur.status);
    if (next === "done" && actor !== "human" && !approved)
      throw new Error("FORBIDDEN_AGENT_DONE：普通更新最多推进到 in_review，done 需要人工确认");
    const parent = patch.parentTaskId === undefined ? cur.parentTaskId ?? null : patch.parentTaskId;
    const stage = patch.stage === undefined ? parent ? cur.stage ?? null : null : patch.stage;
    const review = patch.requiresHumanReview === undefined ? !!cur.requiresHumanReview : flag(patch.requiresHumanReview);
    if (actor !== "human") {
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
      requires_human_review=?,priority=?,dispatch_mode=?,dispatch_thread_id=coalesce(?,dispatch_thread_id),
      dispatch_key=CASE WHEN ? THEN ? ELSE dispatch_key END WHERE id=?`,
      patch.title === undefined ? cur.title : required(patch.title, "任务标题", 1024), next, route?.role ?? role,
      patch.note ?? cur.note, patch.docUri ?? cur.docUri, patch.requestText ?? cur.requestText,
      patch.originMessageId === undefined ? cur.originMessageId ?? null : patch.originMessageId,
      patch.waitReason !== undefined ? patch.waitReason : closed ? null : cur.waitReason ?? null,
      patch.waitSummary !== undefined ? patch.waitSummary : closed ? null : cur.waitSummary ?? null,
      patch.lastFailureSummary !== undefined ? patch.lastFailureSummary : cur.lastFailureSummary ?? null,
      patch.outcomeAt !== undefined ? patch.outcomeAt : cur.outcomeAt ?? (next === "done" ? ts : null),
      ts, parent, stage, Number(review), priority(patch.priority ?? cur.priority), route?.mode ?? mode,
      route?.thread ?? null, Number(reroute), key, id);
    if (patch.blockedBy !== undefined || parent !== cur.parentTaskId || stage !== cur.stage)
      this.validateEdges(id, projectId, patch.blockedBy, ts);
    if (closed || role !== cur.roleId) for (const sql of retireRetries(id, ts)) this.db.execute(sql);
    if (closed) {
      this.db.run("UPDATE schedules SET status='completed',next_fire_at=NULL,updated_at=? WHERE task_id=? AND status='active'", ts, id);
      this.db.run(`UPDATE url_watches SET status='cancelled',next_check_at=NULL,last_check_outcome='task_closed',updated_at=?
        WHERE task_id=? AND status='active'`, ts, id);
    }
    const task = this.get(id)!;
    if (next === "doing" && task.blockedCount) throw new Error("TASK_BLOCKED：前置任务尚未结束");
    return task;
  }
}
