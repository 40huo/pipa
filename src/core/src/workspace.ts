// 项目、任务与 Now 首页极简只读快照（全部直查 UnifiedDB，不唤醒休眠 DO）
import type {
  ActionGate,
  Project,
  ProjectStatus,
  ScheduleRecord,
  Task,
  TaskStatus,
} from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import { ulid } from "ulid";
import type { UnifiedBlackboard } from "./blackboard.ts";

interface ProjectRow {
  id: string;
  slug: string;
  title: string;
  status: ProjectStatus;
  charter_uri: string;
  pulse_text: string;
  updated_at: number;
}

interface TaskRow {
  id: string;
  project_id: string;
  title: string;
  status: TaskStatus;
  doc_uri: string;
  updated_at: number;
}

function rowToProject(r: ProjectRow): Project {
  return {
    id: r.id,
    slug: r.slug,
    title: r.title,
    status: r.status,
    charterUri: r.charter_uri,
    pulseText: r.pulse_text,
    updatedAt: r.updated_at,
  };
}

function rowToTask(r: TaskRow): Task {
  return {
    id: r.id,
    projectId: r.project_id,
    title: r.title,
    status: r.status,
    docUri: r.doc_uri,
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

export class WorkspaceService {
  private readonly db: UnifiedDB;
  private readonly bb: UnifiedBlackboard;
  private readonly now: () => number;

  constructor(db: UnifiedDB, bb: UnifiedBlackboard, now: () => number = () => Date.now()) {
    this.db = db;
    this.bb = bb;
    this.now = now;
  }

  /** 确保内置常青项目 personal-ops 存在，承接日常杂务与短期监控 */
  async ensureEvergreenProject(): Promise<Project> {
    const existing = await this.getProjectBySlug("personal-ops");
    if (existing) return existing;
    return this.createProject({
      id: "personal-ops",
      slug: "personal-ops",
      title: "Personal Ops（日常与主动监测）",
      charterMd: "# Personal Ops\n\n承接日常单次杂务、主动监测、提醒、账单与个人日程跟进。\n",
    });
  }

  async createProject(input: {
    id?: string;
    slug?: string;
    title: string;
    charterMd?: string;
    updatedBy?: string;
  }): Promise<Project> {
    const id = input.id ?? ulid();
    const slug = input.slug ? slugify(input.slug) : slugify(input.title);
    const charterUri = `bb://plans/${slug}.md`;
    const ts = this.now();

    await this.db.run(
      `INSERT INTO projects (id, slug, title, status, charter_uri, pulse_text, updated_at)
       VALUES (?, ?, ?, 'active', ?, '', ?)`,
      [id, slug, input.title, charterUri, ts],
    );

    const charterBody =
      input.charterMd ?? `# ${input.title}\n\n## 目标\n\n待补充。\n`;
    await this.bb.write(
      {
        uri: charterUri,
        title: input.title,
        body: charterBody,
        tags: ["charter", `project:${slug}`],
        updatedBy: input.updatedBy ?? "system",
      },
      `project:${id}`,
    );

    return (await this.getProject(id))!;
  }

  async updateProject(
    id: string,
    patch: { title?: string; status?: ProjectStatus; pulseText?: string },
  ): Promise<Project | null> {
    const cur = await this.getProject(id);
    if (!cur) return null;
    const ts = this.now();
    await this.db.run(
      `UPDATE projects SET title = ?, status = ?, pulse_text = ?, updated_at = ? WHERE id = ?`,
      [
        patch.title ?? cur.title,
        patch.status ?? cur.status,
        patch.pulseText ?? cur.pulseText,
        ts,
        id,
      ],
    );
    return this.getProject(id);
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
    status?: TaskStatus;
    docUri?: string;
    briefMd?: string;
    updatedBy?: string;
  }): Promise<Task> {
    const id = input.id ?? ulid();
    const docUri = input.docUri ?? `bb://tasks/${id}.md`;
    const ts = this.now();
    await this.db.run(
      `INSERT INTO tasks (id, project_id, title, status, doc_uri, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, input.projectId, input.title, input.status ?? "open", docUri, ts],
    );
    if (input.briefMd) {
      await this.bb.write(
        {
          uri: docUri,
          title: input.title,
          body: input.briefMd,
          tags: ["task", `project:${input.projectId}`],
          updatedBy: input.updatedBy ?? "system",
        },
        `project:${input.projectId}`,
      );
    }
    return (await this.getTask(id))!;
  }

  async updateTask(
    id: string,
    patch: { title?: string; status?: TaskStatus; docUri?: string },
  ): Promise<Task | null> {
    const cur = await this.getTask(id);
    if (!cur) return null;
    const ts = this.now();
    const nextStatus = patch.status ?? cur.status;
    await this.db.run(
      `UPDATE tasks SET title = ?, status = ?, doc_uri = ?, updated_at = ? WHERE id = ?`,
      [patch.title ?? cur.title, nextStatus, patch.docUri ?? cur.docUri, ts, id],
    );
    // 任务完成时自动停用绑定到该任务的活跃日程，避免收官后继续打扰
    if (nextStatus === "done") {
      await this.db.run(
        `UPDATE schedules SET status = 'completed', next_fire_at = NULL, updated_at = ?
         WHERE task_id = ? AND status = 'active'`,
        [ts, id],
      );
    }
    return this.getTask(id);
  }

  async getTask(id: string): Promise<Task | null> {
    const row = await this.db.first<TaskRow>(`SELECT * FROM tasks WHERE id = ?`, [id]);
    return row ? rowToTask(row) : null;
  }

  async listTasks(projectId?: string): Promise<Task[]> {
    const rows = projectId
      ? await this.db.query<TaskRow>(
          `SELECT * FROM tasks WHERE project_id = ? ORDER BY updated_at DESC`,
          [projectId],
        )
      : await this.db.query<TaskRow>(`SELECT * FROM tasks ORDER BY updated_at DESC`);
    return rows.map(rowToTask);
  }

  /** Now 首页单次快照查询（直查 D1，不唤醒任何休眠 DO） */
  async nowSnapshot(): Promise<{
    headEventSeq: number;
    headBbSeq: number;
    projects: Project[];
    gates: ActionGate[];
    activeSchedules: ScheduleRecord[];
  }> {
    const [evHead, bbHead, projects, gateRows, schedRows] = await Promise.all([
      this.db.first<{ seq: number | null }>(`SELECT MAX(seq) AS seq FROM events`),
      this.db.first<{ value: number }>(`SELECT value FROM meta_counters WHERE key = 'bb_seq'`),
      this.listProjects("active"),
      this.db.query<Record<string, unknown>>(
        `SELECT * FROM action_gates WHERE status = 'pending' ORDER BY created_at DESC`,
      ),
      this.db.query<Record<string, unknown>>(
        `SELECT * FROM schedules WHERE status = 'active' ORDER BY next_fire_at ASC LIMIT 50`,
      ),
    ]);

    return {
      headEventSeq: evHead?.seq ?? 0,
      headBbSeq: bbHead?.value ?? 0,
      projects,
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
        status: r.status as ActionGate["status"],
        resolution: r.resolution ? String(r.resolution) : null,
        createdAt: Number(r.created_at),
        resolvedAt: r.resolved_at != null ? Number(r.resolved_at) : null,
      })),
      activeSchedules: schedRows.map((r) => ({
        id: String(r.id),
        target: String(r.target),
        taskId: r.task_id ? String(r.task_id) : null,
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
    };
  }
}
