import { WorkflowStore } from "./workflow-store.ts";
import type { BunSqliteDB } from "@pipa/platform/bun";
// 不可绕过的安全门控引擎（PiPa v3）：
// - 锁定 goal_revision + payload_hash + snapshot_hash
// - 并发审批使用单事务条件写事件（INSERT ... SELECT ... WHERE EXISTS + UPDATE），确保仅产生 1 条 gate.resolved 且仅执行 1 次
// - 支持可选任务内同类操作范围授权（task_similar），严格绑定 taskId + toolName + 确定性范围指纹，任务终态自动失效且绝不跨任务复用
import type {
  ActionGate,
  ActionGateGrantScope,
  ActionGateKind,
  ActionGateStatus,
  DomainEvent,
  PushNotification,
  TaskGateGrant,
} from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import { ulid } from "ulid";
import { canonicalJson, hashPayload } from "./crypto.ts";
import { deriveSandboxCommandScope } from "./security.ts";

interface GateRow {
  id: string;
  project_id: string;
  focus_id: string;
  task_id: string | null;
  business_task_id: string | null;
  tool_name: string | null;
  scope_fingerprint: string | null;
  scope_summary: string | null;
  grant_scope: ActionGateGrantScope | null;
  kind: ActionGateKind;
  title: string;
  preview: string;
  payload_json: string;
  payload_hash: string;
  goal_revision: number;
  snapshot_hash: string | null;
  status: ActionGateStatus;
  resolution: string | null;
  created_at: number;
  resolved_at: number | null;
}

interface GateGrantRow {
  id: string;
  task_id: string;
  project_id: string;
  tool_name: string;
  scope_fingerprint: string;
  scope_summary: string;
  source_gate_id: string;
  goal_revision: number;
  status: TaskGateGrant["status"];
  granted_by: string;
  created_at: number;
  revoked_at: number | null;
}

export interface GateScopeDescriptor {
  toolName: string;
  fingerprint: string;
  summary: string;
}

/**
 * 为受控门控载荷派生确定性安全范围指纹与面向人类的明文摘要。
 * 无法安全归类的载荷（如触发命令安全基线拦截、子 Shell/命令替换或非法 URL）返回 null，强制仅支持「本次允许」。
 */
export function deriveGateScope(input: {
  toolName?: string | null;
  title?: string;
  payload: unknown;
}): GateScopeDescriptor | null {
  const payload =
    input.payload && typeof input.payload === "object" && !Array.isArray(input.payload)
      ? (input.payload as Record<string, unknown>)
      : null;
  if (!payload) return null;

  let tool = input.toolName?.trim() || "";
  if (!tool) {
    if (typeof payload.url === "string" && typeof payload.method === "string") {
      tool = "http_request";
    } else if (typeof payload.cmd === "string") {
      tool = "sandbox_exec";
    } else if (typeof payload.serverId === "string" && typeof payload.tool === "string") {
      tool = "mcp";
    } else if (typeof payload.action === "string") {
      tool = "external_action";
    } else if (input.title === "sandbox_exec") {
      tool = "sandbox_exec";
    } else if (input.title?.startsWith("HTTP ")) {
      tool = "http_request";
    } else if (input.title?.startsWith("mcp__")) {
      tool = "mcp";
    }
  }

  if (tool === "http_request") {
    if (typeof payload.url !== "string" || typeof payload.method !== "string") return null;
    const parsed = URL.parse(payload.url);
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return null;
    const method = payload.method.trim().toUpperCase();
    if (!method) return null;
    const origin = parsed.origin.toLowerCase();
    const secretAlias =
      typeof payload.secret_alias === "string" && payload.secret_alias.trim()
        ? payload.secret_alias.trim()
        : "";
    return {
      toolName: "http_request",
      fingerprint: `http:${method}:${origin}${secretAlias ? `:secret=${secretAlias}` : ""}`,
      summary: `HTTP ${method} ${origin}${secretAlias ? `（凭据 ${secretAlias}）` : ""}`,
    };
  }

  if (tool === "sandbox_exec") {
    if (typeof payload.cmd !== "string") return null;
    const cwd = typeof payload.cwd === "string" ? payload.cwd : undefined;
    const scoped = deriveSandboxCommandScope(payload.cmd, cwd);
    if (!scoped) return null;
    return {
      toolName: "sandbox_exec",
      fingerprint: scoped.fingerprint,
      summary: scoped.summary,
    };
  }

  if (tool === "mcp") {
    if (typeof payload.serverId !== "string" || typeof payload.tool !== "string") return null;
    const serverId = payload.serverId.trim();
    const mcpTool = payload.tool.trim();
    if (!serverId || !mcpTool) return null;
    const displayName = input.title?.startsWith("mcp__") ? input.title : `${serverId}/${mcpTool}`;
    return {
      toolName: "mcp",
      fingerprint: `mcp:${serverId}:${mcpTool}`,
      summary: `MCP 工具 ${displayName}`,
    };
  }

  if (tool === "external_action") {
    if (typeof payload.action !== "string" || !payload.action.trim()) return null;
    const action = payload.action.trim();
    return {
      toolName: "external_action",
      fingerprint: `external:${action}`,
      summary: `外部动作：${action}`,
    };
  }

  return null;
}

