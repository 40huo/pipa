// 文档级划词锚定评论（doc_comments）：支持 anchor_quote、审阅线程、退稿修订与 Agent 删除物理禁令
import type {
  ActorKind,
  DocComment,
  DocCommentCreateInput,
  DocCommentStatus,
} from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import { ulid } from "ulid";
import { normalizeBbUri } from "./blackboard.ts";

interface CommentRow {
  id: string;
  uri: string;
  doc_rev: number;
  anchor_quote: string;
  anchor_context: string;
  body: string;
  author: string;
  status: DocCommentStatus;
  parent_id: string | null;
  resolved_by: string | null;
  resolved_at: number | null;
  created_at: number;
  updated_at: number;
}

function rowToComment(r: CommentRow): DocComment {
  return {
    id: r.id,
    uri: r.uri,
    docRev: r.doc_rev,
    anchorQuote: r.anchor_quote,
    anchorContext: r.anchor_context,
    body: r.body,
    author: r.author,
    status: r.status,
    parentId: r.parent_id,
    resolvedBy: r.resolved_by,
    resolvedAt: r.resolved_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export class DocCommentService {
  private readonly db: UnifiedDB;
  private readonly now: () => number;

  constructor(db: UnifiedDB, now: () => number = () => Date.now()) {
    this.db = db;
    this.now = now;
  }

  async addComment(input: DocCommentCreateInput): Promise<DocComment> {
    const uri = normalizeBbUri(input.uri);
    const doc = await this.db.first<{ rev: number }>(`SELECT rev FROM bb_entries WHERE uri = ?`, [
      uri,
    ]);
    if (!doc) {
      throw new Error(`无法添加评论，文档不存在：${uri}`);
    }
    const body = input.body.trim();
    if (!body) {
      throw new Error("评论正文不能为空");
    }

    let anchorQuote = input.anchorQuote.trim();
    let docRev = input.docRev ?? doc.rev;
    if (input.parentId) {
      const parent = await this.get(input.parentId);
      if (!parent) throw new Error(`未找到父评论：${input.parentId}`);
      if (!anchorQuote) anchorQuote = parent.anchorQuote;
      docRev = input.docRev ?? parent.docRev;
    }

    const id = ulid();
    const ts = this.now();
    await this.db.run(
      `INSERT INTO doc_comments (
        id, uri, doc_rev, anchor_quote, anchor_context, body, author,
        status, parent_id, resolved_by, resolved_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, NULL, NULL, ?, ?)`,
      [
        id,
        uri,
        docRev,
        anchorQuote,
        input.anchorContext?.trim() ?? "",
        body,
        input.author.trim() || "human",
        input.parentId ?? null,
        ts,
        ts,
      ],
    );
    return (await this.get(id))!;
  }

  async get(id: string): Promise<DocComment | null> {
    const row = await this.db.first<CommentRow>(`SELECT * FROM doc_comments WHERE id = ?`, [id]);
    return row ? rowToComment(row) : null;
  }

  async list(uri: string, status?: DocCommentStatus): Promise<DocComment[]> {
    const cleanUri = normalizeBbUri(uri);
    const rows = status
      ? await this.db.query<CommentRow>(
          `SELECT * FROM doc_comments WHERE uri = ? AND status = ? ORDER BY created_at ASC`,
          [cleanUri, status],
        )
      : await this.db.query<CommentRow>(
          `SELECT * FROM doc_comments WHERE uri = ? ORDER BY created_at ASC`,
          [cleanUri],
        );
    return rows.map(rowToComment);
  }

  async listOpenRoots(uri: string): Promise<DocComment[]> {
    const cleanUri = normalizeBbUri(uri);
    const rows = await this.db.query<CommentRow>(
      `SELECT * FROM doc_comments
       WHERE uri = ? AND status = 'open' AND parent_id IS NULL
       ORDER BY created_at ASC`,
      [cleanUri],
    );
    return rows.map(rowToComment);
  }

  async resolve(id: string, resolvedBy: string): Promise<DocComment | null> {
    const cur = await this.get(id);
    if (!cur) return null;
    const ts = this.now();
    await this.db.run(
      `UPDATE doc_comments
       SET status = 'resolved', resolved_by = ?, resolved_at = ?, updated_at = ?
       WHERE id = ? OR parent_id = ?`,
      [resolvedBy, ts, ts, id, id],
    );
    return this.get(id);
  }

  async reopen(id: string): Promise<DocComment | null> {
    const cur = await this.get(id);
    if (!cur) return null;
    const ts = this.now();
    await this.db.run(
      `UPDATE doc_comments
       SET status = 'open', resolved_by = NULL, resolved_at = NULL, updated_at = ?
       WHERE id = ?`,
      [ts, id],
    );
    return this.get(id);
  }

  /** API 层物理禁止 Agent 删除审阅评论历史 */
  async deleteComment(id: string, actor: ActorKind): Promise<never> {
    if (actor !== "human") {
      throw new Error(`FORBIDDEN_AGENT_DELETE：物理安全边界禁止 Agent 删除划词审阅评论（${id}）`);
    }
    throw new Error(
      `IMMUTABLE_ARCHIVE：审阅评论属于审计记录，请使用 resolve 归档而非物理删除（${id}）`,
    );
  }
}
