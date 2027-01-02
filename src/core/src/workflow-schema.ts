// 存量库先补列再创建依赖列的索引和视图。旧任务没有待派发键，升级不能重新下单。
export const taskColumns = [
  ["parent_task_id", "TEXT REFERENCES tasks(id)"],
  ["stage", "INTEGER CHECK(stage IS NULL OR (typeof(stage)='integer' AND stage>=1))"],
  ["requires_human_review", "INTEGER NOT NULL DEFAULT 0 CHECK(requires_human_review IN (0,1))"],
  ["dispatch_mode", "TEXT NOT NULL DEFAULT 'backlog_only'"],
  ["autonomy_mode", "TEXT CHECK(autonomy_mode IN ('supervised','manual'))"],
  ["check_pause_json", "TEXT"],
  ["check_reset_run_id", "TEXT REFERENCES task_runs(id)"],
  ["dispatch_key", "TEXT"],
  ["dispatch_thread_id", "TEXT"],
  ["collector_id", "TEXT REFERENCES inbox_collectors(id)"],
  ["priority", "TEXT NOT NULL DEFAULT 'none'"],
  ["node_id", "TEXT"],
  ["repo_ref", "TEXT"],
  ["worktree_path", "TEXT"],
  ["branch", "TEXT"],
  ["base_sha", "TEXT"],
  ["owner_run_id", "TEXT"],
  ["disconnect_snapshot_json", "TEXT"],
  ["required_checks_json", "TEXT NOT NULL DEFAULT '[]'"],
  ["pr_ref", "TEXT"],
  ["delivery_run_id", "TEXT REFERENCES task_runs(id)"],
];

export const workflowTables = [
  `CREATE TABLE IF NOT EXISTS task_dependencies (
    task_id TEXT NOT NULL REFERENCES tasks(id), blocked_by_task_id TEXT NOT NULL REFERENCES tasks(id),
    created_at INTEGER NOT NULL, PRIMARY KEY(task_id,blocked_by_task_id))`,
  `CREATE INDEX IF NOT EXISTS idx_dependency_reverse ON task_dependencies(blocked_by_task_id)`,
  `CREATE TABLE IF NOT EXISTS inbox_collectors (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL, kind TEXT NOT NULL,
    schedule_expr TEXT, timezone TEXT NOT NULL, role_id TEXT, collector_prompt TEXT NOT NULL,
    target_project_id TEXT REFERENCES projects(id), auto_promote INTEGER NOT NULL DEFAULT 0,
    webhook_token_hash TEXT, last_run_at INTEGER, next_run_at INTEGER, last_error TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS inbox_plans (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, plan_date TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('draft','approved','partially_promoted','archived')),
    summary_md TEXT NOT NULL, proposed_actions_json TEXT NOT NULL,
    created_by_thread_id TEXT NOT NULL REFERENCES chat_threads(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS inbox_items (
    id TEXT PRIMARY KEY, collector_id TEXT REFERENCES inbox_collectors(id), source_kind TEXT NOT NULL,
    source_ref TEXT, dedupe_key TEXT NOT NULL, title TEXT NOT NULL, body_md TEXT NOT NULL, external_url TEXT,
    trust_level TEXT NOT NULL CHECK(trust_level IN ('human','external_untrusted')),
    suggested_project_id TEXT REFERENCES projects(id), suggested_priority TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('new','planned','promoted','snoozed','dismissed')),
    snooze_until INTEGER, promoted_task_id TEXT REFERENCES tasks(id), plan_id TEXT REFERENCES inbox_plans(id),
    raw_payload_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_inbox_source ON inbox_items(coalesce(collector_id,''),source_kind,dedupe_key)`,
  `CREATE INDEX IF NOT EXISTS idx_inbox_pending ON inbox_items(status,snooze_until)`,
  `CREATE TABLE IF NOT EXISTS inbox_planning (
    id INTEGER PRIMARY KEY CHECK(id=1), schedule_expr TEXT, timezone TEXT NOT NULL, next_run_at INTEGER, last_run_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS wakeups (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('condition','one_shot','recurring')),
    target_kind TEXT NOT NULL, target_id TEXT NOT NULL, condition_type TEXT, condition_config_json TEXT NOT NULL,
    fire_at INTEGER, cron_expr TEXT, interval_sec INTEGER, timezone TEXT NOT NULL, instruction_md TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('active','fired','expired','cancelled')), expires_at INTEGER NOT NULL,
    fired_count INTEGER NOT NULL DEFAULT 0, max_fires INTEGER, last_evaluated_at INTEGER, last_fired_at INTEGER,
    last_error TEXT, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_wakeups_active ON wakeups(status,kind,fire_at)`,
  `CREATE TABLE IF NOT EXISTS wakeup_events (
    id TEXT PRIMARY KEY, wakeup_id TEXT NOT NULL REFERENCES wakeups(id),
    kind TEXT NOT NULL, facts_json TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_wakeup_events ON wakeup_events(wakeup_id,created_at)`,
  `CREATE TRIGGER IF NOT EXISTS wakeup_events_no_update BEFORE UPDATE ON wakeup_events
    BEGIN SELECT RAISE(ABORT,'IMMUTABLE_ARCHIVE'); END`,
  ...["inbox_items", "inbox_plans", "wakeups", "wakeup_events"].map(table =>
    `CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
      BEGIN SELECT RAISE(ABORT,'IMMUTABLE_ARCHIVE'); END`),
];

