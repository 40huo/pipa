import { WorkflowStore } from "./workflow-store.ts";
import type { BunSqliteDB } from "@pipa/platform/bun";
// 跨 Turn 外部事件订阅服务（PiPa v3.3 Phase 4A：仅主动只读轮询 GET/HEAD + 0-Token 确定性求值）
import type { UrlWatchStatus, UrlWatchSummary } from "@pipa/protocol";
import type { SecretProxy, UnifiedDB } from "@pipa/platform";
import { ulid } from "ulid";
import { sha256Hex } from "./crypto.ts";
import { buildOutboxInsertStatement } from "./outbox.ts";
import { decryptSecret, encryptSecret } from "./secret-store.ts";
import {
  readBodyWithLimit,
  validateWatchUrl,
  WATCH_FETCH_TIMEOUT_MS,
  WATCH_MAX_BODY_BYTES,
  type DnsLookupFn,
  type UrlSafetyOptions,
} from "./url-safety.ts";

export const WATCH_MIN_INTERVAL_SEC = 60;
export const WATCH_DEFAULT_INTERVAL_SEC = 300;
export const WATCH_DEFAULT_MAX_DURATION_SEC = 86_400; // 24h
export const WATCH_MAX_DURATION_SEC = 604_800; // 7d
export const WATCH_MAX_PER_TASK = 5;
export const WATCH_MAX_GLOBAL = 50;
export const WATCH_TICK_CONCURRENCY = 5;
export const WATCH_MAX_CONSECUTIVE_FAILURES = 5;
export const WATCH_MAX_BACKOFF_SEC = 3_600;
export const WATCH_DEFAULT_MAX_CHECKS = 288;

const FORBIDDEN_PLAIN_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "api-key",
  "x-auth-token",
]);

export type WatchCondition =
  | { kind: "status_in"; statuses: number[] }
  | { kind: "json_path_eq"; path: string; equals: string | number | boolean | null }
  | { kind: "json_path_exists"; path: string }
  | { kind: "body_hash_changed" }
  | { kind: "contains_text"; text: string };

interface UrlWatchRow {
  id: string;
  task_id: string;
  project_id: string;
  role_id: string | null;
  thread_id: string | null;
  url: string;
  display_target: string;
  method: "GET" | "HEAD";
  headers_enc: string;
  secret_alias: string | null;
  condition_json: string;
  condition_summary: string;
  interval_sec: number;
  backoff_sec: number;
  consecutive_failures: number;
  max_checks: number;
  checks_count: number;
  last_body_hash: string | null;
  last_checked_at: number | null;
  last_check_outcome: string | null;
  next_check_at: number | null;
  expires_at: number;
  status: UrlWatchStatus;
  created_by: string;
  created_at: number;
  updated_at: number;
}

export interface UrlWatchServiceOptions {
  now?: () => number;
  encryptionSecret?: string;
  allowedHosts?: readonly string[];
  dnsLookup?: DnsLookupFn;
  fetchImpl?: typeof fetch;
  secrets?: SecretProxy;
  timeoutMs?: number;
  maxBodyBytes?: number;
  jitter?: () => number; // 返回 [-1, 1]，默认 0 以便确定性计算
}

export interface CreateUrlWatchInput {
  taskId: string;
  projectId: string;
  roleId?: string | null;
  threadId?: string;
  url: string;
  method?: "GET" | "HEAD";
  headers?: Record<string, string>;
  secretAlias?: string;
  condition: WatchCondition;
  intervalSec?: number;
  maxDurationSec?: number;
  maxChecks?: number;
  createdBy?: string;
}

export function rowToWatchSummary(r: UrlWatchRow): UrlWatchSummary {
  return {
    id: r.id,
    taskId: r.task_id,
    displayTarget: r.display_target,
    conditionSummary: r.condition_summary,
    status: r.status,
    intervalSec: r.interval_sec,
    consecutiveFailures: r.consecutive_failures,
    lastCheckedAt: r.last_checked_at ?? null,
    lastCheckOutcome: r.last_check_outcome ?? null,
    nextCheckAt: r.next_check_at ?? null,
    expiresAt: r.expires_at,
  };
}

