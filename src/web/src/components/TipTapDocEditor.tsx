// TipTap + GFM 表格 + YAML Front Matter 双模式块编辑器（Coss UI Toolbar + Menu + SegmentedControl）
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
import { Button } from "@/components/ui/button.tsx";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@/components/ui/menu.tsx";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { Toggle } from "@/components/ui/toggle.tsx";
import { Toolbar, ToolbarSeparator } from "@/components/ui/toolbar.tsx";
import { joinFrontMatter, splitFrontMatter } from "../lib/markdown-doc.ts";
import {
  markdownToTipTapDoc,
  tipTapDocToMarkdown,
  type TipTapNode,
} from "../lib/tiptap-markdown.ts";
import { FrontMatterCard } from "./FrontMatterCard.tsx";

interface TipTapDocEditorProps {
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey]);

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

  return (
    <div className="flex min-w-0 flex-col">
      {mode === "edit" ? (
        <FrontMatterCard
          hasFrontMatter={fmState.hasFrontMatter}
          rawYaml={fmState.rawYaml}
          onChange={handleFrontMatterChange}
        />
      ) : null}

      {/* 工具栏（Coss Toolbar + Toggle + Menu，窄屏自然折行不挤占） */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-2 py-1">
        {mode === "edit" && editor ? (
          <Toolbar className="flex min-w-0 flex-wrap items-center gap-0.5 border-0 bg-transparent p-0">
            <Toggle
              size="sm"
              aria-label="一级标题"
              pressed={editor.isActive("heading", { level: 1 })}
              onPressedChange={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}
            >
              <Heading1 />
            </Toggle>
            <Toggle
              size="sm"
              aria-label="二级标题"
              pressed={editor.isActive("heading", { level: 2 })}
              onPressedChange={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
            >
              <Heading2 />
            </Toggle>
            <Toggle
              size="sm"
              aria-label="三级标题"
              pressed={editor.isActive("heading", { level: 3 })}
              onPressedChange={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}
            >
              <Heading3 />
            </Toggle>

            <ToolbarSeparator className="mx-1 h-4" />

            <Toggle
              size="sm"
              aria-label="加粗"
              pressed={editor.isActive("bold")}
              onPressedChange={() => editor.chain().focus().toggleBold().run()}
            >
              <Bold />
            </Toggle>
            <Toggle
              size="sm"
              aria-label="斜体"
              pressed={editor.isActive("italic")}
              onPressedChange={() => editor.chain().focus().toggleItalic().run()}
            >
              <Italic />
            </Toggle>
            <Toggle
              size="sm"
              aria-label="删除线"
              pressed={editor.isActive("strike")}
              onPressedChange={() => editor.chain().focus().toggleStrike().run()}
            >
              <Strikethrough />
            </Toggle>
            <Toggle
              size="sm"
              aria-label="行内代码"
              pressed={editor.isActive("code")}
              onPressedChange={() => editor.chain().focus().toggleCode().run()}
            >
              <Code />
            </Toggle>

            <ToolbarSeparator className="mx-1 h-4" />

            <Toggle
              size="sm"
              aria-label="无序列表"
              pressed={editor.isActive("bulletList")}
              onPressedChange={() => editor.chain().focus().toggleBulletList().run()}
            >
              <List />
            </Toggle>
            <Toggle
              size="sm"
              aria-label="有序列表"
              pressed={editor.isActive("orderedList")}
              onPressedChange={() => editor.chain().focus().toggleOrderedList().run()}
            >
              <ListOrdered />
            </Toggle>
            <Toggle
              size="sm"
              aria-label="任务清单"
              pressed={editor.isActive("taskList")}
              onPressedChange={() => editor.chain().focus().toggleTaskList().run()}
            >
              <ListTodo />
            </Toggle>
            <Toggle
              size="sm"
              aria-label="引用"
              pressed={editor.isActive("blockquote")}
              onPressedChange={() => editor.chain().focus().toggleBlockquote().run()}
            >
              <Quote />
            </Toggle>
            <Toggle
              size="sm"
              aria-label="代码块"
              pressed={editor.isActive("codeBlock")}
              onPressedChange={() => editor.chain().focus().toggleCodeBlock().run()}
            >
              <FileCode2 />
            </Toggle>

            <ToolbarSeparator className="mx-1 h-4" />

            <Menu>
              <MenuTrigger render={<Button variant="ghost" size="xs" />}>
                <Table2 />
                <span>表格</span>
              </MenuTrigger>
              <MenuPopup>
                <MenuItem
                  onClick={() =>
                    editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
                  }
                >
                  插入 3×3 表格
                </MenuItem>
                <MenuSeparator />
                <MenuItem
                  disabled={!inTable}
                  onClick={() => editor.chain().focus().addRowBefore().run()}
                >
                  上方插入行
                </MenuItem>
                <MenuItem
                  disabled={!inTable}
                  onClick={() => editor.chain().focus().addRowAfter().run()}
                >
                  下方插入行
                </MenuItem>
                <MenuItem
                  disabled={!inTable}
                  onClick={() => editor.chain().focus().addColumnBefore().run()}
                >
                  左侧插入列
                </MenuItem>
                <MenuItem
                  disabled={!inTable}
                  onClick={() => editor.chain().focus().addColumnAfter().run()}
                >
                  右侧插入列
                </MenuItem>
                <MenuSeparator />
                <MenuItem
                  disabled={!inTable}
                  onClick={() => editor.chain().focus().toggleHeaderRow().run()}
                >
                  切换表头行
                </MenuItem>
                <MenuSeparator />
                <MenuItem
                  variant="destructive"
                  disabled={!inTable}
                  onClick={() => editor.chain().focus().deleteRow().run()}
                >
                  删除当前行
                </MenuItem>
                <MenuItem
                  variant="destructive"
                  disabled={!inTable}
                  onClick={() => editor.chain().focus().deleteColumn().run()}
                >
                  删除当前列
                </MenuItem>
                <MenuItem
                  variant="destructive"
                  disabled={!inTable}
                  onClick={() => editor.chain().focus().deleteTable().run()}
                >
                  删除整个表格
                </MenuItem>
              </MenuPopup>
            </Menu>

            <div className="flex items-center gap-0.5">
              <Button
                variant="ghost"
                size="icon-xs"
                disabled={!editor.can().undo()}
                onClick={() => editor.chain().focus().undo().run()}
                aria-label="撤销"
              >
                <Undo2 />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                disabled={!editor.can().redo()}
                onClick={() => editor.chain().focus().redo().run()}
                aria-label="重做"
              >
                <Redo2 />
              </Button>
            </div>
          </Toolbar>
        ) : (
          <div className="px-1 text-xs text-muted-foreground">
            源码模式（无损保留 YAML Front Matter 与人工锁定注释）
          </div>
        )}

        <div className="flex shrink-0 items-center gap-2">
          {mode === "edit" && selectionQuote && onRequestComment ? (
            <Button
              size="xs"
              onClick={() => onRequestComment(selectionQuote, selectionContext)}
            >
              <MessageSquarePlus />
              <span>批注选中文本</span>
            </Button>
          ) : null}
          <SegmentedControl size="sm">
            <SegmentedControlItem
              aria-pressed={mode === "edit"}
              data-pressed={mode === "edit" ? "" : undefined}
              onClick={() => handleModeSwitch("edit")}
            >
              富文本
            </SegmentedControlItem>
            <SegmentedControlItem
              aria-pressed={mode === "raw"}
              data-pressed={mode === "raw" ? "" : undefined}
              onClick={() => handleModeSwitch("raw")}
            >
              源码
            </SegmentedControlItem>
          </SegmentedControl>
        </div>
      </div>

      {/* 编辑画布 */}
      {mode === "edit" ? (
        <div className="min-w-0 overflow-x-auto rounded-xl border border-border bg-card px-5 py-4 sm:px-7 sm:py-5">
          <EditorContent editor={editor} />
        </div>
      ) : (
        <Textarea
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
          className="min-h-[480px] w-full resize-y bg-code font-mono text-[13px] leading-relaxed"
        />
      )}
    </div>
  );
}