export const graphSchema = [
  // 项目切换严格模式时，已有任务、待投递派工和重试也要立即服从人工门禁。
  `DROP VIEW IF EXISTS manual_tasks`,
  `CREATE VIEW manual_tasks AS
    SELECT t.id FROM tasks t LEFT JOIN tasks p ON p.id=t.parent_task_id
    JOIN projects pr ON pr.id=t.project_id
    WHERE pr.permission_mode='strict' OR t.autonomy_mode='manual' OR p.autonomy_mode='manual'`,
  `CREATE INDEX IF NOT EXISTS idx_task_stage ON tasks(parent_task_id,stage,status)`,
  `CREATE INDEX IF NOT EXISTS idx_task_dispatch ON tasks(dispatch_key) WHERE dispatch_key IS NOT NULL AND status='todo'`,
  // 保留终态边参与环检测，避免重开任务时形成死锁。
  `CREATE VIEW IF NOT EXISTS task_edges AS
    SELECT task_id,blocked_by_task_id,'manual' AS via FROM task_dependencies
    UNION ALL
    SELECT t.id,b.id,'stage' FROM tasks t JOIN tasks b
      ON b.parent_task_id=t.parent_task_id AND b.stage<t.stage`,
  // 旧库已有同名视图。取消普通任务仍解锁，声明必需检查的任务必须重开并通过。
  `DROP VIEW IF EXISTS task_blockers`,
  `CREATE VIEW task_blockers AS
    SELECT e.task_id,b.id AS taskId,b.title,b.status,b.stage,e.via FROM task_edges e
    JOIN tasks b ON b.id=e.blocked_by_task_id
    WHERE b.status!='done' AND (b.status!='cancelled' OR b.required_checks_json!='[]')`,
  `CREATE TRIGGER IF NOT EXISTS task_runs_barrier BEFORE INSERT ON task_runs
    WHEN EXISTS (SELECT 1 FROM task_blockers WHERE task_id=NEW.task_id)
    BEGIN SELECT RAISE(ABORT,'TASK_BLOCKED：前置任务尚未结束'); END`,
  // 编译角色、准备工作树期间任务可能已验收。此时不能再由新写者清空已验收的交付。
  `CREATE TRIGGER IF NOT EXISTS task_run_closed_delivery BEFORE INSERT ON task_runs
    WHEN EXISTS (SELECT 1 FROM tasks WHERE id=NEW.task_id AND required_checks_json!='[]' AND status IN ('done','cancelled'))
    BEGIN SELECT RAISE(ABORT,'CHECK_REQUIRED：任务已关闭，请先重开任务'); END`,
  `CREATE TRIGGER IF NOT EXISTS task_runs_queue_barrier BEFORE UPDATE OF status ON task_runs
    WHEN NEW.status='running' AND OLD.status='queued' AND EXISTS (SELECT 1 FROM task_blockers WHERE task_id=NEW.task_id)
    BEGIN SELECT RAISE(ABORT,'TASK_BLOCKED：前置任务尚未结束'); END`,
  `CREATE INDEX IF NOT EXISTS idx_task_checks ON task_runs(task_id,focus_id) WHERE delivery_run_id IS NOT NULL`,
  ...["INSERT", "UPDATE"].map(op =>
    `CREATE TRIGGER IF NOT EXISTS task_changed_${op} AFTER ${op} ON tasks WHEN NEW.collector_id IS NULL BEGIN
       INSERT INTO events(id,type,target,payload,created_at)
       VALUES(lower(hex(randomblob(16))),'task.updated','project:'||NEW.project_id,
         json_object('taskId',NEW.id,'projectId',NEW.project_id,'parentTaskId',NEW.parent_task_id),NEW.updated_at);
     END`),
];
