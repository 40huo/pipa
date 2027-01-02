// 闲时记忆自动提炼调度、证据收集与结构校验（PiPa v3.8 P1-1a）
// 严守「模型做判断，代码守底线」：
// - 代码只做空闲/冷却门控、时间窗去重、数据收集与结构校验，不做任何语义打分；
// - 模型仅以只读方式分析，所有输出只能以 memory_proposal 落入 Inbox 待人审阅，绝不私自覆盖 bb://memory/*。
import type {
  BbEntrySummary,
  ChatCompactionSummary,
  MemoryDistillConfigInput,
  MemoryDistillRunResult,
  MemoryDistillState,
  MemoryDistillTriggerKind,
} from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import { ulid } from "ulid";
import { isMemoryDocUri, MEMORY_LAYERS } from "./bb-memory.ts";
import { parseMemoryProposalPayload, parseSkillProposalPayload } from "./inbox.ts";
import { buildOutboxInsertStatement } from "./outbox.ts";
import { parseTeachTraceMeta } from "./teach.ts";

export const DEFAULT_MEMORY_DISTILL_IDLE_MS = 30 * 60_000; // 默认空闲 30 分钟
export const DEFAULT_MEMORY_DISTILL_COOLDOWN_MS = 6 * 60 * 60_000; // 默认冷却 6 小时
export const MIN_MEMORY_DISTILL_IDLE_MS = 60_000; // 下限 1 分钟防抖
export const MIN_MEMORY_DISTILL_COOLDOWN_MS = 60_000; // 下限 1 分钟防热循环
export const MEMORY_DISTILL_SCHEDULE_MARKER = "[MEMORY_DISTILL]";

interface DistillStateRow {
  id: string;
  enabled: number;
  idle_threshold_ms: number;
  cooldown_ms: number;
  last_run_at: number | null;
  last_window_end_at: number;
  pending_compaction_id: string | null;
  pending_compaction_at: number | null;
  last_compaction_id: string | null;
  last_trigger_kind: MemoryDistillTriggerKind | null;
  last_status: string | null;
  last_error: string | null;
  updated_at: number;
}

export interface MemoryDistillEvidenceBundle {
  windowStartMs: number;
  windowEndMs: number;
  hasEvidence: boolean;
  totalItems: number;
  messages: Array<{
    id: string;
    threadId: string;
    role: string;
    body: string;
    createdAt: number;
  }>;
  compactions: Array<{
    id: string;
    threadId: string;
    trigger: string;
    focus: string;
    summary: string;
    createdAt: number;
  }>;
  docComments: Array<{
    id: string;
    uri: string;
    anchorQuote: string;
    body: string;
    author: string;
    createdAt: number;
  }>;
  reviewRules: Array<{
    id: string;
    scope: string;
    title: string;
    ruleText: string;
    status: string;
    occurrences: number;
    updatedAt: number;
  }>;
  taskRuns: Array<{
    id: string;
    taskId: string;
    taskTitle: string;
    projectId: string;
    summary: string;
    artifactUris: string[];
    endedAt: number;
  }>;
  teachTraces: Array<{
    uri: string;
    title: string;
    skillSlug: string;
    projectId: string;
    body: string;
    updatedAt: number;
  }>;
}

export interface CandidateMemoryProposal {
  targetUri: string;
  title: string;
  rationale: string;
  proposedBody: string;
  sourceRefs: string[];
}

export interface MemoryDistillServiceOptions {
  now?: () => number;
  defaultEnabled?: boolean;
  defaultIdleThresholdMs?: number;
  defaultCooldownMs?: number;
}

export function isMemoryDistillSchedulePrompt(wakePrompt: string, scriptUri?: string | null): boolean {
  if (scriptUri?.trim() === "system://memory.distill") return true;
  return wakePrompt.trim().startsWith(MEMORY_DISTILL_SCHEDULE_MARKER);
}

