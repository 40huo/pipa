// 纯文档解析与无损往返序列化工具（YAML Front Matter + <!-- human-locked --> + GFM/TipTap 辅助）
// 不依赖 DOM / React，可在 Node/Bun 离线单测中直接验证双向保真。
import { Document, isMap, isPair, isScalar, parseDocument } from "yaml";

export interface FrontMatterEntry {
  key: string;
  value: unknown;
  kind: "string" | "number" | "boolean" | "array" | "object" | "null";
}

export interface ParsedMarkdownDoc {
  hasFrontMatter: boolean;
  /** 原始 YAML 片段（不含 --- 分隔符），未修改时原样拼回确保注释与格式无损 */
  rawYaml: string;
  /** 解析后的键值映射（YAML 语法错误时为空对象） */
  data: Record<string, unknown>;
  /** 保持 YAML 原始顺序的字段列表 */
  entries: FrontMatterEntry[];
  /** 解析出错时的中文提示（不阻塞正文编辑与保存） */
  parseError: string | null;
  /** 去除 Front Matter 后的正文 Markdown */
  body: string;
  /** 原始换行风格，拼回时保持一致 */
  eol: "\n" | "\r\n";
}

const FRONT_MATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

function detectValueKind(value: unknown): FrontMatterEntry["kind"] {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return "number";
  if (typeof value === "object") return "object";
  return "string";
}

/** 拆分 Markdown 文档为 YAML Front Matter 与正文，保留换行符与原始 YAML 文本 */
export function splitFrontMatter(raw: string): ParsedMarkdownDoc {
  const eol: "\n" | "\r\n" = raw.includes("\r\n") ? "\r\n" : "\n";
  const match = FRONT_MATTER_RE.exec(raw);
  if (!match) {
    return {
      hasFrontMatter: false,
      rawYaml: "",
      data: {},
      entries: [],
      parseError: null,
      body: raw,
      eol,
    };
  }

  const rawYaml = match[1] ?? "";
  const body = raw.slice(match[0].length);
  const parsed = parseYamlSafe(rawYaml);
  return {
    hasFrontMatter: true,
    rawYaml,
    data: parsed.data,
    entries: parsed.entries,
    parseError: parsed.error,
    body,
    eol,
  };
}

