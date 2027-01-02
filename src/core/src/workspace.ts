// 项目（含 goal_revision 与人手改优先活简报）、任务与子任务验收与 Now 首页聚合快照
import type {
  ActorKind,
  NowSnapshot,
  Project,
  ProjectCreateParams,
  ProjectFields,
  ProjectRepoConfig,
  ProjectStatus,
  ProjectUpdateParams,
  Task,
  TaskRollbackReceipt,
  TaskListFilter,
  BbWriteInput,
  BbEntry,
} from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ulid } from "ulid";
import type { MutationReceipt } from "./idempotency.ts";
import type { BunSqliteDB } from "@pipa/platform/bun";
import { WorkflowStore } from "./workflow-store.ts";
import { TaskGraph, type NewTask, type TaskPatch } from "./task-graph.ts";
import { normalizeBbUri, type UnifiedBlackboard } from "./blackboard.ts";
import {
  applyTextPatch,
  formatVersionToken,
  parseVersionToken,
  validateProgressiveMemoryWrite,
} from "./bb-memory.ts";
import { buildNowSnapshot } from "./now-snapshot.ts";
import { parseStoredJson } from "./stored-json.ts";
import { projectPermissionMode } from "./permissions.ts";
import { assertTrustedRunner, GitWorktreeManager } from "./worktree.ts";
import { resetCheckFailures } from "./commit-delivery.ts";
import { retireRetries } from "./task-runs.ts";
import type { WriteLeaseService } from "./write-leases.ts";

interface ProjectRow {
  id: string;
  slug: string;
  title: string;
  status: ProjectStatus;
  lead_role_id: string | null;
  description: string;
  instructions_md: string;
  repo_config_json: string | null;
  permission_mode: string;
  charter_uri: string;
  pulse_text: string;
  goal_revision: number;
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
    permissionMode: projectPermissionMode(r.permission_mode),
    repoConfig: r.repo_config_json
      ? parseStoredJson<ProjectRepoConfig | null>(r.repo_config_json, null)
      : null,
    charterUri: r.charter_uri,
    pulseText: r.pulse_text,
    goalRevision: r.goal_revision ?? 1,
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

type AgentEdit = Pick<BbWriteInput, "uri" | "ifVersion" | "expectedRev" | "projectId" | "message" | "updatedBy">;

function writableUri(raw: string, readonlyPrefixes: readonly string[]) {
  const uri = normalizeBbUri(raw);
  for (const prefix of ["bb://profile/policies.yaml", ...readonlyPrefixes]) {
    if (uri.startsWith(prefix)) throw new Error(`FORBIDDEN_AGENT_WRITE：物理只读保护，禁止写入 ${prefix}`);
  }
  return uri;
}

// 两种局部编辑都在修改正文前检查版本，最终提交仍由黑板再次做 CAS。
function editConflict(
  uri: string,
  input: AgentEdit,
  cur: BbEntry,
  parsed: ReturnType<typeof parseVersionToken> | null,
) {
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
}

export class WorkspaceService {
  private readonly db: UnifiedDB;
  private readonly bb: UnifiedBlackboard;
  private readonly now: () => number;
  private readonly worktrees: GitWorktreeManager;

