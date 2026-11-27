import { useMemo, useState } from "react"
import type { TranscriptItem } from "@server/web/contract.ts"
import { createFileRoute } from "@tanstack/react-router"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { ArrowDownIcon, BotIcon, CircleHelpIcon } from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet"
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
} from "@/components/ui/message-scroller"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { TraceDescription, TraceIcon, TraceLine, TraceTitle } from "@/components/ui/trace"
import { StatusIcon } from "@/components/chat/StatusIcon"
import { Suggestions } from "@/components/chat/Suggestions"
import { toast } from "@/components/ui/toast"
import { qk, useRouterInfo, useSnapshot } from "@/lib/queries.ts"
import { post } from "@/lib/api.ts"
import { useDisconnected, useLiveText, useLiveThinking, useRouterError, useLiveTool } from "@/lib/live.ts"
import { mergeTranscript, toolIcon, argsSummary, TranscriptRow, OrphanResults, ThinkingRow, ActivityTrace } from "@/components/Transcript.tsx"
import { AskCard } from "@/components/chat/AskCard.tsx"
import { AssistantMessage } from "@/components/chat/AssistantMessage.tsx"
import { ChatInput } from "@/components/chat/ChatInput.tsx"
import { StreamingMarkdown } from "@/components/Markdown.tsx"

export const Route = createFileRoute("/chat")({ component: ChatPage })

const EMPTY_TRANSCRIPT: TranscriptItem[] = []

function ChatPage() {
  return (
    <MessageScrollerProvider autoScroll>
      <ChatThread />
    </MessageScrollerProvider>
  )
}

