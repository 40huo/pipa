// AI-Native Teach-a-Task 轨迹录制器与技能沉淀辅助（PiPa v3.8 P1-1b）
// 严守「模型做判断，代码守底线」：
// - 代码只做轨迹机械落盘、slug/frontmatter/结构校验、OCC 原子落盘与去重指纹；
// - 技能提炼与复用价值判断全部交由模型完成，落盘 bb://skills/<slug>.md 必须经人审采纳。
import type {
  Skill,
  TeachApproveInput,
  TeachApproveResult,
  TeachTraceSummary,
} from "@pipa/protocol";
import { ulid } from "ulid";
import type { AgentConfigService } from "./agent-config.ts";
import { buildVersionConflictPayload, formatVersionToken } from "./bb-memory.ts";
import { diffMarkdownLines, normalizeBbUri, type UnifiedBlackboard } from "./blackboard.ts";
import { sha256Hex } from "./crypto.ts";
import { slugify } from "./workspace.ts";

export interface TeachStep {
  kind: "navigate" | "click" | "type" | "api_call" | "note";
  target?: string;
  value?: string;
  detail?: string;
  ts?: number;
}

export interface TeachTraceSession {
  id: string;
  title: string;
  skillSlug: string;
  projectId: string;
  traceUri: string;
  steps: TeachStep[];
}

export interface SkillDistillEvidenceBundle {
  windowStartMs: number;
  windowEndMs: number;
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

export interface CandidateSkillProposal {
  slug: string;
  name: string;
  description: string;
  triggerScenarios: string[];
  injectMode: "on_demand" | "always";
  rationale: string;
  contentMd: string;
  sourceRefs: string[];
}

export interface ParsedSkillDocument {
  slug: string;
  name: string;
  description: string;
  injectMode: "on_demand" | "always";
  triggerScenarios: string[];
  bodyMd: string;
  fullMd: string;
}

const VALID_SKILL_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SKILL_URI_RE = /^bb:\/\/skills\/[a-z0-9][a-z0-9_-]{0,63}\.md$/;
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/;

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** 规范化为合法 ASCII Skill slug（匹配 agent-config.ts 的 ^[a-z0-9][a-z0-9_-]{0,63}$） */
export function normalizeSkillSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (VALID_SKILL_SLUG_RE.test(cleaned)) {
    return cleaned;
  }
  const fallback = `skill-${fnv1aHex(raw.trim() || "default")}`;
  return fallback;
}

export function isSkillDocUri(uri: string): boolean {
  return SKILL_URI_RE.test(uri.trim());
}

export function buildSkillDocUri(slug: string): string {
  return `bb://skills/${normalizeSkillSlug(slug)}.md`;
}

/** 计算技能提案忽略指纹（slug + 排序后的去重 sourceRefs），防丢弃后重复打扰 */
export async function computeSkillProposalFingerprint(input: {
  slug: string;
  sourceRefs: readonly string[];
}): Promise<string> {
  const normalizedSlug = normalizeSkillSlug(input.slug);
  const refs = [...new Set(input.sourceRefs.map((r) => r.trim()).filter(Boolean))].sort();
  const digest = await sha256Hex(`${normalizedSlug}|${refs.join(",")}`);
  return `skillfp:${normalizedSlug}:${digest.slice(0, 16)}`;
}

/** 生成标准 SKILL.md（含 YAML frontmatter 与 Markdown 正文） */
export function buildSkillMarkdown(input: {
  slug: string;
  name: string;
  description: string;
  injectMode?: "on_demand" | "always";
  triggerScenarios?: string[];
  bodyMd: string;
}): string {
  const slug = normalizeSkillSlug(input.slug);
  const name = input.name.trim() || slug;
  const description = input.description.trim();
  const injectMode = input.injectMode === "always" ? "always" : "on_demand";
  const triggerScenarios = [...new Set((input.triggerScenarios ?? []).map((s) => s.trim()).filter(Boolean))];
  const meta: Record<string, unknown> = {
    slug,
    name,
    description,
    injectMode,
  };
  if (triggerScenarios.length > 0) {
    meta.triggerScenarios = triggerScenarios;
  }
  const yaml = Bun.YAML.stringify(meta, null, 2).trimEnd();
  const body = input.bodyMd.trim();
  return `---\n${yaml}\n---\n\n${body}\n`;
}

