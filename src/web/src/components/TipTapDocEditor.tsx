// 彻底重写的 TipTap + GFM 表格 + YAML Front Matter 双模式块编辑器（100% UIArc Pro 语义令牌）
// - 富文本模式：支持 h1-h3、加粗/斜体/删除线/行内代码、无序/有序/任务清单、引用、代码块、GFM 表格增删行列
// - 源码模式：等宽无损编辑完整 YAML Front Matter + 正文（含 <!-- human-locked --> 人工锁定注释）
// - 划词批注：选中 >= 2 字符时出现语义强调色「批注选中文本」按钮
import Link from "@tiptap/extension-link";
import Placeholder from "@tiptap/extension-placeholder";
import Table from "@tiptap/extension-table";
import TableCell from "@tiptap/extension-table-cell";
import TableHeader from "@tiptap/extension-table-header";
import TableRow from "@tiptap/extension-table-row";
import TaskItem from "@tiptap/extension-task-item";
import TaskList from "@tiptap/extension-task-list";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import {
  Bold,
  Code,
  FileCode2,
  Heading1,
  Heading2,
  Heading3,
  Italic,
  List,
  ListOrdered,
  ListTodo,
  MessageSquarePlus,
  Quote,
  Redo2,
  Strikethrough,
  Table2,
  Undo2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { joinFrontMatter, splitFrontMatter } from "../lib/markdown-doc.ts";
import {
  markdownToTipTapDoc,
  tipTapDocToMarkdown,
  type TipTapNode,
} from "../lib/tiptap-markdown.ts";
import { Button } from "./arc/button/button.tsx";
import { DropdownMenu } from "./arc/dropdown-menu/dropdown-menu.tsx";
import SegmentedControl from "./arc/segmented-control/segmented-control.tsx";
import { ToggleGroup, ToggleGroupItem } from "./arc/toggle-group/toggle-group.tsx";
import { FrontMatterCard } from "./FrontMatterCard.tsx";

export interface TipTapDocEditorProps {
  docKey: string;
  markdown: string;
  mode?: "edit" | "raw";
  onModeChange?: (mode: "edit" | "raw") => void;
  onChange: (nextMarkdown: string) => void;
  onRequestComment?: (anchorQuote: string, anchorContext: string) => void;
}

export function TipTapDocEditor({
  docKey,
  markdown,
  mode: controlledMode,
  onModeChange,
  onChange,
  onRequestComment,
}: TipTapDocEditorProps) {
  const [internalMode, setInternalMode] = useState<"edit" | "raw">("edit");
  const mode = controlledMode ?? internalMode;
  const setMode = (next: "edit" | "raw") => {
    setInternalMode(next);
    onModeChange?.(next);
  };

  const [selectionQuote, setSelectionQuote] = useState("");
  const [selectionContext, setSelectionContext] = useState("");

  // 记录当前文档的 Front Matter 切片状态，避免未改动 YAML 时丢失原始注释或缩进
  const parsedInitial = useMemo(() => splitFrontMatter(markdown), [docKey]);
  const [fmState, setFmState] = useState<{
    hasFrontMatter: boolean;
    rawYaml: string;
    eol: "\n" | "\r\n";
  }>({
    hasFrontMatter: parsedInitial.hasFrontMatter,
    rawYaml: parsedInitial.rawYaml,
    eol: parsedInitial.eol,
  });

  const lastEmittedRef = useRef(markdown);
  const fmRef = useRef(fmState);
  fmRef.current = fmState;

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3, 4, 5, 6] },
      }),
      TaskList,
      TaskItem.configure({ nested: true }),
      Table.configure({ resizable: false }),
      TableRow,
      TableHeader,
      TableCell,
      Link.configure({ openOnClick: false, autolink: true }),
      Placeholder.configure({
        placeholder: "开始撰写文档内容，支持 Markdown 快捷键、任务清单与 GFM 表格…",
      }),
    ],
    content: markdownToTipTapDoc(parsedInitial.body),
    onUpdate: ({ editor: ed }) => {
      const nextBody = tipTapDocToMarkdown(ed.getJSON() as TipTapNode);
      const nextFull = joinFrontMatter({
        hasFrontMatter: fmRef.current.hasFrontMatter,
        rawYaml: fmRef.current.rawYaml,
        body: nextBody,
        eol: fmRef.current.eol,
      });
      lastEmittedRef.current = nextFull;
      onChange(nextFull);
    },
    onSelectionUpdate: ({ editor: ed }) => {
      if (!onRequestComment) return;
      const { from, to } = ed.state.selection;
      if (to <= from) {
        setSelectionQuote("");
        return;
      }
      const quote = ed.state.doc.textBetween(from, to, " ").trim();
      if (quote.length < 2) {
        setSelectionQuote("");
        return;
      }
      const ctxFrom = Math.max(0, from - 36);
      const ctxTo = Math.min(ed.state.doc.content.size, to + 36);
      setSelectionQuote(quote.slice(0, 240));
      setSelectionContext(ed.state.doc.textBetween(ctxFrom, ctxTo, " ").trim());
    },
  });

  // 切换文档或外部强制刷新（如回滚版本 / 刷新远端）时重新载入
  useEffect(() => {
    const parsed = splitFrontMatter(markdown);
    setFmState({
      hasFrontMatter: parsed.hasFrontMatter,
      rawYaml: parsed.rawYaml,
      eol: parsed.eol,
    });
    lastEmittedRef.current = markdown;
    if (editor && mode === "edit") {
      editor.commands.setContent(markdownToTipTapDoc(parsed.body), false);
    }
    setSelectionQuote("");
    // 仅在切换文档 key 时强制全量重载，普通输入不打断光标
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey]);

  // 外部内容变更（例如版本恢复或冲突刷新）同步到编辑器
  useEffect(() => {
    if (markdown === lastEmittedRef.current) return;
    const parsed = splitFrontMatter(markdown);
    setFmState({
      hasFrontMatter: parsed.hasFrontMatter,
      rawYaml: parsed.rawYaml,
      eol: parsed.eol,
    });
    lastEmittedRef.current = markdown;
    if (editor && mode === "edit") {
      editor.commands.setContent(markdownToTipTapDoc(parsed.body), false);
    }
  }, [markdown, editor, mode]);

  const handleModeSwitch = (nextMode: "edit" | "raw") => {
    if (nextMode === mode) return;
    if (nextMode === "edit" && editor) {
      const parsed = splitFrontMatter(markdown);
      setFmState({
        hasFrontMatter: parsed.hasFrontMatter,
        rawYaml: parsed.rawYaml,
        eol: parsed.eol,
      });
      editor.commands.setContent(markdownToTipTapDoc(parsed.body), false);
    }
    setMode(nextMode);
  };

  const handleFrontMatterChange = (nextFm: { hasFrontMatter: boolean; rawYaml: string }) => {
    const nextState = { ...fmState, ...nextFm };
    setFmState(nextState);
    fmRef.current = nextState;
    const currentBody = splitFrontMatter(markdown).body;
    const nextFull = joinFrontMatter({
      hasFrontMatter: nextState.hasFrontMatter,
      rawYaml: nextState.rawYaml,
      body: currentBody,
      eol: nextState.eol,
    });
    lastEmittedRef.current = nextFull;
    onChange(nextFull);
  };

  const inTable = Boolean(editor?.isActive("table"));

  const headingValue = editor?.isActive("heading", { level: 1 })
    ? "h1"
    : editor?.isActive("heading", { level: 2 })
      ? "h2"
      : editor?.isActive("heading", { level: 3 })
        ? "h3"
        : "";

  const inlineActive: string[] = [];
  if (editor?.isActive("bold")) inlineActive.push("bold");
  if (editor?.isActive("italic")) inlineActive.push("italic");
  if (editor?.isActive("strike")) inlineActive.push("strike");
  if (editor?.isActive("code")) inlineActive.push("code");

  const blockActive: string[] = [];
  if (editor?.isActive("bulletList")) blockActive.push("bulletList");
  if (editor?.isActive("orderedList")) blockActive.push("orderedList");
  if (editor?.isActive("taskList")) blockActive.push("taskList");
  if (editor?.isActive("blockquote")) blockActive.push("blockquote");
  if (editor?.isActive("codeBlock")) blockActive.push("codeBlock");

  const tableMenuItems = useMemo(() => {
    if (!editor) return [];
    return [
      {
        label: "插入 3×3 表格",
        onSelect: () => {
          editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
        },
      },
      {
        label: "上方插入行",
        disabled: !inTable,
        separatorBefore: true,
        onSelect: () => editor.chain().focus().addRowBefore().run(),
      },
      {
        label: "下方插入行",
        disabled: !inTable,
        onSelect: () => editor.chain().focus().addRowAfter().run(),
      },
      {
        label: "左侧插入列",
        disabled: !inTable,
        onSelect: () => editor.chain().focus().addColumnBefore().run(),
      },
      {
        label: "右侧插入列",
        disabled: !inTable,
        onSelect: () => editor.chain().focus().addColumnAfter().run(),
      },
      {
        label: "切换表头行",
        disabled: !inTable,
        separatorBefore: true,
        onSelect: () => editor.chain().focus().toggleHeaderRow().run(),
      },
      {
        label: "删除当前行",
        disabled: !inTable,
        destructive: true,
        separatorBefore: true,
        onSelect: () => editor.chain().focus().deleteRow().run(),
      },
      {
        label: "删除当前列",
        disabled: !inTable,
        destructive: true,
        onSelect: () => editor.chain().focus().deleteColumn().run(),
      },
      {
        label: "删除整个表格",
        disabled: !inTable,
        destructive: true,
        onSelect: () => editor.chain().focus().deleteTable().run(),
      },
    ];
  }, [editor, inTable]);

  return (
    <div className="flex min-w-0 flex-col">
      {mode === "edit" ? (
        <FrontMatterCard
          hasFrontMatter={fmState.hasFrontMatter}
          rawYaml={fmState.rawYaml}
          onChange={handleFrontMatterChange}
        />
      ) : null}

      {/* 工具栏（全 UIArc 组件 + 窄屏自动折行不挤占） */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] px-2.5 py-1.5">
        {mode === "edit" && editor ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <ToggleGroup
              type="single"
              size="sm"
              label="标题层级"
              value={headingValue}
              onValueChange={(v) => {
                if (!v) editor.chain().focus().setParagraph().run();
                else if (v === "h1") editor.chain().focus().toggleHeading({ level: 1 }).run();
                else if (v === "h2") editor.chain().focus().toggleHeading({ level: 2 }).run();
                else if (v === "h3") editor.chain().focus().toggleHeading({ level: 3 }).run();
              }}
            >
              <ToggleGroupItem value="h1" label="一级标题">
                <Heading1 className="h-3.5 w-3.5" />
              </ToggleGroupItem>
              <ToggleGroupItem value="h2" label="二级标题">
                <Heading2 className="h-3.5 w-3.5" />
              </ToggleGroupItem>
              <ToggleGroupItem value="h3" label="三级标题">
                <Heading3 className="h-3.5 w-3.5" />
              </ToggleGroupItem>
            </ToggleGroup>

            <ToggleGroup
              type="multiple"
              size="sm"
              label="行内样式"
              value={inlineActive}
              onValueChange={() => {
                // 各按钮由 onClick 精准切换对应 mark
              }}
            >
              <ToggleGroupItem
                value="bold"
                label="加粗"
                onClick={() => editor.chain().focus().toggleBold().run()}
              >
                <Bold className="h-3.5 w-3.5" />
              </ToggleGroupItem>
              <ToggleGroupItem
                value="italic"
                label="斜体"
                onClick={() => editor.chain().focus().toggleItalic().run()}
              >
                <Italic className="h-3.5 w-3.5" />
              </ToggleGroupItem>
              <ToggleGroupItem
                value="strike"
                label="删除线"
                onClick={() => editor.chain().focus().toggleStrike().run()}
              >
                <Strikethrough className="h-3.5 w-3.5" />
              </ToggleGroupItem>
              <ToggleGroupItem
                value="code"
                label="行内代码"
                onClick={() => editor.chain().focus().toggleCode().run()}
              >
                <Code className="h-3.5 w-3.5" />
              </ToggleGroupItem>
            </ToggleGroup>

            <ToggleGroup
              type="multiple"
              size="sm"
              label="块结构"
              value={blockActive}
              onValueChange={() => {
                // 各按钮由 onClick 精准切换对应块节点
              }}
            >
              <ToggleGroupItem
                value="bulletList"
                label="无序列表"
                onClick={() => editor.chain().focus().toggleBulletList().run()}
              >
                <List className="h-3.5 w-3.5" />
              </ToggleGroupItem>
              <ToggleGroupItem
                value="orderedList"
                label="有序列表"
                onClick={() => editor.chain().focus().toggleOrderedList().run()}
              >
                <ListOrdered className="h-3.5 w-3.5" />
              </ToggleGroupItem>
              <ToggleGroupItem
                value="taskList"
                label="任务清单"
                onClick={() => editor.chain().focus().toggleTaskList().run()}
              >
                <ListTodo className="h-3.5 w-3.5" />
              </ToggleGroupItem>
              <ToggleGroupItem
                value="blockquote"
                label="引用"
                onClick={() => editor.chain().focus().toggleBlockquote().run()}
              >
                <Quote className="h-3.5 w-3.5" />
              </ToggleGroupItem>
              <ToggleGroupItem
                value="codeBlock"
                label="代码块"
                onClick={() => editor.chain().focus().toggleCodeBlock().run()}
              >
                <FileCode2 className="h-3.5 w-3.5" />
              </ToggleGroupItem>
            </ToggleGroup>

            <DropdownMenu
              label="表格"
              icon={<Table2 className="h-3.5 w-3.5" />}
              items={tableMenuItems}
            />

            <div className="flex items-center gap-0.5">
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                disabled={!editor.can().undo()}
                onClick={() => editor.chain().focus().undo().run()}
                aria-label="撤销"
              >
                <Undo2 className="h-3.5 w-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                disabled={!editor.can().redo()}
                onClick={() => editor.chain().focus().redo().run()}
                aria-label="重做"
              >
                <Redo2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        ) : (
          <div className="text-xs text-[var(--text-secondary)]">
            源码模式（无损保留 YAML Front Matter 与人工锁定注释）
          </div>
        )}

        <div className="flex shrink-0 items-center gap-2">
          {mode === "edit" && selectionQuote && onRequestComment ? (
            <Button
              variant="primary"
              size="sm"
              onClick={() => onRequestComment(selectionQuote, selectionContext)}
            >
              <MessageSquarePlus className="h-3.5 w-3.5" />
              <span>批注选中文本</span>
            </Button>
          ) : null}
          <SegmentedControl
            label="编辑模式"
            options={[
              { value: "edit", label: "富文本" },
              { value: "raw", label: "源码" },
            ]}
            value={mode}
            onValueChange={(v) => handleModeSwitch(v as "edit" | "raw")}
          />
        </div>
      </div>

      {/* 编辑画布 */}
      {mode === "edit" ? (
        <div className="min-w-0 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-5 py-4 sm:px-7 sm:py-5">
          <EditorContent editor={editor} />
        </div>
      ) : (
        <textarea
          aria-label="Markdown 源码编辑器"
          value={markdown}
          onChange={(e) => {
            lastEmittedRef.current = e.target.value;
            onChange(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Tab") {
              e.preventDefault();
              const target = e.currentTarget;
              const start = target.selectionStart;
              const end = target.selectionEnd;
              const next = `${markdown.slice(0, start)}  ${markdown.slice(end)}`;
              lastEmittedRef.current = next;
              onChange(next);
              requestAnimationFrame(() => {
                target.selectionStart = target.selectionEnd = start + 2;
              });
            }
          }}
          spellCheck={false}
          className="pipa-mono min-h-[480px] w-full resize-y rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] p-4 text-[13px] leading-relaxed text-[var(--foreground)] focus:border-[var(--border-strong)] focus:outline-none"
        />
      )}
    </div>
  );
}