  readonly graph: TaskGraph;
  constructor(db: BunSqliteDB, bb: UnifiedBlackboard, now: () => number = () => Date.now(),
    store = new WorkflowStore(db, now), worktrees?: GitWorktreeManager) {
    this.graph = new TaskGraph(store);
    this.db = db;
    this.bb = bb;
    this.now = now;
    const file = db.raw.filename;
    this.worktrees = worktrees ?? new GitWorktreeManager({
      sandboxRoot: join(tmpdir(), "pipa-worktrees"),
      controlDataDir: file && file !== ":memory:" ? dirname(file) : undefined,
    });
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

  private checkProject(input: ProjectFields & { actor?: ActorKind }, actor?: ActorKind) {
    if ((actor === "agent" || input.actor === "agent") &&
        (input.permissionMode !== undefined || input.repoConfig !== undefined))
      throw new Error("FORBIDDEN_PROJECT_PERMISSION：仅人可以修改项目权限模式或代码仓库绑定");
    projectPermissionMode(input.permissionMode);
    if (input.title !== undefined && !input.title.trim()) throw new Error("项目名称不能为空");
    if (input.status !== undefined && !["active", "paused", "archived"].includes(input.status))
      throw new Error("项目状态无效");
    for (const value of [input.description, input.instructionsMd, input.pulseText]) {
      if (value !== undefined && typeof value !== "string") throw new Error("项目说明、指令与动态必须是文本");
    }
  }

  async createProject(
    input: ProjectCreateParams & { id?: string; updatedBy?: string; actor?: ActorKind },
    actor?: ActorKind,
  ): Promise<Project> {
    this.checkProject(input, actor);
    const lead = await this.leadId(input.leadRoleId);
    const id = input.id ?? ulid();
    const slug = input.slug ? slugify(input.slug) : slugify(input.title);
    const charterUri = `bb://projects/${slug}/charter.md`;
    const repoConfig = await this.worktrees.prepareProjectRepoConfig(input.repoConfig);
    const ts = this.now();

    await this.db.batch([{
      sql: `INSERT INTO projects (id, slug, title, status, charter_uri, pulse_text, goal_revision,
             updated_at, lead_role_id, description, instructions_md, repo_config_json, permission_mode)
            VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
      params: [id, slug, input.title, input.status ?? "active", charterUri, input.pulseText ?? "",
        ts, lead, input.description ?? "", input.instructionsMd ?? "",
        repoConfig ? JSON.stringify(repoConfig) : null, input.permissionMode ?? "standard"],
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
    patch: Omit<ProjectUpdateParams, "id"> & { actor?: ActorKind },
    actor?: ActorKind,
  ): Promise<Project | null> {
    // 探测期间可能有其他项目更新，完成 Git I/O 后再读取待合并的字段。
    this.checkProject(patch, actor);
    const binding = patch.repoConfig === undefined
      ? undefined : await this.worktrees.prepareProjectRepoConfig(patch.repoConfig);
    const cur = await this.getProject(id);
    if (!cur) return null;
    const ts = this.now();
    const lead = patch.leadRoleId === undefined ? cur.leadRoleId : await this.leadId(patch.leadRoleId);
    const nextGoalRev = patch.bumpGoalRevision ? cur.goalRevision + 1 : cur.goalRevision;
    await this.db.run(
      `UPDATE projects
       SET title = ?, status = ?, pulse_text = ?, goal_revision = ?, updated_at = ?,
           lead_role_id = ?, description = ?, instructions_md = ?,
           repo_config_json = CASE WHEN ? THEN ? ELSE repo_config_json END,
           permission_mode = COALESCE(?, permission_mode)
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
        binding === undefined ? 0 : 1,
        binding ? JSON.stringify(binding) : null,
        patch.permissionMode ?? null,
        id,
      ],
    );
    return this.getProject(id);
  }

  /** 工具和后续 Bridge 共用同一入口。先规范化再检查前缀，合并与落盘间由版本锁保护。 */
  async writeAgentDoc(input: BbWriteInput, target?: string, readonlyPrefixes: readonly string[] = []) {
    const uri = writableUri(input.uri, readonlyPrefixes);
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
    input: AgentEdit & { content: string },
    target?: string,
    readonlyPrefixes: readonly string[] = [],
  ) {
    const uri = writableUri(input.uri, readonlyPrefixes);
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
    const conflict = editConflict(uri, input, cur, parsed);
    if (conflict) return conflict;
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
    input: AgentEdit & { oldText: string; newText: string; replaceAll?: boolean },
    target?: string,
    readonlyPrefixes: readonly string[] = [],
  ) {
    const uri = writableUri(input.uri, readonlyPrefixes);
    if (input.ifVersion === undefined && input.expectedRev === undefined) {
      throw new Error("VERSION_REQUIRED：局部替换必须提供 if_version 或兼容参数 expected_rev");
    }
    const parsed = input.ifVersion !== undefined ? parseVersionToken(input.ifVersion) : null;
    const cur = (await this.bb.read(uri))?.entry;
    if (!cur) {
      throw new Error(`PATCH_TARGET_NOT_FOUND：文档不存在（${uri}）`);
    }
    const conflict = editConflict(uri, input, cur, parsed);
    if (conflict) return conflict;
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

  async createTask(input: NewTask): Promise<Task> {
    const task = this.graph.db.write(() => this.graph.insert(input), input.receipt);
    if (input.briefMd) {
      await this.bb.write({
        uri: task.docUri, title: task.title, body: input.briefMd, tags: ["task", `project:${task.projectId}`],
        projectId: task.projectId, docKind: "task_detail", updatedBy: input.updatedBy ?? "system",
      }, `project:${task.projectId}`);
    }
    return task;
  }

  async updateTask(id: string, patch: TaskPatch, actor: ActorKind = "human", receipt?: MutationReceipt) {
    return this.graph.update(id, patch, actor, receipt);
  }

  async rollbackTask(id: string, opts: {
    actor: ActorKind; clientMutationId: string; leases: WriteLeaseService; signal?: AbortSignal; receipt?: MutationReceipt;
    expectedDeliveryRunId?: string | null; expectedOwnerRunId?: string | null;
  }): Promise<TaskRollbackReceipt> {
    if (opts.actor !== "human" || !opts.receipt || !opts.clientMutationId.trim())
      throw new Error("FORBIDDEN_ROLLBACK：仅人可带幂等键回退任务");
    const db = this.graph.db;
    const intentKey = `task.rollback:${opts.clientMutationId}`;
    // 已成功的重放由 client_mutations 直接返回。只有开始事件时，不能再清理中断后新增的文件。
    if (db.get("SELECT 1 FROM events WHERE idempotency_key=?", intentKey))
      throw new Error("ROLLBACK_UNSAFE：上次回退中断，请核实现场后重新确认，不可自动重放");
    const task = this.graph.get(id);
    if (!task?.worktreePath || !task.repoRef || !task.baseSha || task.rollbackRef !== task.baseSha ||
        !task.branch || task.nodeId !== "server")
      throw new Error("ROLLBACK_UNSAFE：仅可回退已登记固定基线的本机隔离工作树");
    if (task.disconnectSnapshot && !task.disconnectSnapshot.reconciled)
      throw new Error("UNRECONCILED_DISCONNECT：回退前请先对账断连现场");
    if ((opts.expectedOwnerRunId !== undefined && opts.expectedOwnerRunId !== task.ownerRunId) ||
        (opts.expectedDeliveryRunId !== undefined && opts.expectedDeliveryRunId !== task.deliveryRunId))
      throw new Error("ROLLBACK_UNSAFE：任务写者或交付已变更，请刷新后重新确认");
    const { projectId, branch, worktreePath, rollbackRef } = task;
    const binding = () => db.get<{ config: string | null }>(
      "SELECT repo_config_json config FROM projects WHERE id=?", projectId)?.config;
    const config = binding();
    const repo: ProjectRepoConfig | null = config ? JSON.parse(config) : null;
    if (repo?.repoRef !== task.repoRef) throw new Error("ROLLBACK_UNSAFE：项目仓库绑定已变更");
    assertTrustedRunner(repo, "server");
    const operationId = ulid();
    const ownerRunId = `rollback:${operationId}`;
    const backupRef = `refs/pipa/rollbacks/${operationId}`;
    // 受限作业不持有写租约，同样不得在它读取代码期间改变工作树。
    if (db.get(`SELECT 1 FROM task_runs WHERE (task_id=? OR worktree_path=?) AND status IN ('queued','running')
        UNION ALL SELECT 1 FROM runner_jobs WHERE (task_id=? OR cwd=?) AND status IN ('queued','running') LIMIT 1`,
        id, worktreePath, id, worktreePath) ||
        !opts.leases.acquire({ taskId: id, ownerRunId, nodeId: "server", worktreePath, branch }).ok)
      throw new Error("LEASE_BUSY：任务或工作树有活跃租约、排队或运行中的作业，请先停止后再回退");

    const event = (type: string, payload: Omit<TaskRollbackReceipt, "rolledBackAt">, ts: number, key?: string) =>
      db.run("INSERT INTO events(id,type,target,payload,created_at,idempotency_key) VALUES(?,?,?,?,?,?)",
        ulid(), type, `project:${projectId}`, JSON.stringify(payload), ts, key ?? null);
    const facts = (fromSha: string) => ({
      taskId: id, projectId, actor: "human" as const, branch, fromSha, rollbackRef, backupRef,
      deliveryRunId: task.deliveryRunId ?? null,
    });
    try {
      const fromSha = await this.worktrees.rollbackTaskWorktree({
        projectId, taskId: id, repoConfig: repo, worktreePath, branch, rollbackRef, backupRef, signal: opts.signal,
        beforeReset: sha => db.write(() => {
          if (binding() !== config) throw new Error("ROLLBACK_UNSAFE：项目绑定已变更，请刷新后再回退");
          // Git 与 SQLite 无法共同提交。先撤销交付并记录原提交，进程中断也不能用旧绿灯验收。
          const ts = db.now();
          for (const stmt of retireRetries(id, ts)) db.execute(stmt);
          resetCheckFailures(db, id, "rollback");
          db.run(`UPDATE tasks SET delivery_run_id=NULL,pr_ref=NULL,dispatch_key=NULL,outcome_at=NULL,
            status=CASE WHEN status='cancelled' THEN status ELSE 'waiting' END,
            wait_reason=CASE WHEN status!='cancelled' THEN 'needs_human' END,
            wait_summary=CASE WHEN status!='cancelled' THEN '回退尚未确认完成，请核实工作树后再派发' END,
            updated_at=? WHERE id=?`, ts, id);
          event("task.rollback_started", facts(sha), ts, intentKey);
        }),
      });
      return db.write(() => {
        const rolledBackAt = db.now();
        const receipt = { ...facts(fromSha), rolledBackAt };
        db.run(`UPDATE tasks SET wait_summary=?,updated_at=? WHERE id=? AND status='waiting'`,
          `已回退至 ${rollbackRef.slice(0, 10)}，请确认后续安排`, rolledBackAt, id);
        event("task.rollback", receipt, rolledBackAt);
        return receipt;
      }, opts.receipt);
    } finally {
      opts.leases.release(ownerRunId);
    }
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

  async getTask(id: string) { return this.graph.get(id); }

  async listTasks(filter?: string | TaskListFilter) {
    return this.graph.list(typeof filter === "string" ? { projectId: filter } : filter ?? {});
  }

  /** Now 首页单次快照查询：收窄仅需人工行动条目 + ActionGate 去重 + 后台脉冲摘要 */
  async nowSnapshot(opts?: { runnerOfflineAlertMs?: number; nowMs?: number }): Promise<NowSnapshot> {
    const nowMs = opts?.nowMs ?? this.now();
    const runnerOfflineAlertMs = opts?.runnerOfflineAlertMs ?? 30 * 60_000;
    return buildNowSnapshot(this.db, this, nowMs, runnerOfflineAlertMs);
  }
}
