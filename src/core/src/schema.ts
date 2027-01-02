// PiPa v3 单文件 SQLite (WAL) 10 组核心 Schema（支持幂等初始化与从 v2 平滑增量迁移）
import { graphSchema, taskColumns, workflowTables } from "./workflow-schema.ts";
import { seedRoles } from "./agent-config.ts";
import type { UnifiedDB } from "@pipa/platform";

export const CORE_MIGRATION_STATEMENTS: readonly string[] = [
  // 内部单调序列器（确保全局 bb_seq 严格递增）
  `CREATE TABLE IF NOT EXISTS meta_counters (
    key TEXT PRIMARY KEY,
    value INTEGER NOT NULL DEFAULT 0
  )`,
  `INSERT OR IGNORE INTO meta_counters (key, value) VALUES ('bb_seq', 0)`,

  // ============================================================
  // 1. projects（一级容器：独立目录、活简报与 goal_revision）
  // ============================================================
  `CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    lead_role_id TEXT,
    description TEXT NOT NULL DEFAULT '',
    instructions_md TEXT NOT NULL DEFAULT '',
    repo_config_json TEXT,
    permission_mode TEXT NOT NULL DEFAULT 'standard',
    charter_uri TEXT NOT NULL,
    pulse_text TEXT NOT NULL DEFAULT '',
    goal_revision INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  )`,

  // ============================================================
  // 2. tasks & task_runs（L1 强制不可变执行留档账本）
  // ============================================================
  `CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    title TEXT NOT NULL,
    ${taskColumns.map(([name, type]) => name + " " + type).join(",\n    ")},
    status TEXT NOT NULL DEFAULT 'todo',
    role_id TEXT,
    note TEXT NOT NULL DEFAULT '',
    doc_uri TEXT NOT NULL,
    request_text TEXT NOT NULL DEFAULT '',
    origin_message_id TEXT,
    wait_reason TEXT,
    wait_summary TEXT,
    last_failure_summary TEXT,
    outcome_at INTEGER,
    created_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id, status)`,

  `CREATE TABLE IF NOT EXISTS task_runs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    project_id TEXT NOT NULL REFERENCES projects(id),
    focus_id TEXT NOT NULL DEFAULT '',
    role_id TEXT,
    runtime_id TEXT NOT NULL DEFAULT 'pi-durable',
    node_id TEXT NOT NULL DEFAULT 'server',
    session_id TEXT,
    repo_ref TEXT,
    worktree_path TEXT,
    branch TEXT,
    base_sha TEXT,
    head_sha TEXT,
    delivery_run_id TEXT REFERENCES task_runs(id),
    required_checks_json TEXT NOT NULL DEFAULT '[]',
    pr_ref TEXT,
    owner_run_id TEXT,
    status TEXT NOT NULL,
    request_text TEXT NOT NULL DEFAULT '',
    artifact_uris_json TEXT NOT NULL DEFAULT '[]',
    evidence_refs_json TEXT NOT NULL DEFAULT '[]',
    summary TEXT NOT NULL DEFAULT '',
    outcome_at INTEGER NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    usage_json TEXT NOT NULL DEFAULT '{}'
  )`,
  `CREATE INDEX IF NOT EXISTS idx_task_runs_task ON task_runs(task_id, started_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_task_runs_period ON task_runs(project_id, outcome_at ASC)`,

  // ============================================================
  // 3. docs (bb_entries)、doc_revisions (bb_revisions) & doc_comments
  // ============================================================
  `CREATE TABLE IF NOT EXISTS bb_entries (
    uri TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    rev INTEGER NOT NULL DEFAULT 1,
    bb_seq INTEGER NOT NULL,
    content_hash TEXT NOT NULL,
    project_id TEXT,
    doc_kind TEXT NOT NULL DEFAULT 'global',
    updated_by TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_bb_seq ON bb_entries(bb_seq)`,
  `CREATE INDEX IF NOT EXISTS idx_bb_updated ON bb_entries(updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_bb_project_kind ON bb_entries(project_id, doc_kind)`,

  `CREATE VIRTUAL TABLE IF NOT EXISTS bb_fts USING fts5(
    uri UNINDEXED,
    title,
    body,
    tags,
    tokenize='unicode61'
  )`,

  `CREATE TABLE IF NOT EXISTS bb_revisions (
    uri TEXT NOT NULL REFERENCES bb_entries(uri),
    rev INTEGER NOT NULL,
    body TEXT NOT NULL,
    content_hash TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL DEFAULT '',
    updated_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (uri, rev)
  )`,

  `CREATE TABLE IF NOT EXISTS bb_backlinks (
    from_uri TEXT NOT NULL,
    to_uri TEXT NOT NULL,
    PRIMARY KEY (from_uri, to_uri)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_bb_backlinks_to ON bb_backlinks(to_uri)`,

  `CREATE TABLE IF NOT EXISTS doc_comments (
    id TEXT PRIMARY KEY,
    uri TEXT NOT NULL REFERENCES bb_entries(uri),
    doc_rev INTEGER NOT NULL,
    anchor_quote TEXT NOT NULL,
    anchor_context TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL,
    author TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    parent_id TEXT,
    resolved_by TEXT,
    resolved_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_doc_comments_uri ON doc_comments(uri, status, created_at ASC)`,

  // ============================================================
  // 4. report_cadences & reports（用户可配置的级联汇报周期引擎）
  // ============================================================
  `CREATE TABLE IF NOT EXISTS report_cadences (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    schedule_kind TEXT NOT NULL,
    schedule_config_json TEXT NOT NULL,
    project_scope_json TEXT NOT NULL,
    source_policy_kind TEXT NOT NULL,
    upstream_cadence_id TEXT REFERENCES report_cadences(id),
    template_doc_uri TEXT,
    review_policy_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
    cadence_id TEXT NOT NULL REFERENCES report_cadences(id),
    period_key TEXT NOT NULL,
    period_start INTEGER NOT NULL,
    period_end INTEGER NOT NULL,
    doc_uri TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',
    approved_rev INTEGER,
    approved_sha256 TEXT,
    approved_by TEXT,
    approved_at INTEGER,
    source_run_ids_json TEXT NOT NULL DEFAULT '[]',
    source_report_refs_json TEXT NOT NULL DEFAULT '[]',
    audit_gaps_json TEXT,
    semantic_review_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(cadence_id, period_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_reports_cadence_status ON reports(cadence_id, status, period_start ASC)`,

  // ============================================================
  // 5. review_rules（两级口径与偏好库：global | project:<id>）
  // ============================================================
  `CREATE TABLE IF NOT EXISTS review_rules (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    title TEXT NOT NULL,
    rule_text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'proposed',
    trigger_pattern TEXT NOT NULL DEFAULT '',
    evidence_comment_ids_json TEXT NOT NULL DEFAULT '[]',
    occurrences INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL,
    approved_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_review_rules_scope ON review_rules(scope, status)`,

  // ============================================================
  // 6. schedules、outbox & client_mutations（定时、事务级补送、写操作幂等）
  // ============================================================
  `CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY,
    target TEXT NOT NULL,
    task_id TEXT REFERENCES tasks(id),
    role_id TEXT,
    title TEXT NOT NULL,
    kind TEXT NOT NULL,
    expr TEXT NOT NULL,
    timezone TEXT NOT NULL,
    start_at INTEGER,
    end_at INTEGER,
    active_window TEXT,
    max_runs INTEGER,
    runs_count INTEGER NOT NULL DEFAULT 0,
    next_fire_at INTEGER,
    last_fired_at INTEGER,
    misfire_policy TEXT NOT NULL DEFAULT 'fire_once_late',
    grace_sec INTEGER NOT NULL DEFAULT 7200,
    script_uri TEXT,
    wake_prompt TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(target, status, next_fire_at)`,

  `CREATE TABLE IF NOT EXISTS outbox (
    id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    event_type TEXT NOT NULL,
    target TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox(status, next_attempt_at ASC)`,

  `CREATE TABLE IF NOT EXISTS client_mutations (
    mutation_id TEXT PRIMARY KEY,
    method TEXT NOT NULL,
    params_hash TEXT NOT NULL,
    result_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,

  // ============================================================
  // 7. action_gates、task_gate_grants & execution_receipts（防篡改门控 + 任务内同类范围授权 + 三段式外部回执）
  // ============================================================
  `CREATE TABLE IF NOT EXISTS action_gates (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    focus_id TEXT NOT NULL,
    task_id TEXT,
    business_task_id TEXT,
    tool_name TEXT,
    scope_fingerprint TEXT,
    scope_summary TEXT,
    grant_scope TEXT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    preview TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    goal_revision INTEGER NOT NULL DEFAULT 1,
    snapshot_hash TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    resolution TEXT,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_gates_pending ON action_gates(status, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS task_gate_grants (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    project_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    scope_fingerprint TEXT NOT NULL,
    scope_summary TEXT NOT NULL,
    source_gate_id TEXT NOT NULL REFERENCES action_gates(id),
    goal_revision INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','revoked','expired')),
    granted_by TEXT NOT NULL DEFAULT 'human',
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_task_gate_grants_active
    ON task_gate_grants(task_id, tool_name, scope_fingerprint) WHERE status = 'active'`,
  `CREATE INDEX IF NOT EXISTS idx_task_gate_grants_task ON task_gate_grants(task_id, status)`,

  `CREATE TABLE IF NOT EXISTS execution_receipts (
    id TEXT PRIMARY KEY,
    gate_id TEXT NOT NULL UNIQUE REFERENCES action_gates(id),
    idempotency_key TEXT NOT NULL UNIQUE,
    action TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    goal_revision INTEGER NOT NULL DEFAULT 1,
    snapshot_hash TEXT,
    session_status TEXT NOT NULL,
    model_status TEXT NOT NULL,
    delivery_status TEXT NOT NULL,
    external_ref TEXT,
    attempts INTEGER NOT NULL DEFAULT 1,
    last_error TEXT,
    claimed_at INTEGER NOT NULL,
    settled_at INTEGER,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_receipts_delivery ON execution_receipts(delivery_status, updated_at DESC)`,

  // ============================================================
  // 8. events、subscriptions、im_channels & llm_providers
  // ============================================================
  `CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL,
    target TEXT,
    idempotency_key TEXT UNIQUE,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY,
    target TEXT NOT NULL,
    pattern TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_subscriptions_pattern ON subscriptions(pattern)`,

  `CREATE TABLE IF NOT EXISTS im_channels (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    endpoint_url TEXT NOT NULL,
    chat_id TEXT NOT NULL DEFAULT '',
    secret_enc TEXT NOT NULL DEFAULT '',
    secret_hint TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    ingress_mode TEXT NOT NULL DEFAULT 'webhook',
    app_id TEXT NOT NULL DEFAULT '',
    allowed_sender_ids_json TEXT NOT NULL DEFAULT '[]',
    ingress_cursor TEXT,
    updated_at INTEGER NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS llm_providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    protocol TEXT NOT NULL,
    base_url TEXT NOT NULL,
    auth_mode TEXT NOT NULL DEFAULT 'api_key',
    api_key_enc TEXT NOT NULL DEFAULT '',
    api_key_hint TEXT NOT NULL DEFAULT '',
    models_json TEXT NOT NULL DEFAULT '[]',
    model_overrides_json TEXT NOT NULL DEFAULT '{}',
    default_model TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`,

  // ============================================================
  // 8b. 全局费用预算护栏配置与周期告警去重账本
  // ============================================================
  `CREATE TABLE IF NOT EXISTS budget_settings (
    id TEXT PRIMARY KEY CHECK(id = 'singleton'),
    enabled INTEGER NOT NULL DEFAULT 1,
    daily_limit_usd REAL,
    monthly_limit_usd REAL,
    soft_warn_ratio REAL NOT NULL DEFAULT 0.8,
    timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
    allow_manual_when_exceeded INTEGER NOT NULL DEFAULT 1,
    allow_critical_alerts_when_exceeded INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL DEFAULT 0
  )`,
  `INSERT OR IGNORE INTO budget_settings (id, updated_at) VALUES ('singleton', 0)`,

  `CREATE TABLE IF NOT EXISTS budget_alert_log (
    alert_key TEXT PRIMARY KEY,
    period_kind TEXT NOT NULL CHECK(period_kind IN ('daily','monthly')),
    period_key TEXT NOT NULL,
    level TEXT NOT NULL CHECK(level IN ('soft_warn','hard_limit')),
    spent_usd REAL NOT NULL,
    limit_usd REAL NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_budget_alert_period ON budget_alert_log(period_kind, period_key)`,

  // ============================================================
  // 8c. 全局免打扰时段（Quiet Hours）与在场分流通知策略
  // ============================================================
  `CREATE TABLE IF NOT EXISTS notification_settings (
    id TEXT PRIMARY KEY CHECK(id = 'singleton'),
    quiet_hours_enabled INTEGER NOT NULL DEFAULT 0,
    quiet_hours_start TEXT NOT NULL DEFAULT '23:00',
    quiet_hours_end TEXT NOT NULL DEFAULT '08:00',
    quiet_hours_timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
    suppress_im_when_web_active INTEGER NOT NULL DEFAULT 1,
    typing_yield_ttl_ms INTEGER NOT NULL DEFAULT 15000,
    updated_at INTEGER NOT NULL DEFAULT 0
  )`,
  `INSERT OR IGNORE INTO notification_settings (id, updated_at) VALUES ('singleton', 0)`,

  // ============================================================
  // 8d. v3.8 闲时记忆自动提炼状态与冷却水位（只记录时间窗与触发元数据，不存储语义打分）
  // ============================================================
  `CREATE TABLE IF NOT EXISTS memory_distill_state (
    id TEXT PRIMARY KEY CHECK(id = 'singleton'),
    enabled INTEGER NOT NULL DEFAULT 1,
    idle_threshold_ms INTEGER NOT NULL DEFAULT 1800000,
    cooldown_ms INTEGER NOT NULL DEFAULT 21600000,
    last_run_at INTEGER,
    last_window_end_at INTEGER NOT NULL DEFAULT 0,
    pending_compaction_id TEXT,
    pending_compaction_at INTEGER,
    last_compaction_id TEXT,
    last_trigger_kind TEXT,
    last_status TEXT,
    last_error TEXT,
    updated_at INTEGER NOT NULL DEFAULT 0
  )`,
  `INSERT OR IGNORE INTO memory_distill_state (id, updated_at) VALUES ('singleton', 0)`,

  // 9. 角色可删除，账本只留标识快照，不做级联删除。
  `CREATE TABLE IF NOT EXISTS agent_roles (
    id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('concierge','worker')),
    description TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1,
    is_builtin INTEGER NOT NULL DEFAULT 0, system_prompt TEXT NOT NULL DEFAULT '',
    runtime_id TEXT NOT NULL DEFAULT 'pi-durable', execution_target TEXT NOT NULL DEFAULT 'server',
    model_ref TEXT, thinking_level TEXT NOT NULL DEFAULT 'off',
    builtin_tools_json TEXT NOT NULL DEFAULT '[]', skill_ids_json TEXT NOT NULL DEFAULT '[]',
    mcp_server_ids_json TEXT NOT NULL DEFAULT '[]', policy_json TEXT NOT NULL DEFAULT '{}'
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_one_concierge ON agent_roles(kind) WHERE kind = 'concierge'`,
  `CREATE TABLE IF NOT EXISTS skills (
    id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '', content_md TEXT NOT NULL,
    inject_mode TEXT NOT NULL DEFAULT 'on_demand' CHECK(inject_mode IN ('always','on_demand')),
    source_uri TEXT, enabled INTEGER NOT NULL DEFAULT 1
  )`,
  `CREATE TABLE IF NOT EXISTS mcp_servers (
    id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    transport TEXT NOT NULL CHECK(transport IN ('stdio','http')),
    command TEXT, args_json TEXT NOT NULL DEFAULT '[]', url TEXT,
    env_enc TEXT NOT NULL DEFAULT '', headers_enc TEXT NOT NULL DEFAULT '',
    tool_allowlist_json TEXT NOT NULL DEFAULT '[]', require_gate_tools_json TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1, revision TEXT NOT NULL
  )`,
  // 10. 仅控制面持有配对摘要，目录、命令与环境变量留在节点。
  `CREATE TABLE IF NOT EXISTS runner_nodes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT UNIQUE NOT NULL,
    capabilities_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'offline' CHECK(status IN ('offline','online','revoked')),
    last_heartbeat_at INTEGER,
    revoked_at INTEGER
  )`,
  // ============================================================
  // 11. v3.3 Harness：原始意图账本、结构化总管家消息/唤醒状态、外部事件订阅
  // ============================================================
  `CREATE TABLE IF NOT EXISTS origin_messages (
    id TEXT PRIMARY KEY,
    channel TEXT NOT NULL CHECK(channel IN ('web','feishu','dingtalk','telegram','email','webhook')),
    actor_kind TEXT NOT NULL CHECK(actor_kind IN ('human','external')),
    sender_ref TEXT NOT NULL DEFAULT '',
    project_id TEXT,
    body TEXT NOT NULL,
    attachment_refs_json TEXT NOT NULL DEFAULT '[]',
    source_event_id TEXT,
    idempotency_key TEXT UNIQUE,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_origin_messages_project ON origin_messages(project_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS chat_threads (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id),
    title TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    CHECK ((project_id IS NULL AND scope='global') OR
           (project_id IS NOT NULL AND scope='project:'||project_id))
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_default ON chat_threads(scope) WHERE is_default=1`,
  `INSERT OR IGNORE INTO chat_threads(id,scope,title,is_default,created_at)
    VALUES ('concierge','global','总管家',1,0)`,
  `CREATE TABLE IF NOT EXISTS concierge_messages (
    thread_id TEXT NOT NULL DEFAULT 'concierge' REFERENCES chat_threads(id),
    id TEXT PRIMARY KEY,
    origin_message_id TEXT,
    role TEXT NOT NULL CHECK(role IN ('user','assistant','system')),
    kind TEXT NOT NULL DEFAULT 'message' CHECK(kind IN ('message','silent_ack','catch_up_digest')),
    category TEXT CHECK(category IN ('needs_you','finished','failed','general')),
    silent_reason TEXT CHECK(silent_reason IN ('nothing_to_add','not_for_me','asked_to_be_quiet','holding_updates')),
    body TEXT NOT NULL DEFAULT '',
    attached_outputs_json TEXT NOT NULL DEFAULT '[]',
    attachments_json TEXT NOT NULL DEFAULT '[]',
    notify INTEGER NOT NULL DEFAULT 0,
    is_user_initiated INTEGER NOT NULL DEFAULT 0,
    turn_id TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_concierge_messages_created ON concierge_messages(created_at DESC)`,
  // ============================================================
  // 11a. v3.7 长会话阶段压缩与 Segment-Opening Handoff 不可变分段账本
  // ============================================================
  `CREATE TABLE IF NOT EXISTS chat_compactions (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES chat_threads(id),
    trigger TEXT NOT NULL CHECK(trigger IN ('manual','soft_threshold','hard_threshold','overflow')),
    focus TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL,
    pre_tokens INTEGER NOT NULL DEFAULT 0,
    post_tokens INTEGER NOT NULL DEFAULT 0,
    context_window INTEGER NOT NULL DEFAULT 0,
    compacted_messages INTEGER NOT NULL DEFAULT 0,
    kept_messages INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_chat_compactions_thread ON chat_compactions(thread_id, created_at DESC)`,
  // ============================================================
  // 11b. 对话附件账本（草稿可清理，绑定消息后受触发器保护不可物理删除或改绑）
  // ============================================================
  `CREATE TABLE IF NOT EXISTS chat_attachments (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES chat_threads(id),
    project_id TEXT REFERENCES projects(id),
    message_id TEXT REFERENCES concierge_messages(id),
    blob_key TEXT NOT NULL,
    model_blob_key TEXT,
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('image','text','binary')),
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    width INTEGER,
    height INTEGER,
    bb_uri TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_chat_attachments_thread ON chat_attachments(thread_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_chat_attachments_message ON chat_attachments(message_id)`,
  `CREATE INDEX IF NOT EXISTS idx_chat_attachments_orphan ON chat_attachments(created_at ASC) WHERE message_id IS NULL`,
  `CREATE TABLE IF NOT EXISTS concierge_held_updates (
    id TEXT PRIMARY KEY,
    source_kind TEXT NOT NULL,
    source_ref TEXT NOT NULL,
    task_id TEXT,
    summary TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'info' CHECK(severity IN ('info','needs_you','finished','failed')),
    created_at INTEGER NOT NULL,
    flushed_at INTEGER
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_held_source ON concierge_held_updates(source_kind, source_ref)`,
  `CREATE TABLE IF NOT EXISTS concierge_wake_state (
    id TEXT PRIMARY KEY CHECK(id = 'singleton'),
    last_user_activity_at INTEGER,
    session_turn_count INTEGER NOT NULL DEFAULT 0,
    holding_since INTEGER,
    quiet_deadline_at INTEGER,
    time_limit_deadline_at INTEGER,
    wake_seq INTEGER NOT NULL DEFAULT 0,
    last_silent_reason TEXT,
    last_silent_at INTEGER,
    last_silent_user_initiated INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`,
  `INSERT OR IGNORE INTO concierge_wake_state (id, updated_at) VALUES ('singleton', 0)`,
  `CREATE TABLE IF NOT EXISTS url_watches (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    project_id TEXT NOT NULL REFERENCES projects(id),
    role_id TEXT,
    thread_id TEXT REFERENCES chat_threads(id),
    url TEXT NOT NULL,
    display_target TEXT NOT NULL,
    method TEXT NOT NULL DEFAULT 'GET' CHECK(method IN ('GET','HEAD')),
    headers_enc TEXT NOT NULL DEFAULT '',
    secret_alias TEXT,
    condition_json TEXT NOT NULL,
    condition_summary TEXT NOT NULL,
    interval_sec INTEGER NOT NULL,
    backoff_sec INTEGER NOT NULL,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    max_checks INTEGER NOT NULL,
    checks_count INTEGER NOT NULL DEFAULT 0,
    last_body_hash TEXT,
    last_checked_at INTEGER,
    last_check_outcome TEXT,
    next_check_at INTEGER,
    expires_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','triggered','expired','cancelled','failed')),
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_url_watches_due ON url_watches(status, next_check_at)`,
  `CREATE INDEX IF NOT EXISTS idx_url_watches_task ON url_watches(task_id, status)`,

  // 一轮可能多次 post_message，按 thread_id + turn_id 关联这一轮的所有消息。
  `CREATE TABLE IF NOT EXISTS execution_traces (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT REFERENCES chat_threads(id),
    turn_id TEXT,
    task_id TEXT REFERENCES tasks(id),
    run_id TEXT REFERENCES task_runs(id),
    kind TEXT NOT NULL,
    data_json TEXT NOT NULL,
    spill_uri TEXT UNIQUE,
    spill_text TEXT,
    created_at INTEGER NOT NULL,
    CHECK ((thread_id IS NOT NULL AND turn_id IS NOT NULL AND run_id IS NULL AND task_id IS NULL)
        OR (thread_id IS NULL AND turn_id IS NULL AND run_id IS NOT NULL AND task_id IS NOT NULL))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_trace_turn ON execution_traces(thread_id,turn_id,seq)`,
  `CREATE INDEX IF NOT EXISTS idx_trace_run ON execution_traces(run_id,seq)`,
  ...workflowTables,
  // ============================================================
  // 12. v3.6 隔离写入：持久化单写者租约（状态流转释放，保留审计历史）
  // ============================================================
  `CREATE TABLE IF NOT EXISTS write_leases (
    id TEXT PRIMARY KEY,
    resource_key TEXT NOT NULL,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    owner_run_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    worktree_path TEXT,
    branch TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','released')),
    acquired_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    released_at INTEGER
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_write_leases_active ON write_leases(resource_key) WHERE status = 'active'`,
  `CREATE INDEX IF NOT EXISTS idx_write_leases_task ON write_leases(task_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_write_leases_owner ON write_leases(owner_run_id, status)`,
  // ============================================================
  // 13. v3.6 独立长程执行：受限作业账本（runner_jobs）与分段流式日志（runner_job_logs）
  // ============================================================
  `CREATE TABLE IF NOT EXISTS runner_jobs (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL UNIQUE REFERENCES task_runs(id),
    task_id TEXT NOT NULL REFERENCES tasks(id),
    project_id TEXT NOT NULL REFERENCES projects(id),
    node_id TEXT NOT NULL DEFAULT 'server',
    kind TEXT NOT NULL CHECK(kind IN ('check','test','build','preview')),
    command_summary TEXT NOT NULL,
    cwd TEXT NOT NULL,
    head_sha TEXT,
    timeout_ms INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('queued','running','done','failed','cancelled')),
    exit_code INTEGER,
    stdout_bytes INTEGER NOT NULL DEFAULT 0,
    stderr_bytes INTEGER NOT NULL DEFAULT 0,
    log_chunks INTEGER NOT NULL DEFAULT 0,
    artifacts_json TEXT NOT NULL DEFAULT '[]',
    preview_json TEXT,
    error_text TEXT,
    heartbeat_at INTEGER,
    started_at INTEGER NOT NULL,
    ended_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_runner_jobs_task ON runner_jobs(task_id, started_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_runner_jobs_status ON runner_jobs(status, started_at DESC)`,
  `CREATE TABLE IF NOT EXISTS runner_job_logs (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES task_runs(id),
    chunk_index INTEGER NOT NULL,
    stream TEXT NOT NULL CHECK(stream IN ('stdout','stderr','system')),
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(run_id, chunk_index)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_runner_job_logs_run ON runner_job_logs(run_id, chunk_index ASC)`,
  `CREATE TRIGGER IF NOT EXISTS trace_no_update BEFORE UPDATE ON execution_traces
    BEGIN SELECT RAISE(ABORT,'IMMUTABLE_ARCHIVE'); END`,
  `CREATE TRIGGER IF NOT EXISTS chat_attachments_no_delete_bound BEFORE DELETE ON chat_attachments
    WHEN OLD.message_id IS NOT NULL
    BEGIN SELECT RAISE(ABORT,'IMMUTABLE_ARCHIVE'); END`,
  `CREATE TRIGGER IF NOT EXISTS chat_attachments_no_rebind BEFORE UPDATE OF message_id ON chat_attachments
    WHEN OLD.message_id IS NOT NULL AND NEW.message_id IS NOT OLD.message_id
    BEGIN SELECT RAISE(ABORT,'IMMUTABLE_ARCHIVE'); END`,
  ...["execution_traces", "chat_threads", "concierge_messages", "chat_compactions", "origin_messages", "task_runs", "url_watches", "write_leases", "runner_jobs", "runner_job_logs"]
    .map(table => `CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
      BEGIN SELECT RAISE(ABORT,'IMMUTABLE_ARCHIVE'); END`),
];

export const CORE_MIGRATION_SQL = `${[...CORE_MIGRATION_STATEMENTS, ...graphSchema].join(";\n\n")};\n`;

/** 兼容已存在的 v2 数据库：按需补齐 v3 新增列 */
const V3_COLUMN_UPGRADES: ReadonlyArray<{ table: string; column: string; alterSql: string }> = [
  ...[
    ["url_watches", "thread_id", "TEXT REFERENCES chat_threads(id)"],
    ["projects", "lead_role_id", "TEXT"],
    ["projects", "description", "TEXT NOT NULL DEFAULT ''"],
    ["projects", "instructions_md", "TEXT NOT NULL DEFAULT ''"],
    ["projects", "repo_config_json", "TEXT"],
    ["projects", "permission_mode", "TEXT NOT NULL DEFAULT 'standard'"],
    ["concierge_messages", "thread_id", "TEXT NOT NULL DEFAULT 'concierge'"],
    ["concierge_messages", "attachments_json", "TEXT NOT NULL DEFAULT '[]'"],
    ...taskColumns.map(column => ["tasks", ...column]),
    ["tasks", "role_id", "TEXT"],
    ["tasks", "note", "TEXT NOT NULL DEFAULT ''"],
    ["schedules", "role_id", "TEXT"],
    ["task_runs", "role_id", "TEXT"],
    ["task_runs", "runtime_id", "TEXT NOT NULL DEFAULT 'pi-durable'"],
    ["task_runs", "node_id", "TEXT NOT NULL DEFAULT 'server'"],
    ["task_runs", "session_id", "TEXT"],
    ["task_runs", "repo_ref", "TEXT"],
    ["task_runs", "worktree_path", "TEXT"],
    ["task_runs", "branch", "TEXT"],
    ["task_runs", "base_sha", "TEXT"],
    ["task_runs", "head_sha", "TEXT"],
    ["task_runs", "delivery_run_id", "TEXT REFERENCES task_runs(id)"],
    ["task_runs", "required_checks_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["task_runs", "pr_ref", "TEXT"],
    ["llm_providers", "model_overrides_json", "TEXT NOT NULL DEFAULT '{}'"],
    ["im_channels", "ingress_mode", "TEXT NOT NULL DEFAULT 'webhook'"],
    ["im_channels", "app_id", "TEXT NOT NULL DEFAULT ''"],
    ["im_channels", "allowed_sender_ids_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["im_channels", "ingress_cursor", "TEXT"],
    ["task_runs", "owner_run_id", "TEXT"],
  ].map(([table, column, type]) => ({
    table, column, alterSql: `ALTER TABLE ${table} ADD COLUMN ${column} ${type}`,
  })),
  {
    table: "projects",
    column: "goal_revision",
    alterSql: `ALTER TABLE projects ADD COLUMN goal_revision INTEGER NOT NULL DEFAULT 1`,
  },
  {
    table: "tasks",
    column: "request_text",
    alterSql: `ALTER TABLE tasks ADD COLUMN request_text TEXT NOT NULL DEFAULT ''`,
  },
  {
    table: "tasks",
    column: "outcome_at",
    alterSql: `ALTER TABLE tasks ADD COLUMN outcome_at INTEGER`,
  },
  {
    table: "tasks",
    column: "created_at",
    alterSql: `ALTER TABLE tasks ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0`,
  },
  // v3.3 tasks 扩展列（幂等平滑升级 v2 / v3 / v3.2 存量库）
  {
    table: "tasks",
    column: "origin_message_id",
    alterSql: `ALTER TABLE tasks ADD COLUMN origin_message_id TEXT`,
  },
  {
    table: "tasks",
    column: "wait_reason",
    alterSql: `ALTER TABLE tasks ADD COLUMN wait_reason TEXT`,
  },
  {
    table: "tasks",
    column: "wait_summary",
    alterSql: `ALTER TABLE tasks ADD COLUMN wait_summary TEXT`,
  },
  {
    table: "tasks",
    column: "last_failure_summary",
    alterSql: `ALTER TABLE tasks ADD COLUMN last_failure_summary TEXT`,
  },
  {
    table: "bb_entries",
    column: "project_id",
    alterSql: `ALTER TABLE bb_entries ADD COLUMN project_id TEXT`,
  },
  {
    table: "bb_entries",
    column: "doc_kind",
    alterSql: `ALTER TABLE bb_entries ADD COLUMN doc_kind TEXT NOT NULL DEFAULT 'global'`,
  },
  {
    table: "bb_revisions",
    column: "content_hash",
    alterSql: `ALTER TABLE bb_revisions ADD COLUMN content_hash TEXT NOT NULL DEFAULT ''`,
  },
  {
    table: "bb_revisions",
    column: "message",
    alterSql: `ALTER TABLE bb_revisions ADD COLUMN message TEXT NOT NULL DEFAULT ''`,
  },
  {
    table: "action_gates",
    column: "goal_revision",
    alterSql: `ALTER TABLE action_gates ADD COLUMN goal_revision INTEGER NOT NULL DEFAULT 1`,
  },
  {
    table: "action_gates",
    column: "snapshot_hash",
    alterSql: `ALTER TABLE action_gates ADD COLUMN snapshot_hash TEXT`,
  },
  {
    table: "action_gates",
    column: "business_task_id",
    alterSql: `ALTER TABLE action_gates ADD COLUMN business_task_id TEXT`,
  },
  {
    table: "action_gates",
    column: "tool_name",
    alterSql: `ALTER TABLE action_gates ADD COLUMN tool_name TEXT`,
  },
  {
    table: "action_gates",
    column: "scope_fingerprint",
    alterSql: `ALTER TABLE action_gates ADD COLUMN scope_fingerprint TEXT`,
  },
  {
    table: "action_gates",
    column: "scope_summary",
    alterSql: `ALTER TABLE action_gates ADD COLUMN scope_summary TEXT`,
  },
  {
    table: "action_gates",
    column: "grant_scope",
    alterSql: `ALTER TABLE action_gates ADD COLUMN grant_scope TEXT`,
  },
];

async function ensureColumns(db: UnifiedDB): Promise<void> {
  const checkedTables = new Map<string, Set<string>>();
  for (const item of V3_COLUMN_UPGRADES) {
    let cols = checkedTables.get(item.table);
    if (!cols) {
      const info = await db.query<{ name: string }>(`PRAGMA table_info(${item.table})`);
      cols = new Set(info.map((c) => c.name));
      checkedTables.set(item.table, cols);
    }
    if (!cols.has(item.column)) {
      await db.run(item.alterSql);
      cols.add(item.column);
    }
  }
}

/** 幂等初始化 PiPa v3 核心 9 组表（兼容从 v2 平滑升级） */
export async function applyCoreMigrations(db: UnifiedDB): Promise<void> {
  await db.batch(CORE_MIGRATION_STATEMENTS.map((sql) => ({ sql })));
  await ensureColumns(db);
  await db.batch([
    { sql: `UPDATE tasks SET status = 'todo' WHERE status = 'open'` },
    { sql: `UPDATE tasks SET status = 'doing' WHERE status = 'running'` },
    { sql: `CREATE INDEX IF NOT EXISTS idx_messages_thread ON concierge_messages(thread_id,created_at DESC)` },
    { sql: `CREATE INDEX IF NOT EXISTS idx_messages_turn ON concierge_messages(thread_id,turn_id)` },
    { sql: `INSERT OR IGNORE INTO chat_threads(id,scope,project_id,title,is_default,created_at)
            SELECT 'project:'||id,'project:'||id,id,'项目对话',1,updated_at FROM projects` },
    ...graphSchema.map(sql => ({ sql })),
    ...seedRoles(),
  ]);
}
