// 项目（含 goal_revision 与人手改优先活简报）、任务（done 永远归人拍板）与 Now 首页聚合快照
import type {
  ActionGate,
  ActorKind,
  ExecutionReceipt,
  DispatchMode,
  NowSnapshot,
  Project,
  ProjectFields,
  ProjectStatus,
  ReportAuditResult,
  ReportRecord,
  ReviewRule,
  ScheduleRecord,
  Task,
  TaskListFilter,
  TaskStatus,
  TaskStatusInput,
  TaskWaitReason,
  BbWriteInput,
} from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import { ulid } from "ulid";
import type { MutationReceipt } from "./idempotency.ts";
import { originInsert } from "./origin-messages.ts";
import { buildOutboxInsertStatement } from "./outbox.ts";
import { retireRetries } from "./task-runs.ts";
import { normalizeBbUri, type UnifiedBlackboard } from "./blackboard.ts";
import {
  applyTextPatch,
  formatVersionToken,
  parseVersionToken,
  validateProgressiveMemoryWrite,
} from "./bb-memory.ts";

interface ProjectRow {
  id: string;
  slug: string;
  title: string;
  status: ProjectStatus;
  lead_role_id: string | null;
  description: string;
  instructions_md: string;
  charter_uri: string;
  pulse_text: string;
  goal_revision: number;
  updated_at: number;
}

interface TaskRow {
  id: string;
  project_id: string;
  title: string;
  status: TaskStatusInput;
  role_id: string | null;
  note: string;
  doc_uri: string;
  request_text: string;
  origin_message_id?: string | null;
  wait_reason?: TaskWaitReason | null;
  wait_summary?: string | null;
  last_failure_summary?: string | null;
  active_watch_count?: number | null;
  next_watch_at?: number | null;
  outcome_at: number | null;
  created_at: number;
  updated_at: number;
}

function rowToProject(r: ProjectRow): Project {
  return {
    id: r.id,
    slug: r.slug,
    title: r.title,
    status: r.status,
    leadRoleId: r.lead_role_id,
    description: r.description,
    instructionsMd: r.instructions_md,
    charterUri: r.charter_uri,
    pulseText: r.pulse_text,
    goalRevision: r.goal_revision ?? 1,
    updatedAt: r.updated_at,
  };
}

function taskStatus(status: TaskStatusInput): TaskStatus {
  if (status === "open") return "todo";
  if (status === "running") return "doing";
  if (!["todo", "doing", "waiting", "in_review", "done", "cancelled"].includes(status)) {
    throw new Error("无效任务状态");
  }
  return status;
}

function rowToTask(r: TaskRow): Task {
  return {
    id: r.id,
    projectId: r.project_id,
    title: r.title,
    status: taskStatus(r.status),
    roleId: r.role_id,
    note: r.note,
    docUri: r.doc_uri,
    requestText: r.request_text ?? "",
    originMessageId: r.origin_message_id ?? null,
    waitReason: r.wait_reason ?? null,
    waitSummary: r.wait_summary ?? null,
    lastFailureSummary: r.last_failure_summary ?? null,
    ...(r.active_watch_count !== undefined
      ? { activeWatchCount: Number(r.active_watch_count ?? 0) }
      : {}),
    ...(r.next_watch_at !== undefined
      ? { nextWatchAt: r.next_watch_at != null ? Number(r.next_watch_at) : null }
      : {}),
    outcomeAt: r.outcome_at ?? null,
    createdAt: r.created_at ?? r.updated_at,
    updatedAt: r.updated_at,
  };
}

export function slugify(input: string): string {
  const ascii = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return ascii || `proj-${ulid().slice(-6).toLowerCase()}`;
}

/**
 * 项目活简报人手改段落优先合并：
 * - 以二级标题 `## <section>` 划分段落
 * - 当现有文档中包含 `<!-- human-locked -->` 或标题为「已确认决定」且由人手改过时，
 *   Bot 自动更新不得覆盖这些人工段落，而是原样保留人工段落，仅更新讨论建议/待拍板等其他段落。
 */
