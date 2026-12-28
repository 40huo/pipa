// 两级口径与偏好库（review_rules）：global | project:<id>
// 单次纠偏改当前草稿；重复纠偏自动生成提议卡，经人确认后升格为长期规则并强制注入后续生成
import type { ActorKind, ReviewRule, ReviewRuleStatus } from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import { ulid } from "ulid";

interface ReviewRuleRow {
  id: string;
  scope: string;
  title: string;
  rule_text: string;
  status: ReviewRuleStatus;
  trigger_pattern: string;
  evidence_comment_ids_json: string;
  occurrences: number;
  created_by: string;
  approved_by: string | null;
  created_at: number;
  updated_at: number;
}

function safeParseArray(raw: string): string[] {
  try {
    const p = JSON.parse(raw);
    return Array.isArray(p) ? p.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function rowToRule(r: ReviewRuleRow): ReviewRule {
  return {
    id: r.id,
    scope: r.scope,
    title: r.title,
    ruleText: r.rule_text,
    status: r.status,
    triggerPattern: r.trigger_pattern,
    evidenceCommentIds: safeParseArray(r.evidence_comment_ids_json),
    occurrences: r.occurrences,
    createdBy: r.created_by,
    approvedBy: r.approved_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function normalizeRuleScope(scope: string): string {
  const s = scope.trim();
  if (s === "global") return "global";
  if (s.startsWith("project:") && s.length > "project:".length) return s;
  throw new Error(`无效口径作用域 "${scope}"，仅支持 "global" 或 "project:<id>"`);
}

export function formatActiveRulesForPrompt(rules: readonly ReviewRule[]): string {
  if (rules.length === 0) return "";
  const lines = [
    "--- 已生效汇报与审阅口径（必须严格遵守） ---",
    ...rules.map((r, i) => `${i + 1}. [${r.scope}] ${r.title}：${r.ruleText}`),
  ];
  return lines.join("\n");
}

export class ReviewRuleService {
  private readonly db: UnifiedDB;
  private readonly now: () => number;

  constructor(db: UnifiedDB, now: () => number = () => Date.now()) {
    this.db = db;
    this.now = now;
  }

  /**
   * 记录一次口径纠偏并自动检测是否已存在同类纠偏：
   * - 同 scope + 同 triggerPattern 再次出现时自动递增 occurrences 并挂接新 commentId；
   * - 提议卡默认处于 `proposed` 待人类在 Now 页一键确认，绝不绕过人直接生效。
   */
  async proposeOrAccumulate(input: {
    scope: string;
    title: string;
    ruleText: string;
    triggerPattern?: string;
    evidenceCommentId?: string;
    createdBy?: string;
  }): Promise<ReviewRule> {
    const scope = normalizeRuleScope(input.scope);
    const pattern = (input.triggerPattern ?? input.title).trim();
    const ts = this.now();

    if (pattern) {
      const existing = await this.db.first<ReviewRuleRow>(
        `SELECT * FROM review_rules
         WHERE scope = ? AND trigger_pattern = ? AND status IN ('proposed', 'active')
         LIMIT 1`,
        [scope, pattern],
      );
      if (existing) {
        const ids = safeParseArray(existing.evidence_comment_ids_json);
        if (input.evidenceCommentId && !ids.includes(input.evidenceCommentId)) {
          ids.push(input.evidenceCommentId);
        }
        await this.db.run(
          `UPDATE review_rules
           SET occurrences = occurrences + 1,
               evidence_comment_ids_json = ?,
               rule_text = ?,
               updated_at = ?
           WHERE id = ?`,
          [JSON.stringify(ids), input.ruleText.trim() || existing.rule_text, ts, existing.id],
        );
        return (await this.get(existing.id))!;
      }
    }

    const id = ulid();
    const evidenceIds = input.evidenceCommentId ? [input.evidenceCommentId] : [];
    await this.db.run(
      `INSERT INTO review_rules (
        id, scope, title, rule_text, status, trigger_pattern,
        evidence_comment_ids_json, occurrences, created_by, approved_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'proposed', ?, ?, 1, ?, NULL, ?, ?)`,
      [
        id,
        scope,
        input.title.trim(),
        input.ruleText.trim(),
        pattern,
        JSON.stringify(evidenceIds),
        input.createdBy ?? "agent",
        ts,
        ts,
      ],
    );
    return (await this.get(id))!;
  }

  /** 仅允许人类批准口径提议卡升格为 active 长期规则 */
  async approve(id: string, actor: ActorKind, approvedBy = "human"): Promise<ReviewRule> {
    if (actor !== "human") {
      throw new Error("FORBIDDEN_AGENT_APPROVE_RULE：长期口径规则仅允许人类确认生效");
    }
    const cur = await this.get(id);
    if (!cur) throw new Error(`未找到口径规则：${id}`);
    const ts = this.now();
    await this.db.run(
      `UPDATE review_rules
       SET status = 'active', approved_by = ?, updated_at = ?
       WHERE id = ?`,
      [approvedBy, ts, id],
    );
    return (await this.get(id))!;
  }

  async reject(id: string, actor: ActorKind): Promise<ReviewRule> {
    if (actor !== "human") {
      throw new Error("FORBIDDEN_AGENT_REJECT_RULE：口径规则仅允许人类裁决");
    }
    const cur = await this.get(id);
    if (!cur) throw new Error(`未找到口径规则：${id}`);
    const ts = this.now();
    await this.db.run(
      `UPDATE review_rules SET status = 'rejected', updated_at = ? WHERE id = ?`,
      [ts, id],
    );
    return (await this.get(id))!;
  }

  async get(id: string): Promise<ReviewRule | null> {
    const row = await this.db.first<ReviewRuleRow>(`SELECT * FROM review_rules WHERE id = ?`, [id]);
    return row ? rowToRule(row) : null;
  }

  async list(filter?: { scope?: string; status?: ReviewRuleStatus }): Promise<ReviewRule[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.scope) {
      clauses.push(`scope = ?`);
      params.push(filter.scope);
    }
    if (filter?.status) {
      clauses.push(`status = ?`);
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = await this.db.query<ReviewRuleRow>(
      `SELECT * FROM review_rules ${where} ORDER BY updated_at DESC`,
      params,
    );
    return rows.map(rowToRule);
  }

  /** 读取对指定项目范围生效的全部 active 口径（始终合并 global + 对应 project:<id>） */
  async listEffectiveActive(projectIds?: readonly string[]): Promise<ReviewRule[]> {
    const scopes = ["global", ...(projectIds ?? []).map((pid) => `project:${pid}`)];
    const uniqueScopes = [...new Set(scopes)];
    const placeholders = uniqueScopes.map(() => "?").join(",");
    const rows = await this.db.query<ReviewRuleRow>(
      `SELECT * FROM review_rules
       WHERE status = 'active' AND scope IN (${placeholders})
       ORDER BY CASE WHEN scope = 'global' THEN 0 ELSE 1 END, updated_at ASC`,
      uniqueScopes,
    );
    return rows.map(rowToRule);
  }
}