export function validateCondition(raw: unknown): WatchCondition {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("INVALID_WATCH_CONDITION：condition 必须为对象");
  }
  const c = raw as Record<string, unknown>;
  switch (c.kind) {
    case "status_in": {
      if (
        !Array.isArray(c.statuses) ||
        c.statuses.length === 0 ||
        c.statuses.some((s) => typeof s !== "number" || !Number.isInteger(s) || s < 100 || s > 599)
      ) {
        throw new Error("INVALID_WATCH_CONDITION：status_in 需要合法 HTTP 状态码数组");
      }
      return { kind: "status_in", statuses: [...new Set(c.statuses as number[])] };
    }
    case "json_path_eq": {
      if (typeof c.path !== "string" || !c.path.trim()) {
        throw new Error("INVALID_WATCH_CONDITION：json_path_eq 需要非空 path");
      }
      const eq = c.equals;
      if (
        eq !== null &&
        typeof eq !== "string" &&
        typeof eq !== "number" &&
        typeof eq !== "boolean"
      ) {
        throw new Error("INVALID_WATCH_CONDITION：json_path_eq 的 equals 须为标量值");
      }
      return { kind: "json_path_eq", path: c.path.trim(), equals: eq };
    }
    case "json_path_exists": {
      if (typeof c.path !== "string" || !c.path.trim()) {
        throw new Error("INVALID_WATCH_CONDITION：json_path_exists 需要非空 path");
      }
      return { kind: "json_path_exists", path: c.path.trim() };
    }
    case "body_hash_changed":
      return { kind: "body_hash_changed" };
    case "contains_text": {
      if (typeof c.text !== "string" || !c.text) {
        throw new Error("INVALID_WATCH_CONDITION：contains_text 需要非空 text");
      }
      return { kind: "contains_text", text: c.text };
    }
    default:
      throw new Error(`INVALID_WATCH_CONDITION：不支持的条件类型 "${String(c.kind)}"`);
  }
}

export function summarizeCondition(cond: WatchCondition): string {
  switch (cond.kind) {
    case "status_in":
      return `HTTP 状态属于 [${cond.statuses.join(", ")}]`;
    case "json_path_eq":
      return `JSON ${cond.path} == ${JSON.stringify(cond.equals)}`;
    case "json_path_exists":
      return `JSON 路径 ${cond.path} 存在`;
    case "body_hash_changed":
      return "响应内容哈希变化";
    case "contains_text":
      return `响应包含文本「${cond.text.slice(0, 32)}」`;
  }
}

function readJsonPath(data: unknown, path: string): { found: boolean; value: unknown } {
  const clean = path.replace(/^\$\.?/, "");
  if (!clean) return { found: true, value: data };
  const parts = clean.split(".").filter(Boolean);
  let cur: unknown = data;
  for (const part of parts) {
    if (part === "__proto__" || part === "constructor" || part === "prototype") {
      return { found: false, value: undefined };
    }
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return { found: false, value: undefined };
    }
    if (Array.isArray(cur)) {
      const idx = Number(part);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) {
        return { found: false, value: undefined };
      }
      cur = cur[idx];
    } else {
      const rec = cur as Record<string, unknown>;
      if (!Object.hasOwn(rec, part)) return { found: false, value: undefined };
      cur = rec[part];
    }
  }
  return { found: true, value: cur };
}

export function evaluateWatchCondition(
  cond: WatchCondition,
  resp: { status: number; body: string; bodyHash: string },
  lastBodyHash: string | null,
): boolean {
  switch (cond.kind) {
    case "status_in":
      return cond.statuses.includes(resp.status);
    case "contains_text":
      return resp.body.includes(cond.text);
    case "body_hash_changed":
      // 首次轮询仅建立基线哈希，不误触发
      return lastBodyHash !== null && resp.bodyHash !== lastBodyHash;
    case "json_path_exists": {
      try {
        const parsed = JSON.parse(resp.body);
        return readJsonPath(parsed, cond.path).found;
      } catch {
        return false;
      }
    }
    case "json_path_eq": {
      try {
        const parsed = JSON.parse(resp.body);
        const res = readJsonPath(parsed, cond.path);
        return res.found && res.value === cond.equals;
      } catch {
        return false;
      }
    }
  }
}