/** 仅做 JSON 提取与结构校验（不做任何语义打分或内容筛选） */
export function parseDistillModelOutput(rawText: string): {
  proposals: CandidateMemoryProposal[];
  invalidCount: number;
} {
  const trimmed = rawText.trim();
  if (!trimmed) return { proposals: [], invalidCount: 0 };

  let jsonText = trimmed;
  const fenced = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/i);
  if (fenced?.[1]) {
    jsonText = fenced[1].trim();
  } else {
    const startObj = trimmed.indexOf("{");
    const endObj = trimmed.lastIndexOf("}");
    if (startObj >= 0 && endObj > startObj) {
      jsonText = trimmed.slice(startObj, endObj + 1);
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { proposals: [], invalidCount: 1 };
  }

  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { proposals?: unknown }).proposals)
      ? ((parsed as { proposals: unknown[] }).proposals)
      : null;
  if (!rawList) return { proposals: [], invalidCount: 1 };

  const proposals: CandidateMemoryProposal[] = [];
  let invalidCount = 0;

  for (const entry of rawList) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      invalidCount += 1;
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const targetUri =
      typeof rec.targetUri === "string"
        ? rec.targetUri.trim()
        : typeof rec.target_uri === "string"
          ? rec.target_uri.trim()
          : "";
    const title = typeof rec.title === "string" ? rec.title.trim() : "";
    const rationale = typeof rec.rationale === "string" ? rec.rationale.trim() : "";
    const proposedBody =
      typeof rec.proposedBody === "string"
        ? rec.proposedBody
        : typeof rec.proposed_body === "string"
          ? rec.proposed_body
          : "";
    const rawRefs = Array.isArray(rec.sourceRefs)
      ? rec.sourceRefs
      : Array.isArray(rec.source_refs)
        ? rec.source_refs
        : null;
    const sourceRefs = rawRefs
      ? [...new Set(rawRefs.filter((r): r is string => typeof r === "string" && r.trim().length > 0).map((r) => r.trim()))]
      : [];

    if (!targetUri || !isMemoryDocUri(targetUri) || !title || !rationale || !proposedBody.trim() || sourceRefs.length === 0) {
      invalidCount += 1;
      continue;
    }
    proposals.push({ targetUri, title, rationale, proposedBody, sourceRefs });
  }

  return { proposals, invalidCount };
}

export function buildMemoryDistillPrompt(input: {
  evidence: MemoryDistillEvidenceBundle;
  existingMemories: Array<{
    uri: string;
    rev: number;
    versionToken?: string;
    layer?: string | null;
    body: string;
  }>;
  dismissedHints: Array<{ targetUri: string; title: string; sourceRefs: string[] }>;
  nowIso: string;
}): { system: string; user: string } {
  const system = [
    "你是 PiPa 的闲时记忆提炼分析器（只读分析模式）。",
    "职责：回顾近期新增的对话、阶段压缩摘要、审阅批注、口径规则与已完成任务，由你判断是否包含值得长期沉淀的用户偏好、领域事实、阶段复盘或工作状态。",
    "目录与分层规范（所有 targetUri 必须位于 bb://memory/ 下）：",
    `- bb://memory/profile/*（layer: "profile"）：用户长期偏好、工作习惯与身份背景`,
    `- bb://memory/semantic/*（layer: "semantic"）：项目与领域的长期事实、约定与术语`,
    `- bb://memory/episodic/*（layer: "episodic"）：周/阶段压缩摘要与关键复盘`,
    `- bb://memory/working_state.md：轻量工作状态（用户历史纠正、长期约束、待答问题、已知缺口）`,
    "文档规范：",
    "- 每份 proposedBody 必须包含合法 YAML frontmatter（必填 name 与 ≤80 字 description，推荐附带 layer / sourceRefs / updatedAt），体积建议 ≤4KB（硬上限 8KB）。",
    "- 若更新已有文档，请输出合并后的完整新正文（保留仍有效的历史内容）。",
    "- 严禁编造未经证据支撑的事实；每条提案必须在 sourceRefs 中列出真实来源 ID（如 cm_xxx / cmp_xxx / commentId / ruleId / runId）。",
    "- 若近期没有值得沉淀的长期变化，或内容与已被人类忽略的提案重复，请返回 {\"proposals\": []}。",
    `严格只输出 JSON 对象，不要附加解释：{"proposals":[{"targetUri":"bb://memory/...","title":"...","rationale":"...","proposedBody":"---\\nname: ...\\ndescription: ...\\nlayer: profile|semantic|episodic\\nupdatedAt: ${input.nowIso}\\nsourceRefs:\\n  - ...\\n---\\n...","sourceRefs":["..."]}]}`,
  ].join("\n");

  const payload = {
    nowIso: input.nowIso,
    supportedLayers: MEMORY_LAYERS,
    existingMemories: input.existingMemories.map((m) => ({
      uri: m.uri,
      rev: m.rev,
      versionToken: m.versionToken,
      layer: m.layer ?? null,
      body: m.body.slice(0, 4096),
    })),
    previouslyDismissed: input.dismissedHints,
    recentEvidence: {
      windowStartMs: input.evidence.windowStartMs,
      windowEndMs: input.evidence.windowEndMs,
      conciergeMessages: input.evidence.messages,
      chatCompactions: input.evidence.compactions,
      docComments: input.evidence.docComments,
      reviewRules: input.evidence.reviewRules,
      completedTaskRuns: input.evidence.taskRuns,
    },
  };

  return {
    system,
    user: JSON.stringify(payload, null, 2),
  };
}