/** 解析并校验 SKILL.md（无 frontmatter 时使用 fallback 元数据封装，保证落盘格式一致） */
export function parseSkillMarkdown(
  rawMd: string,
  fallback?: {
    slug?: string;
    name?: string;
    description?: string;
    injectMode?: "on_demand" | "always";
    triggerScenarios?: string[];
  },
): ParsedSkillDocument {
  const trimmed = rawMd.trim();
  if (!trimmed) {
    throw new Error("SKILL_PROPOSAL_INVALID：技能正文不能为空");
  }
  const match = FRONTMATTER_RE.exec(trimmed);
  if (!match) {
    const slug = normalizeSkillSlug(fallback?.slug ?? fallback?.name ?? "custom-skill");
    const name = fallback?.name?.trim() || slug;
    const description = fallback?.description?.trim() || "";
    const injectMode = fallback?.injectMode === "always" ? "always" : "on_demand";
    const triggerScenarios = (fallback?.triggerScenarios ?? []).map((s) => s.trim()).filter(Boolean);
    const fullMd = buildSkillMarkdown({
      slug,
      name,
      description,
      injectMode,
      triggerScenarios,
      bodyMd: trimmed,
    });
    return { slug, name, description, injectMode, triggerScenarios, bodyMd: trimmed, fullMd };
  }

  let parsedMeta: Record<string, unknown> = {};
  try {
    const value = Bun.YAML.parse(match[1]!);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("frontmatter 必须为键值对象");
    }
    parsedMeta = value as Record<string, unknown>;
  } catch {
    throw new Error("SKILL_PROPOSAL_INVALID：SKILL.md frontmatter YAML 格式错误");
  }

  const rawSlug =
    typeof parsedMeta.slug === "string" && parsedMeta.slug.trim()
      ? parsedMeta.slug
      : fallback?.slug ?? (typeof parsedMeta.name === "string" ? parsedMeta.name : "");
  const slug = normalizeSkillSlug(rawSlug || "custom-skill");
  const name =
    (typeof parsedMeta.name === "string" && parsedMeta.name.trim()) ||
    fallback?.name?.trim() ||
    slug;
  const description =
    typeof parsedMeta.description === "string"
      ? parsedMeta.description.trim()
      : fallback?.description?.trim() ?? "";
  const rawMode = parsedMeta.injectMode ?? parsedMeta.inject_mode ?? fallback?.injectMode;
  const injectMode: "on_demand" | "always" = rawMode === "always" ? "always" : "on_demand";
  const rawScenarios = Array.isArray(parsedMeta.triggerScenarios)
    ? parsedMeta.triggerScenarios
    : Array.isArray(parsedMeta.trigger_scenarios)
      ? parsedMeta.trigger_scenarios
      : fallback?.triggerScenarios ?? [];
  const triggerScenarios = [
    ...new Set(
      rawScenarios
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .map((s) => s.trim()),
    ),
  ];
  const bodyMd = (match[2] ?? "").trim();
  if (!bodyMd) {
    throw new Error("SKILL_PROPOSAL_INVALID：SKILL.md 正文不能为空");
  }
  return {
    slug,
    name,
    description,
    injectMode,
    triggerScenarios,
    bodyMd,
    fullMd: `${trimmed}\n`,
  };
}

