// 基于 unified + remark-parse + remark-gfm 的 TipTap ProseMirror JSON <-> GFM Markdown 双向转换器
// 纯函数实现（零 DOM 依赖），支持：
// - h1-h6、加粗、斜体、删除线、行内代码、链接
// - 嵌套无序/有序列表、GFM 任务清单（taskList/taskItem）
// - 引用块、带语言 fenced 代码块、分割线
// - 完整 GFM 表格（table/tableRow/tableHeader/tableCell，支持对齐/管道符转义/空单元格）
// - <!-- human-locked --> / <!-- /human-locked --> 人工锁定注释块无损往返
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

export interface TipTapMark {
  type: string;
  attrs?: Record<string, unknown>;
}

export interface TipTapNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: TipTapNode[];
  marks?: TipTapMark[];
  text?: string;
}

interface MdastNode {
  type: string;
  value?: string;
  depth?: number;
  lang?: string | null;
  url?: string;
  title?: string | null;
  ordered?: boolean;
  start?: number | null;
  checked?: boolean | null;
  align?: Array<"left" | "right" | "center" | null> | null;
  children?: MdastNode[];
}

const parser = unified().use(remarkParse).use(remarkGfm);

function makeParagraph(text: string): TipTapNode {
  return text ? { type: "paragraph", content: [{ type: "text", text }] } : { type: "paragraph" };
}

function convertInlineNodes(nodes: MdastNode[] | undefined, marks: TipTapMark[] = []): TipTapNode[] {
  if (!nodes || nodes.length === 0) return [];
  const out: TipTapNode[] = [];

  for (const node of nodes) {
    switch (node.type) {
      case "text":
        if (node.value) {
          out.push(
            marks.length > 0
              ? { type: "text", text: node.value, marks: [...marks] }
              : { type: "text", text: node.value },
          );
        }
        break;
      case "strong":
        out.push(...convertInlineNodes(node.children, [...marks, { type: "bold" }]));
        break;
      case "emphasis":
        out.push(...convertInlineNodes(node.children, [...marks, { type: "italic" }]));
        break;
      case "delete":
        out.push(...convertInlineNodes(node.children, [...marks, { type: "strike" }]));
        break;
      case "inlineCode":
        if (node.value) {
          out.push({
            type: "text",
            text: node.value,
            marks: [...marks, { type: "code" }],
          });
        }
        break;
      case "link":
        out.push(
          ...convertInlineNodes(node.children, [
            ...marks,
            { type: "link", attrs: { href: node.url ?? "", title: node.title ?? null } },
          ]),
        );
        break;
      case "break":
        out.push({ type: "hardBreak" });
        break;
      case "html":
        if (node.value?.trim().toLowerCase() === "<br>" || node.value?.trim().toLowerCase() === "<br/>") {
          out.push({ type: "hardBreak" });
        } else if (node.value) {
          out.push(
            marks.length > 0
              ? { type: "text", text: node.value, marks: [...marks] }
              : { type: "text", text: node.value },
          );
        }
        break;
      case "image":
        if (node.url) {
          const label = node.title ? `![${node.title}](${node.url})` : `![](${node.url})`;
          out.push({ type: "text", text: label, marks: marks.length ? [...marks] : undefined });
        }
        break;
      default:
        if (node.children) {
          out.push(...convertInlineNodes(node.children, marks));
        } else if (node.value) {
          out.push({ type: "text", text: node.value, marks: marks.length ? [...marks] : undefined });
        }
    }
  }
  return out;
}

function convertList(node: MdastNode): TipTapNode {
  const items = node.children ?? [];
  const isTaskList = items.some((it) => typeof it.checked === "boolean");

  if (isTaskList) {
    return {
      type: "taskList",
      content: items.map((item) => {
        const blocks = convertBlockNodes(item.children);
        return {
          type: "taskItem",
          attrs: { checked: Boolean(item.checked) },
          content: blocks.length > 0 ? blocks : [{ type: "paragraph" }],
        };
      }),
    };
  }

  return {
    type: node.ordered ? "orderedList" : "bulletList",
    ...(node.ordered && node.start && node.start !== 1 ? { attrs: { start: node.start } } : {}),
    content: items.map((item) => {
      const blocks = convertBlockNodes(item.children);
      return {
        type: "listItem",
        content: blocks.length > 0 ? blocks : [{ type: "paragraph" }],
      };
    }),
  };
}