function rowToGate(r: GateRow): ActionGate {
  return {
    id: r.id,
    projectId: r.project_id,
    focusId: r.focus_id,
    taskId: r.task_id ?? undefined,
    businessTaskId: r.business_task_id ?? null,
    toolName: r.tool_name ?? null,
    scopeFingerprint: r.scope_fingerprint ?? null,
    scopeSummary: r.scope_summary ?? null,
    grantScope: r.grant_scope ?? null,
    kind: r.kind,
    title: r.title,
    preview: r.preview,
    payloadJson: r.payload_json,
    payloadHash: r.payload_hash,
    goalRevision: r.goal_revision ?? 1,
    snapshotHash: r.snapshot_hash ?? null,
    status: r.status,
    resolution: r.resolution,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
  };
}

function rowToGrant(r: GateGrantRow): TaskGateGrant {
  return {
    id: r.id,
    taskId: r.task_id,
    projectId: r.project_id,
    toolName: r.tool_name,
    scopeFingerprint: r.scope_fingerprint,
    scopeSummary: r.scope_summary,
    sourceGateId: r.source_gate_id,
    goalRevision: r.goal_revision ?? 1,
    status: r.status,
    grantedBy: r.granted_by,
    createdAt: r.created_at,
    revokedAt: r.revoked_at,
  };
}

export interface ActionGateServiceOptions {
  now?: () => number;
  onPush?: (msg: PushNotification) => Promise<void> | void;
  onCreated?: (gate: ActionGate) => Promise<void> | void;
  onResolved?: (gate: ActionGate, payload: unknown, event: DomainEvent) => Promise<void> | void;
}

export class ActionGateService {
  private readonly db: UnifiedDB;
  private readonly opts: ActionGateServiceOptions;
  private readonly now: () => number;

  private readonly workflow: WorkflowStore;
  constructor(db: BunSqliteDB, opts: ActionGateServiceOptions = {}, workflow?: WorkflowStore) {
    this.db = db;
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
    this.workflow = workflow ?? new WorkflowStore(db, this.now);
  }

  private async resolveBusinessTaskId(
    explicit: string | null | undefined,
    focusId: string,
  ): Promise<string | null> {
    const trimmed = explicit?.trim();
    if (trimmed) return trimmed;
    if (focusId.startsWith("run:")) {
      const runId = focusId.slice(4);
      const row = await this.db.first<{ task_id: string }>(
        `SELECT task_id FROM task_runs WHERE id = ?`,
        [runId],
      );
      if (row?.task_id) return row.task_id;
    }
    return null;
  }