/** 从示教轨迹正文中机械解析步骤数（仅计数，不做语义判断） */
export function parseTeachTraceMeta(uri: string, title: string, body: string, rev: number, updatedAt: number): TeachTraceSummary {
  const projectMatch = body.match(/^- project_id:\s*(.+)$/m);
  const slugMatch = body.match(/^- suggested_skill_uri:\s*bb:\/\/skills\/([^.\s]+)\.md$/m);
  const stepMatches = body.match(/^(?:-\s+\[[^\]]+\]|\d+\.)\s+\*\*(?:navigate|click|type|api_call|note)\*\*/gm);
  const cleanTitle = title.replace(/^示教轨迹[：:]\s*/, "").trim() || uri;
  return {
    uri,
    title: cleanTitle,
    skillSlug: slugMatch?.[1] ? normalizeSkillSlug(slugMatch[1]) : normalizeSkillSlug(cleanTitle),
    projectId: projectMatch?.[1]?.trim() || "personal-ops",
    stepCount: stepMatches?.length ?? 0,
    rev,
    updatedAt,
  };
}

/** 构造未配置模型时的机械兜底 SKILL.md（仅整理原始轨迹步骤，绝不伪造语义总结） */
export function buildMechanicalTeachStarterMarkdown(input: {
  slug: string;
  title: string;
  traceUri: string;
  traceBody: string;
}): string {
  const stepLines = input.traceBody
    .split("\n")
    .filter((line) => /^(?:-\s+\[[^\]]+\]|\d+\.)\s+\*\*/.test(line.trim()));
  const bodyMd = [
    `# ${input.title}`,
    "",
    `> 来源于示教轨迹 \`${input.traceUri}\`（当前未配置模型，以下为原始录制步骤，请人工补充触发条件与说明后采纳）。`,
    "",
    "## 操作步骤",
    "",
    ...(stepLines.length > 0 ? stepLines : ["- （暂未记录操作步骤）"]),
    "",
    "## 降级与核验",
    "",
    "- 目标页面或接口变更时，请按步骤说明人工核对并更新本技能文档。",
  ].join("\n");
  return buildSkillMarkdown({
    slug: input.slug,
    name: input.title,
    description: `由示教录制生成的技能草稿：${input.title}`,
    injectMode: "on_demand",
    triggerScenarios: [`需要执行「${input.title}」时`],
    bodyMd,
  });
}

function extractJsonObject(rawText: string): unknown | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  let jsonText = trimmed;
  const fenced = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/i);
  if (fenced?.[1]) {
    jsonText = fenced[1].trim();
  } else {
    const startObj = trimmed.indexOf("{");
    const endObj = trimmed.lastIndexOf("}");
    if (startObj < 0 || endObj <= startObj) return null;
    jsonText = trimmed.slice(startObj, endObj + 1);
  }
  try {
    return JSON.parse(jsonText);
  } catch {
    return null;
  }
}

export function buildTeachDraftPrompt(input: {
  traceUri: string;
  title: string;
  skillSlug: string;
  traceBody: string;
  existingSkillBody?: string | null;
  nowIso: string;
}): { system: string; user: string } {
  const system = [
    "你是 PiPa 的示教技能提炼分析器（只读分析模式）。",
    "职责：根据用户录制的示教操作轨迹，总结并起草一份清晰、结构化、可复用的开源 SKILL.md 技能文档草稿。",
    "要求：",
    "1. 总结触发场景（triggerScenarios）、输入参数、操作步骤与预期结果；",
    "2. 若轨迹中含稳定 HTTP API 或确定性步骤，可在正文附带可执行示例；",
    "3. 补充目标改版时的降级步骤；",
    "4. contentMd 必须包含合法 YAML frontmatter（slug / name / description / injectMode / triggerScenarios）与 Markdown 正文；",
    "5. 若提供了现有同名技能，请保留仍有效的内容并输出合并后的完整新文档。",
    `严格只输出 JSON 对象，不要附加解释：{"slug":"${input.skillSlug}","name":"...","description":"...","injectMode":"on_demand","triggerScenarios":["..."],"contentMd":"---\\nslug: ...\\n---\\n\\n# ..."}`,
  ].join("\n");

  const user = JSON.stringify(
    {
      nowIso: input.nowIso,
      traceUri: input.traceUri,
      title: input.title,
      suggestedSlug: input.skillSlug,
      traceBody: input.traceBody.slice(0, 12000),
      existingSkillBody: input.existingSkillBody ? input.existingSkillBody.slice(0, 8000) : null,
    },
    null,
    2,
  );
  return { system, user };
}