function convertTable(node: MdastNode): TipTapNode {
  const rows = node.children ?? [];
  return {
    type: "table",
    content: rows.map((row, rowIndex) => {
      const cells = row.children ?? [];
      return {
        type: "tableRow",
        content: cells.map((cell, colIndex) => {
          const inline = convertInlineNodes(cell.children);
          const align = node.align?.[colIndex] ?? null;
          return {
            type: rowIndex === 0 ? "tableHeader" : "tableCell",
            ...(align ? { attrs: { align } } : {}),
            content: [
              inline.length > 0 ? { type: "paragraph", content: inline } : { type: "paragraph" },
            ],
          };
        }),
      };
    }),
  };
}

function convertBlockNodes(nodes: MdastNode[] | undefined): TipTapNode[] {
  if (!nodes || nodes.length === 0) return [];
  const out: TipTapNode[] = [];

  for (const node of nodes) {
    switch (node.type) {
      case "heading": {
        const content = convertInlineNodes(node.children);
        out.push({
          type: "heading",
          attrs: { level: Math.min(6, Math.max(1, node.depth ?? 1)) },
          ...(content.length > 0 ? { content } : {}),
        });
        break;
      }
      case "paragraph": {
        const content = convertInlineNodes(node.children);
        out.push(content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" });
        break;
      }
      case "blockquote": {
        const content = convertBlockNodes(node.children);
        out.push({
          type: "blockquote",
          content: content.length > 0 ? content : [{ type: "paragraph" }],
        });
        break;
      }
      case "code":
        out.push({
          type: "codeBlock",
          attrs: { language: node.lang ?? null },
          ...(node.value ? { content: [{ type: "text", text: node.value }] } : {}),
        });
        break;
      case "list":
        out.push(convertList(node));
        break;
      case "table":
        out.push(convertTable(node));
        break;
      case "thematicBreak":
        out.push({ type: "horizontalRule" });
        break;
      case "html":
        // 原样保留 <!-- human-locked --> 等 HTML 注释行，确保保存时无损往返
        if (node.value) {
          out.push(makeParagraph(node.value.trim()));
        }
        break;
      default:
        if (node.children) {
          out.push(...convertBlockNodes(node.children));
        } else if (node.value) {
          out.push(makeParagraph(node.value));
        }
    }
  }
  return out;
}

/** 将 GFM Markdown 正文解析为 TipTap ProseMirror JSON 文档 */
export function markdownToTipTapDoc(markdown: string): TipTapNode {
  if (!markdown.trim()) {
    return { type: "doc", content: [{ type: "paragraph" }] };
  }
  const tree = parser.parse(markdown) as unknown as MdastNode;
  const content = convertBlockNodes(tree.children);
  return {
    type: "doc",
    content: content.length > 0 ? content : [{ type: "paragraph" }],
  };
}

// ============================================================
// ProseMirror JSON -> GFM Markdown 序列化
// ============================================================

function serializeInlineNode(node: TipTapNode): string {
  if (node.type === "hardBreak") return "\n";
  if (node.type !== "text") {
    return (node.content ?? []).map(serializeInlineNode).join("");
  }
  let text = node.text ?? "";
  const marks = node.marks ?? [];
  const hasCode = marks.some((m) => m.type === "code");
  if (hasCode) {
    const maxTicks = Math.max(0, ...(text.match(/`+/g)?.map((m) => m.length) ?? [0]));
    const fence = "`".repeat(maxTicks + 1);
    text = text.startsWith("`") || text.endsWith("`") ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
  }
  for (const mark of marks) {
    if (mark.type === "code") continue;
    if (mark.type === "bold") text = `**${text}**`;
    else if (mark.type === "italic") text = `*${text}*`;
    else if (mark.type === "strike") text = `~~${text}~~`;
    else if (mark.type === "link") {
      const href = String(mark.attrs?.href ?? "");
      text = href ? `[${text}](${href})` : text;
    }
  }
  return text;
}

function serializeInlineChildren(node: TipTapNode): string {
  return (node.content ?? []).map(serializeInlineNode).join("");
}

function escapeTableCell(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");
}

function serializeTable(node: TipTapNode): string {
  const rows = node.content ?? [];
  if (rows.length === 0) return "";
  const matrix: string[][] = [];
  let maxCols = 0;

  for (const row of rows) {
    const cells = (row.content ?? []).map((cell) => {
      const inner = (cell.content ?? [])
        .map((block) => serializeInlineChildren(block))
        .join("\n")
        .trim();
      return escapeTableCell(inner);
    });
    maxCols = Math.max(maxCols, cells.length);
    matrix.push(cells);
  }
  if (maxCols === 0) return "";

  const padRow = (cells: string[]) => {
    const copy = [...cells];
    while (copy.length < maxCols) copy.push("");
    return `| ${copy.join(" | ")} |`;
  };

  const lines: string[] = [];
  lines.push(padRow(matrix[0]!));
  lines.push(`| ${Array.from({ length: maxCols }, () => "---").join(" | ")} |`);
  for (let i = 1; i < matrix.length; i += 1) {
    lines.push(padRow(matrix[i]!));
  }
  return lines.join("\n");
}

function indentMultiline(text: string, firstPrefix: string, restPrefix: string): string {
  const lines = text.split("\n");
  return lines
    .map((line, i) => (i === 0 ? `${firstPrefix}${line}` : line ? `${restPrefix}${line}` : restPrefix.trimEnd()))
    .join("\n");
}

function serializeListItemBlocks(blocks: TipTapNode[] | undefined): string {
  if (!blocks || blocks.length === 0) return "";
  const parts: string[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    const rendered = serializeBlockNode(block);
    if (!rendered && i > 0) continue;
    parts.push(rendered);
  }
  return parts.join("\n");
}

function serializeBlockNode(node: TipTapNode): string {
  switch (node.type) {
    case "heading": {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level ?? 1)));
      return `${"#".repeat(level)} ${serializeInlineChildren(node)}`;
    }
    case "paragraph":
      return serializeInlineChildren(node);
    case "horizontalRule":
      return "---";
    case "codeBlock": {
      const lang = typeof node.attrs?.language === "string" && node.attrs.language ? node.attrs.language : "";
      const code = (node.content ?? []).map((c) => c.text ?? "").join("");
      const maxTicks = Math.max(2, ...(code.match(/`{3,}/g)?.map((m) => m.length) ?? [0]));
      const fence = "`".repeat(maxTicks + 1);
      return `${fence}${lang}\n${code}\n${fence}`;
    }
    case "blockquote": {
      const inner = (node.content ?? []).map(serializeBlockNode).join("\n\n");
      return inner
        .split("\n")
        .map((line) => (line ? `> ${line}` : ">"))
        .join("\n");
    }
    case "bulletList": {
      return (node.content ?? [])
        .map((item) => {
          const body = serializeListItemBlocks(item.content);
          return indentMultiline(body, "- ", "  ");
        })
        .join("\n");
    }
    case "orderedList": {
      const start = Number(node.attrs?.start ?? 1);
      return (node.content ?? [])
        .map((item, idx) => {
          const prefix = `${start + idx}. `;
          const body = serializeListItemBlocks(item.content);
          return indentMultiline(body, prefix, " ".repeat(prefix.length));
        })
        .join("\n");
    }
    case "taskList": {
      return (node.content ?? [])
        .map((item) => {
          const checked = Boolean(item.attrs?.checked);
          const body = serializeListItemBlocks(item.content);
          return indentMultiline(body, checked ? "- [x] " : "- [ ] ", "  ");
        })
        .join("\n");
    }
    case "table":
      return serializeTable(node);
    default:
      if (node.content) return node.content.map(serializeBlockNode).join("\n\n");
      return node.text ?? "";
  }
}

/** 将 TipTap ProseMirror JSON 文档序列化为规范 GFM Markdown */
export function tipTapDocToMarkdown(doc: TipTapNode): string {
  const blocks = (doc.content ?? []).map(serializeBlockNode);
  return blocks.join("\n\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}