export class MemoryDistillService {
  private readonly db: UnifiedDB;
  private readonly now: () => number;
  private readonly defaultEnabled: boolean;
  private readonly defaultIdleThresholdMs: number;
  private readonly defaultCooldownMs: number;
  private readonly hasCustomDefaults: boolean;

  constructor(db: UnifiedDB, opts: MemoryDistillServiceOptions = {}) {
    this.db = db;
    this.now = opts.now ?? (() => Date.now());
    this.defaultEnabled = opts.defaultEnabled ?? true;
    this.defaultIdleThresholdMs = opts.defaultIdleThresholdMs ?? DEFAULT_MEMORY_DISTILL_IDLE_MS;
    this.defaultCooldownMs = opts.defaultCooldownMs ?? DEFAULT_MEMORY_DISTILL_COOLDOWN_MS;
    this.hasCustomDefaults =
      opts.defaultEnabled !== undefined ||
      opts.defaultIdleThresholdMs !== undefined ||
      opts.defaultCooldownMs !== undefined;
  }

  private async ensureRow(): Promise<DistillStateRow> {
    await this.db.run(
      `INSERT OR IGNORE INTO memory_distill_state (
         id, enabled, idle_threshold_ms, cooldown_ms, last_window_end_at, updated_at
       ) VALUES ('singleton', ?, ?, ?, 0, 0)`,
      [this.defaultEnabled ? 1 : 0, this.defaultIdleThresholdMs, this.defaultCooldownMs],
    );
    if (this.hasCustomDefaults) {
      // 若数据库刚经迁移初始化（updated_at=0 且尚未运行过），应用宿主注入的默认阈值/冷却配置
      await this.db.run(
        `UPDATE memory_distill_state
         SET enabled = ?, idle_threshold_ms = ?, cooldown_ms = ?
         WHERE id = 'singleton' AND updated_at = 0 AND last_run_at IS NULL`,
        [this.defaultEnabled ? 1 : 0, this.defaultIdleThresholdMs, this.defaultCooldownMs],
      );
    }
    return (await this.db.first<DistillStateRow>(
      `SELECT * FROM memory_distill_state WHERE id = 'singleton'`,
    ))!;
  }