export function parseTeachDraftModelOutput(
  rawText: string,
  fallback: { slug: string; title: string },
): {
  slug: string;
  name: string;
  description: string;
  injectMode: "on_demand" | "always";
  triggerScenarios: string[];
  contentMd: string;
} | null {
  const parsed = extractJsonObject(rawText);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  const contentRaw =
    typeof rec.contentMd === "string"
      ? rec.contentMd
      : typeof rec.content_md === "string"
        ? rec.content_md
        : "";
  if (!contentRaw.trim()) return null;

  const rawSlug = typeof rec.slug === "string" && rec.slug.trim() ? rec.slug : fallback.slug;
  const rawName = typeof rec.name === "string" && rec.name.trim() ? rec.name : fallback.title;
  const rawDesc = typeof rec.description === "string" ? rec.description.trim() : "";
  const rawMode = rec.injectMode === "always" || rec.inject_mode === "always" ? "always" : "on_demand";
  const rawScenarios = Array.isArray(rec.triggerScenarios)
    ? rec.triggerScenarios
    : Array.isArray(rec.trigger_scenarios)
      ? rec.trigger_scenarios
      : [];
  const triggerScenarios = rawScenarios
    .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    .map((s) => s.trim());

  const doc = parseSkillMarkdown(contentRaw, {
    slug: rawSlug,
    name: rawName,
    description: rawDesc,
    injectMode: rawMode,
    triggerScenarios,
  });
  return {
    slug: doc.slug,
    name: doc.name,
    description: doc.description,
    injectMode: doc.injectMode,
    triggerScenarios: doc.triggerScenarios,
    contentMd: doc.fullMd,
  };
}

export function buildSkillDistillPrompt(input: {
  evidence: SkillDistillEvidenceBundle;
  existingSkills: Array<{
    uri: string;
    slug: string;
    rev: number;
    versionToken?: string;
    body: string;
  }>;
  dismissedHints: Array<{
    slug: string;
    targetUri: string;
    title: string;
    sourceRefs: string[];
    fingerprint: string;
  }>;
  nowIso: string;
}): { system: string; user: string } {
  const system = [
    "你是 PiPa 的闲时技能沉淀分析器（只读分析模式）。",
    "职责：扫描近期多次成功完成的相似任务（taskRuns）与示教轨迹（bb://scratch/demo-*.md），由你判断是否存在具备长期复用价值、值得沉淀为 SKILL.md 的工作流。",
    "规则：",
    "- 仅在存在清晰可复用流程（如多次相似任务或明确示教轨迹）时才生成提案；偶发一次性任务请返回 {\"proposals\": []}。",
    "- 每条提案必须指定合法 ASCII slug（仅小写字母、数字、短横线、下划线，长度 1-64）。",
    "- 每条提案必须在 sourceRefs 中列出真实来源 ID（taskRun id 或 bb://scratch/demo-* URI）。",
    "- 若与已忽略的历史提案（previouslyDismissed）重复，请不要重复提出。",
    "- contentMd 必须包含合法 YAML frontmatter（slug / name / description / injectMode / triggerScenarios）与清晰 Markdown 正文。",
    `严格只输出 JSON 对象，不要附加解释：{"proposals":[{"slug":"...","name":"...","description":"...","triggerScenarios":["..."],"injectMode":"on_demand","rationale":"...","contentMd":"---\\nslug: ...\\n---\\n\\n# ...","sourceRefs":["..."]}]}`,
  ].join("\n");

  const user = JSON.stringify(
    {
      nowIso: input.nowIso,
      existingSkills: input.existingSkills.map((s) => ({
        uri: s.uri,
        slug: s.slug,
        rev: s.rev,
        versionToken: s.versionToken,
        body: s.body.slice(0, 4096),
      })),
      previouslyDismissed: input.dismissedHints,
      recentEvidence: {
        windowStartMs: input.evidence.windowStartMs,
        windowEndMs: input.evidence.windowEndMs,
        completedTaskRuns: input.evidence.taskRuns,
        teachTraces: input.evidence.teachTraces.map((t) => ({
          ...t,
          body: t.body.slice(0, 4096),
        })),
      },
    },
    null,
    2,
  );
  return { system, user };
}

