import type { UnifiedDB } from "@pipa/platform";
import type { ChatScope, ChatThread, ProjectDetail, TaskStatus } from "@pipa/protocol";
import { ulid } from "ulid";

const summary = `SELECT t.id,t.scope,t.project_id AS projectId,t.title,t.is_default AS isDefault,
  t.created_at AS createdAt,
  COALESCE((SELECT MAX(created_at) FROM concierge_messages WHERE thread_id=t.id), t.created_at) AS updatedAt,
  (SELECT COUNT(*) FROM concierge_messages WHERE thread_id=t.id) AS messageCount,
  (SELECT CASE
     WHEN length(trim(body)) > 0 THEN substr(body,1,160)
     WHEN attachments_json IS NOT NULL AND attachments_json != '[]' THEN '[附件]'
     ELSE ''
   END FROM concierge_messages WHERE thread_id=t.id
    ORDER BY created_at DESC,rowid DESC LIMIT 1) AS lastMessage
  FROM chat_threads t`;

export function chatScope(input: { scope?: unknown; projectId?: unknown }): ChatScope {
  const scope = input.scope ?? (input.projectId == null ? "global" : `project:${input.projectId}`);
  if (typeof scope !== "string" || (scope !== "global" && !/^project:.+$/.test(scope)) ||
      (input.projectId != null && scope !== `project:${input.projectId}`))
    throw new Error("对话范围无效或与项目不匹配");
  return scope as ChatScope;
}

export class ChatService {
  private readonly db: UnifiedDB;
  private readonly now: () => number;

  constructor(db: UnifiedDB, now: () => number) {
    this.db = db;
    this.now = now;
  }

  async get(id: string): Promise<ChatThread> {
    const row = await this.db.first<ChatThread>(`${summary} WHERE t.id=?`, [id]);
    if (!row) throw new Error("对话不存在");
    return { ...row, isDefault: Boolean(row.isDefault) };
  }

  async list(scope: ChatScope = "global"): Promise<ChatThread[]> {
    const rows = await this.db.query<ChatThread>(
      `${summary} WHERE t.scope=? ORDER BY isDefault DESC, updatedAt DESC,t.rowid DESC`, [scope],
    );
    return rows.map(row => ({ ...row, isDefault: Boolean(row.isDefault) }));
  }

  async create(scope: ChatScope, title?: string): Promise<ChatThread> {
    const id = `thread_${ulid()}`;
    const projectId = scope === "global" ? null : scope.slice("project:".length);
    if (projectId && !await this.db.first("SELECT id FROM projects WHERE id=?", [projectId]))
      throw new Error("对话所属项目不存在");
    await this.db.run(
      "INSERT INTO chat_threads(id,scope,project_id,title,created_at) VALUES (?,?,?,?,?)",
      [id, scope, projectId, title?.trim() || "新对话", this.now()],
    );
    return this.get(id);
  }

  async taskStats(projectId: string): Promise<ProjectDetail["taskStats"]> {
    const stats = { total: 0, todo: 0, doing: 0, waiting: 0, in_review: 0, done: 0, cancelled: 0 };
    const rows = await this.db.query<{ status: TaskStatus; n: number }>(
      "SELECT status, COUNT(*) AS n FROM tasks WHERE project_id=? AND collector_id IS NULL GROUP BY status", [projectId],
    );
    for (const row of rows) {
      stats[row.status] = row.n;
      stats.total += row.n;
    }
    return stats;
  }
}