function ChatThread() {
  const { data: info, isPending, isError, refetch } = useRouterInfo()
  const { data: snap } = useSnapshot()
  const live = useLiveText()
  const thinking = useLiveThinking()
  const error = useRouterError()
  const tool = useLiveTool()
  const [text, setText] = useState("")
  const qc = useQueryClient()
  const { scrollToEnd } = useMessageScroller()
  const disconnected = useDisconnected()
  const busy = !disconnected && (info?.busy ?? false)

  const send = useMutation({
    mutationFn: (v: string) => post("/api/router/message", { text: v, mode: busy ? "steer" : "auto" }),
    onSuccess: (_, sent) => {
      setText((draft) => draft.trim() === sent ? "" : draft)
      scrollToEnd()
      return qc.invalidateQueries({ queryKey: qk.router })
    },
    onError: (e) => toast.add({ title: "发送失败", description: e instanceof Error ? e.message : String(e) }),
  })

  const items = info?.transcript ?? EMPTY_TRANSCRIPT
  // 流式增量不重做历史行的合并与 Markdown 解析。
  const { rows, orphans } = useMemo(() => mergeTranscript(items), [items])
  const asks = (snap?.decisions ?? []).filter((d) => d.status === "pending" && !d.taskId)
  const active = busy || !!(live || thinking || tool)
  const empty = items.length === 0 && !active

  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden">
      <MessageScroller className="flex-1">
        <MessageScrollerViewport aria-label="对话消息" className="[overflow-anchor:none]">
          {/* 只跟随底部，不把新发的用户消息推到顶端。关闭估算高度，避免滚回历史时重新测量造成位移。 */}
          <MessageScrollerContent className="mx-auto w-full max-w-3xl gap-5 px-4 pt-5 pb-12 sm:px-6">
            {empty && (
              <MessageScrollerItem messageId="empty" className="flex flex-1 items-center justify-center [content-visibility:visible]">
                {isPending ? (
                  <div aria-label="正在加载对话" className="flex w-full flex-col gap-5 self-start">
                    <Skeleton className="h-10 w-2/5 self-end" />
                    <Skeleton className="h-20 w-3/4" />
                  </div>
                ) : isError && !info ? (
                  <Empty>
                    <EmptyHeader><EmptyTitle>未能加载对话</EmptyTitle></EmptyHeader>
                    <EmptyContent><Button variant="outline" onClick={() => void refetch()}>重试</Button></EmptyContent>
                  </Empty>
                ) : (
                  <Empty>
                    <EmptyHeader>
                      <EmptyMedia variant="icon"><BotIcon /></EmptyMedia>
                      <EmptyTitle>和 Router 聊聊</EmptyTitle>
                      <EmptyDescription>让 Router 查看进度、创建任务或安排下一步。</EmptyDescription>
                    </EmptyHeader>
                    <EmptyContent>
                      <Suggestions disabled={disconnected || send.isPending} onSelect={(prompt) => send.mutate(prompt)} />
                    </EmptyContent>
                  </Empty>
                )}
              </MessageScrollerItem>
            )}
            {rows.map(({ item, calls, index }, i) => (
              <MessageScrollerItem key={index} messageId={`row-${index}`} className="[content-visibility:visible]">
                <TranscriptRow item={item} calls={calls} showAuthor={item.role !== "assistant" || rows[i - 1]?.item.role !== "assistant"} />
              </MessageScrollerItem>
            ))}
            {orphans.length > 0 && (
              <MessageScrollerItem messageId="orphans" className="[content-visibility:visible]">
                <OrphanResults items={orphans} />
              </MessageScrollerItem>
            )}
            {active && (
              <MessageScrollerItem messageId="live" className="[content-visibility:visible]">
                <AssistantMessage showAuthor={rows.at(-1)?.item.role !== "assistant"}>
                  {(thinking || tool || !live) && (
                    <ActivityTrace>
                      {thinking && <ThinkingRow running={!tool && !live} text={thinking} />}
                      {tool && <LiveToolLine tool={tool} />}
                      {!thinking && !tool && !live && (
                        <TraceLine status="running">
                          <TraceIcon><StatusIcon status="running" /></TraceIcon>
                          <TraceTitle>正在准备回复</TraceTitle>
                        </TraceLine>
                      )}
                    </ActivityTrace>
                  )}
                  {live && <StreamingMarkdown text={live} />}
                </AssistantMessage>
              </MessageScrollerItem>
            )}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton size="sm" variant="outline" behavior="instant">
          <ArrowDownIcon data-icon="inline-start" /> 回到最新消息
        </MessageScrollerButton>
      </MessageScroller>

      <div className="mx-auto flex w-full max-w-3xl shrink-0 flex-col gap-2 px-4 pt-2 pb-3 sm:px-6">
        {error && (
          <Alert variant="destructive" className="max-h-[25svh] overflow-y-auto">
            <AlertTitle>这轮未完成</AlertTitle>
            <AlertDescription className="wrap-anywhere">{error}</AlertDescription>
          </Alert>
        )}
        {asks.length > 0 && (
          <Sheet>
            <SheetTrigger render={<Button variant="outline" size="sm" className="self-start" />}>
              <CircleHelpIcon data-icon="inline-start" /> 待回答 <Badge variant="secondary">{asks.length}</Badge>
            </SheetTrigger>
            <SheetContent>
              <SheetHeader>
                <SheetTitle>Router 的待回答问题</SheetTitle>
                <SheetDescription>回答后，Router 会继续处理。</SheetDescription>
              </SheetHeader>
              <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pb-4">
                {asks.map((d) => <AskCard key={d.id} d={d} />)}
              </div>
            </SheetContent>
          </Sheet>
        )}
        <ChatInput
          busy={busy}
          value={text}
          onChange={setText}
          onSend={() => { if (text.trim()) send.mutate(text.trim()) }}
          pending={send.isPending}
          disconnected={disconnected}
        />
      </div>
    </div>
  )
}

function LiveToolLine({ tool }: { tool: { name: string; args?: unknown } }) {
  const Icon = toolIcon(tool.name)
  const summary = argsSummary(tool.args)
  return (
    <TraceLine status="running">
      <TraceIcon><Icon /></TraceIcon>
      <TraceTitle>{tool.name}</TraceTitle>
      <TraceDescription>运行中</TraceDescription>
      {summary && <TraceDescription className="hidden min-w-0 shrink truncate sm:block">{summary}</TraceDescription>}
    </TraceLine>
  )
}