/** 仅做 JSON 提取与结构校验，不做任何语义打分 */
export function parseSkillDistillModelOutput(rawText: string): {
  proposals: CandidateSkillProposal[];
  invalidCount: number;
} {
  const trimmed = rawText.trim();
  if (!trimmed) return { proposals: [], invalidCount: 0 };
  const parsed = extractJsonObject(trimmed);
  if (parsed === null) {
    // 非 JSON 纯文本（例如占位/脚本模型回复）视为无有效提案，避免阻塞主记忆提炼管线
    return { proposals: [], invalidCount: 0 };
  }

  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { proposals?: unknown }).proposals)
      ? (parsed as { proposals: unknown[] }).proposals
      : null;
  if (!rawList) return { proposals: [], invalidCount: 1 };

  const proposals: CandidateSkillProposal[] = [];
  let invalidCount = 0;

  for (const entry of rawList) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      invalidCount += 1;
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const rawSlug = typeof rec.slug === "string" ? rec.slug.trim() : "";
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    const description = typeof rec.description === "string" ? rec.description.trim() : "";
    const rationale = typeof rec.rationale === "string" ? rec.rationale.trim() : "";
    const contentRaw =
      typeof rec.contentMd === "string"
        ? rec.contentMd
        : typeof rec.content_md === "string"
          ? rec.content_md
          : "";
    const rawScenarios = Array.isArray(rec.triggerScenarios)
      ? rec.triggerScenarios
      : Array.isArray(rec.trigger_scenarios)
        ? rec.trigger_scenarios
        : [];
    const triggerScenarios = [
      ...new Set(
        rawScenarios
          .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
          .map((s) => s.trim()),
      ),
    ];
    const rawRefs = Array.isArray(rec.sourceRefs)
      ? rec.sourceRefs
      : Array.isArray(rec.source_refs)
        ? rec.source_refs
        : null;
    const sourceRefs = rawRefs
      ? [...new Set(rawRefs.filter((r): r is string => typeof r === "string" && r.trim().length > 0).map((r) => r.trim()))]
      : [];
    const injectMode: "on_demand" | "always" =
      rec.injectMode === "always" || rec.inject_mode === "always" ? "always" : "on_demand";

    if (!rawSlug || !name || !rationale || !contentRaw.trim() || sourceRefs.length === 0) {
      invalidCount += 1;
      continue;
    }

    try {
      const parsedDoc = parseSkillMarkdown(contentRaw, {
        slug: rawSlug,
        name,
        description,
        injectMode,
        triggerScenarios,
      });
      proposals.push({
        slug: parsedDoc.slug,
        name: parsedDoc.name,
        description: parsedDoc.description || description,
        triggerScenarios: parsedDoc.triggerScenarios.length > 0 ? parsedDoc.triggerScenarios : triggerScenarios,
        injectMode: parsedDoc.injectMode,
        rationale,
        contentMd: parsedDoc.fullMd,
        sourceRefs,
      });
    } catch {
      invalidCount += 1;
    }
  }

  return { proposals, invalidCount };
}

