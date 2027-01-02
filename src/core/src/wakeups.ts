import type {
  ConditionConfig, TaskStatus, Wakeup, WakeupEvent, WakeupFilter, WakeupInput,
} from "@pipa/protocol";
import { ulid } from "ulid";
import type { MutationReceipt } from "./idempotency.ts";
import { assertTimezone } from "./schedules.ts";
import { flag, nextCron, positive, required, roleRef } from "./workflow-values.ts";
import type { WorkflowStore } from "./workflow-store.ts";

const hour = 3_600_000;
const select = `SELECT id,title,kind,target_kind targetKind,target_id targetId,condition_type conditionType,
  condition_config_json config,fire_at fireAt,cron_expr cronExpr,interval_sec intervalSec,timezone,
  instruction_md instructionMd,status,expires_at expiresAt,fired_count firedCount,max_fires maxFires,
  last_evaluated_at lastEvaluatedAt,last_fired_at lastFiredAt,last_error lastError,
  created_by createdBy,created_at createdAt,updated_at updatedAt FROM wakeups`;
type Row = Omit<Wakeup, "conditionConfig"> & { config: string };
function decode({ config, ...row }: Row): Wakeup {
  return { ...row, conditionConfig: JSON.parse(config) };
}

type TaskFact = {
  id: string; projectId: string; docUri: string; status: TaskStatus; stage: number | null; waitReason: string | null;
  requiresHumanReview: number; blocked: number; manualBlocked: number; dispatchMode: string;
  cancelledCheck: number;
};
function condition(db: WorkflowStore, rule: Wakeup): Record<string, unknown> | null {
  const c = rule.conditionConfig;
  if (rule.conditionType === "until_url_watch") {
    return db.get(`SELECT id watchId,task_id taskId,status,last_checked_at checkedAt
      FROM url_watches WHERE id=? AND status='triggered'`, c.watchId!);
  }
  const children = rule.conditionType === "until_children_done";
  const tasks = db.all<TaskFact>(`SELECT t.id,t.project_id projectId,t.doc_uri docUri,t.status,t.stage,t.wait_reason waitReason,
    t.requires_human_review requiresHumanReview,t.dispatch_mode dispatchMode,
    (t.status='cancelled' AND t.required_checks_json!='[]') cancelledCheck,
    EXISTS(SELECT 1 FROM task_blockers WHERE task_id=t.id) blocked,
    EXISTS(SELECT 1 FROM task_blockers WHERE task_id=t.id AND via='manual') manualBlocked
    FROM tasks t WHERE ${children
      ? "t.parent_task_id=?" : "t.id IN (SELECT value FROM json_each(?))"} ORDER BY t.stage,t.id`,
    children ? c.parentTaskId! : JSON.stringify(c.taskIds));
  let watched = c.upToStage ? tasks.filter(t => t.stage !== null && t.stage <= c.upToStage!) : tasks;
  if (!watched.length) return null;
  const ended = (t: TaskFact) => t.status === "done" || (t.status === "cancelled" && !t.cancelledCheck);
  const blocked = (t: TaskFact) => !ended(t) && (!!t.cancelledCheck || (t.status === "waiting" && t.waitReason !== "watch_url") ||
    !!(children ? t.manualBlocked : t.blocked));
  const ready = (t: TaskFact) => t.status === "in_review" || ended(t);
  const target = c.targetState ?? (children ? "ready" : "done");
  const early = c.wakeOnBlocked && watched.some(blocked);
  let reason = early ? "blocked" : target;
  if (!early) {
    const matches = target === "ready" ? ready : target === "ended" ? ended :
      target === "blocked" ? blocked : (t: TaskFact) => t.status === "done";
    if (!watched.every(matches)) {
      if (!children || c.upToStage || c.targetState) return null;
      const first = watched.find(t => t.stage !== null && !ended(t));
      if (!first) return null;
      const current = watched.filter(t => t.stage === first.stage);
      const previous = watched.filter(t => t.stage !== null && t.stage < first.stage!);
      if (current.every(ready)) watched = current;
      else if (previous.length && current.some(t => t.status === "todo" && (t.dispatchMode === "backlog_only" || t.blocked))) {
        reason = "ended";
        watched = previous;
      } else return null;
    }
  }
  return { reason, parentTaskId: c.parentTaskId, upToStage: c.upToStage, tasks: watched,
    next: children ? tasks.filter(t => !watched.includes(t) && t.status === "todo") : undefined };
}

