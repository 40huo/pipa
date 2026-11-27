import { useState, useMemo } from "react"
import { createFileRoute } from "@tanstack/react-router"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller"
import { Message, MessageContent } from "@/components/ui/message"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty"
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/components/ui/trace"
import { StatusIcon } from "@/components/chat/StatusIcon"
import { Suggestions } from "@/components/chat/Suggestions"
import { toast } from "@/components/ui/toast"
import { qk, useRouterInfo, useSnapshot } from "@/lib/queries.ts"
import { post } from "@/lib/api.ts"
import { useLiveText, useLiveThinking, useRouterError, useLiveTool } from "@/lib/live.ts"
import { mergeTranscript, toolIcon, argsSummary, TranscriptRow, OrphanResults } from "@/components/Transcript.tsx"
import { AskCard } from "@/components/chat/AskCard.tsx"
import { ChatInput } from "@/components/chat/ChatInput.tsx"
import { StreamingMarkdown } from "@/components/Markdown.tsx"

export const Route = createFileRoute("/chat")({ component: ChatPage })

function ChatPage() {
  const { data: info } = useRouterInfo()
  const { data: snap } = useSnapshot()
  const live = useLiveText()
  const thinking = useLiveThinking()
  const error = useRouterError()
  const tool = useLiveTool()
  const [text, setText] = useState("")
  const qc = useQueryClient()
  const busy = info?.busy ?? false

  const send = useMutation({
    mutationFn: (v: string) =>
      post("/api/router/message", { text: v, mode: busy ? "steer" : "auto" }).then(() => setText("")),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.router }),
    onError: (e) => toast.add({ title: "发送失败", description: e instanceof Error ? e.message : String(e) }),
  })

  const items = info?.transcript ?? []
  // 调用与结果合并成行；聊天页逐行包 ScrollerItem，人的话作滚动锚点。
  // 合并结果按 items 缓存：流式的每一帧都会重渲染本页，行内容没变就不给 TranscriptRow 新的引用，
  // 它们的 memo 才拦得住「历史行跟着最后一条重新解析一遍」。
  const { rows, orphans } = useMemo(() => mergeTranscript(items), [items])
  // Router 挂在对话里的问题（Worker 的提问在任务页回答），收进悬浮卡。
  const asks = (snap?.decisions ?? []).filter((d) => d.status === "pending" && !d.taskId)
  const empty = items.length === 0 && !live && !thinking && !busy

  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      {empty ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <Empty>
            <EmptyHeader>
              <EmptyTitle>和 Router 聊聊</EmptyTitle>
              <EmptyDescription>它能建任务、派工、验收、汇报；说话直接，做事找它。</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Suggestions onSelect={(prompt) => send.mutate(prompt)} />
            </EmptyContent>
          </Empty>
        </div>
      ) : (
        <MessageScrollerProvider autoScroll>
          <MessageScroller className="flex-1">
            <MessageScrollerViewport>
              <MessageScrollerContent className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-6 py-6">
                {rows.map(({ item, calls }, i) => (
                  <MessageScrollerItem key={`r${i}`} messageId={`r${i}`} scrollAnchor={item.role === "user"}>
                    <TranscriptRow item={item} calls={calls} />
                  </MessageScrollerItem>
                ))}
                {orphans.length > 0 && (
                  <MessageScrollerItem messageId="orphans" scrollAnchor={false}>
                    <OrphanResults items={orphans} />
                  </MessageScrollerItem>
                )}
                {thinking && <LiveThinking text={thinking} />}
                {live && <LiveMessage text={live} />}
                {busy && !live && !thinking && !tool && <ThinkingLine />}
                {busy && tool && <LiveToolRow tool={tool} />}
              </MessageScrollerContent>
              {asks.map((d) => (
                <AskCard key={d.id} d={d} />
              ))}
            </MessageScrollerViewport>
            <MessageScrollerButton />
          </MessageScroller>
        </MessageScrollerProvider>
      )}

      <div className="mx-auto flex w-full max-w-2xl flex-col gap-2 px-6 pb-6">
        {error && (
          <Alert variant="destructive">
            <AlertTitle>这轮失败了</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <ChatInput
          busy={busy}
          value={text}
          onChange={setText}
          onSend={() => {
            if (text.trim()) send.mutate(text.trim())
          }}
          pending={send.isPending}
        />
        {busy && <p className="px-1 text-[11px] text-muted-foreground">Router 在忙：这条会以 steer 方式插入当前轮次。</p>}
      </div>
    </div>
  )
}

/** 模板范式：等待输出时只有一行裸的「思考中」。 */
function ThinkingLine() {
  return (
    <MessageScrollerItem messageId="thinking" scrollAnchor={false}>
      <Message>
        <MessageContent>
          <Trace>
            <TraceLine status="running">
              <TraceIcon>
                <StatusIcon status="running" />
              </TraceIcon>
              <TraceTitle>思考中</TraceTitle>
            </TraceLine>
          </Trace>
        </MessageContent>
      </Message>
    </MessageScrollerItem>
  )
}

/** 有工具在跑：官方 Tool 范式（运行中的调用是一行带 shimmer 的 TraceLine）。 */
function LiveToolRow({ tool }: { tool: { name: string; args?: unknown } }) {
  const Icon = toolIcon(tool.name)
  const summary = argsSummary(tool.args)
  return (
    <MessageScrollerItem messageId="tool-running" scrollAnchor={false}>
      <Message>
        <MessageContent>
          <Trace>
            <TraceLine status="running">
              <TraceIcon>
                <Icon />
              </TraceIcon>
              <TraceTitle>正在调用 {tool.name}()</TraceTitle>
              {summary && <TraceDescription className="max-w-56 truncate">{summary}</TraceDescription>}
            </TraceLine>
          </Trace>
        </MessageContent>
      </Message>
    </MessageScrollerItem>
  )
}

/** 正在说的那段话：按块渲染，只有最后一块跟着帧变；写完的块 memo 掉。 */
function LiveMessage({ text }: { text: string }) {
  return (
    <MessageScrollerItem messageId="live" scrollAnchor={false}>
      <Message>
        <MessageContent>
          <StreamingMarkdown text={text} />
        </MessageContent>
      </Message>
    </MessageScrollerItem>
  )
}

/** 流式思考：官方 Reasoning 范式——进行中自动展开，人的开合选择优先。 */
function LiveThinking({ text }: { text: string }) {
  const [open, setOpen] = useState<boolean>()
  return (
    <MessageScrollerItem messageId="live-thinking" scrollAnchor={false}>
      <Message>
        <MessageContent>
          <Trace>
            <TraceCollapsible open={open ?? true} onOpenChange={setOpen}>
              <TraceCollapsibleTrigger>
                <TraceLine status="running">
                  <TraceIcon>
                    <StatusIcon status="running" />
                  </TraceIcon>
                  <TraceTitle>思考中</TraceTitle>
                </TraceLine>
              </TraceCollapsibleTrigger>
              <TraceCollapsibleContent className="whitespace-pre-wrap">{text}</TraceCollapsibleContent>
            </TraceCollapsible>
          </Trace>
        </MessageContent>
      </Message>
    </MessageScrollerItem>
  )
}
