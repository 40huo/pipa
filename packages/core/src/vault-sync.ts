// Obsidian 双向投影纯算法：URI ⇄ 路径双射、最小侵入 Frontmatter、行级三方合并与 > [!pipa] 批注检测

export function uriToVaultRelPath(uri: string): string | null {
  if (!uri.startsWith("bb://")) return null;
  const rest = uri.slice("bb://".length).replace(/^\/+/, "");
  if (!rest || rest.includes("..") || rest.includes("\\") || rest.includes("\0")) {
    throw new Error(`非法黑板 URI：${uri}`);
  }
  // Spill 临时溢出不污染用户的 Obsidian 视图
  if (rest.startsWith("scratch/")) return null;
  if (rest.startsWith("artifacts/")) {
    return `attachments/${rest.slice("artifacts/".length)}`;
  }
  return rest;
}

export function vaultRelPathToUri(relPath: string): string | null {
  const clean = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!clean || clean.includes("..")) return null;
  const segments = clean.split("/");
  // 忽略隐藏目录/文件（.obsidian / .git / .pipa-sync.sqlite）、附件目录与冲突副本
  if (segments.some((s) => s.startsWith("."))) return null;
  if (clean.startsWith("attachments/")) return null;
  if (/\.conflict-\d+\.md$/i.test(clean)) return null;
  if (!clean.endsWith(".md") && !clean.endsWith(".yaml") && !clean.endsWith(".json")) return null;
  return `bb://${clean}`;
}

/** 拆分 YAML Frontmatter 与正文 */
export function splitFrontmatter(raw: string): { frontmatter: string | null; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { frontmatter: null, body: raw };
  return { frontmatter: match[1]!, body: match[2]! };
}

export function parseObsidianMarkdown(raw: string): {
  uri?: string;
  rev?: number;
  tags: string[];
  body: string;
} {
  const { frontmatter, body } = splitFrontmatter(raw);
  if (!frontmatter) {
    return { tags: [], body };
  }
  let uri: string | undefined;
  let rev: number | undefined;
  let tags: string[] = [];

  for (const line of frontmatter.split(/\r?\n/)) {
    const u = line.match(/^_pipa_uri:\s*(.+)$/);
    if (u) uri = u[1]!.trim().replace(/^["']|["']$/g, "");
    const r = line.match(/^_pipa_rev:\s*(\d+)$/);
    if (r) rev = Number(r[1]);
    const t = line.match(/^tags:\s*\[([^\]]*)\]$/);
    if (t) {
      tags = t[1]!
        .split(",")
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
    }
  }
  return { uri, rev, tags, body };
}

/**
 * 最小侵入渲染 Obsidian Markdown：保留用户自定义 YAML 字段，只维护 _pipa_uri / _pipa_rev / tags。
 */
export function renderObsidianMarkdown(
  entry: { uri: string; rev: number; tags: string[]; body: string },
  existingRaw?: string,
): string {
  const preservedLines: string[] = [];
  if (existingRaw) {
    const { frontmatter } = splitFrontmatter(existingRaw);
    if (frontmatter) {
      for (const line of frontmatter.split(/\r?\n/)) {
        if (/^(_pipa_uri|_pipa_rev|tags):/.test(line.trim())) continue;
        if (line.trim().length > 0) preservedLines.push(line);
      }
    }
  }
  const tagsLiteral = `[${entry.tags.map((t) => JSON.stringify(t)).join(", ")}]`;
  const fmLines = [
    `_pipa_uri: ${JSON.stringify(entry.uri)}`,
    `_pipa_rev: ${entry.rev}`,
    `tags: ${tagsLiteral}`,
    ...preservedLines,
  ];
  return `---\n${fmLines.join("\n")}\n---\n${entry.body}`;
}

/** 检测用户本次在 Obsidian 新增的 > [!pipa] 或 #pipa-ask 批注 */
export function detectPipaAnnotations(baseBody: string, newBody: string): string[] {
  const baseLines = new Set(baseBody.split(/\r?\n/).map((l) => l.trim()));
  const newLines = newBody.split(/\r?\n/);
  const annotations: string[] = [];

  for (let i = 0; i < newLines.length; i++) {
    const line = newLines[i]!.trim();
    if (!line || baseLines.has(line)) continue;
    if (/^>\s*\[!pipa\]/i.test(line) || line.includes("#pipa-ask")) {
      const block = [line];
      // 若是 callout，顺带收集紧随其后的 > 引用行
      if (/^>\s*\[!pipa\]/i.test(line)) {
        while (i + 1 < newLines.length && newLines[i + 1]!.trim().startsWith(">")) {
          i++;
          block.push(newLines[i]!.trim());
        }
      }
      annotations.push(block.join("\n"));
    }
  }
  return annotations;
}

export type ThreeWayMergeResult =
  | { ok: true; merged: string; autoMerged: boolean }
  | { ok: false; conflict: true };

interface EditHunk {
  start: number; // inclusive index in base
  end: number;   // exclusive index in base
  replacement: string[];
}

/** 基于 LCS 提取 base -> target 的最小变更块 */
function diffHunks(base: string[], target: string[]): EditHunk[] {
  const m = base.length;
  const n = target.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (base[i] === target[j]) {
        dp[i]![j] = dp[i + 1]![j + 1]! + 1;
      } else {
        dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
  }

  const hunks: EditHunk[] = [];
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && base[i] === target[j]) {
      i++;
      j++;
      continue;
    }
    const startI = i;
    const rep: string[] = [];
    while (i < m || j < n) {
      if (i < m && j < n && base[i] === target[j]) break;
      if (i < m && (j === n || dp[i + 1]![j]! >= dp[i]![j + 1]!)) {
        i++;
      } else {
        rep.push(target[j]!);
        j++;
      }
    }
    hunks.push({ start: startI, end: i, replacement: rep });
  }
  return hunks;
}