function record(db: WorkflowStore, rule: Wakeup, kind: WakeupEvent["kind"], ts: number,
  facts: Record<string, unknown>) {
  const eventId = ulid();
  db.run("INSERT INTO wakeup_events(id,wakeup_id,kind,facts_json,created_at) VALUES(?,?,?,?,?)",
    eventId, rule.id, kind, JSON.stringify(facts), ts);
  if (kind !== "fired") {
    db.run("UPDATE wakeups SET status=?,last_evaluated_at=?,updated_at=? WHERE id=?", kind, ts, ts, rule.id);
    return;
  }
  const firedCount = rule.firedCount + 1;
  const repeat = rule.kind === "recurring" && (rule.maxFires === null || firedCount < rule.maxFires);
  let next = rule.fireAt;
  // 错过多个周期时只合并补一次，下次仍从原定网格计算。
  if (repeat && next !== null && next <= ts) {
    const step = (rule.intervalSec ?? 0) * 1000;
    next = rule.cronExpr ? nextCron(rule.cronExpr, rule.timezone, ts) :
      next + (Math.floor((ts - next) / step) + 1) * step;
  }
  db.run(`UPDATE wakeups SET status=?,fire_at=?,fired_count=?,last_fired_at=?,last_evaluated_at=?,
    last_error=NULL,updated_at=? WHERE id=?`, repeat ? "active" : "fired", next, firedCount, ts, ts, ts, rule.id);
  const payload = { wakeupId: rule.id, eventId, firedCount };
  db.enqueue("wakeup.fired", `wakeup:${rule.id}:${firedCount}`, rule.targetId, payload, ts);
  db.event("wakeup.fired", payload, ts);
}

function evaluate(db: WorkflowStore, rule: Wakeup, ts: number) {
  if (ts >= rule.expiresAt) return record(db, rule, "expired", ts, {});
  const facts = rule.kind === "condition" ? condition(db, rule)
    : rule.fireAt! <= ts ? { scheduledAt: rule.fireAt } : null;
  if (facts) record(db, rule, "fired", ts, facts);
  else db.run("UPDATE wakeups SET last_evaluated_at=? WHERE id=?", ts, rule.id);
}

export function evaluateWakeups(db: WorkflowStore, ts: number, tick: boolean) {
  for (const row of db.all<Row>(select + " WHERE status='active' AND (? OR kind='condition')", Number(tick)))
    evaluate(db, decode(row), ts);
}

function checkProject(db: WorkflowStore, table: "tasks" | "projects" | "url_watches", id: string, scope?: string) {
  const row = db.get<{ projectId: string }>(
    `SELECT ${table === "projects" ? "id" : "project_id"} projectId FROM ${table} WHERE id=?`, required(id, "目标 ID"));
  if (!row) throw new Error("唤醒目标或条件对象不存在");
  if (scope && row.projectId !== scope) throw new Error("FORBIDDEN_PROJECT_SCOPE：仅可使用本项目对象");
}

function config(db: WorkflowStore, input: WakeupInput, scope?: string): ConditionConfig {
  const c = input.conditionConfig ?? {};
  if (input.kind !== "condition") {
    if (input.conditionType || Object.keys(c).length) throw new Error("时间唤醒不可指定条件");
    return {};
  }
  if (input.conditionType === "until_url_watch") {
    checkProject(db, "url_watches", c.watchId!, scope);
    return { watchId: c.watchId };
  }
  if (c.targetState !== undefined && !["ready", "ended", "done", "blocked"].includes(c.targetState))
    throw new Error("条件目标状态无效");
  const shared = { targetState: c.targetState, wakeOnBlocked: flag(c.wakeOnBlocked ?? false) };
  if (input.conditionType === "until_children_done") {
    checkProject(db, "tasks", c.parentTaskId!, scope);
    if (c.upToStage !== undefined) positive(c.upToStage, "阶段");
    return { ...shared, parentTaskId: c.parentTaskId, upToStage: c.upToStage };
  }
  if (input.conditionType !== "until_task" && input.conditionType !== "until_tasks")
    throw new Error("缺少有效唤醒条件");
  const ids = c.taskIds ?? (c.taskId ? [c.taskId] : []);
  if (!Array.isArray(ids) || !ids.length || (input.conditionType === "until_task" && ids.length !== 1))
    throw new Error("请指定对应数量的任务");
  for (const id of ids) checkProject(db, "tasks", id, scope);
  return { ...shared, taskIds: [...new Set(ids)] };
}

export class WakeupService {
  private readonly db: WorkflowStore;
  private readonly timezone: string;
  constructor(db: WorkflowStore, timezone = "Asia/Shanghai") {
    this.db = db;
    this.timezone = timezone;
  }

  get(id: string) {
    const row = this.db.get<Row>(select + " WHERE id=?", id);
    return row ? decode(row) : null;
  }
  list(filter: WakeupFilter = {}, scope?: string) {
    return this.db.all<Row>(select + " ORDER BY created_at DESC,rowid DESC").map(decode)
      .filter(r => (!filter.status || r.status === filter.status) && (!filter.targetKind || r.targetKind === filter.targetKind)
        && (!filter.targetId || r.targetId === filter.targetId) && (!scope || r.createdBy === `project:${scope}`));
  }
  events(id?: string, eventId?: string) {
    return this.db.all<Omit<WakeupEvent, "facts"> & { raw: string }>(`
      SELECT id,wakeup_id wakeupId,kind,facts_json raw,created_at createdAt FROM wakeup_events
      WHERE (? IS NULL OR wakeup_id=?) AND (? IS NULL OR id=?) ORDER BY rowid DESC`,
      id ?? null, id ?? null, eventId ?? null, eventId ?? null)
      .map(({ raw, ...row }): WakeupEvent => ({ ...row, facts: JSON.parse(raw) }));
  }