export function mergeCharterWithHumanPriority(
  existingMd: string,
  proposedMd: string,
  existingUpdatedBy: string,
): { merged: string; preservedSections: string[] } {
  const parseSections = (md: string) => {
    const lines = md.split("\n");
    const preamble: string[] = [];
    const sections: Array<{ heading: string; body: string[] }> = [];
    let current: { heading: string; body: string[] } | null = null;
    for (const line of lines) {
      if (line.startsWith("## ")) {
        current = { heading: line.slice(3).trim(), body: [] };
        sections.push(current);
      } else if (current) {
        current.body.push(line);
      } else {
        preamble.push(line);
      }
    }
    return { preamble, sections };
  };

  const cur = parseSections(existingMd);
  const next = parseSections(proposedMd);
  const isHumanAuthored = existingUpdatedBy === "human";

  const curMap = new Map(cur.sections.map((s) => [s.heading, s]));
  const preservedSections: string[] = [];
  const outSections: Array<{ heading: string; body: string[] }> = [];
  const seen = new Set<string>();

  for (const s of next.sections) {
    seen.add(s.heading);
    const prev = curMap.get(s.heading);
    const prevText = prev?.body.join("\n") ?? "";
    const isLocked =
      Boolean(prev) &&
      (prevText.includes("<!-- human-locked -->") ||
        (isHumanAuthored && (s.heading.includes("已确认决定") || s.heading.includes("目标"))));
    if (isLocked && prev) {
      preservedSections.push(s.heading);
      outSections.push(prev);
    } else {
      outSections.push(s);
    }
  }

  // 保留原简报中带 human-locked 但提案遗漏的章节
  for (const prev of cur.sections) {
    if (seen.has(prev.heading)) continue;
    if (prev.body.join("\n").includes("<!-- human-locked -->") || isHumanAuthored) {
      preservedSections.push(prev.heading);
      outSections.push(prev);
    }
  }

  const parts: string[] = [];
  const preambleText = (next.preamble.length > 0 ? next.preamble : cur.preamble).join("\n").trimEnd();
  if (preambleText) parts.push(preambleText);
  for (const s of outSections) {
    parts.push(`## ${s.heading}\n${s.body.join("\n").replace(/^\n+/, "")}`.trimEnd());
  }
  return { merged: `${parts.join("\n\n")}\n`, preservedSections };
}

function defaultProjectCharter(title: string): string {
  return [
    `# ${title}`,
    "",
    "## 目标",
    "待补充。",
    "",
    "## 已确认决定",
    "<!-- human-locked -->",
    "- （此处由人类确认或手改，Bot 不可覆盖）",
    "",
    "## 讨论建议",
    "- 暂无。",
    "",
    "## 待拍板",
    "- 暂无。",
    "",
  ].join("\n");
}

function safeParseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class WorkspaceService {
  private readonly db: UnifiedDB;
  private readonly bb: UnifiedBlackboard;
  private readonly now: () => number;

  constructor(db: UnifiedDB, bb: UnifiedBlackboard, now: () => number = () => Date.now()) {
    this.db = db;
    this.bb = bb;
    this.now = now;
  }

  // 保留既有项目主键、slug 与文档路径，避免旧日程、外部接入和引用失效。
  async ensureEvergreenProject(): Promise<Project> {
    return (await this.getProjectBySlug("personal-ops")) ?? this.createProject({
      id: "personal-ops", slug: "personal-ops", title: "通用项目",
    });
  }

  private async leadId(ref?: string | null): Promise<string | null> {
    if (ref == null || ref === "") return null;
    if (typeof ref !== "string") throw new Error("主管必须指定角色 ID 或 slug");
    ref = ref.trim();
    if (!ref) return null;
    const role = await this.db.first<{ id: string; enabled: number }>(
      `SELECT id,enabled FROM agent_roles WHERE id=? OR slug=? ORDER BY id=? DESC LIMIT 1`,
      [ref, ref, ref],
    );
    if (!role?.enabled) throw new Error("项目主管角色不存在或已停用");
    return role.id;
  }

  private checkProject(input: ProjectFields) {
    if (input.title !== undefined && !input.title.trim()) throw new Error("项目名称不能为空");
    if (input.status !== undefined && !["active", "paused", "archived"].includes(input.status))
      throw new Error("项目状态无效");
    for (const value of [input.description, input.instructionsMd, input.pulseText]) {
      if (value !== undefined && typeof value !== "string") throw new Error("项目说明、指令与动态必须是文本");
    }
  }

  async createProject(input: ProjectFields & {
    id?: string;
    slug?: string;
    title: string;
    charterMd?: string;
    updatedBy?: string;
  }): Promise<Project> {
    this.checkProject(input);
    const lead = await this.leadId(input.leadRoleId);
    const id = input.id ?? ulid();
    const slug = input.slug ? slugify(input.slug) : slugify(input.title);
    const charterUri = `bb://projects/${slug}/charter.md`;
    const ts = this.now();

    await this.db.batch([{
      sql: `INSERT INTO projects (id, slug, title, status, charter_uri, pulse_text, goal_revision,
             updated_at, lead_role_id, description, instructions_md)
            VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      params: [id, slug, input.title, input.status ?? "active", charterUri, input.pulseText ?? "",
        ts, lead, input.description ?? "", input.instructionsMd ?? ""],
    }, {
      sql: `INSERT INTO chat_threads(id,scope,project_id,title,is_default,created_at)
            VALUES (?,?,?,'项目对话',1,?)`,
      params: [`project:${id}`, `project:${id}`, id, ts],
    }]);

    const charterBody = input.charterMd ?? defaultProjectCharter(input.title);
    await this.bb.write(
      {
        uri: charterUri,
        title: `${input.title} · 项目简报`,
        body: charterBody,
        tags: ["charter", `project:${slug}`],
        projectId: id,
        docKind: "charter",
        updatedBy: input.updatedBy ?? "system",
        message: "初始化项目活简报",
      },
      `project:${id}`,
    );

    return (await this.getProject(id))!;
  }

  async updateProject(
    id: string,
    patch: ProjectFields & { bumpGoalRevision?: boolean },
  ): Promise<Project | null> {
    const cur = await this.getProject(id);
    if (!cur) return null;
    const ts = this.now();
    this.checkProject(patch);
    const lead = patch.leadRoleId === undefined ? cur.leadRoleId : await this.leadId(patch.leadRoleId);
    const nextGoalRev = patch.bumpGoalRevision ? cur.goalRevision + 1 : cur.goalRevision;
    await this.db.run(
      `UPDATE projects
       SET title = ?, status = ?, pulse_text = ?, goal_revision = ?, updated_at = ?,
           lead_role_id = ?, description = ?, instructions_md = ?
       WHERE id = ?`,
      [
        patch.title ?? cur.title,
        patch.status ?? cur.status,
        patch.pulseText ?? cur.pulseText,
        nextGoalRev,
        ts,
        lead,
        patch.description ?? cur.description,
        patch.instructionsMd ?? cur.instructionsMd,
        id,
      ],
    );
    return this.getProject(id);
  }

  /** 工具和后续 Bridge 共用同一入口。先规范化再检查前缀，合并与落盘间由版本锁保护。 */
  async writeAgentDoc(input: BbWriteInput, target?: string, readonlyPrefixes: readonly string[] = []) {
    const uri = normalizeBbUri(input.uri);
    for (const prefix of ["bb://profile/policies.yaml", ...readonlyPrefixes]) {
      if (uri.startsWith(prefix)) throw new Error(`FORBIDDEN_AGENT_WRITE：物理只读保护，禁止写入 ${prefix}`);
    }
    const write = { ...input, uri };
    if (write.ifVersion !== undefined) {
      parseVersionToken(write.ifVersion);
    }
    const cur = (await this.bb.read(uri))?.entry;
    const isNew = !cur;
    const { warnings } = validateProgressiveMemoryWrite({
      uri,
      body: input.body,
      isNew,
    });
    let preservedSections: string[] = [];
    if (uri.endsWith("/charter.md") || uri.startsWith("bb://plans/")) {
      if (write.ifVersion === undefined) {
        write.expectedRev ??= cur?.rev ?? 0;
      }
      if (cur) {
        // 后续多轮 Agent 写入也不能抹掉最后一次人工决定。
        const human = await this.db.first(
          "SELECT 1 FROM bb_revisions WHERE uri=? AND updated_by='human' LIMIT 1", [uri],
        );
        const merged = mergeCharterWithHumanPriority(cur.body, input.body, human ? "human" : cur.updatedBy);
        write.body = merged.merged;
        write.projectId = cur.projectId;
        preservedSections = merged.preservedSections;
      }
    }
    const result = await this.bb.write(write, target);
    if (result.ok && warnings.length > 0) {
      return { result: { ...result, warnings }, preservedSections, warnings };
    }
    return { result, preservedSections, warnings };
  }

  /** Agent 原子追加写入：统一走 writeAgentDoc 守卫（只读前缀 + 活简报保护 + OCC + 渐进记忆校验） */
  async appendAgentDoc(
    input: {
      uri: string;
      content: string;
      ifVersion?: string;
      expectedRev?: number;
      projectId?: string | null;
      message?: string;
      updatedBy: string;
    },
    target?: string,
    readonlyPrefixes: readonly string[] = [],
  ) {
    const uri = normalizeBbUri(input.uri);
    for (const prefix of ["bb://profile/policies.yaml", ...readonlyPrefixes]) {
      if (uri.startsWith(prefix)) throw new Error(`FORBIDDEN_AGENT_WRITE：物理只读保护，禁止写入 ${prefix}`);
    }
    if (input.ifVersion === undefined && input.expectedRev === undefined) {
      throw new Error("VERSION_REQUIRED：写入黑板必须提供 if_version（新建传 \"new\"）或兼容参数 expected_rev");
    }
    const parsed = input.ifVersion !== undefined ? parseVersionToken(input.ifVersion) : null;
    const cur = (await this.bb.read(uri))?.entry;
    if (!cur) {
      const expectsExisting =
        (parsed !== null && parsed.kind === "version") ||
        (input.expectedRev !== undefined && input.expectedRev !== 0);
      if (expectsExisting) {
        return {
          result: {
            ok: false as const,
            conflict: true as const,
            uri,
            latestRev: 0,
            latestBody: "",
            updatedBy: "",
            expectedVersion: input.ifVersion ?? `v${input.expectedRev}`,
            currentVersion: "new",
          },
          preservedSections: [] as string[],
          warnings: [] as string[],
        };
      }
      return this.writeAgentDoc(
        {
          uri,
          body: input.content,
          ifVersion: input.ifVersion,
          expectedRev: input.expectedRev,
          projectId: input.projectId,
          message: input.message ?? "追加创建",
          updatedBy: input.updatedBy,
        },
        target,
        readonlyPrefixes,
      );
    }
    const currentVersion = cur.versionToken ?? formatVersionToken(cur.rev, cur.contentHash);
    const mismatch =
      (parsed !== null &&
        (parsed.kind === "new" ||
          cur.rev !== parsed.rev ||
          !cur.contentHash.toLowerCase().startsWith(parsed.hashPrefix))) ||
      (input.expectedRev !== undefined && cur.rev !== input.expectedRev);
    if (mismatch) {
      return {
        result: {
          ok: false as const,
          conflict: true as const,
          uri,
          latestRev: cur.rev,
          latestBody: cur.body,
          updatedBy: cur.updatedBy,
          expectedVersion: input.ifVersion ?? `v${input.expectedRev}`,
          currentVersion,
          updatedAt: cur.updatedAt,
        },
        preservedSections: [] as string[],
        warnings: [] as string[],
      };
    }
    const nextBody =
      cur.body.length === 0
        ? input.content
        : cur.body.endsWith("\n")
          ? `${cur.body}${input.content}`
          : `${cur.body}\n${input.content}`;
    return this.writeAgentDoc(
      {
        uri,
        body: nextBody,
        ifVersion: input.ifVersion,
        expectedRev: input.expectedRev,
        projectId: input.projectId ?? cur.projectId,
        message: input.message ?? "追加内容",
        updatedBy: input.updatedBy,
      },
      target,
      readonlyPrefixes,
    );
  }

  /** Agent 局部精确替换：先验版本再验唯一命中，统一走 writeAgentDoc 守卫 */
  async patchAgentDoc(
    input: {
      uri: string;
      oldText: string;
      newText: string;
      replaceAll?: boolean;
      ifVersion?: string;
      expectedRev?: number;
      projectId?: string | null;
      message?: string;
      updatedBy: string;
    },
    target?: string,
    readonlyPrefixes: readonly string[] = [],
  ) {
    const uri = normalizeBbUri(input.uri);
    for (const prefix of ["bb://profile/policies.yaml", ...readonlyPrefixes]) {
      if (uri.startsWith(prefix)) throw new Error(`FORBIDDEN_AGENT_WRITE：物理只读保护，禁止写入 ${prefix}`);
    }
    if (input.ifVersion === undefined && input.expectedRev === undefined) {
      throw new Error("VERSION_REQUIRED：局部替换必须提供 if_version 或兼容参数 expected_rev");
    }
    const parsed = input.ifVersion !== undefined ? parseVersionToken(input.ifVersion) : null;
    const cur = (await this.bb.read(uri))?.entry;
    if (!cur) {
      throw new Error(`PATCH_TARGET_NOT_FOUND：文档不存在（${uri}）`);
    }
    const currentVersion = cur.versionToken ?? formatVersionToken(cur.rev, cur.contentHash);
    const mismatch =
      (parsed !== null &&
        (parsed.kind === "new" ||
          cur.rev !== parsed.rev ||
          !cur.contentHash.toLowerCase().startsWith(parsed.hashPrefix))) ||
      (input.expectedRev !== undefined && cur.rev !== input.expectedRev);
    if (mismatch) {
      return {
        result: {
          ok: false as const,
          conflict: true as const,
          uri,
          latestRev: cur.rev,
          latestBody: cur.body,
          updatedBy: cur.updatedBy,
          expectedVersion: input.ifVersion ?? `v${input.expectedRev}`,
          currentVersion,
          updatedAt: cur.updatedAt,
        },
        preservedSections: [] as string[],
        warnings: [] as string[],
      };
    }
    const nextBody = applyTextPatch(cur.body, input.oldText, input.newText, input.replaceAll);
    return this.writeAgentDoc(
      {
        uri,
        body: nextBody,
        ifVersion: input.ifVersion,
        expectedRev: input.expectedRev,
        projectId: input.projectId ?? cur.projectId,
        message: input.message ?? "局部替换",
        updatedBy: input.updatedBy,
      },
      target,
      readonlyPrefixes,
    );
  }

  /** 更新项目活简报：人类写入时直接落盘并可递增 goal_revision；Agent 写入时自动保护人工锁定段落 */
  async updateProjectCharter(input: {
    projectId: string;
    body: string;
    actor: ActorKind;
    updatedBy?: string;
    bumpGoalRevision?: boolean;
    message?: string;
  }): Promise<{ uri: string; rev: number; preservedSections: string[]; goalRevision: number }> {
    const proj = await this.getProject(input.projectId);
    if (!proj) throw new Error(`未找到项目：${input.projectId}`);

    const write: BbWriteInput = {
      uri: proj.charterUri, title: `${proj.title} · 项目简报`, body: input.body,
      tags: ["charter", `project:${proj.slug}`], projectId: proj.id, docKind: "charter",
      updatedBy: input.updatedBy ?? input.actor,
      message: input.message ?? (input.actor === "human" ? "人工修订项目简报" : "更新项目活简报"),
    };
    const target = `project:${proj.id}`;
    const { result: res, preservedSections } = input.actor === "human"
      ? { result: await this.bb.write(write, target), preservedSections: [] }
      : await this.writeAgentDoc(write, target);
    if (!res.ok) {
      throw new Error(`更新项目简报发生版本冲突（latestRev=${res.latestRev}）`);
    }

    let goalRevision = proj.goalRevision;
    if (input.actor === "human" && input.bumpGoalRevision) {
      const updatedProj = await this.updateProject(proj.id, { bumpGoalRevision: true });
      goalRevision = updatedProj?.goalRevision ?? proj.goalRevision;
    }

    return {
      uri: res.entry.uri,
      rev: res.entry.rev,
      preservedSections,
      goalRevision,
    };
  }

  async getProject(id: string): Promise<Project | null> {
    const row = await this.db.first<ProjectRow>(`SELECT * FROM projects WHERE id = ?`, [id]);
    return row ? rowToProject(row) : null;
  }

  async getProjectBySlug(slug: string): Promise<Project | null> {
    const row = await this.db.first<ProjectRow>(`SELECT * FROM projects WHERE slug = ?`, [slug]);
    return row ? rowToProject(row) : null;
  }

  async listProjects(status?: ProjectStatus): Promise<Project[]> {
    const rows = status
      ? await this.db.query<ProjectRow>(
          `SELECT * FROM projects WHERE status = ? ORDER BY updated_at DESC`,
          [status],
        )
      : await this.db.query<ProjectRow>(`SELECT * FROM projects ORDER BY updated_at DESC`);
    return rows.map(rowToProject);
  }

  async createTask(input: {
    id?: string;
    projectId: string;
    title: string;
    status?: TaskStatusInput;
    roleId?: string | null;
    note?: string;
    docUri?: string;
    briefMd?: string;
    requestText?: string;
    originMessageId?: string | null;
    dispatch?: { mode: DispatchMode; mutationId: string; threadId: string; receipt?: MutationReceipt };
    waitReason?: TaskWaitReason | null;
    waitSummary?: string | null;
    lastFailureSummary?: string | null;
    outcomeAt?: number | null;
    updatedBy?: string;
    actor?: ActorKind;
  }): Promise<Task> {
    if (input.status === "done" && input.actor && input.actor !== "human") {
      throw new Error("FORBIDDEN_AGENT_DONE：done 终态仅允许人类确认，Agent 不可直接创建已完成任务");
    }
    const id = input.id ?? ulid();
    const proj = await this.getProject(input.projectId);
    if (!proj) throw new Error("任务所属项目不存在");
    const detailUri = `bb://projects/${proj.slug}/tasks/${id}.md`;
    const docUri = normalizeBbUri(input.docUri ?? detailUri);
    // 创建任务时附带的正文不能借用其他文档 URI 绕过写入守卫。
    if (input.actor === "agent" && input.briefMd && docUri !== detailUri) {
      throw new Error("FORBIDDEN_AGENT_WRITE：任务正文只能写入新任务的默认文档");
    }
    const ts = this.now();
    // 只对入口下单创建唤醒。模型工具内部建单绝不能递归派活。
    const dispatch = input.dispatch;
    const originId = dispatch ? `msg_${ulid()}` : input.originMessageId ?? null;
    const statements = dispatch && originId ? [originInsert({
      channel: "web", actorKind: "human", senderRef: "human:web", projectId: input.projectId,
      body: input.requestText || input.briefMd || input.title,
      idempotencyKey: `task-origin:${dispatch.mutationId}`,
    }, originId, ts)] : [];
    const row: TaskRow = {
      id, project_id: input.projectId, title: input.title, status: taskStatus(input.status ?? "todo"),
      role_id: input.roleId ?? null, note: input.note ?? "", doc_uri: docUri,
      request_text: input.requestText ?? "", origin_message_id: originId,
      wait_reason: input.waitReason ?? null, wait_summary: input.waitSummary ?? null,
      last_failure_summary: input.lastFailureSummary ?? null, outcome_at: input.outcomeAt ?? null,
      created_at: ts, updated_at: ts,
    };
    // 列名只来自上面的固定对象，输入值一律绑定。
    const columns = Object.keys(row);
    await this.db.batch([
      ...statements,
      {
        sql: `INSERT INTO tasks (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
        params: Object.values(row),
      },
      ...(dispatch && dispatch.mode !== "backlog_only" ? [buildOutboxInsertStatement({
        idempotencyKey: `task.dispatch:${id}`, eventType: "task.dispatch",
        target: dispatch.mode === "direct_worker" ? `worker:${input.roleId}` : dispatch.threadId,
        payload: { taskId: id, mode: dispatch.mode, threadId: dispatch.threadId, roleId: input.roleId },
        createdAt: ts,
      })] : []),
      ...(dispatch?.receipt ? [dispatch.receipt(rowToTask(row))] : []),
    ]);
    if (input.briefMd) {
      await this.bb.write(
        {
          uri: docUri,
          title: input.title,
          body: input.briefMd,
          tags: ["task", `project:${input.projectId}`],
          projectId: input.projectId,
          docKind: "task_detail",
          updatedBy: input.updatedBy ?? "system",
        },
        `project:${input.projectId}`,
      );
    }
    return (await this.getTask(id))!;
  }

  async updateTask(
    id: string,
    patch: {
      title?: string;
      status?: TaskStatusInput;
      roleId?: string | null;
      note?: string;
      docUri?: string;
      requestText?: string;
      originMessageId?: string | null;
      waitReason?: TaskWaitReason | null;
      waitSummary?: string | null;
      lastFailureSummary?: string | null;
      outcomeAt?: number | null;
    },
    actor: ActorKind = "human",
  ): Promise<Task | null> {
    const cur = await this.getTask(id);
    if (!cur) return null;
    const nextStatus = taskStatus(patch.status ?? cur.status);
    if (nextStatus === "done" && actor !== "human") {
      throw new Error(
        "FORBIDDEN_AGENT_DONE：物理安全边界规定 `done` 永远归人拍板，Agent 最多将任务推进至 `in_review`",
      );
    }
    // 原始意图引用一经绑定不可被 Agent 篡改或清空
    if (
      patch.originMessageId !== undefined &&
      cur.originMessageId &&
      patch.originMessageId !== cur.originMessageId &&
      actor !== "human"
    ) {
      throw new Error(
        `FORBIDDEN_ORIGIN_MUTATION：任务已绑定原始意图 ${cur.originMessageId}，禁止 Agent 篡改`,
      );
    }
    const ts = this.now();
    const nextOutcomeAt =
      patch.outcomeAt !== undefined
        ? patch.outcomeAt
        : nextStatus === "done" && actor === "human" && cur.outcomeAt === null
          ? ts
          : cur.outcomeAt;
    const closed = nextStatus === "done" || nextStatus === "cancelled";
    const roleId = patch.roleId !== undefined ? patch.roleId : cur.roleId;
    const nextOriginMessageId =
      patch.originMessageId !== undefined ? patch.originMessageId : cur.originMessageId ?? null;
    const nextWaitReason =
      patch.waitReason !== undefined ? patch.waitReason : closed ? null : cur.waitReason ?? null;
    const nextWaitSummary =
      patch.waitSummary !== undefined ? patch.waitSummary : closed ? null : cur.waitSummary ?? null;
    const nextLastFailureSummary =
      patch.lastFailureSummary !== undefined
        ? patch.lastFailureSummary
        : cur.lastFailureSummary ?? null;
    await this.db.batch([
      {
        sql: `UPDATE tasks
              SET title = ?, status = ?, role_id = ?, note = ?, doc_uri = ?, request_text = ?,
                  origin_message_id = ?, wait_reason = ?, wait_summary = ?, last_failure_summary = ?,
                  outcome_at = ?, updated_at = ?
              WHERE id = ?`,
        params: [
          patch.title ?? cur.title,
          nextStatus,
          roleId,
          patch.note ?? cur.note,
          patch.docUri ?? cur.docUri,
          patch.requestText ?? cur.requestText,
          nextOriginMessageId,
          nextWaitReason,
          nextWaitSummary,
          nextLastFailureSummary,
          nextOutcomeAt,
          ts,
          id,
        ],
      },
      ...(closed || roleId !== cur.roleId ? retireRetries(id, ts) : []),
      ...(closed ? [{
        sql: `UPDATE schedules SET status = 'completed', next_fire_at = NULL, updated_at = ?
              WHERE task_id = ? AND status = 'active'`,
        params: [ts, id],
      }, {
        sql: `UPDATE url_watches SET status = 'cancelled', next_check_at = NULL, last_check_outcome = 'task_closed', updated_at = ?
              WHERE task_id = ? AND status = 'active'`,
        params: [ts, id],
      }] : []),
    ]);
    return this.getTask(id);
  }

  /** API 层物理禁止 Agent 删除任务记录 */
  async deleteTask(id: string, actor: ActorKind): Promise<never> {
    if (actor !== "human") {
      throw new Error(`FORBIDDEN_AGENT_DELETE：物理安全边界禁止 Agent 删除任务记录（taskId=${id}）`);
    }
    throw new Error(
      `IMMUTABLE_ARCHIVE：任务记录属于长期审计账本，禁止物理删除（taskId=${id}），请将状态更新为 cancelled`,
    );
  }

  async getTask(id: string): Promise<Task | null> {
    const row = await this.db.first<TaskRow>(`SELECT * FROM tasks WHERE id = ?`, [id]);
    return row ? rowToTask(row) : null;
  }

  async listTasks(filter?: string | TaskListFilter): Promise<Task[]> {
    const f: TaskListFilter = typeof filter === "string" ? { projectId: filter } : (filter ?? {});
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (f.projectId) {
      clauses.push("t.project_id = ?");
      params.push(f.projectId);
    }
    if (f.roleId) {
      clauses.push("t.role_id = ?");
      params.push(f.roleId);
    }
    if (f.status !== undefined) {
      const list = (Array.isArray(f.status) ? f.status : [f.status]).map(taskStatus);
      if (list.length === 0) return [];
      clauses.push(`t.status IN (${list.map(() => "?").join(",")})`);
      params.push(...list);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limitSql =
      typeof f.limit === "number" && Number.isFinite(f.limit)
        ? `LIMIT ${Math.max(1, Math.min(1000, Math.trunc(f.limit)))}`
        : "";
    const rows = await this.db.query<TaskRow>(
      `SELECT t.*,
              COALESCE(w.active_watch_count, 0) AS active_watch_count,
              w.next_watch_at AS next_watch_at
       FROM tasks t
       LEFT JOIN (
         SELECT task_id, COUNT(*) AS active_watch_count, MIN(next_check_at) AS next_watch_at
         FROM url_watches
         WHERE status = 'active'
         GROUP BY task_id
       ) w ON w.task_id = t.id
       ${where}
       ORDER BY t.updated_at DESC ${limitSql}`,
      params,
    );
    return rows.map(rowToTask);
  }

  /** Now 首页单次快照查询：收窄仅需人工行动条目 + ActionGate 去重 + 后台脉冲摘要 */
  async nowSnapshot(opts?: { runnerOfflineAlertMs?: number; nowMs?: number }): Promise<NowSnapshot> {
    const nowMs = opts?.nowMs ?? this.now();
    const runnerOfflineAlertMs = opts?.runnerOfflineAlertMs ?? 30 * 60_000;
    const [
      evHead,
      bbHead,
      projects,
      candidateTasks,
      gateRows,
      schedRows,
      reportRows,
      ruleRows,
      receiptRows,
      bgCounts,
      holdingRow,
    ] = await Promise.all([
      this.db.first<{ seq: number | null }>(`SELECT MAX(seq) AS seq FROM events`),
      this.db.first<{ value: number }>(`SELECT value FROM meta_counters WHERE key = 'bb_seq'`),
      this.listProjects("active"),
      this.listTasks({ status: ["waiting", "in_review"], limit: 100 }),
      this.db.query<Record<string, unknown>>(
        `SELECT g.*, tr.task_id AS linked_task_id, t.title AS linked_task_title
         FROM action_gates g
         LEFT JOIN task_runs tr ON g.focus_id = 'run:' || tr.id
         LEFT JOIN tasks t ON t.id = tr.task_id
         WHERE g.status = 'pending'
         ORDER BY g.created_at DESC`,
      ),
      this.db.query<Record<string, unknown>>(
        `SELECT * FROM schedules WHERE status = 'active' ORDER BY next_fire_at ASC LIMIT 50`,
      ),
      this.db.query<Record<string, unknown>>(
        `SELECT * FROM reports WHERE status IN ('draft', 'in_review') ORDER BY period_end DESC LIMIT 30`,
      ),
      this.db.query<Record<string, unknown>>(
        `SELECT * FROM review_rules WHERE status = 'proposed' ORDER BY occurrences DESC, updated_at DESC LIMIT 30`,
      ),
      this.db.query<Record<string, unknown>>(
        `SELECT * FROM execution_receipts WHERE delivery_status = 'unknown_halt' ORDER BY updated_at DESC LIMIT 30`,
      ),
      this.db.first<{
        running_tasks: number;
        watching_tasks: number;
        runner_waiting_tasks: number;
      }>(
        `SELECT
           SUM(CASE WHEN status IN ('todo', 'doing') THEN 1 ELSE 0 END) AS running_tasks,
           SUM(CASE WHEN status = 'waiting' AND wait_reason = 'watch_url' THEN 1 ELSE 0 END) AS watching_tasks,
           SUM(CASE WHEN status = 'waiting' AND wait_reason = 'runner_offline' THEN 1 ELSE 0 END) AS runner_waiting_tasks
         FROM tasks`,
      ),
      this.db.first<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM concierge_held_updates WHERE flushed_at IS NULL`,
      ),
    ]);

    const gatedTaskIds = new Set<string>();
    for (const r of gateRows) {
      if (r.linked_task_id) gatedTaskIds.add(String(r.linked_task_id));
    }

    const pendingTasks = candidateTasks
      .filter((task) => {
        // 关联 pending ActionGate 的任务统一收口到审批卡片，不重复刷卡
        if (gatedTaskIds.has(task.id)) return false;
        if (task.status === "in_review") return true;
        if (task.status === "waiting") {
          if (task.waitReason === "watch_url" || task.waitReason === "action_gate") return false;
          if (task.waitReason === "runner_offline") {
            return nowMs - task.updatedAt >= runnerOfflineAlertMs;
          }
          if (task.waitReason === "needs_human" || task.waitReason === "failed") return true;
          // 兼容存量无 wait_reason 的等待任务（无活跃外部监听时保持可见）
          return (task.activeWatchCount ?? 0) === 0;
        }
        return false;
      })
      .slice(0, 50);

    const pendingReports: ReportRecord[] = reportRows.map((r) => ({
      id: String(r.id),
      cadenceId: String(r.cadence_id),
      periodKey: String(r.period_key),
      periodStart: Number(r.period_start),
      periodEnd: Number(r.period_end),
      docUri: String(r.doc_uri),
      status: r.status as ReportRecord["status"],
      approvedRev: r.approved_rev != null ? Number(r.approved_rev) : null,
      approvedSha256: r.approved_sha256 ? String(r.approved_sha256) : null,
      approvedBy: r.approved_by ? String(r.approved_by) : null,
      approvedAt: r.approved_at != null ? Number(r.approved_at) : null,
      sourceRunIds: safeParseJson<string[]>(r.source_run_ids_json, []),
      sourceReportRefs: safeParseJson(r.source_report_refs_json, []),
      auditResult: safeParseJson<ReportAuditResult | null>(r.audit_gaps_json, null),
      semanticReview: safeParseJson(r.semantic_review_json, null),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }));

    const auditAlerts = pendingReports
      .filter((r) => r.auditResult && !r.auditResult.clean && r.auditResult.gaps.length > 0)
      .map((r) => ({
        reportId: r.id,
        periodKey: r.periodKey,
        docUri: r.docUri,
        gaps: r.auditResult!.gaps,
      }));

    const proposedRules: ReviewRule[] = ruleRows.map((r) => ({
      id: String(r.id),
      scope: String(r.scope),
      title: String(r.title),
      ruleText: String(r.rule_text),
      status: r.status as ReviewRule["status"],
      triggerPattern: String(r.trigger_pattern ?? ""),
      evidenceCommentIds: safeParseJson<string[]>(r.evidence_comment_ids_json, []),
      occurrences: Number(r.occurrences ?? 1),
      createdBy: String(r.created_by),
      approvedBy: r.approved_by ? String(r.approved_by) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }));

    const unknownReceipts: ExecutionReceipt[] = receiptRows.map((r) => ({
      id: String(r.id),
      gateId: String(r.gate_id),
      idempotencyKey: String(r.idempotency_key),
      action: String(r.action),
      payloadHash: String(r.payload_hash),
      goalRevision: Number(r.goal_revision ?? 1),
      snapshotHash: r.snapshot_hash ? String(r.snapshot_hash) : null,
      sessionStatus: r.session_status as ExecutionReceipt["sessionStatus"],
      modelStatus: r.model_status as ExecutionReceipt["modelStatus"],
      deliveryStatus: r.delivery_status as ExecutionReceipt["deliveryStatus"],
      externalRef: r.external_ref ? String(r.external_ref) : null,
      attempts: Number(r.attempts ?? 1),
      lastError: r.last_error ? String(r.last_error) : null,
      claimedAt: Number(r.claimed_at),
      settledAt: r.settled_at != null ? Number(r.settled_at) : null,
      updatedAt: Number(r.updated_at),
    }));

    return {
      headEventSeq: evHead?.seq ?? 0,
      headBbSeq: bbHead?.value ?? 0,
      projects,
      pendingTasks,
      gates: gateRows.map((r) => ({
        id: String(r.id),
        projectId: String(r.project_id),
        focusId: String(r.focus_id),
        taskId: r.task_id ? String(r.task_id) : undefined,
        kind: r.kind as ActionGate["kind"],
        title: String(r.title),
        preview: String(r.preview),
        payloadJson: String(r.payload_json),
        payloadHash: String(r.payload_hash),
        goalRevision: Number(r.goal_revision ?? 1),
        snapshotHash: r.snapshot_hash ? String(r.snapshot_hash) : null,
        status: r.status as ActionGate["status"],
        resolution: r.resolution ? String(r.resolution) : null,
        createdAt: Number(r.created_at),
        resolvedAt: r.resolved_at != null ? Number(r.resolved_at) : null,
        ...(r.linked_task_title ? { taskTitle: String(r.linked_task_title) } : {}),
      })),
      activeSchedules: schedRows.map((r) => ({
        id: String(r.id),
        target: String(r.target),
        taskId: r.task_id ? String(r.task_id) : null,
        roleId: r.role_id ? String(r.role_id) : null,
        title: String(r.title),
        kind: r.kind as ScheduleRecord["kind"],
        expr: String(r.expr),
        timezone: String(r.timezone),
        startAt: r.start_at != null ? Number(r.start_at) : null,
        endAt: r.end_at != null ? Number(r.end_at) : null,
        activeWindow: r.active_window ? String(r.active_window) : null,
        maxRuns: r.max_runs != null ? Number(r.max_runs) : null,
        runsCount: Number(r.runs_count),
        nextFireAt: r.next_fire_at != null ? Number(r.next_fire_at) : null,
        lastFiredAt: r.last_fired_at != null ? Number(r.last_fired_at) : null,
        misfirePolicy: r.misfire_policy as ScheduleRecord["misfirePolicy"],
        graceSec: Number(r.grace_sec),
        scriptUri: r.script_uri ? String(r.script_uri) : null,
        wakePrompt: String(r.wake_prompt),
        status: r.status as ScheduleRecord["status"],
        createdBy: String(r.created_by),
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
      })),
      pendingReports,
      proposedRules,
      unknownReceipts,
      auditAlerts,
      backgroundSummary: {
        runningTasks: Number(bgCounts?.running_tasks ?? 0),
        watchingTasks: Number(bgCounts?.watching_tasks ?? 0),
        runnerWaitingTasks: Number(bgCounts?.runner_waiting_tasks ?? 0),
        holdingUpdatesCount: Number(holdingRow?.cnt ?? 0),
      },
    };
  }
}