export class UrlWatchService {
  private readonly db: UnifiedDB;
  private readonly opts: UrlWatchServiceOptions;
  private readonly now: () => number;

  private readonly workflow: WorkflowStore;
  constructor(db: BunSqliteDB, opts: UrlWatchServiceOptions = {}, workflow?: WorkflowStore) {
    this.db = db;
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
    this.workflow = workflow ?? new WorkflowStore(db, this.now);
  }

  /** 暴露已配置的 URL 安全策略（域名白名单与 DNS 解析器），供 http_request 等出站工具复用 */
  getUrlSafetyOptions(): UrlSafetyOptions {
    return {
      allowedHosts: this.opts.allowedHosts,
      dnsLookup: this.opts.dnsLookup,
    };
  }

  async create(input: CreateUrlWatchInput): Promise<UrlWatchSummary> {
    const method = input.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") {
      throw new Error("INVALID_WATCH_METHOD：外部事件订阅仅允许只读 GET / HEAD");
    }
    const condition = validateCondition(input.condition);
    const intervalSec = Math.trunc(input.intervalSec ?? WATCH_DEFAULT_INTERVAL_SEC);
    if (!Number.isFinite(intervalSec) || intervalSec < WATCH_MIN_INTERVAL_SEC) {
      throw new Error(`INVALID_WATCH_INTERVAL：轮询间隔不得小于 ${WATCH_MIN_INTERVAL_SEC} 秒`);
    }
    const maxDurationSec = Math.trunc(input.maxDurationSec ?? WATCH_DEFAULT_MAX_DURATION_SEC);
    if (
      !Number.isFinite(maxDurationSec) ||
      maxDurationSec <= 0 ||
      maxDurationSec > WATCH_MAX_DURATION_SEC
    ) {
      throw new Error(
        `INVALID_WATCH_DURATION：监听有效期须在 1..${WATCH_MAX_DURATION_SEC} 秒（最长 7 天）内`,
      );
    }
    const maxChecks = Math.min(
      WATCH_DEFAULT_MAX_CHECKS,
      Math.max(1, Math.trunc(input.maxChecks ?? Math.ceil(maxDurationSec / intervalSec))),
    );

    // 校验任务存在且未关闭
    const task = await this.db.first<{ id: string; project_id: string; status: string }>(
      `SELECT id, project_id, status FROM tasks WHERE id = ?`,
      [input.taskId],
    );
    if (!task) throw new Error(`未找到任务：${input.taskId}`);
    if (task.project_id !== input.projectId) {
      throw new Error("FORBIDDEN_WATCH_SCOPE：任务不属于指定项目");
    }
    if (task.status === "done" || task.status === "cancelled") {
      throw new Error(`TASK_CLOSED：任务已终态（${task.status}），不可创建外部订阅`);
    }