  async getState(): Promise<MemoryDistillState> {
    const [row, countRow] = await Promise.all([
      this.ensureRow(),
      this.db.first<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM inbox_items WHERE source_kind = 'memory_proposal' AND status = 'new'`,
      ),
    ]);
    return {
      enabled: Boolean(row.enabled),
      idleThresholdMs: Number(row.idle_threshold_ms),
      cooldownMs: Number(row.cooldown_ms),
      lastRunAt: row.last_run_at ?? null,
      lastWindowEndAt: Number(row.last_window_end_at ?? 0),
      pendingCompactionId: row.pending_compaction_id ?? null,
      pendingCompactionAt: row.pending_compaction_at ?? null,
      lastCompactionId: row.last_compaction_id ?? null,
      lastTriggerKind: row.last_trigger_kind ?? null,
      lastStatus: row.last_status ?? null,
      lastError: row.last_error ?? null,
      pendingProposalsCount: Number(countRow?.cnt ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
    };
  }

  async updateConfig(input: MemoryDistillConfigInput): Promise<MemoryDistillState> {
    const cur = await this.ensureRow();
    const enabled = input.enabled !== undefined ? Boolean(input.enabled) : Boolean(cur.enabled);
    const idleThresholdMs =
      input.idleThresholdMs !== undefined
        ? Math.trunc(input.idleThresholdMs)
        : Number(cur.idle_threshold_ms);
    const cooldownMs =
      input.cooldownMs !== undefined ? Math.trunc(input.cooldownMs) : Number(cur.cooldown_ms);

    if (!Number.isFinite(idleThresholdMs) || idleThresholdMs < MIN_MEMORY_DISTILL_IDLE_MS) {
      throw new Error(`空闲阈值 idleThresholdMs 不能小于 ${MIN_MEMORY_DISTILL_IDLE_MS}ms（1 分钟）`);
    }
    if (!Number.isFinite(cooldownMs) || cooldownMs < MIN_MEMORY_DISTILL_COOLDOWN_MS) {
      throw new Error(`冷却窗口 cooldownMs 不能小于 ${MIN_MEMORY_DISTILL_COOLDOWN_MS}ms（1 分钟）`);
    }

    await this.db.run(
      `UPDATE memory_distill_state
       SET enabled = ?, idle_threshold_ms = ?, cooldown_ms = ?, updated_at = ?
       WHERE id = 'singleton'`,
      [enabled ? 1 : 0, idleThresholdMs, cooldownMs, this.now()],
    );
    return this.getState();
  }

  /** P0-4 Compaction 钩子：登记新产生的分段事件，等待闲时 + 冷却满足后自动提炼 */
  async noteCompaction(compaction: Pick<ChatCompactionSummary, "id" | "createdAt">): Promise<void> {
    await this.ensureRow();
    await this.db.run(
      `UPDATE memory_distill_state
       SET pending_compaction_id = ?, pending_compaction_at = ?, updated_at = ?
       WHERE id = 'singleton'`,
      [compaction.id, compaction.createdAt, this.now()],
    );
  }

  /** 纯确定性收集时间窗 (sinceMs, untilMs] 内的新增事实，绝不做语义打分 */
  async collectEvidence(sinceMs: number, untilMs: number): Promise<MemoryDistillEvidenceBundle> {
    const [messages, compactions, docComments, reviewRules, taskRuns, teachTraceRows] = await Promise.all([
      this.db.query<{
        id: string;
        thread_id: string;
        role: string;
        body: string;
        created_at: number;
      }>(
        `SELECT id, thread_id, role, body, created_at
         FROM concierge_messages
         WHERE created_at > ? AND created_at <= ? AND body != '' AND role IN ('user','assistant')
         ORDER BY created_at ASC, rowid ASC
         LIMIT 80`,
        [sinceMs, untilMs],
      ),
      this.db.query<{
        id: string;
        thread_id: string;
        trigger: string;
        focus: string;
        summary: string;
        created_at: number;
      }>(
        `SELECT id, thread_id, trigger, focus, summary, created_at
         FROM chat_compactions
         WHERE created_at > ? AND created_at <= ?
         ORDER BY created_at ASC, rowid ASC
         LIMIT 20`,
        [sinceMs, untilMs],
      ),
      this.db.query<{
        id: string;
        uri: string;
        anchor_quote: string;
        body: string;
        author: string;
        created_at: number;
      }>(
        `SELECT id, uri, anchor_quote, body, author, created_at
         FROM doc_comments
         WHERE created_at > ? AND created_at <= ?
         ORDER BY created_at ASC
         LIMIT 40`,
        [sinceMs, untilMs],
      ),
      this.db.query<{
        id: string;
        scope: string;
        title: string;
        rule_text: string;
        status: string;
        occurrences: number;
        updated_at: number;
      }>(
        `SELECT id, scope, title, rule_text, status, occurrences, updated_at
         FROM review_rules
         WHERE updated_at > ? AND updated_at <= ? AND status IN ('proposed','active')
         ORDER BY updated_at ASC
         LIMIT 30`,
        [sinceMs, untilMs],
      ),
      this.db.query<{
        id: string;
        task_id: string;
        task_title: string;
        project_id: string;
        summary: string;
        artifact_uris_json: string;
        ended_at: number;
      }>(
        `SELECT r.id, r.task_id, t.title AS task_title, r.project_id, r.summary, r.artifact_uris_json, r.ended_at
         FROM task_runs r
         JOIN tasks t ON t.id = r.task_id
         WHERE r.status = 'done' AND r.ended_at IS NOT NULL AND r.ended_at > ? AND r.ended_at <= ?
         ORDER BY r.ended_at ASC
         LIMIT 30`,
        [sinceMs, untilMs],
      ),
      this.db.query<{
        uri: string;
        title: string;
        body: string;
        rev: number;
        updated_at: number;
      }>(
        `SELECT uri, title, body, rev, updated_at
         FROM bb_entries
         WHERE uri LIKE 'bb://scratch/demo-%' AND updated_at > ? AND updated_at <= ?
         ORDER BY updated_at ASC
         LIMIT 20`,
        [sinceMs, untilMs],
      ),
    ]);

    const mappedRuns = taskRuns.map((r) => {
      let artifactUris: string[] = [];
      try {
        const parsed = JSON.parse(r.artifact_uris_json);
        if (Array.isArray(parsed)) {
          artifactUris = parsed.filter((x): x is string => typeof x === "string");
        }
      } catch {
        artifactUris = [];
      }
      return {
        id: r.id,
        taskId: r.task_id,
        taskTitle: r.task_title,
        projectId: r.project_id,
        summary: r.summary.slice(0, 800),
        artifactUris,
        endedAt: r.ended_at,
      };
    });

    const mappedTraces = teachTraceRows.map((row) => {
      const meta = parseTeachTraceMeta(row.uri, row.title, row.body, row.rev, row.updated_at);
      return {
        uri: row.uri,
        title: meta.title,
        skillSlug: meta.skillSlug,
        projectId: meta.projectId,
        body: row.body.slice(0, 4096),
        updatedAt: row.updated_at,
      };
    });

    const totalItems =
      messages.length +
      compactions.length +
      docComments.length +
      reviewRules.length +
      mappedRuns.length +
      mappedTraces.length;

    return {
      windowStartMs: sinceMs,
      windowEndMs: untilMs,
      hasEvidence: totalItems > 0,
      totalItems,
      messages: messages.map((m) => ({
        id: m.id,
        threadId: m.thread_id,
        role: m.role,
        body: m.body.slice(0, 800),
        createdAt: m.created_at,
      })),
      compactions: compactions.map((c) => ({
        id: c.id,
        threadId: c.thread_id,
        trigger: c.trigger,
        focus: c.focus,
        summary: c.summary.slice(0, 1500),
        createdAt: c.created_at,
      })),
      docComments: docComments.map((d) => ({
        id: d.id,
        uri: d.uri,
        anchorQuote: d.anchor_quote.slice(0, 200),
        body: d.body.slice(0, 500),
        author: d.author,
        createdAt: d.created_at,
      })),
      reviewRules: reviewRules.map((r) => ({
        id: r.id,
        scope: r.scope,
        title: r.title,
        ruleText: r.rule_text.slice(0, 500),
        status: r.status,
        occurrences: r.occurrences,
        updatedAt: r.updated_at,
      })),
      taskRuns: mappedRuns,
      teachTraces: mappedTraces,
    };
  }

  /** 读取已忽略的历史记忆提案摘要，供模型与代码双层避免重复打扰 */
  async listDismissedHints(
    limit = 30,
  ): Promise<Array<{ targetUri: string; title: string; sourceRefs: string[] }>> {
    const rows = await this.db.query<{ title: string; raw_payload_json: string | null }>(
      `SELECT title, raw_payload_json
       FROM inbox_items
       WHERE source_kind = 'memory_proposal' AND status = 'dismissed'
       ORDER BY updated_at DESC
       LIMIT ?`,
      [limit],
    );
    const out: Array<{ targetUri: string; title: string; sourceRefs: string[] }> = [];
    for (const r of rows) {
      if (!r.raw_payload_json) continue;
      try {
        const payload = parseMemoryProposalPayload(JSON.parse(r.raw_payload_json));
        if (!payload) continue;
        out.push({
          targetUri: payload.targetUri,
          title: r.title,
          sourceRefs: payload.sourceRefs,
        });
      } catch {
        // 忽略损坏 JSON
      }
    }
    return out;
  }

  /** 读取已忽略的历史技能沉淀提案指纹与来源，供模型与代码双层避免重复打扰 */
  async listDismissedSkillHints(
    limit = 30,
  ): Promise<
    Array<{ slug: string; targetUri: string; title: string; sourceRefs: string[]; fingerprint: string }>
  > {
    const rows = await this.db.query<{ title: string; raw_payload_json: string | null }>(
      `SELECT title, raw_payload_json
       FROM inbox_items
       WHERE source_kind = 'skill_proposal' AND status = 'dismissed'
       ORDER BY updated_at DESC
       LIMIT ?`,
      [limit],
    );
    const out: Array<{
      slug: string;
      targetUri: string;
      title: string;
      sourceRefs: string[];
      fingerprint: string;
    }> = [];
    for (const r of rows) {
      if (!r.raw_payload_json) continue;
      try {
        const payload = parseSkillProposalPayload(JSON.parse(r.raw_payload_json));
        if (!payload) continue;
        out.push({
          slug: payload.slug,
          targetUri: payload.targetUri,
          title: r.title,
          sourceRefs: payload.sourceRefs,
          fingerprint: payload.dismissalFingerprint,
        });
      } catch {
        // 忽略损坏 JSON
      }
    }
    return out;
  }

  /** 扫描近 7 天成功任务与示教轨迹（含当前窗口增量），供闲时技能沉淀模型分析 */
  async collectRecentSkillContext(windowStartMs: number, windowEndMs: number, lookbackMs = 7 * 24 * 60 * 60_000) {
    const sinceMs = Math.max(0, Math.min(windowStartMs, windowEndMs - lookbackMs));
    const [taskRuns, teachTraceRows] = await Promise.all([
      this.db.query<{
        id: string;
        task_id: string;
        task_title: string;
        project_id: string;
        summary: string;
        artifact_uris_json: string;
        ended_at: number;
      }>(
        `SELECT r.id, r.task_id, t.title AS task_title, r.project_id, r.summary, r.artifact_uris_json, r.ended_at
         FROM task_runs r
         JOIN tasks t ON t.id = r.task_id
         WHERE r.status = 'done' AND r.ended_at IS NOT NULL AND r.ended_at > ? AND r.ended_at <= ?
         ORDER BY r.ended_at DESC
         LIMIT 40`,
        [sinceMs, windowEndMs],
      ),
      this.db.query<{
        uri: string;
        title: string;
        body: string;
        rev: number;
        updated_at: number;
      }>(
        `SELECT uri, title, body, rev, updated_at
         FROM bb_entries
         WHERE uri LIKE 'bb://scratch/demo-%' AND updated_at > ? AND updated_at <= ?
         ORDER BY updated_at DESC
         LIMIT 20`,
        [sinceMs, windowEndMs],
      ),
    ]);
    return {
      windowStartMs,
      windowEndMs,
      taskRuns: taskRuns.map((r) => {
        let artifactUris: string[] = [];
        try {
          const parsed = JSON.parse(r.artifact_uris_json);
          if (Array.isArray(parsed)) {
            artifactUris = parsed.filter((x): x is string => typeof x === "string");
          }
        } catch {
          artifactUris = [];
        }
        return {
          id: r.id,
          taskId: r.task_id,
          taskTitle: r.task_title,
          projectId: r.project_id,
          summary: r.summary.slice(0, 800),
          artifactUris,
          endedAt: r.ended_at,
        };
      }),
      teachTraces: teachTraceRows.map((row) => {
        const meta = parseTeachTraceMeta(row.uri, row.title, row.body, row.rev, row.updated_at);
        return {
          uri: row.uri,
          title: meta.title,
          skillSlug: meta.skillSlug,
          projectId: meta.projectId,
          body: row.body.slice(0, 4096),
          updatedAt: row.updated_at,
        };
      }),
    };
  }

  /**
   * 评估是否满足闲时 + 冷却 + 有新证据门控，若满足则同事务入队幂等 Outbox 作业 `memory.distill`。
   * - 0-Token 门控：时间窗内无任何新证据时不入队，零模型消耗；
   * - 防重入：已有未投递的 `memory.distill` 作业时不重复排队；
   * - 冷却与空闲：受 `idle_threshold_ms` 与 `cooldown_ms` 严格约束。
   */
  async evaluateAndEnqueueDue(
    nowMs = this.now(),
    opts?: {
      busy?: boolean;
      force?: boolean;
      triggerKind?: MemoryDistillTriggerKind;
      skipIdleCheck?: boolean;
    },
  ): Promise<MemoryDistillRunResult> {
    const state = await this.getState();
    const force = Boolean(opts?.force);

    if (!force && !state.enabled) {
      return { queued: false, reason: "disabled" };
    }
    if (!force && opts?.busy) {
      return { queued: false, reason: "system_busy" };
    }

    // 避免同一时间重复入队多条 memory.distill 作业
    const inflight = await this.db.first<{ id: string }>(
      `SELECT id FROM outbox WHERE event_type = 'memory.distill' AND status = 'pending' LIMIT 1`,
    );
    if (inflight) {
      return { queued: false, reason: "already_queued", jobId: inflight.id };
    }

    // 冷却窗口校验
    if (!force && state.lastRunAt !== null && nowMs - state.lastRunAt < state.cooldownMs) {
      return { queued: false, reason: "cooldown_active" };
    }

    const triggerKind: MemoryDistillTriggerKind =
      opts?.triggerKind ?? (state.pendingCompactionId ? "compaction_hook" : "idle_schedule");

    // 空闲窗口校验（复用 concierge_wake_state.last_user_activity_at，与 kind: "idle" 调度同源）
    if (!force && !opts?.skipIdleCheck) {
      const wakeRow = await this.db.first<{ last_user_activity_at: number | null }>(
        `SELECT last_user_activity_at FROM concierge_wake_state WHERE id = 'singleton'`,
      );
      const activityRef = wakeRow?.last_user_activity_at ?? state.pendingCompactionAt;
      if (activityRef === null || nowMs - activityRef < state.idleThresholdMs) {
        return { queued: false, reason: "not_idle" };
      }
    }

    const windowStartMs = state.lastWindowEndAt;
    const evidence = await this.collectEvidence(windowStartMs, nowMs);
    if (!evidence.hasEvidence) {
      return {
        queued: false,
        reason: "no_new_evidence",
        triggerKind,
        windowStartMs,
        windowEndMs: nowMs,
      };
    }

    const jobId = `memory.distill:${windowStartMs}:${nowMs}:${triggerKind}:${ulid().slice(-6)}`;
    const res = await this.db.batch([
      {
        sql: `UPDATE memory_distill_state
              SET last_run_at = ?, last_trigger_kind = ?, last_status = 'queued',
                  last_error = NULL, updated_at = ?
              WHERE id = 'singleton'
                AND (? = 1 OR last_run_at IS NULL OR ? - last_run_at >= cooldown_ms)`,
        params: [nowMs, triggerKind, nowMs, force ? 1 : 0, nowMs],
      },
      buildOutboxInsertStatement({
        idempotencyKey: jobId,
        eventType: "memory.distill",
        target: "concierge",
        payload: {
          windowStartMs,
          windowEndMs: nowMs,
          triggerKind,
          compactionId: state.pendingCompactionId,
          manual: triggerKind === "manual" || force,
        },
        createdAt: nowMs,
        whereClause: `changes() = 1`,
      }),
    ]);

    if ((res[0]?.changes ?? 0) !== 1) {
      return { queued: false, reason: "cooldown_active" };
    }

    return {
      queued: true,
      triggerKind,
      windowStartMs,
      windowEndMs: nowMs,
      jobId,
    };
  }

  /** 成功完成提炼后推进时间窗水位并清空已消费的 pending_compaction */
  async markCompleted(input: {
    windowEndMs: number;
    compactionId?: string | null;
    proposalsCreated: number;
    skippedDuplicates: number;
    skippedInvalid: number;
    nowMs?: number;
  }): Promise<void> {
    const ts = input.nowMs ?? this.now();
    const statusText = `ok:created=${input.proposalsCreated},dup=${input.skippedDuplicates},invalid=${input.skippedInvalid}`;
    await this.db.run(
      `UPDATE memory_distill_state
       SET last_window_end_at = MAX(last_window_end_at, ?),
           last_compaction_id = COALESCE(?, last_compaction_id),
           pending_compaction_id = CASE
             WHEN pending_compaction_id = ? THEN NULL
             ELSE pending_compaction_id
           END,
           pending_compaction_at = CASE
             WHEN pending_compaction_id = ? THEN NULL
             ELSE pending_compaction_at
           END,
           last_status = ?,
           last_error = NULL,
           updated_at = ?
       WHERE id = 'singleton'`,
      [
        input.windowEndMs,
        input.compactionId ?? null,
        input.compactionId ?? null,
        input.compactionId ?? null,
        statusText,
        ts,
      ],
    );
  }

  /** 提炼失败时不推进 last_window_end_at，仅记录错误，避免漏掉未提炼窗口 */
  async markFailed(errorMessage: string, nowMs = this.now()): Promise<void> {
    await this.db.run(
      `UPDATE memory_distill_state
       SET last_status = 'failed', last_error = ?, updated_at = ?
       WHERE id = 'singleton'`,
      [errorMessage.slice(0, 500), nowMs],
    );
  }
}

export type ExistingMemoryDocForDistill = Pick<
  BbEntrySummary,
  "uri" | "rev" | "versionToken" | "memoryLayer"
> & { body: string };
