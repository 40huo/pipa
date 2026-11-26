import * as React from "react"
import ReactMarkdown, { type ExtraProps } from "react-markdown"
import remarkGfm from "remark-gfm"
import { useHighlightedCode } from "@/hooks/use-highlighted-code"
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from "@/components/ui/code-block"

/**
 * 转录与任务笔记的正经渲染：GFM + typeset 排版（样式在 typeset.css）+
 * shiki 高亮的 CodeBlock。写法对齐官方 chatbot 模板。
 */
export function Markdown({ text }: { text: string }) {
  return (
    <div className="typeset typeset-docs">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          pre: MarkdownPre,
          a: ({ children, href }) => (
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
}

// 围栏代码以 <pre><code> 到达，语言与原文要从 hast 节点里取。
function MarkdownPre({ node, ...props }: React.ComponentProps<"pre"> & ExtraProps) {
  const element = node?.children[0]

  if (element?.type !== "element" || element.tagName !== "code") {
    return <pre {...props} />
  }

  const language =
    /language-([^\s,]+)/.exec(String(element.properties.className ?? ""))?.[1] ?? ""
  const code = element.children
    .map((child) => (child.type === "text" ? child.value : ""))
    .join("")
    .replace(/\n$/, "")

  return <MarkdownCodeBlock code={code} language={language} />
}

function MarkdownCodeBlock({ code, language }: { code: string; language: string }) {
  const lines = useHighlightedCode(code, language)

  return (
    <CodeBlock className="not-typeset mt-(--typeset-flow)">
      <CodeBlockHeader>
        <CodeBlockTitle>{language || "text"}</CodeBlockTitle>
        <CodeBlockActions>
          <CodeBlockCopyButton value={code} />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent>
        {lines.map((line, index) => (
          <CodeBlockLine key={index}>{line}</CodeBlockLine>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  )
}