    // 硬配额校验
    const [taskCount, globalCount] = await Promise.all([
      this.db.first<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM url_watches WHERE task_id = ? AND status = 'active'`,
        [input.taskId],
      ),
      this.db.first<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM url_watches WHERE status = 'active'`,
      ),
    ]);
    if (Number(taskCount?.cnt ?? 0) >= WATCH_MAX_PER_TASK) {
      throw new Error(`WATCH_QUOTA_EXCEEDED：单任务活跃订阅已达上限（${WATCH_MAX_PER_TASK}）`);
    }
    if (Number(globalCount?.cnt ?? 0) >= WATCH_MAX_GLOBAL) {
      throw new Error(`WATCH_QUOTA_EXCEEDED：全局活跃订阅已达上限（${WATCH_MAX_GLOBAL}）`);
    }

    // SSRF + 白名单 + 协议预检
    const checked = await validateWatchUrl(input.url, {
      allowedHosts: this.opts.allowedHosts,
      dnsLookup: this.opts.dnsLookup,
    });

    // 普通自定义头校验并加密落盘（严禁在此放鉴权头）
    let headersEnc = "";
    if (input.headers && Object.keys(input.headers).length > 0) {
      const cleanHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(input.headers)) {
        if (!/^[\w-]+$/.test(k) || typeof v !== "string" || /[\r\n\0]/.test(v)) {
          throw new Error(`INVALID_WATCH_HEADER：非法请求头 "${k}"`);
        }
        if (FORBIDDEN_PLAIN_HEADERS.has(k.toLowerCase())) {
          throw new Error(
            `FORBIDDEN_WATCH_HEADER：禁止明文传入敏感鉴权头 "${k}"，请改用 secret_alias`,
          );
        }
        cleanHeaders[k] = v;
      }
      if (!this.opts.encryptionSecret) {
        throw new Error("请先配置 PIPA_MASTER_SECRET 再保存自定义监听请求头");
      }
      headersEnc = await encryptSecret(JSON.stringify(cleanHeaders), this.opts.encryptionSecret);
    }

    const id = `watch_${ulid()}`;
    const ts = this.now();
    const conditionSummary = summarizeCondition(condition);
    const nextCheckAt = ts + intervalSec * 1000;
    const expiresAt = ts + maxDurationSec * 1000;

    this.workflow.batch([
      {
        sql: `INSERT INTO url_watches (
                id, task_id, project_id, role_id, thread_id, url, display_target, method,
                headers_enc, secret_alias, condition_json, condition_summary,
                interval_sec, backoff_sec, consecutive_failures, max_checks, checks_count,
                last_body_hash, last_checked_at, last_check_outcome, next_check_at,
                expires_at, status, created_by, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, NULL, NULL, NULL, ?, ?, 'active', ?, ?, ?)`,
        params: [
          id,
          input.taskId,
          input.projectId,
          input.roleId ?? null,
          input.threadId ?? null,
          checked.url.toString(),
          checked.displayTarget,
          method,
          headersEnc,
          input.secretAlias ?? null,
          JSON.stringify(condition),
          conditionSummary,
          intervalSec,
          intervalSec,
          maxChecks,
          nextCheckAt,
          expiresAt,
          input.createdBy ?? "agent",
          ts,
          ts,
        ],
      },
      {
        sql: `UPDATE tasks
              SET status = 'waiting', wait_reason = 'watch_url', wait_summary = ?, updated_at = ?
              WHERE id = ? AND status NOT IN ('done', 'cancelled')`,
        params: [`监听 ${checked.displayTarget}（${conditionSummary}）`, ts, input.taskId],
      },
    ]);

    const row = (await this.db.first<UrlWatchRow>(`SELECT * FROM url_watches WHERE id = ?`, [id]))!;
    return rowToWatchSummary(row);
  }

  async cancel(id: string, scope?: { taskId?: string; projectId?: string }): Promise<UrlWatchSummary | null> {
    const existing = await this.db.first<UrlWatchRow>(`SELECT * FROM url_watches WHERE id = ?`, [id]);
    if (!existing) return null;
    if (scope?.projectId && existing.project_id !== scope.projectId)
      throw new Error("FORBIDDEN_WATCH_SCOPE：无权退订其他项目的外部事件订阅");
    if (scope?.taskId && existing.task_id !== scope.taskId) {
      throw new Error("FORBIDDEN_WATCH_SCOPE：无权退订非本任务的外部事件订阅");
    }
    if (existing.status !== "active") {
      return rowToWatchSummary(existing);
    }
    const ts = this.now();
    this.workflow.batch([
      {
        sql: `UPDATE url_watches
              SET status = 'cancelled', next_check_at = NULL, last_check_outcome = 'cancelled', updated_at = ?
              WHERE id = ? AND status = 'active'`,
        params: [ts, id],
      },
      {
        sql: `UPDATE tasks
              SET wait_reason = NULL, wait_summary = NULL, updated_at = ?
              WHERE id = ? AND wait_reason = 'watch_url'
                AND NOT EXISTS (SELECT 1 FROM url_watches WHERE task_id = ? AND status = 'active')`,
        params: [ts, existing.task_id, existing.task_id],
      },
    ]);
    const updated = (await this.db.first<UrlWatchRow>(`SELECT * FROM url_watches WHERE id = ?`, [id]))!;
    return rowToWatchSummary(updated);
  }

  async list(filter?: { taskId?: string; status?: UrlWatchStatus; limit?: number }): Promise<UrlWatchSummary[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.taskId) {
      clauses.push("task_id = ?");
      params.push(filter.taskId);
    }
    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(200, Math.max(1, Math.trunc(filter?.limit ?? 100)));
    const rows = await this.db.query<UrlWatchRow>(
      `SELECT * FROM url_watches ${where} ORDER BY created_at DESC LIMIT ?`,
      [...params, limit],
    );
    return rows.map(rowToWatchSummary);
  }

  /** TaskDetail 展示用：全部活跃订阅 + 最近 1 条终态订阅 */
  async listForTaskDetail(taskId: string): Promise<UrlWatchSummary[]> {
    const [active, latestTerminal] = await Promise.all([
      this.db.query<UrlWatchRow>(
        `SELECT * FROM url_watches WHERE task_id = ? AND status = 'active' ORDER BY next_check_at ASC`,
        [taskId],
      ),
      this.db.first<UrlWatchRow>(
        `SELECT * FROM url_watches WHERE task_id = ? AND status != 'active' ORDER BY updated_at DESC LIMIT 1`,
        [taskId],
      ),
    ]);
    const rows = latestTerminal ? [...active, latestTerminal] : active;
    return rows.map(rowToWatchSummary);
  }

  /** 由 tickAlarms 驱动：按并发上限 5 执行所有到期订阅的 0-Token 确定性探针 */
  async tickDue(nowMs = this.now()): Promise<Array<{ id: string; outcome: string; status: UrlWatchStatus }>> {
    const dueRows = await this.db.query<UrlWatchRow>(
      `SELECT * FROM url_watches
       WHERE status = 'active' AND (next_check_at <= ? OR expires_at <= ?)
       ORDER BY COALESCE(next_check_at, expires_at) ASC
       LIMIT ?`,
      [nowMs, nowMs, WATCH_TICK_CONCURRENCY * 4],
    );
    const results: Array<{ id: string; outcome: string; status: UrlWatchStatus }> = [];
    for (let i = 0; i < dueRows.length; i += WATCH_TICK_CONCURRENCY) {
      const slice = dueRows.slice(i, i + WATCH_TICK_CONCURRENCY);
      const batchRes = await Promise.all(slice.map((row) => this.checkOne(row, nowMs)));
      results.push(...batchRes);
    }
    return results;
  }

  private async markExpired(row: UrlWatchRow, nowMs: number, outcome = "expired") {
    this.workflow.batch([
      {
        sql: `UPDATE url_watches
              SET status = 'expired', next_check_at = NULL, last_checked_at = ?,
                  last_check_outcome = ?, updated_at = ?
              WHERE id = ? AND status = 'active'`,
        params: [nowMs, outcome, nowMs, row.id],
      },
      {
        sql: `UPDATE tasks
              SET status = 'waiting', wait_reason = 'needs_human',
                  wait_summary = '外部事件监听已超时，请人工核查', updated_at = ?
              WHERE id = ? AND status NOT IN ('done', 'cancelled')
                AND NOT EXISTS (SELECT 1 FROM url_watches WHERE task_id = ? AND status = 'active')`,
        params: [nowMs, row.task_id, row.task_id],
      },
    ]);
    return { id: row.id, outcome, status: "expired" as const };
  }

  private async markPermanentFailure(row: UrlWatchRow, nowMs: number, outcome: string, summary: string) {
    this.workflow.batch([
      {
        sql: `UPDATE url_watches
              SET status = 'failed', next_check_at = NULL, last_checked_at = ?,
                  last_check_outcome = ?, consecutive_failures = consecutive_failures + 1, updated_at = ?
              WHERE id = ? AND status = 'active'`,
        params: [nowMs, outcome, nowMs, row.id],
      },
      {
        sql: `UPDATE tasks
              SET status = 'waiting', wait_reason = 'failed',
                  wait_summary = ?, last_failure_summary = ?, updated_at = ?
              WHERE id = ? AND status NOT IN ('done', 'cancelled')
                AND NOT EXISTS (SELECT 1 FROM url_watches WHERE task_id = ? AND status = 'active')`,
        params: [summary.slice(0, 300), summary.slice(0, 500), nowMs, row.task_id, row.task_id],
      },
    ]);
    return { id: row.id, outcome, status: "failed" as const };
  }

  private async checkOne(
    row: UrlWatchRow,
    nowMs: number,
  ): Promise<{ id: string; outcome: string; status: UrlWatchStatus }> {
    if (nowMs >= row.expires_at || row.checks_count >= row.max_checks) {
      return this.markExpired(row, nowMs);
    }

    // 每次请求前重新执行 DNS 解析与 SSRF 校验（防 DNS Rebinding）
    let checked: { url: URL; displayTarget: string };
    try {
      checked = await validateWatchUrl(row.url, {
        allowedHosts: this.opts.allowedHosts,
        dnsLookup: this.opts.dnsLookup,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "SSRF_BLOCKED";
      return this.markPermanentFailure(row, nowMs, "ssrf_blocked", `外部监听已熔断：${msg}`);
    }

    const headers: Record<string, string> = {};
    if (row.headers_enc) {
      if (!this.opts.encryptionSecret) {
        return this.markPermanentFailure(row, nowMs, "decrypt_failed", "缺少主密钥，无法解密监听请求头");
      }
      try {
        const parsed = JSON.parse(await decryptSecret(row.headers_enc, this.opts.encryptionSecret));
        if (parsed && typeof parsed === "object") {
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof v === "string" && !FORBIDDEN_PLAIN_HEADERS.has(k.toLowerCase())) {
              headers[k] = v;
            }
          }
        }
      } catch {
        return this.markPermanentFailure(row, nowMs, "decrypt_failed", "监听请求头解密失败");
      }
    }

    if (row.secret_alias) {
      if (!this.opts.secrets) {
        return this.markPermanentFailure(row, nowMs, "secret_proxy_missing", "未配置凭证代理");
      }
      try {
        const injected = await this.opts.secrets.resolveHeaders(checked.url.hostname, row.secret_alias);
        if (!injected) {
          return this.markPermanentFailure(row, nowMs, "secret_alias_missing", `未找到凭证别名 "${row.secret_alias}"`);
        }
        Object.assign(headers, injected);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "凭证注入被拒绝";
        return this.markPermanentFailure(row, nowMs, "secret_domain_denied", msg);
      }
    }

    const doFetch = this.opts.fetchImpl ?? fetch;
    const timeoutMs = this.opts.timeoutMs ?? WATCH_FETCH_TIMEOUT_MS;
    const maxBodyBytes = this.opts.maxBodyBytes ?? WATCH_MAX_BODY_BYTES;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort("WATCH_TIMEOUT"), timeoutMs);
    timer.unref?.();

    let statusCode = 0;
    let body = "";
    let bodyHash = "";
    let failureOutcome: string | null = null;
    try {
      const resp = await doFetch(checked.url.toString(), {
        method: row.method,
        headers,
        redirect: "error",
        signal: controller.signal,
      });
      statusCode = resp.status;
      if (row.method !== "HEAD") {
        body = await readBodyWithLimit(resp, maxBodyBytes);
      }
      bodyHash = await sha256Hex(body);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (controller.signal.aborted || msg.includes("WATCH_TIMEOUT")) {
        failureOutcome = "timeout";
      } else if (msg.includes("WATCH_BODY_TOO_LARGE")) {
        failureOutcome = "body_too_large";
      } else if (/redirect/i.test(msg)) {
        failureOutcome = "redirect_blocked";
      } else {
        failureOutcome = "network_error";
      }
    } finally {
      clearTimeout(timer);
    }

    const cond = JSON.parse(row.condition_json) as WatchCondition;

    if (!failureOutcome) {
      const matched = evaluateWatchCondition(
        cond,
        { status: statusCode, body, bodyHash },
        row.last_body_hash,
      );
      if (matched) {
        this.workflow.batch([
          {
            sql: `UPDATE url_watches
                  SET status = 'triggered', next_check_at = NULL, checks_count = checks_count + 1,
                      consecutive_failures = 0, last_checked_at = ?, last_check_outcome = 'matched',
                      last_body_hash = ?, updated_at = ?
                  WHERE id = ? AND status = 'active'`,
            params: [nowMs, bodyHash, nowMs, row.id],
          },
          buildOutboxInsertStatement({
            idempotencyKey: `watch:${row.id}:triggered`,
            eventType: "url_watch.triggered",
            target: `project:${row.project_id}`,
            payload: {
              watchId: row.id,
              taskId: row.task_id,
              projectId: row.project_id,
              roleId: row.role_id,
              threadId: row.thread_id,
              displayTarget: row.display_target,
              conditionSummary: row.condition_summary,
              statusCode,
              bodyHash,
              triggeredAt: nowMs,
            },
            createdAt: nowMs,
            whereClause: `changes() = 1`,
          }),
          {
            sql: `UPDATE tasks
                  SET wait_reason = NULL, wait_summary = NULL, updated_at = ?
                  WHERE id = ? AND wait_reason = 'watch_url'`,
            params: [nowMs, row.task_id],
          },
        ]);
        return { id: row.id, outcome: "matched", status: "triggered" };
      }

      // 302/重定向禁止在 fetch redirect:error 中捕获；429/5xx 视作临时故障进入指数退避
      if (statusCode >= 300 && statusCode < 400) {
        failureOutcome = `redirect_blocked_${statusCode}`;
      } else if (statusCode === 429 || statusCode >= 500) {
        failureOutcome = `http_${statusCode}`;
      } else {
        const nextChecks = row.checks_count + 1;
        if (nextChecks >= row.max_checks) {
          await this.db.run(
            `UPDATE url_watches SET checks_count = ?, last_body_hash = ? WHERE id = ?`,
            [nextChecks, bodyHash, row.id],
          );
          return this.markExpired(row, nowMs);
        }
        const nextCheckAt = nowMs + row.interval_sec * 1000;
        await this.db.run(
          `UPDATE url_watches
           SET checks_count = ?, consecutive_failures = 0, backoff_sec = ?,
               last_body_hash = ?, last_checked_at = ?, last_check_outcome = 'unchanged',
               next_check_at = ?, updated_at = ?
           WHERE id = ? AND status = 'active'`,
          [nextChecks, row.interval_sec, bodyHash, nowMs, nextCheckAt, nowMs, row.id],
        );
        return { id: row.id, outcome: "unchanged", status: "active" };
      }
    }

    // 重定向与超限响应体视为安全策略拦截或失败，累计失败次数达到阈值立即熔断
    const nextFails = row.consecutive_failures + 1;
    const nextChecks = row.checks_count + 1;
    if (nextFails >= WATCH_MAX_CONSECUTIVE_FAILURES) {
      return this.markPermanentFailure(
        row,
        nowMs,
        failureOutcome,
        `外部监听连续失败 ${nextFails} 次（${failureOutcome}）：${row.display_target}`,
      );
    }
    if (nextChecks >= row.max_checks) {
      return this.markExpired(row, nowMs);
    }

    const rawBackoff = Math.min(
      WATCH_MAX_BACKOFF_SEC,
      row.interval_sec * 2 ** Math.min(nextFails, 6),
    );
    const jitterFactor = this.opts.jitter ? Math.max(-1, Math.min(1, this.opts.jitter())) : 0;
    const backoffSec = Math.max(
      WATCH_MIN_INTERVAL_SEC,
      Math.min(WATCH_MAX_BACKOFF_SEC, Math.round(rawBackoff * (1 + jitterFactor * 0.1))),
    );
    const nextCheckAt = nowMs + backoffSec * 1000;
    await this.db.run(
      `UPDATE url_watches
       SET checks_count = ?, consecutive_failures = ?, backoff_sec = ?,
           last_checked_at = ?, last_check_outcome = ?, next_check_at = ?, updated_at = ?
       WHERE id = ? AND status = 'active'`,
      [nextChecks, nextFails, backoffSec, nowMs, failureOutcome, nextCheckAt, nowMs, row.id],
    );
    return { id: row.id, outcome: failureOutcome, status: "active" };
  }
}
