// 不可绕过的安全门控引擎（L2 外部变更审批 / L3 实时接管），带 payload_hash 防篡改校验
import type {
  ActionGate,
  ActionGateKind,
  ActionGateStatus,
  DomainEvent,
  PushNotification,
} from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import { ulid } from "ulid";
import { canonicalJson, hashPayload } from "./crypto.ts";

interface GateRow {
  id: string;
  project_id: string;
  focus_id: string;
  task_id: string | null;
  kind: ActionGateKind;
  title: string;
  preview: string;
  payload_json: string;
  payload_hash: string;
  status: ActionGateStatus;
  resolution: string | null;
  created_at: number;
  resolved_at: number | null;
}

function rowToGate(r: GateRow): ActionGate {
  return {
    id: r.id,
    projectId: r.project_id,
    focusId: r.focus_id,
    taskId: r.task_id ?? undefined,
    kind: r.kind,
    title: r.title,
    preview: r.preview,
    payloadJson: r.payload_json,
    payloadHash: r.payload_hash,
    status: r.status,
    resolution: r.resolution,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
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

  constructor(db: UnifiedDB, opts: ActionGateServiceOptions = {}) {
    this.db = db;
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
  }

  async create(input: {
    id?: string;
    projectId: string;
    focusId: string;
    taskId?: string;
    kind: ActionGateKind;
    title: string;
    preview: string;
    payload: unknown;
  }): Promise<ActionGate> {
    const id = input.id ?? ulid();
    const ts = this.now();
    const payloadJson = canonicalJson(input.payload);
    const payloadHash = await hashPayload(input.payload);
    const eventId = ulid();

    await this.db.batch([
      {
        sql: `INSERT INTO action_gates (
          id, project_id, focus_id, task_id, kind, title, preview,
          payload_json, payload_hash, status, resolution, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
        params: [
          id,
          input.projectId,
          input.focusId,
          input.taskId ?? null,
          input.kind,
          input.title,
          input.preview,
          payloadJson,
          payloadHash,
          ts,
        ],
      },
      {
        sql: `INSERT INTO events (id, type, target, payload, created_at)
              VALUES (?, 'gate.created', ?, ?, ?)`,
        params: [
          eventId,
          `project:${input.projectId}`,
          JSON.stringify({ gateId: id, title: input.title, kind: input.kind, payloadHash }),
          ts,
        ],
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

  async listPending(): Promise<ActionGate[]> {
    const rows = await this.db.query<GateRow>(
      `SELECT * FROM action_gates WHERE status = 'pending' ORDER BY created_at DESC`,
    );
    return rows.map(rowToGate);
  }

  /**
   * 强校验 payloadHash 防篡改（TOCTOU 防护）：
   * 批准后返回的 verifiedPayload 即为数据库锁定的原始参数，工具层直接执行、不再经 LLM 二次转述。
   */
  async resolve(input: {
    gateId: string;
    payloadHash: string;
    decision: "approved" | "rejected";
    resolution?: string;
  }): Promise<{ gate: ActionGate; verifiedPayload: unknown }> {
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

    const ts = this.now();
    const eventId = ulid();
    const res = await this.db.batch([
      {
        sql: `UPDATE action_gates
              SET status = ?, resolution = ?, resolved_at = ?
              WHERE id = ? AND status = 'pending' AND payload_hash = ?`,
        params: [input.decision, input.resolution ?? null, ts, input.gateId, input.payloadHash],
      },
      {
        sql: `INSERT INTO events (id, type, target, payload, created_at)
              VALUES (?, 'gate.resolved', ?, ?, ?)`,
        params: [
          eventId,
          `project:${existing.projectId}`,
          JSON.stringify({
            gateId: existing.id,
            focusId: existing.focusId,
            taskId: existing.taskId,
            decision: input.decision,
            resolution: input.resolution ?? null,
          }),
          ts,
        ],
      },
    ]);

    if ((res[0]?.changes ?? 0) === 0) {
      throw new Error(`审批项已被并发处理：${input.gateId}`);
    }

    const gate = (await this.get(input.gateId))!;
    const verifiedPayload = JSON.parse(gate.payloadJson);
    const event: DomainEvent = {
      id: eventId,
      type: "gate.resolved",
      target: `project:${gate.projectId}`,
      payload: {
        gateId: gate.id,
        focusId: gate.focusId,
        taskId: gate.taskId,
        decision: input.decision,
        resolution: input.resolution ?? null,
      },
      createdAt: ts,
    };
    await this.opts.onResolved?.(gate, verifiedPayload, event);
    return { gate, verifiedPayload };
  }
}