/** 原子写入 bb://skills/<slug>.md（含 OCC 校验）并同步 upsert 到 skills 表及可选角色绑定 */
export async function approveSkillDocument(input: {
  bb: UnifiedBlackboard;
  agents: AgentConfigService;
  slug: string;
  name: string;
  description?: string;
  injectMode?: "on_demand" | "always";
  contentMd: string;
  expectedVersion?: string;
  bindRoleIds?: string[];
  message?: string;
  actor?: "human" | "agent";
}): Promise<TeachApproveResult> {
  if (input.actor === "agent") {
    throw new Error("FORBIDDEN_AGENT_APPROVE_SKILL：严禁 Agent 自行采纳写入技能库，必须由人审确认");
  }

  const normalizedSlug = normalizeSkillSlug(input.slug);
  const targetUri = normalizeBbUri(buildSkillDocUri(normalizedSlug));
  const parsedDoc = parseSkillMarkdown(input.contentMd, {
    slug: normalizedSlug,
    name: input.name,
    description: input.description,
    injectMode: input.injectMode,
  });
  const finalSlug = normalizeSkillSlug(input.slug || parsedDoc.slug);
  const finalUri = buildSkillDocUri(finalSlug);
  const finalName = input.name.trim() || parsedDoc.name;
  const finalDescription = input.description !== undefined ? input.description.trim() : parsedDoc.description;
  const finalInjectMode = input.injectMode ?? parsedDoc.injectMode;
  const expectedVersion = input.expectedVersion?.trim() || "new";

  const writeRes = await input.bb.write({
    uri: finalUri,
    title: finalName,
    body: parsedDoc.fullMd,
    tags: ["skill", `skill:${finalSlug}`],
    ifVersion: expectedVersion,
    updatedBy: "human",
    message: input.message ?? `采纳技能文档：${finalName}`,
  });

  if (!writeRes.ok) {
    const conflict = buildVersionConflictPayload(writeRes);
    return {
      ok: false,
      conflict: true,
      code: "VERSION_CONFLICT",
      uri: finalUri,
      expectedVersion,
      currentVersion: conflict.current_version,
      latestRev: writeRes.latestRev,
      updatedBy: writeRes.updatedBy,
      latestBodyPreview: conflict.latest_body_preview,
      latestDiffLines: diffMarkdownLines(writeRes.latestBody, parsedDoc.fullMd),
    };
  }

  const existingSkills = await input.agents.listSkills();
  const matchedSkill = existingSkills.find((s) => s.slug === finalSlug);
  const skill: Skill = await input.agents.upsertSkill({
    id: matchedSkill?.id,
    slug: finalSlug,
    name: finalName,
    description: finalDescription,
    contentMd: parsedDoc.fullMd,
    injectMode: finalInjectMode,
    sourceUri: finalUri,
    enabled: true,
  });

  const bindIds = [...new Set((input.bindRoleIds ?? []).map((id) => id.trim()).filter(Boolean))];
  for (const roleId of bindIds) {
    const role = await input.agents.getRole(roleId);
    if (!role) continue;
    if (!role.skillIds.includes(skill.id)) {
      await input.agents.upsertRole({
        id: role.id,
        skillIds: [...role.skillIds, skill.id],
      });
    }
  }

  return {
    ok: true,
    uri: finalUri,
    entry: {
      ...writeRes.entry,
      versionToken: writeRes.entry.versionToken ?? formatVersionToken(writeRes.entry.rev, writeRes.entry.contentHash),
    },
    skill,
  };
}

export class TeachRecorderService {
  private readonly bb: UnifiedBlackboard;
  private readonly now: () => number;

  constructor(bb: UnifiedBlackboard, now: () => number = () => Date.now()) {
    this.bb = bb;
    this.now = now;
  }

  private renderTrace(session: TeachTraceSession): string {
    const lines = [
      `# 示教轨迹：${session.title}`,
      "",
      `- trace_id: ${session.id}`,
      `- project_id: ${session.projectId}`,
      `- suggested_skill_uri: bb://skills/${session.skillSlug}.md`,
      "",
      "## 操作步骤",
      "",
    ];
    if (session.steps.length === 0) {
      lines.push("（等待录制操作步骤...）");
    } else {
      session.steps.forEach((s, idx) => {
        const parts = [`${idx + 1}. **${s.kind}**`];
        if (s.target) parts.push(`\`${s.target}\``);
        if (s.value) parts.push(`= ${JSON.stringify(s.value)}`);
        if (s.detail) parts.push(`— ${s.detail}`);
        lines.push(parts.join(" "));
      });
    }
    return lines.join("\n");
  }