/** 行级三方合并：无重叠修改自动无损合并，重叠修改返回 conflict=true 交由调用方保留双份不丢数据 */
export function threeWayMerge(base: string, local: string, remote: string): ThreeWayMergeResult {
  if (local === remote) return { ok: true, merged: local, autoMerged: false };
  if (local === base) return { ok: true, merged: remote, autoMerged: false };
  if (remote === base) return { ok: true, merged: local, autoMerged: false };

  const baseLines = base.split("\n");
  const localHunks = diffHunks(baseLines, local.split("\n"));
  const remoteHunks = diffHunks(baseLines, remote.split("\n"));

  // 检查是否存在重叠编辑区间（包括在同一点插入不同内容）
  for (const lh of localHunks) {
    for (const rh of remoteHunks) {
      const sameInsertPoint = lh.start === lh.end && rh.start === rh.end && lh.start === rh.start;
      const rangesOverlap =
        lh.start < rh.end && rh.start < lh.end;
      const insertInsideDelete =
        (lh.start === lh.end && lh.start > rh.start && lh.start < rh.end) ||
        (rh.start === rh.end && rh.start > lh.start && rh.start < lh.end);

      if (sameInsertPoint || rangesOverlap || insertInsideDelete) {
        if (
          lh.start === rh.start &&
          lh.end === rh.end &&
          lh.replacement.join("\n") === rh.replacement.join("\n")
        ) {
          continue; // 两边做了完全相同的修改
        }
        return { ok: false, conflict: true };
      }
    }
  }

  // 合并所有互不重叠的 hunk，按起始位排序后拼出最终文本
  const all: EditHunk[] = [...localHunks];
  for (const rh of remoteHunks) {
    const dup = all.some(
      (h) =>
        h.start === rh.start &&
        h.end === rh.end &&
        h.replacement.join("\n") === rh.replacement.join("\n"),
    );
    if (!dup) all.push(rh);
  }
  all.sort((a, b) => a.start - b.start || a.end - b.end);

  const out: string[] = [];
  let cursor = 0;
  for (const h of all) {
    while (cursor < h.start) {
      out.push(baseLines[cursor]!);
      cursor++;
    }
    out.push(...h.replacement);
    cursor = h.end;
  }
  while (cursor < baseLines.length) {
    out.push(baseLines[cursor]!);
    cursor++;
  }

  return { ok: true, merged: out.join("\n"), autoMerged: true };
}
