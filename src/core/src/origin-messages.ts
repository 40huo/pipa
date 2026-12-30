// 原始意图账本（append-only，防原意丢失 + human/external 信任边界隔离）
import type {
  ActorKind,
  OriginActorKind,
  OriginAttachmentRef,
  OriginChannel,
  OriginIntentRef,
} from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import { ulid } from "ulid";

const DEFAULT_EXCERPT_MAX_CHARS = 500;
const TRUSTED_IM_CHANNELS = new Set<string>(["feishu", "dingtalk", "telegram"]);

export interface OriginMessage {
  id: string;
  channel: OriginChannel;
  actorKind: OriginActorKind;
  senderRef: string;
  projectId: string | null;
  body: string;
  attachmentRefs: OriginAttachmentRef[];
  sourceEventId: string | null;
  idempotencyKey: string | null;
  createdAt: number;
}

export interface OriginMessageRecordInput {
  id?: string;
  channel: OriginChannel;
  actorKind: OriginActorKind;
  senderRef?: string;
  projectId?: string | null;
  body: string;
  attachmentRefs?: OriginAttachmentRef[];
  sourceEventId?: string | null;
  idempotencyKey?: string | null;
  createdAt?: number;
}

interface OriginMessageRow {
  id: string;
  channel: OriginChannel;
  actor_kind: OriginActorKind;
  sender_ref: string;
  project_id: string | null;
  body: string;
  attachment_refs_json: string;
  source_event_id: string | null;
  idempotency_key: string | null;
  created_at: number;
}

function safeParseAttachments(raw: string): OriginAttachmentRef[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: OriginAttachmentRef[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      if ((obj.kind !== "bb" && obj.kind !== "blob") || typeof obj.ref !== "string" || !obj.ref) {
        continue;
      }
      out.push({
        kind: obj.kind,
        ref: obj.ref,
        ...(typeof obj.name === "string" ? { name: obj.name } : {}),
        ...(typeof obj.mime === "string" ? { mime: obj.mime } : {}),
        ...(typeof obj.size === "number" && Number.isFinite(obj.size) ? { size: obj.size } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function rowToOriginMessage(r: OriginMessageRow): OriginMessage {
  return {
    id: r.id,
    channel: r.channel,
    actorKind: r.actor_kind,
    senderRef: r.sender_ref ?? "",
    projectId: r.project_id ?? null,
    body: r.body,
    attachmentRefs: safeParseAttachments(r.attachment_refs_json),
    sourceEventId: r.source_event_id ?? null,
    idempotencyKey: r.idempotency_key ?? null,
    createdAt: r.created_at,
  };
}

/**
 * 依据入站来源判定规范化的渠道与信任等级：
 * - web 及已通过签名验证的飞书/钉钉/Telegram 入站视为 human；
 * - email 及通用 webhook/第三方来源一律降级为 external（永不等同于人类授权）。
 */
export function resolveOriginSource(source: string): {
  channel: OriginChannel;
  actorKind: OriginActorKind;
} {
  const s = source.trim().toLowerCase();
  if (s === "web") return { channel: "web", actorKind: "human" };
  if (TRUSTED_IM_CHANNELS.has(s)) {
    return { channel: s as OriginChannel, actorKind: "human" };
  }
  if (s === "email") return { channel: "email", actorKind: "external" };
  return { channel: "webhook", actorKind: "external" };
}

export function toOriginIntentRef(
  msg: OriginMessage,
  maxExcerptChars = DEFAULT_EXCERPT_MAX_CHARS,
): OriginIntentRef {
  const truncated = msg.body.length > maxExcerptChars;
  return {
    messageId: msg.id,
    channel: msg.channel,
    actorKind: msg.actorKind,
    excerpt: truncated ? `${msg.body.slice(0, maxExcerptChars)}…` : msg.body,
    truncated,
    createdAt: msg.createdAt,
    ...(msg.attachmentRefs.length > 0 ? { attachmentRefs: msg.attachmentRefs } : {}),
  };
}

export function originInsert(input: OriginMessageRecordInput, id: string, createdAt: number) {
  const attachmentsJson = JSON.stringify(input.attachmentRefs ?? []);
  return {
    sql: `INSERT OR IGNORE INTO origin_messages (
       id, channel, actor_kind, sender_ref, project_id, body,
       attachment_refs_json, source_event_id, idempotency_key, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [
      id,
      input.channel,
      input.actorKind,
      input.senderRef ?? "",
      input.projectId ?? null,
      input.body,
      attachmentsJson,
      input.sourceEventId ?? null,
      input.idempotencyKey ?? null,
      createdAt,
    ],
  };
}

export class OriginMessageService {
  private readonly db: UnifiedDB;
  private readonly now: () => number;

  constructor(db: UnifiedDB, now: () => number = () => Date.now()) {
    this.db = db;
    this.now = now;
  }

  /** 追加一条不可篡改的原始消息；同一 idempotencyKey 幂等返回首条记录 */
  async record(input: OriginMessageRecordInput): Promise<OriginMessage> {
    if (!input.body && (!input.attachmentRefs || input.attachmentRefs.length === 0)) {
      throw new Error("原始消息正文与附件不能同时为空");
    }
    if (input.idempotencyKey) {
      const existing = await this.db.first<OriginMessageRow>(
        `SELECT * FROM origin_messages WHERE idempotency_key = ?`,
        [input.idempotencyKey],
      );
      if (existing) return rowToOriginMessage(existing);
    }

    const id = input.id ?? `msg_${ulid()}`;
    const createdAt = input.createdAt ?? this.now();
    const stmt = originInsert(input, id, createdAt);
    const res = await this.db.run(stmt.sql, stmt.params);

    if ((res.changes ?? 0) === 0 && input.idempotencyKey) {
      const winner = await this.db.first<OriginMessageRow>(
        `SELECT * FROM origin_messages WHERE idempotency_key = ?`,
        [input.idempotencyKey],
      );
      if (winner) return rowToOriginMessage(winner);
    }

    const inserted = await this.db.first<OriginMessageRow>(
      `SELECT * FROM origin_messages WHERE id = ?`,
      [id],
    );
    if (!inserted) {
      throw new Error(`写入原始消息失败：${id}`);
    }
    return rowToOriginMessage(inserted);
  }

  async get(id: string): Promise<OriginMessage | null> {
    if (!id.trim()) return null;
    const row = await this.db.first<OriginMessageRow>(
      `SELECT * FROM origin_messages WHERE id = ?`,
      [id],
    );
    return row ? rowToOriginMessage(row) : null;
  }

  async getIntentRef(id: string, maxExcerptChars = DEFAULT_EXCERPT_MAX_CHARS): Promise<OriginIntentRef | null> {
    const msg = await this.get(id);
    return msg ? toOriginIntentRef(msg, maxExcerptChars) : null;
  }

  /** 物理红线：origin_messages 为不可变溯源账本，禁止删除 */
  async deleteMessage(id: string, actor: ActorKind): Promise<never> {
    if (actor !== "human") {
      throw new Error(
        `FORBIDDEN_AGENT_DELETE：物理安全边界禁止 Agent 删除原始意图记录（id=${id}）`,
      );
    }
    throw new Error(
      `IMMUTABLE_ARCHIVE：origin_messages 为不可变审计账本，禁止物理删除（id=${id}）`,
    );
  }
}