  async create(input: {
    id?: string;
    projectId: string;
    focusId: string;
    taskId?: string;
    businessTaskId?: string | null;
    toolName?: string | null;
    scopeFingerprint?: string | null;
    scopeSummary?: string | null;
    kind: ActionGateKind;
    title: string;
    preview: string;
    payload: unknown;
    goalRevision?: number;
    snapshotHash?: string | null;
  }): Promise<ActionGate> {
    const id = input.id ?? ulid();
    const ts = this.now();
    const payloadJson = canonicalJson(input.payload);
    const payloadHash = await hashPayload(input.payload);
    const eventId = ulid();

    let goalRevision = input.goalRevision;
    if (goalRevision === undefined) {
      const proj = await this.db.first<{ goal_revision: number }>(
        `SELECT goal_revision FROM projects WHERE id = ?`,
        [input.projectId],
      );
      goalRevision = proj?.goal_revision ?? 1;
    }

    const businessTaskId = await this.resolveBusinessTaskId(input.businessTaskId, input.focusId);
    const derivedScope =
      input.scopeFingerprint && input.scopeSummary && input.toolName
        ? {
            toolName: input.toolName,
            fingerprint: input.scopeFingerprint,
            summary: input.scopeSummary,
          }
        : deriveGateScope({
            toolName: input.toolName,
            title: input.title,
            payload: input.payload,
          });
    const toolName = input.toolName ?? derivedScope?.toolName ?? null;
    const scopeFingerprint = input.scopeFingerprint ?? derivedScope?.fingerprint ?? null;
    const scopeSummary = input.scopeSummary ?? derivedScope?.summary ?? null;

    this.workflow.batch([
      {
        sql: `INSERT INTO action_gates (
          id, project_id, focus_id, task_id, business_task_id,
          tool_name, scope_fingerprint, scope_summary, grant_scope,
          kind, title, preview, payload_json, payload_hash, goal_revision, snapshot_hash,
          status, resolution, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
        params: [
          id,
          input.projectId,
          input.focusId,
          input.taskId ?? null,
          businessTaskId,
          toolName,
          scopeFingerprint,
          scopeSummary,
          input.kind,
          input.title,
          input.preview,
          payloadJson,
          payloadHash,
          goalRevision,
          input.snapshotHash ?? null,
          ts,
        ],
      },
      {
        sql: `INSERT INTO events (id, type, target, payload, created_at)
              VALUES (?, 'gate.created', ?, ?, ?)`,
        params: [
          eventId,
          `project:${input.projectId}`,
          JSON.stringify({
            gateId: id,
            title: input.title,
            kind: input.kind,
            payloadHash,
            goalRevision,
            snapshotHash: input.snapshotHash ?? null,
            businessTaskId,
            toolName,
            scopeSummary,
          }),
          ts,
        ],
      },
      {
        sql: `UPDATE tasks SET status='waiting', updated_at=?
              WHERE status='doing' AND id IN
              (SELECT task_id FROM task_runs WHERE id=? AND status='running')`,
        params: [ts, input.focusId.startsWith("run:") ? input.focusId.slice(4) : null],
      },
    ]);

    const gate = (await this.get(id))!;
    await this.opts.onCreated?.(gate);
    await this.opts.onPush?.({
      title: `需要确认：${gate.title}`,
      body: gate.preview.slice(0, 140),
      urgency: "normal",
      projectId: gate.projectId,
      gateId: gate.id,
      payloadHash: gate.payloadHash,
    });
    return gate;
  }

  async get(id: string): Promise<ActionGate | null> {
    const row = await this.db.first<GateRow>(`SELECT * FROM action_gates WHERE id = ?`, [id]);
    return row ? rowToGate(row) : null;
  }

  async resolvedForRun(runId: string): Promise<ActionGate[]> {
    const rows = await this.db.query<GateRow>(
      "SELECT * FROM action_gates WHERE focus_id=? AND status IN ('approved','rejected')",
      [`run:${runId}`],
    );
    return rows.map(rowToGate);
  }

  async listPending(): Promise<ActionGate[]> {
    const rows = await this.db.query<GateRow>(
      `SELECT * FROM action_gates WHERE status = 'pending' ORDER BY created_at DESC`,
    );
    return rows.map(rowToGate);
  }

  async listGrantsForTask(taskId: string, includeInactive = false): Promise<TaskGateGrant[]> {
    const rows = includeInactive
      ? await this.db.query<GateGrantRow>(
          `SELECT * FROM task_gate_grants WHERE task_id = ? ORDER BY created_at DESC`,
          [taskId],
        )
      : await this.db.query<GateGrantRow>(
          `SELECT * FROM task_gate_grants WHERE task_id = ? AND status = 'active' ORDER BY created_at DESC`,
          [taskId],
        );
    return rows.map(rowToGrant);
  }

  async revokeTaskGrants(taskId: string, status: "revoked" | "expired" = "revoked"): Promise<number> {
    const ts = this.now();
    const res = await this.db.run(
      `UPDATE task_gate_grants SET status = ?, revoked_at = ? WHERE task_id = ? AND status = 'active'`,
      [status, ts, taskId],
    );
    return res.changes;
  }

  /**
   * 仅在同一未关闭业务任务、同一工具、同一确定性安全范围指纹且项目 goal_revision 未漂移时命中。
   * 严格禁止跨任务复用；若任务已进入 done/cancelled 或目标漂移则立即将授权标为 expired。
   */
  async findActiveGrant(input: {
    businessTaskId?: string | null;
    projectId: string;
    toolName: string;
    scopeFingerprint: string;
  }): Promise<TaskGateGrant | null> {
    const taskId = input.businessTaskId?.trim();
    if (!taskId || !input.toolName || !input.scopeFingerprint) return null;

    const row = await this.db.first<
      GateGrantRow & { task_status: string | null; project_goal_revision: number | null }
    >(
      `SELECT g.*, t.status AS task_status, p.goal_revision AS project_goal_revision
       FROM task_gate_grants g
       LEFT JOIN tasks t ON t.id = g.task_id
       LEFT JOIN projects p ON p.id = g.project_id
       WHERE g.task_id = ? AND g.project_id = ? AND g.tool_name = ? AND g.scope_fingerprint = ? AND g.status = 'active'
       LIMIT 1`,
      [taskId, input.projectId, input.toolName, input.scopeFingerprint],
    );
    if (!row) return null;

    const taskClosed = !row.task_status || row.task_status === "done" || row.task_status === "cancelled";
    const goalDrifted =
      row.project_goal_revision !== null && row.project_goal_revision !== row.goal_revision;
    if (taskClosed || goalDrifted) {
      await this.db.run(
        `UPDATE task_gate_grants SET status = 'expired', revoked_at = ? WHERE id = ? AND status = 'active'`,
        [this.now(), row.id],
      );
      return null;
    }

    return rowToGrant(row);
  }

  /**
   * 若本任务存在匹配的活跃同类范围授权，则直接写入一条已批准的审计门控记录并放行（不挂起、不推弹窗），
   * 保持 ActionGate 审计链与 ExecutionReceipt 三段式回执完全一致。
   */
  async tryAutoApproveWithGrant(input: {
    projectId: string;
    focusId: string;
    taskId?: string;
    businessTaskId?: string | null;
    toolName: string;
    title: string;
    preview: string;
    payload: unknown;
    scopeFingerprint?: string | null;
    scopeSummary?: string | null;
    snapshotHash?: string | null;
  }): Promise<{ gate: ActionGate; grant: TaskGateGrant } | null> {
    const businessTaskId = await this.resolveBusinessTaskId(input.businessTaskId, input.focusId);
    if (!businessTaskId) return null;

    const derived =
      input.scopeFingerprint && input.scopeSummary
        ? {
            toolName: input.toolName,
            fingerprint: input.scopeFingerprint,
            summary: input.scopeSummary,
          }
        : deriveGateScope({
            toolName: input.toolName,
            title: input.title,
            payload: input.payload,
          });
    if (!derived) return null;

    const grant = await this.findActiveGrant({
      businessTaskId,
      projectId: input.projectId,
      toolName: derived.toolName,
      scopeFingerprint: derived.fingerprint,
    });
    if (!grant) return null;

    const gateId = ulid();
    const ts = this.now();
    const payloadJson = canonicalJson(input.payload);
    const payloadHash = await hashPayload(input.payload);
    const resolution = `任务内同类授权自动放行（grant:${grant.id} · ${grant.scopeSummary}）`;
    const eventId = ulid();

    this.workflow.batch([
      {
        sql: `INSERT INTO action_gates (
          id, project_id, focus_id, task_id, business_task_id,
          tool_name, scope_fingerprint, scope_summary, grant_scope,
          kind, title, preview, payload_json, payload_hash, goal_revision, snapshot_hash,
          status, resolution, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'task_similar', 'approve', ?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?)`,
        params: [
          gateId,
          input.projectId,
          input.focusId,
          input.taskId ?? null,
          businessTaskId,
          derived.toolName,
          derived.fingerprint,
          derived.summary,
          input.title,
          input.preview,
          payloadJson,
          payloadHash,
          grant.goalRevision,
          input.snapshotHash ?? null,
          resolution,
          ts,
          ts,
        ],
      },
      {
        sql: `INSERT INTO events (id, type, target, idempotency_key, payload, created_at)
              VALUES (?, 'gate.resolved', ?, ?, ?, ?)`,
        params: [
          eventId,
          `project:${input.projectId}`,
          `gate.resolved:${gateId}`,
          JSON.stringify({
            gateId,
            focusId: input.focusId,
            taskId: input.taskId,
            businessTaskId,
            decision: "approved",
            grantScope: "task_similar",
            autoApprovedByGrantId: grant.id,
            scopeSummary: derived.summary,
            resolution,
            goalRevision: grant.goalRevision,
            snapshotHash: input.snapshotHash ?? null,
          }),
          ts,
        ],
      },
    ]);

    const gate = (await this.get(gateId))!;
    return { gate, grant };
  }

  /**
   * 强校验 payloadHash + goal_revision 防篡改（TOCTOU 防护）与并发单胜者互斥：
   * 在同一 IMMEDIATE 事务内，先以 WHERE EXISTS(id, status='pending', payload_hash) 条件写 gate.resolved 事件，
   * 再执行条件 UPDATE action_gates（并在 grantScope='task_similar' 时同事务写入 task_gate_grants）；
   * 所有并发败者写 0 条事件且抛出并发冲突，绝不产生重复事件或重复执行。
   */
  async resolve(input: {
    gateId: string;
    payloadHash: string;
    decision: "approved" | "rejected";
    grantScope?: ActionGateGrantScope;
    resolution?: string;
    expectedGoalRevision?: number;
  }): Promise<{ gate: ActionGate; verifiedPayload: unknown; grant?: TaskGateGrant | null }> {
    const existing = await this.get(input.gateId);
    if (!existing) {
      throw new Error(`未找到审批项：${input.gateId}`);
    }
    if (existing.status !== "pending") {
      throw new Error(`审批项已处理（当前状态：${existing.status}）`);
    }
    if (existing.payloadHash !== input.payloadHash) {
      throw new Error("GATE_HASH_MISMATCH：审批参数哈希不匹配，拒绝执行以防参数被篡改");
    }

    const grantScope: ActionGateGrantScope =
      input.grantScope === "task_similar" ? "task_similar" : "once";

    // 批准前校验项目目标版本是否已漂移（拒绝执行过期目标下的动作）
    let pendingGrant: {
      id: string;
      businessTaskId: string;
      toolName: string;
      scopeFingerprint: string;
      scopeSummary: string;
    } | null = null;

    if (input.decision === "approved") {
      const proj = await this.db.first<{ goal_revision: number }>(
        `SELECT goal_revision FROM projects WHERE id = ?`,
        [existing.projectId],
      );
      if (proj && proj.goal_revision !== existing.goalRevision) {
        await this.db.run(
          `UPDATE action_gates SET status = 'expired', resolution = ?, resolved_at = ?
           WHERE id = ? AND status = 'pending'`,
          [
            `项目目标已更新（v${existing.goalRevision} -> v${proj.goal_revision}），原审批自动失效`,
            this.now(),
            existing.id,
          ],
        );
        throw new Error(
          `GATE_GOAL_REVISION_STALE：项目目标已变更（门控锁定 v${existing.goalRevision}，当前 v${proj.goal_revision}），拒绝执行`,
        );
      }
      if (
        input.expectedGoalRevision !== undefined &&
        input.expectedGoalRevision !== existing.goalRevision
      ) {
        throw new Error(
          `GATE_GOAL_REVISION_MISMATCH：期望 goal_revision=${input.expectedGoalRevision}，门控锁定为 ${existing.goalRevision}`,
        );
      }

      if (grantScope === "task_similar") {
        const businessTaskId = await this.resolveBusinessTaskId(
          existing.businessTaskId,
          existing.focusId,
        );
        if (!businessTaskId) {
          throw new Error(
            "GATE_SCOPE_UNAVAILABLE：该审批项未绑定具体任务，仅支持「仅本次批准」",
          );
        }
        const taskRow = await this.db.first<{ status: string }>(
          `SELECT status FROM tasks WHERE id = ?`,
          [businessTaskId],
        );
        if (!taskRow || taskRow.status === "done" || taskRow.status === "cancelled") {
          throw new Error(
            "GATE_SCOPE_UNAVAILABLE：关联任务不存在或已进入终态，无法创建任务内同类授权",
          );
        }
        const derived =
          existing.toolName && existing.scopeFingerprint && existing.scopeSummary
            ? {
                toolName: existing.toolName,
                fingerprint: existing.scopeFingerprint,
                summary: existing.scopeSummary,
              }
            : deriveGateScope({
                toolName: existing.toolName,
                title: existing.title,
                payload: JSON.parse(existing.payloadJson),
              });
        if (!derived) {
          throw new Error(
            "GATE_SCOPE_UNAVAILABLE：该操作无法派生确定性安全范围，仅支持「仅本次批准」",
          );
        }
        pendingGrant = {
          id: ulid(),
          businessTaskId,
          toolName: derived.toolName,
          scopeFingerprint: derived.fingerprint,
          scopeSummary: derived.summary,
        };
      }
    }

    const ts = this.now();
    const eventId = ulid();
    const effectiveGrantScope = input.decision === "approved" ? grantScope : null;
    const eventPayload = {
      gateId: existing.id,
      focusId: existing.focusId,
      taskId: existing.taskId,
      businessTaskId: pendingGrant?.businessTaskId ?? existing.businessTaskId ?? null,
      decision: input.decision,
      grantScope: effectiveGrantScope,
      ...(pendingGrant ? { grantId: pendingGrant.id, scopeSummary: pendingGrant.scopeSummary } : {}),
      resolution: input.resolution ?? null,
      goalRevision: existing.goalRevision,
      snapshotHash: existing.snapshotHash,
    };

    const statements: Array<{ sql: string; params: unknown[] }> = [
      {
        sql: `INSERT OR IGNORE INTO events (id, type, target, idempotency_key, payload, created_at)
              SELECT ?, 'gate.resolved', ?, ?, ?, ?
              WHERE EXISTS (
                SELECT 1 FROM action_gates
                WHERE id = ? AND status = 'pending' AND payload_hash = ?
              )`,
        params: [
          eventId,
          `project:${existing.projectId}`,
          `gate.resolved:${existing.id}`,
          JSON.stringify(eventPayload),
          ts,
          input.gateId,
          input.payloadHash,
        ],
      },
      {
        sql: `UPDATE action_gates
              SET status = ?, grant_scope = ?, resolution = ?, resolved_at = ?,
                  business_task_id = COALESCE(business_task_id, ?),
                  tool_name = COALESCE(tool_name, ?),
                  scope_fingerprint = COALESCE(scope_fingerprint, ?),
                  scope_summary = COALESCE(scope_summary, ?)
              WHERE id = ? AND status = 'pending' AND payload_hash = ?`,
        params: [
          input.decision,
          effectiveGrantScope,
          input.resolution ?? null,
          ts,
          pendingGrant?.businessTaskId ?? null,
          pendingGrant?.toolName ?? null,
          pendingGrant?.scopeFingerprint ?? null,
          pendingGrant?.scopeSummary ?? null,
          input.gateId,
          input.payloadHash,
        ],
      },
      {
        // 一轮可能并发请求多项审批，最后一项决议提交后才解除等待。
        sql: `UPDATE tasks SET status='doing', updated_at=?
              WHERE changes()=1 AND status='waiting' AND id IN
              (SELECT task_id FROM task_runs WHERE id=? AND status='running')
              AND NOT EXISTS (SELECT 1 FROM action_gates WHERE focus_id=? AND status='pending')`,
        params: [ts, existing.focusId.startsWith("run:") ? existing.focusId.slice(4) : null, existing.focusId],
      },
    ];

    if (pendingGrant) {
      statements.push({
        sql: `INSERT OR IGNORE INTO task_gate_grants (
                id, task_id, project_id, tool_name, scope_fingerprint, scope_summary,
                source_gate_id, goal_revision, status, granted_by, created_at, revoked_at
              )
              SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'human', ?, NULL
              WHERE EXISTS (
                SELECT 1 FROM action_gates WHERE id = ? AND status = 'approved'
              )`,
        params: [
          pendingGrant.id,
          pendingGrant.businessTaskId,
          existing.projectId,
          pendingGrant.toolName,
          pendingGrant.scopeFingerprint,
          pendingGrant.scopeSummary,
          existing.id,
          existing.goalRevision,
          ts,
          existing.id,
        ],
      });
    }

    const res = this.workflow.batch(statements);

    if ((res[1]?.changes ?? 0) === 0) {
      throw new Error(`审批项已被并发处理：${input.gateId}`);
    }

    const gate = (await this.get(input.gateId))!;
    const verifiedPayload = JSON.parse(gate.payloadJson);
    const grant = pendingGrant
      ? await this.findActiveGrant({
          businessTaskId: pendingGrant.businessTaskId,
          projectId: existing.projectId,
          toolName: pendingGrant.toolName,
          scopeFingerprint: pendingGrant.scopeFingerprint,
        })
      : null;
    const event: DomainEvent = {
      id: eventId,
      type: "gate.resolved",
      target: `project:${gate.projectId}`,
      idempotencyKey: `gate.resolved:${existing.id}`,
      payload: eventPayload,
      createdAt: ts,
    };
    await this.opts.onResolved?.(gate, verifiedPayload, event);
    return { gate, verifiedPayload, grant };
  }
}
