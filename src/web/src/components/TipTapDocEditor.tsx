// 类 Notion 块编辑器（TipTap + 底层纯 Markdown + 划词锚定批注触发器）
import { useEffect, useRef, useState } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Placeholder from "@tiptap/extension-placeholder";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import {
  Bold,
  CheckSquare,
  Code,
  Code2,
  FileCode2,
  Heading1,
  Heading2,
  Heading3,
  Italic,
  List,
  ListOrdered,
  MessageSquarePlus,
  Quote,
  Redo2,
  Undo2,
} from "lucide-react";
import { htmlToMarkdown, markdownToHtml } from "../lib/markdown.ts";

interface TipTapDocEditorProps {
  docKey: string;
  markdown: string;
  readOnly?: boolean;
  onChangeMarkdown: (nextMarkdown: string) => void;
  onSelectForComment: (quote: string, context: string) => void;
}

export function TipTapDocEditor({
  docKey,
  markdown,
  readOnly = false,
  onChangeMarkdown,
  onSelectForComment,
}: TipTapDocEditorProps) {
  const [rawMode, setRawMode] = useState(false);
  const [selectedQuote, setSelectedQuote] = useState<{ quote: string; context: string } | null>(
    null,
  );
  const lastEmittedRef = useRef<string>(markdown);
  const lastDocKeyRef = useRef<string>(docKey);

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3] },
      }),
      TaskList,
      TaskItem.configure({ nested: true }),
      Placeholder.configure({
        placeholder: "输入内容，或划选任意正文添加审阅批注…",
      }),
    ],
    content: markdownToHtml(markdown),
    editable: !readOnly,
    onUpdate({ editor: ed }) {
      const nextMd = htmlToMarkdown(ed.getHTML());
      lastEmittedRef.current = nextMd;
      onChangeMarkdown(nextMd);
    },
    onSelectionUpdate({ editor: ed }) {
      const { from, to } = ed.state.selection;
      if (to - from < 2) {
        setSelectedQuote(null);
        return;
      }
      const quote = ed.state.doc.textBetween(from, to, " ").trim();
      if (!quote) {
        setSelectedQuote(null);
        return;
      }
      const ctxStart = Math.max(0, from - 40);
      const ctxEnd = Math.min(ed.state.doc.content.size, to + 40);
      const context = ed.state.doc.textBetween(ctxStart, ctxEnd, " ").trim();
      setSelectedQuote({ quote: quote.slice(0, 240), context: context.slice(0, 320) });
    },
  });

  useEffect(() => {
    if (!editor) return;
    editor.setEditable(!readOnly);
  }, [editor, readOnly]);

  // 切换文档或外部刷新正文时同步到 TipTap
  useEffect(() => {
    if (!editor) return;
    const switchedDoc = lastDocKeyRef.current !== docKey;
    if (switchedDoc || markdown !== lastEmittedRef.current) {
      lastDocKeyRef.current = docKey;
      lastEmittedRef.current = markdown;
      editor.commands.setContent(markdownToHtml(markdown), false);
      setSelectedQuote(null);
    }
  }, [editor, docKey, markdown]);

  const handleRawSelection = (e: React.SyntheticEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    const s = el.selectionStart;
    const end = el.selectionEnd;
    if (end - s < 2) {
      setSelectedQuote(null);
      return;
    }
    const quote = el.value.slice(s, end).trim();
    if (!quote) {
      setSelectedQuote(null);
      return;
    }
    const context = el.value.slice(Math.max(0, s - 40), Math.min(el.value.length, end + 40)).trim();
    setSelectedQuote({ quote: quote.slice(0, 240), context: context.slice(0, 320) });
  };

  const ToolBtn = ({
    active,
    onClick,
    title,
    children,
  }: {
    active?: boolean;
    onClick: () => void;
    title: string;
    children: React.ReactNode;
  }) => (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={`rounded-md p-1.5 text-xs transition-colors ${
        active
          ? "bg-amber-100 text-amber-900"
          : "text-stone-600 hover:bg-stone-100 hover:text-stone-900"
      }`}
    >
      {children}
    </button>
  );

  return (
    <div className="flex flex-col">
      {/* 精简块编辑工具栏 + 划词批注浮动触发胶囊 */}
      <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 bg-white/95 px-3 py-2 backdrop-blur">
        <div className="flex flex-wrap items-center gap-0.5">
          {!rawMode && editor && !readOnly && (
            <>
              <ToolBtn
                title="一级标题"
                active={editor.isActive("heading", { level: 1 })}
                onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}
              >
                <Heading1 className="h-4 w-4" />
              </ToolBtn>
              <ToolBtn
                title="二级标题"
                active={editor.isActive("heading", { level: 2 })}
                onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
              >
                <Heading2 className="h-4 w-4" />
              </ToolBtn>
              <ToolBtn
                title="三级标题"
                active={editor.isActive("heading", { level: 3 })}
                onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}
              >
                <Heading3 className="h-4 w-4" />
              </ToolBtn>
              <span className="mx-1 h-4 w-px bg-stone-200" />
              <ToolBtn
                title="加粗"
                active={editor.isActive("bold")}
                onClick={() => editor.chain().focus().toggleBold().run()}
              >
                <Bold className="h-4 w-4" />
              </ToolBtn>
              <ToolBtn
                title="斜体"
                active={editor.isActive("italic")}
                onClick={() => editor.chain().focus().toggleItalic().run()}
              >
                <Italic className="h-4 w-4" />
              </ToolBtn>
              <ToolBtn
                title="行内代码"
                active={editor.isActive("code")}
                onClick={() => editor.chain().focus().toggleCode().run()}
              >
                <Code className="h-4 w-4" />
              </ToolBtn>
              <span className="mx-1 h-4 w-px bg-stone-200" />
              <ToolBtn
                title="无序列表"
                active={editor.isActive("bulletList")}
                onClick={() => editor.chain().focus().toggleBulletList().run()}
              >
                <List className="h-4 w-4" />
              </ToolBtn>
              <ToolBtn
                title="有序列表"
                active={editor.isActive("orderedList")}
                onClick={() => editor.chain().focus().toggleOrderedList().run()}
              >
                <ListOrdered className="h-4 w-4" />
              </ToolBtn>
              <ToolBtn
                title="任务清单"
                active={editor.isActive("taskList")}
                onClick={() => editor.chain().focus().toggleTaskList().run()}
              >
                <CheckSquare className="h-4 w-4" />
              </ToolBtn>
              <ToolBtn
                title="引用块"
                active={editor.isActive("blockquote")}
                onClick={() => editor.chain().focus().toggleBlockquote().run()}
              >
                <Quote className="h-4 w-4" />
              </ToolBtn>
              <ToolBtn
                title="代码块"
                active={editor.isActive("codeBlock")}
                onClick={() => editor.chain().focus().toggleCodeBlock().run()}
              >
                <Code2 className="h-4 w-4" />
              </ToolBtn>
              <span className="mx-1 h-4 w-px bg-stone-200" />
              <ToolBtn title="撤销" onClick={() => editor.chain().focus().undo().run()}>
                <Undo2 className="h-4 w-4" />
              </ToolBtn>
              <ToolBtn title="重做" onClick={() => editor.chain().focus().redo().run()}>
                <Redo2 className="h-4 w-4" />
              </ToolBtn>
            </>
          )}
        </div>

        <div className="flex items-center gap-2">
          {selectedQuote && (
            <button
              type="button"
              onClick={() => {
                onSelectForComment(selectedQuote.quote, selectedQuote.context);
                setSelectedQuote(null);
              }}
              className="inline-flex items-center gap-1.5 rounded-full bg-amber-600 px-3 py-1 text-xs font-medium text-white shadow-sm hover:bg-amber-700"
            >
              <MessageSquarePlus className="h-3.5 w-3.5" />
              划词批注「{selectedQuote.quote.slice(0, 14)}
              {selectedQuote.quote.length > 14 ? "…" : ""}」
            </button>
          )}
          <button
            type="button"
            onClick={() => setRawMode((v) => !v)}
            className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
              rawMode
                ? "border-stone-800 bg-stone-900 text-white"
                : "border-stone-200 bg-white text-stone-600 hover:bg-stone-50"
            }`}
          >
            <FileCode2 className="h-3.5 w-3.5" />
            {rawMode ? "块编辑" : "Markdown 源码"}
          </button>
        </div>
      </div>

      {/* 编辑器正文画布 */}
      <div className="px-6 py-5 sm:px-10">
        {rawMode ? (
          <textarea
            value={markdown}
            readOnly={readOnly}
            onSelect={handleRawSelection}
            onChange={(e) => {
              lastEmittedRef.current = e.target.value;
              onChangeMarkdown(e.target.value);
            }}
            className="min-h-[460px] w-full resize-y rounded-lg border border-stone-200 bg-stone-50/70 p-4 font-mono text-sm leading-relaxed text-stone-800 focus:border-amber-500 focus:bg-white focus:outline-none"
          />
        ) : (
          <EditorContent editor={editor} />
        )}
      </div>
    </div>
  );
}
