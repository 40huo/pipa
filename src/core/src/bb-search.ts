import type { BbSearchHit } from "@pipa/protocol";
import type { UnifiedDB } from "@pipa/platform";
import { parseStoredStrings } from "./stored-json.ts";
import type { BbRow } from "./bb-entries.ts";

function toSafeFtsQuery(query: string): string {
  const tokens = query
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'*:^()]/g, ""))
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"`).join(" OR ");
}

export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function buildSubstringSnippet(body: string, query: string): string {
  const q = query.trim().toLowerCase();
  if (!q) return body.slice(0, 180);
  const idx = body.toLowerCase().indexOf(q);
  if (idx === -1) return body.slice(0, 180);
  const start = Math.max(0, idx - 50);
  const end = Math.min(body.length, idx + q.length + 90);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < body.length ? "…" : "";
  return `${prefix}${body.slice(start, idx)}[${body.slice(idx, idx + q.length)}]${body.slice(idx + q.length, end)}${suffix}`;
}

export interface BbSearchOptions {
  query: string;
  tags?: string[];
  prefix?: string;
  projectId?: string;
  limit?: number;
}

/**
 * 混合检索（FTS5 + LIKE 并行融合去重）：
 * 即使 FTS5 已有命中，也同时跑 LIKE 子串召回，彻底解决 unicode61 对中文连续词切分导致的子串漏召回。
 */
export async function searchBlackboard(db: UnifiedDB, opts: BbSearchOptions): Promise<BbSearchHit[]> {
  const limit = Math.min(50, Math.max(1, opts.limit ?? 10));
  const trimmed = opts.query.trim();
  const ftsQuery = toSafeFtsQuery(trimmed);

  const byUri = new Map<
    string,
    {
      row: BbRow;
      snippet: string;
      score: number;
      matchSource: "fts" | "like" | "hybrid";
    }
  >();

  if (trimmed) {
    const [ftsRows, likeRows] = await Promise.all([
      ftsQuery
        ? db.query<BbRow & { snippet: string; rank: number }>(
            `SELECT e.*, snippet(bb_fts, 2, '[', ']', '…', 20) AS snippet, bm25(bb_fts) AS rank
             FROM bb_fts
             JOIN bb_entries e ON e.uri = bb_fts.uri
             WHERE bb_fts MATCH ?
             ORDER BY rank ASC
             LIMIT ?`,
            [ftsQuery, limit * 4],
          )
        : Promise.resolve([]),
      (() => {
        const escaped = escapeLikePattern(trimmed);
        const pattern = `%${escaped}%`;
        return db.query<BbRow>(
          `SELECT * FROM bb_entries
           WHERE title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\'
           ORDER BY updated_at DESC
           LIMIT ?`,
          [pattern, pattern, pattern, limit * 4],
        );
      })(),
    ]);

    for (const r of ftsRows) {
      const ftsScore = 1 / (1 + Math.abs(r.rank ?? 0));
      byUri.set(r.uri, {
        row: r,
        snippet: r.snippet || buildSubstringSnippet(r.body, trimmed),
        score: ftsScore,
        matchSource: "fts",
      });
    }

    for (const r of likeRows) {
      const titleHit = r.title.toLowerCase().includes(trimmed.toLowerCase());
      const likeScore = titleHit ? 0.92 : 0.72;
      const existing = byUri.get(r.uri);
      if (existing) {
        existing.score = Math.min(1, existing.score + 0.2);
        existing.matchSource = "hybrid";
      } else {
        byUri.set(r.uri, {
          row: r,
          snippet: buildSubstringSnippet(r.body, trimmed),
          score: likeScore,
          matchSource: "like",
        });
      }
    }
  } else {
    const recentRows = await db.query<BbRow>(
      `SELECT * FROM bb_entries ORDER BY updated_at DESC LIMIT ?`,
      [limit * 4],
    );
    for (const r of recentRows) {
      byUri.set(r.uri, {
        row: r,
        snippet: r.body.slice(0, 180),
        score: 0.5,
        matchSource: "like",
      });
    }
  }

  const wantedTags = (opts.tags ?? []).map((t) => t.toLowerCase());
  const merged = [...byUri.values()].sort(
    (a, b) => b.score - a.score || b.row.updated_at - a.row.updated_at,
  );

  const hits: BbSearchHit[] = [];
  for (const item of merged) {
    const r = item.row;
    if (opts.prefix && !r.uri.startsWith(opts.prefix)) continue;
    if (opts.projectId && r.project_id !== opts.projectId) continue;
    const entryTags = parseStoredStrings(r.tags);
    if (
      wantedTags.length > 0 &&
      !wantedTags.every((wt) => entryTags.some((et) => et.toLowerCase() === wt))
    ) {
      continue;
    }
    hits.push({
      uri: r.uri,
      title: r.title,
      rev: r.rev,
      tags: entryTags,
      snippet: item.snippet,
      score: item.score,
      matchSource: item.matchSource,
    });
    if (hits.length >= limit) break;
  }
  return hits;
}
