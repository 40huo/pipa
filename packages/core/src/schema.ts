// 用户级统一 SQLite 6 表核心 Schema（Cloudflare D1 与单机 bun:sqlite 100% 同构共用）
import type { UnifiedDB } from "@pipa/platform";

export const CORE_MIGRATION_STATEMENTS: readonly string[] = [
  // 内部单调序列器（确保 D1.batch 内全局 bb_seq 严格递增）
  `CREATE TABLE IF NOT EXISTS meta_counters (
    key TEXT PRIMARY KEY,
    value INTEGER NOT NULL DEFAULT 0
  )`,
  `INSERT OR IGNORE INTO meta_counters (key, value) VALUES ('bb_seq', 0)`,

  // 1. 统一黑板条目（所有项目与任务共享同一事实源）
  `CREATE TABLE IF NOT EXISTS bb_entries (
    uri TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    rev INTEGER NOT NULL DEFAULT 1,
    bb_seq INTEGER NOT NULL,
    content_hash TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_bb_seq ON bb_entries(bb_seq)`,
  `CREATE INDEX IF NOT EXISTS idx_bb_updated ON bb_entries(updated_at DESC)`,

  // FTS5 独立全文索引表（随 bb_write 在同一 batch 内同步，D1 与 bun:sqlite 行为完全一致）
  `CREATE VIRTUAL TABLE IF NOT EXISTS bb_fts USING fts5(
    uri UNINDEXED,
    title,
    body,
    tags,
    tokenize='unicode61'
  )`,

  `CREATE TABLE IF NOT EXISTS bb_revisions (
    uri TEXT NOT NULL REFERENCES bb_entries(uri) ON DELETE CASCADE,
    rev INTEGER NOT NULL,
    body TEXT NOT NULL,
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

  // 2. 项目索引
  `CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    charter_uri TEXT NOT NULL,
    pulse_text TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
  )`,

  // 3. 任务索引（极简 4 态视图，详细正文在黑板里）
  `CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    doc_uri TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id, status)`,

  // 4. 一等公民：定时日程与主动唤醒表
  `CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY,
    target TEXT NOT NULL,
    task_id TEXT REFERENCES tasks(id),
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

  // 5. 安全门控 Action Gate（L2 外部变更审批 / L3 实时接管）
  `CREATE TABLE IF NOT EXISTS action_gates (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    focus_id TEXT NOT NULL,
    task_id TEXT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    preview TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    resolution TEXT,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_gates_pending ON action_gates(status, created_at DESC)`,

  // 6. 全局不可变事件日志 + 黑板跨项目订阅表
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

  // 7. 产品内置 LLM API 供应商配置表（不进入统一黑板、不随 Obsidian Vault 同步）
  `CREATE TABLE IF NOT EXISTS llm_providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    protocol TEXT NOT NULL,
    base_url TEXT NOT NULL,
    auth_mode TEXT NOT NULL DEFAULT 'api_key',
    api_key_enc TEXT NOT NULL DEFAULT '',
    api_key_hint TEXT NOT NULL DEFAULT '',
    models_json TEXT NOT NULL DEFAULT '[]',
    default_model TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`,
];

export const CORE_MIGRATION_SQL = `${CORE_MIGRATION_STATEMENTS.join(";\n\n")};\n`;

/** 幂等初始化 6 张核心表（D1 与 bun:sqlite 通用） */
export async function applyCoreMigrations(db: UnifiedDB): Promise<void> {
  await db.batch(CORE_MIGRATION_STATEMENTS.map((sql) => ({ sql })));
}
