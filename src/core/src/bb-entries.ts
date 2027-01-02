import type { BbEntry, BbEntrySummary, BbRevision, DocDiffLine, DocKind } from "@pipa/protocol";
import {
  buildBbPreview,
  formatVersionToken,
  parseBbFrontmatter,
  resolveMemoryLayer,
  utf8ByteLength,
} from "./bb-memory.ts";
import { parseStoredStrings } from "./stored-json.ts";

export interface BbRow {
  uri: string;
  title: string;
  body: string;
  tags: string;
  rev: number;
  bb_seq: number;
  content_hash: string;
  project_id: string | null;
  doc_kind: DocKind;
  updated_by: string;
  updated_at: number;
}

export interface RevisionRow {
  uri: string;
  rev: number;
  body: string;
  content_hash: string;
  message: string;
  updated_by: string;
  created_at: number;
}

export function normalizeBbUri(uri: string): string {
  const trimmed = uri.trim();
  if (!trimmed.startsWith("bb://")) {
    throw new Error(`黑板 URI 必须以 bb:// 开头：${uri}`);
  }
  const rest = trimmed.slice("bb://".length).replace(/^\/+/, "");
  if (!rest || rest.includes("..") || rest.includes("\\") || rest.includes("\0")) {
    throw new Error(`非法黑板 URI：${uri}`);
  }
  return `bb://${rest}`;
}

/** 提取正文中的 [[WikiLink]] 目标，保持零语义预设 */
export function extractWikiLinks(markdown: string): string[] {
  const regex = /\[\[([^\]|#\r\n]+)(?:#[^\]|\r\n]+)?(?:\|[^\]\r\n]+)?\]\]/g;
  const targets = new Set<string>();
  for (const match of markdown.matchAll(regex)) {
    const raw = match[1]?.trim();
    if (!raw) continue;
    if (raw.startsWith("bb://")) {
      targets.add(raw);
    } else {
      const withExt = raw.endsWith(".md") ? raw : `${raw}.md`;
      targets.add(`bb://${withExt.replace(/^\/+/, "")}`);
    }
  }
  return [...targets];
}

export function deriveTitle(uri: string, body: string): string {
  const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
  if (heading) return heading;
  const last = uri.split("/").pop() ?? uri;
  return last.replace(/\.md$/i, "");
}

export function inferDocKind(uri: string, explicit?: DocKind): DocKind {
  if (explicit) return explicit;
  if (uri.startsWith("bb://reports/")) return "report";
  if (uri.startsWith("bb://templates/")) return "template";
  if (uri.startsWith("bb://scratch/")) return "scratch";
  if (uri.startsWith("bb://tasks/")) return "task_detail";
  if (uri.endsWith("/charter.md") || uri.startsWith("bb://plans/")) return "charter";
  if (uri.startsWith("bb://projects/")) return "project_doc";
  return "global";
}

export function rowToEntry(row: BbRow): BbEntry {
  const frontmatter = parseBbFrontmatter(row.body);
  const memoryLayer = resolveMemoryLayer(row.uri, frontmatter);
  return {
    uri: row.uri,
    title: row.title,
    body: row.body,
    tags: parseStoredStrings(row.tags),
    rev: row.rev,
    bbSeq: row.bb_seq,
    contentHash: row.content_hash,
    projectId: row.project_id ?? null,
    docKind: row.doc_kind ?? "global",
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
    versionToken: formatVersionToken(row.rev, row.content_hash),
    frontmatter,
    ...(memoryLayer ? { memoryLayer } : {}),
  };
}

export function rowToSummary(r: Partial<BbRow> & Omit<BbRow, "body">, includePreview = false): BbEntrySummary {
  const hasBody = typeof r.body === "string";
  const frontmatter = hasBody ? parseBbFrontmatter(r.body!) : null;
  const memoryLayer = resolveMemoryLayer(r.uri, frontmatter);
  const summary: BbEntrySummary = {
    uri: r.uri,
    title: r.title,
    tags: parseStoredStrings(r.tags),
    rev: r.rev,
    bbSeq: r.bb_seq,
    contentHash: r.content_hash,
    projectId: r.project_id ?? null,
    docKind: r.doc_kind ?? "global",
    updatedBy: r.updated_by,
    updatedAt: r.updated_at,
    versionToken: formatVersionToken(r.rev, r.content_hash),
    ...(hasBody ? { frontmatter, byteSize: utf8ByteLength(r.body!) } : {}),
    ...(memoryLayer ? { memoryLayer } : {}),
  };
  if (includePreview && hasBody) {
    summary.preview = buildBbPreview(r.body!, frontmatter);
  }
  return summary;
}

export function rowToRevision(r: RevisionRow): BbRevision {
  return {
    uri: r.uri,
    rev: r.rev,
    body: r.body,
    contentHash: r.content_hash,
    message: r.message,
    updatedBy: r.updated_by,
    createdAt: r.created_at,
  };
}

/** 轻量 LCS 逐行 Diff，供文档版本历史对照 */
export function diffMarkdownLines(before: string, after: string): DocDiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const m = a.length;
  const n = b.length;
  // 防极大文档 O(m*n) 内存爆炸：超过阈值降级为头尾对照
  if (m * n > 250_000) {
    return [
      ...a.map((text): DocDiffLine => ({ kind: "removed", text })),
      ...b.map((text): DocDiffLine => ({ kind: "added", text })),
    ];
  }
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i]![j] =
        a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const out: DocDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ kind: "removed", text: a[i]! });
      i++;
    } else {
      out.push({ kind: "added", text: b[j]! });
      j++;
    }
  }
  while (i < m) out.push({ kind: "removed", text: a[i++]! });
  while (j < n) out.push({ kind: "added", text: b[j++]! });
  return out;
}