export function parseYamlSafe(rawYaml: string): {
  data: Record<string, unknown>;
  entries: FrontMatterEntry[];
  error: string | null;
} {
  if (!rawYaml.trim()) {
    return { data: {}, entries: [], error: null };
  }
  try {
    const doc = parseDocument(rawYaml, { prettyErrors: true });
    if (doc.errors.length > 0) {
      return {
        data: {},
        entries: [],
        error: `YAML 解析失败：${doc.errors[0]!.message}`,
      };
    }
    const jsVal = doc.toJS() as unknown;
    if (!jsVal || typeof jsVal !== "object" || Array.isArray(jsVal)) {
      return {
        data: {},
        entries: [],
        error: "Front Matter 根节点必须是 YAML 对象（键值对）",
      };
    }
    const record = jsVal as Record<string, unknown>;
    const entries: FrontMatterEntry[] = [];
    if (isMap(doc.contents)) {
      for (const item of doc.contents.items) {
        if (isPair(item) && isScalar(item.key)) {
          const key = String(item.key.value ?? "");
          if (key) {
            const value = record[key];
            entries.push({ key, value, kind: detectValueKind(value) });
          }
        }
      }
    } else {
      for (const [key, value] of Object.entries(record)) {
        entries.push({ key, value, kind: detectValueKind(value) });
      }
    }
    return { data: record, entries, error: null };
  } catch (err) {
    return {
      data: {},
      entries: [],
      error: `YAML 解析异常：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * 基于 YAML AST 更新或删除字段，尽量保留原始注释、引号风格与字段顺序。
 * 若原 YAML 为空或损坏，则构建干净的新 Document。
 */
export function updateYamlEntries(
  rawYaml: string,
  nextEntries: Array<{ key: string; value: unknown }>,
): string {
  const validEntries = nextEntries.filter((e) => e.key.trim().length > 0);
  if (validEntries.length === 0) return "";

  let doc: Document;
  try {
    doc = rawYaml.trim() ? parseDocument(rawYaml) : new Document({});
    if (doc.errors.length > 0 || !isMap(doc.contents)) {
      doc = new Document({});
    }
  } catch {
    doc = new Document({});
  }

  const nextKeys = new Set(validEntries.map((e) => e.key.trim()));
  if (isMap(doc.contents)) {
    const existingKeys: string[] = [];
    for (const item of doc.contents.items) {
      if (isPair(item) && isScalar(item.key)) {
        existingKeys.push(String(item.key.value ?? ""));
      }
    }
    for (const oldKey of existingKeys) {
      if (!nextKeys.has(oldKey)) {
        doc.delete(oldKey);
      }
    }
  }

  for (const entry of validEntries) {
    doc.set(entry.key.trim(), entry.value);
  }

  return doc.toString({ lineWidth: 0 }).trimEnd();
}

/** 无损拼回 Front Matter 与正文；未改动 YAML 时原样写回 rawYaml 保证逐字节保真 */
export function joinFrontMatter(input: {
  hasFrontMatter: boolean;
  rawYaml: string;
  body: string;
  eol?: "\n" | "\r\n";
}): string {
  const eol = input.eol ?? "\n";
  if (!input.hasFrontMatter) return input.body;
  const trimmedYaml = input.rawYaml.replace(/\r?\n$/, "");
  const sep = eol;
  if (!trimmedYaml.trim()) {
    return input.body;
  }
  const head = `---${sep}${trimmedYaml}${sep}---`;
  if (!input.body) return `${head}${sep}`;
  return `${head}${sep}${input.body}`;
}

// ============================================================
// <!-- human-locked --> 人工锁定段落解析（用于项目概览与 Docs 高亮）
// ============================================================

export interface LockedSegment {
  kind: "normal" | "locked";
  text: string;
}

const LOCK_START_RE = /<!--\s*human-locked(?:\s*:[^>]*)?\s*-->/i;
const LOCK_END_RE = /<!--\s*\/human-locked\s*-->/i;

/**
 * 将正文拆分为普通段落与人工锁定段落。
 * 所有 <!-- human-locked --> / <!-- /human-locked --> 注释标记都会保留在原始 text 中，
 * 以便 UI 展示清晰锁条的同时底层保存无损往返。
 */
export function parseHumanLockedSections(body: string): LockedSegment[] {
  if (!LOCK_START_RE.test(body)) {
    return body ? [{ kind: "normal", text: body }] : [];
  }
  const segments: LockedSegment[] = [];
  let cursor = 0;

  while (cursor < body.length) {
    const rest = body.slice(cursor);
    const startMatch = LOCK_START_RE.exec(rest);
    if (!startMatch) {
      if (rest.length > 0) segments.push({ kind: "normal", text: rest });
      break;
    }
    const startIdx = cursor + startMatch.index;
    if (startIdx > cursor) {
      segments.push({ kind: "normal", text: body.slice(cursor, startIdx) });
    }
    const afterStart = startIdx + startMatch[0].length;
    const endMatch = LOCK_END_RE.exec(body.slice(afterStart));
    if (!endMatch) {
      // 未闭合标记：保留为锁定段直到文末，避免静默吞掉人工内容
      segments.push({ kind: "locked", text: body.slice(startIdx) });
      break;
    }
    const endIdx = afterStart + endMatch.index + endMatch[0].length;
    segments.push({ kind: "locked", text: body.slice(startIdx, endIdx) });
    cursor = endIdx;
  }

  return segments;
}

/** 提取锁定块内部的纯可读正文（去掉首尾注释标记，仅供预览渲染） */
export function stripLockCommentMarkers(lockedText: string): string {
  return lockedText
    .replace(new RegExp(`^${LOCK_START_RE.source}\\s*`, "i"), "")
    .replace(new RegExp(`\\s*${LOCK_END_RE.source}$`, "i"), "")
    .trim();
}
