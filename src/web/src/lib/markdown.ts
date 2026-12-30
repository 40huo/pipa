// 统一导出 Markdown/Front Matter/TipTap GFM AST 工具（已废除旧版 225 行手写正则）
export {
  type FrontMatterEntry,
  joinFrontMatter,
  type LockedSegment,
  type ParsedMarkdownDoc,
  parseHumanLockedSections,
  parseYamlSafe,
  splitFrontMatter,
  stripLockCommentMarkers,
  updateYamlEntries,
} from "./markdown-doc.ts";
export {
  markdownToTipTapDoc,
  tipTapDocToMarkdown,
  type TipTapMark,
  type TipTapNode,
} from "./tiptap-markdown.ts";