  async start(input: { title: string; projectId: string; id?: string }): Promise<TeachTraceSession> {
    const id = input.id ?? ulid().toLowerCase();
    const skillSlug = slugify(input.title);
    const traceUri = `bb://scratch/demo-${id}.md`;
    const session: TeachTraceSession = {
      id,
      title: input.title,
      skillSlug,
      projectId: input.projectId,
      traceUri,
      steps: [],
    };
    await this.bb.write({
      uri: traceUri,
      title: `示教轨迹：${input.title}`,
      body: this.renderTrace(session),
      tags: ["scratch", "teach-trace", `project:${input.projectId}`],
      updatedBy: "human",
    });
    return session;
  }

  async listTraces(limit = 30): Promise<TeachTraceSummary[]> {
    const summaries = await this.bb.list({ prefix: "bb://scratch/demo-", limit });
    const out: TeachTraceSummary[] = [];
    for (const s of summaries) {
      const read = await this.bb.read(s.uri);
      if (!read) continue;
      out.push(
        parseTeachTraceMeta(
          read.entry.uri,
          read.entry.title,
          read.entry.body,
          read.entry.rev,
          read.entry.updatedAt,
        ),
      );
    }
    return out;
  }

  async appendStep(traceUri: string, step: TeachStep): Promise<{ uri: string; rev: number }> {
    const existing = await this.bb.read(traceUri);
    if (!existing) {
      throw new Error(`未找到示教轨迹：${traceUri}`);
    }
    const ts = step.ts ?? this.now();
    const parts = [`- [${new Date(ts).toISOString()}] **${step.kind}**`];
    if (step.target) parts.push(`\`${step.target}\``);
    if (step.value) parts.push(`= ${JSON.stringify(step.value)}`);
    if (step.detail) parts.push(`— ${step.detail}`);

    const nextBody = `${existing.entry.body.replace("（等待录制操作步骤...）", "").trimEnd()}\n${parts.join(" ")}\n`;
    const res = await this.bb.write({
      uri: traceUri,
      title: existing.entry.title,
      body: nextBody,
      tags: existing.entry.tags,
      expectedRev: existing.entry.rev,
      updatedBy: "human",
    });
    if (!res.ok) {
      throw new Error(`写入示教步骤冲突：${traceUri}`);
    }
    return { uri: res.entry.uri, rev: res.entry.rev };
  }

  /** 结束录制并生成投递给普通 Focus 的 AI-Native 技能提炼指令 */
  buildDistillPrompt(input: { traceUri: string; title: string; skillSlug?: string }): {
    traceUri: string;
    skillUri: string;
    prompt: string;
  } {
    const slug = input.skillSlug ?? slugify(input.title);
    const skillUri = `bb://skills/${slug}.md`;
    const prompt = [
      `用户刚演示完成了一个可复用流程「${input.title}」，原始操作轨迹保存在 ${input.traceUri}。`,
      `请调用 bb_read 读取该轨迹，并将其提炼为一份清晰可复用的技能文档写入 ${skillUri}（标签包含 "skill"）：`,
      `1. 总结触发条件、输入参数与预期结果；`,
      `2. 若可由简洁的 HTTP API 或确定性脚本稳定复现，请在文档中附带可执行代码段；`,
      `3. 写明若未来目标页面/接口改版时的降级操作步骤。`,
    ].join("\n");
    return { traceUri: input.traceUri, skillUri, prompt };
  }

  /** 人工审阅编辑示教草稿后，按 OCC 原子写入 bb://skills/<slug>.md 并同步注册为可绑定技能 */
  async approveSkill(
    input: TeachApproveInput,
    agents: AgentConfigService,
  ): Promise<TeachApproveResult> {
    return approveSkillDocument({
      bb: this.bb,
      agents,
      slug: input.slug,
      name: input.name,
      description: input.description,
      injectMode: input.injectMode,
      contentMd: input.contentMd,
      expectedVersion: input.expectedVersion,
      bindRoleIds: input.bindRoleIds,
      actor: input.actor,
      message: input.traceUri
        ? `采纳示教录制技能（来源：${input.traceUri}）`
        : `采纳示教录制技能：${input.name}`,
    });
  }
}
