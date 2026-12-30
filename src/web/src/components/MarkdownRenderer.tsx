// 统一 GFM Markdown 只读渲染器（Chat 消息 / Docs 预览 / 项目概览复用）
// 基于 react-markdown + remark-gfm，代码块走 UIArc CodeBlock，表格走容器内横向滚动，
// 支持 bb:// 文档引用芯片与 <!-- human-locked --> 人工锁定段落可视化标记。
import { FileText, Lock } from "lucide-react";
import { useMemo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { parseHumanLockedSections, stripLockCommentMarkers } from "../lib/markdown-doc.ts";
import { CodeBlock } from "./arc/code-block/code-block.tsx";

export interface MarkdownRendererProps {
  content: string;
  onOpenDoc?: (uri: string) => void;
  /** 高亮展示 <!-- human-locked --> 人工锁定段落（默认 true） */
  highlightHumanLocked?: boolean;
  /** 代码块最大默认折叠行数 */
  codeMaxLines?: number;
  className?: string;
}

function BbUriChip({ uri, onOpenDoc }: { uri: string; onOpenDoc?: (uri: string) => void }) {
  if (!onOpenDoc) {
    return (
      <span className="pipa-mono inline-flex items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--surface-muted)] px-1.5 py-0.5 text-xs text-[var(--foreground)]">
        <FileText className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
        {uri}
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={() => onOpenDoc(uri)}
      className="pipa-mono inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--surface-muted)] px-1.5 py-0.5 text-xs text-[var(--foreground)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--surface-raised)]"
      title={`在文档库打开 ${uri}`}
    >
      <FileText className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
      <span className="truncate">{uri}</span>
    </button>
  );
}

function extractText(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (node && typeof node === "object" && "props" in node) {
    return extractText((node as { props?: { children?: unknown } }).props?.children);
  }
  return "";
}

export function MarkdownRenderer({
  content,
  onOpenDoc,
  highlightHumanLocked = true,
  codeMaxLines = 24,
  className = "",
}: MarkdownRendererProps) {
  const components = useMemo<Components>(
    () => ({
      table: ({ children }) => (
        <div className="pipa-table-scroll">
          <table>{children}</table>
        </div>
      ),
      pre: ({ children }) => {
        const child = Array.isArray(children) ? children[0] : children;
        if (child && typeof child === "object" && "props" in child) {
          const props = (child as { props?: { className?: string; children?: unknown } }).props;
          const langMatch = /language-([^\s]+)/.exec(props?.className ?? "");
          const rawCode = extractText(props?.children).replace(/\n$/, "");
          return (
            <div className="my-2.5 min-w-0">
              <CodeBlock
                code={rawCode}
                language={langMatch?.[1] ?? "text"}
                maxLines={codeMaxLines}
              />
            </div>
          );
        }
        return <pre>{children}</pre>;
      },
      code: ({ className: codeCls, children, ...props }) => {
        const raw = extractText(children);
        const isInline = !codeCls && !raw.includes("\n");
        if (isInline && raw.startsWith("bb://") && onOpenDoc) {
          return <BbUriChip uri={raw} onOpenDoc={onOpenDoc} />;
        }
        return (
          <code className={codeCls} {...props}>
            {children}
          </code>
        );
      },
      a: ({ href, children, ...props }) => {
        if (href && href.startsWith("bb://")) {
          return <BbUriChip uri={href} onOpenDoc={onOpenDoc} />;
        }
        return (
          <a href={href} target="_blank" rel="noreferrer noopener" {...props}>
            {children}
          </a>
        );
      },
      input: ({ type, checked, ...props }) => {
        if (type === "checkbox") {
          return <input type="checkbox" checked={Boolean(checked)} readOnly {...props} />;
        }
        return <input type={type} {...props} />;
      },
    }),
    [codeMaxLines, onOpenDoc],
  );

  const segments = useMemo(() => {
    if (!highlightHumanLocked) return [{ kind: "normal" as const, text: content }];
    return parseHumanLockedSections(content);
  }, [content, highlightHumanLocked]);

  if (!content.trim()) return null;

  return (
    <div className={`pipa-markdown ${className}`}>
      {segments.map((seg, idx) => {
        if (seg.kind === "locked") {
          const inner = stripLockCommentMarkers(seg.text);
          return (
            <div key={idx} className="pipa-locked-block">
              <div className="pipa-locked-label">
                <Lock className="h-3 w-3 shrink-0" />
                <span>人工锁定段落 · Agent 只读不可覆盖</span>
              </div>
              <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
                {inner}
              </ReactMarkdown>
            </div>
          );
        }
        return (
          <ReactMarkdown key={idx} remarkPlugins={[remarkGfm]} components={components}>
            {seg.text}
          </ReactMarkdown>
        );
      })}
    </div>
  );
}