  create(input: WakeupInput, receipt?: MutationReceipt, creator = "human", scope?: string) {
    return this.db.write(() => this.insert(input, creator, scope), receipt);
  }

  // 供检查终态等已有事务的调用方复用，不能在外层提交前触发 Outbox 投递。
  insert(input: WakeupInput, creator: string, scope?: string) {
    const db = this.db;
    const ts = db.now();
    const id = ulid();
    const { kind, targetKind } = input;
    let target = required(input.targetId ?? (targetKind === "global_chat" ? "concierge" : ""), "唤醒目标");
    if (scope && targetKind !== "project_chat" && targetKind !== "task_lead")
      throw new Error("FORBIDDEN_PROJECT_SCOPE：主管只能唤醒本项目对话或任务");
    if (targetKind === "global_chat") {
      if (!db.get("SELECT 1 FROM chat_threads WHERE id=? AND scope='global'", target)) throw new Error("全局对话不存在");
    } else if (targetKind === "project_chat") checkProject(db, "projects", target, scope);
    else if (targetKind === "task_lead") checkProject(db, "tasks", target, scope);
    else if (targetKind === "role") target = roleRef(db, target).id;
    else throw new Error("无效唤醒目标");
    const expires = positive(input.expiresAt ?? ts + 48 * hour, "过期时间");
    if (expires <= ts || expires > ts + 168 * hour) throw new Error("唤醒有效期必须大于零且不超过 168 小时");
    const timezone = required(input.timezone ?? this.timezone, "时区");
    assertTimezone(timezone);
    const cron = input.cronExpr ?? null;
    const interval = input.intervalSec ?? null;
    const max = input.maxFires == null ? null : positive(input.maxFires, "最多触发次数");
    let fireAt: number | null = null;
    if (kind !== "recurring" && (cron !== null || interval !== null || (max && max !== 1)))
      throw new Error("只有周期唤醒可以指定周期及多次触发");
    if (kind !== "one_shot" && (input.afterSec != null || input.fireAt != null))
      throw new Error("只有单次唤醒可以指定绝对时间或延迟");
    if (kind === "one_shot") {
      if ((input.afterSec != null) === (input.fireAt != null)) throw new Error("单次唤醒需指定一种时间");
      fireAt = input.fireAt != null ? positive(input.fireAt, "唤醒时间") : ts + positive(input.afterSec, "延迟秒数") * 1000;
    } else if (kind === "recurring") {
      if ((cron !== null) === (interval !== null)) throw new Error("需指定一种周期");
      if (interval !== null && positive(interval, "周期秒数") < 60) throw new Error("周期不得短于 60 秒");
      fireAt = cron !== null ? nextCron(cron, timezone, ts) : ts + interval! * 1000;
    } else if (kind !== "condition") throw new Error("无效唤醒种类");
    if (fireAt !== null && fireAt >= expires) throw new Error("首次唤醒必须早于过期时间");
    db.run(`INSERT INTO wakeups(id,title,kind,target_kind,target_id,condition_type,condition_config_json,
      fire_at,cron_expr,interval_sec,timezone,instruction_md,status,expires_at,max_fires,created_by,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'active',?,?,?,?,?)`,
      id, required(input.title, "唤醒标题"), kind, targetKind, target, input.conditionType ?? null,
      JSON.stringify(config(db, input, scope)), fireAt, cron, interval, timezone,
      required(input.instructionMd, "唤醒指令", 32000), expires, kind === "recurring" ? max : 1,
      scope ? `project:${scope}` : creator, ts, ts);
    evaluate(db, this.get(id)!, ts);
    return this.get(id)!;
  }

  change(id: string, action: "cancel" | "triggerNow", receipt?: MutationReceipt, scope?: string) {
    return this.db.write(() => {
      const rule = this.get(id);
      if (!rule) throw new Error("唤醒规则不存在");
      if (scope && rule.createdBy !== `project:${scope}`) throw new Error("FORBIDDEN_PROJECT_SCOPE：只能取消本项目规则");
      if (rule.status !== "active") throw new Error("WAKEUP_INACTIVE：规则已结束");
      const ts = this.db.now();
      record(this.db, rule, rule.expiresAt <= ts ? "expired" : action === "cancel" ? "cancelled" : "fired",
        ts, { manual: true });
      return this.get(id)!;
    }, receipt);
  }
  tick(ts = this.db.now()) { this.db.write(() => evaluateWakeups(this.db, ts, true), undefined, ts); }
}
