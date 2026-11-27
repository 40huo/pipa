import * as React from "react"
import { memo, useMemo } from "react"
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown"
import remarkGfm from "remark-gfm"
import { useHighlightedCode } from "@/hooks/use-highlighted-code"
import { splitMarkdownBlocks } from "@/lib/stream.ts"
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from "@/components/ui/code-block"

/** 渲染配置放在模块级：引用稳定，memo 比较时不会因为每次新建的对象而失效。 */
const components: Components = {
  pre: MarkdownPre,
  a: ({ children, href }) => (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  ),
}

/**
 * 转录与任务笔记的正经渲染：GFM + typeset 排版（样式在 typeset.css）+
 * shiki 高亮的 CodeBlock。写法对齐官方 chatbot 模板。
 * memo：父组件因为别的原因重渲染时（比如旁边有一条正在流入），文本没变就整个跳过。
 */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="typeset typeset-docs">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  )
})

/**
 * 正在流入的那段话。按空行切块：写完的块内容不再变，memo 让它们跳过重渲染，
 * 每一帧只有最后一块在重新解析。切法保证单独渲染和整体渲染一个样（见 splitMarkdownBlocks）。
 */
export const StreamingMarkdown = memo(function StreamingMarkdown({ text }: { text: string }) {
  const blocks = useMemo(() => splitMarkdownBlocks(text), [text])
  return (
    <div className="typeset typeset-docs">
      {blocks.map((block, i) => (
        <MarkdownBlock key={i} text={block} />
      ))}
    </div>
  )
})

const MarkdownBlock = memo(function MarkdownBlock({ text }: { text: string }) {
  return <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>{text}</ReactMarkdown>
})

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
