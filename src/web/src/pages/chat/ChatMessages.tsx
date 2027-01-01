import { ArrowDown, FileText, Sparkles, VolumeX } from "lucide-react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { Spinner } from "@/components/ui/spinner.tsx";
import { CONCIERGE_CATEGORY_META, formatDateTime, SILENT_REASON_TEXT } from "../../lib/format.ts";
import { AgentTraceTimeline } from "../../components/AgentTraceTimeline.tsx";
import { CopyButton } from "../../components/CopyButton.tsx";
import { MarkdownRenderer } from "../../components/MarkdownRenderer.tsx";
import type { useChat } from "./useChat.ts";

export function ChatMessages({
  setDraft, pinnedBottom, setPinnedBottom, scrollViewportRef, textareaRef, currentProject,
  actorName, messagesQuery, visibleMessages, liveStream, liveVm, liveInspection, isRunning,
  scrollToBottom, handleOpenDoc,
}: ReturnType<typeof useChat>["messages"]) {
  const starterSuggestions = currentProject
    ? [
        `请梳理「${currentProject.title}」当前进展与阻塞项`,
        "帮我拆解下一步可执行任务并分派给合适角色",
        "检查本项目挂载文档并总结关键结论",
      ]
    : [
        "帮我盘点今天有哪些需要拍板或受阻的事项",
        "创建一个新项目或梳理近期任务优先级",
        "查一下最近更新的知识文档并汇总重点",
      ];

  return (
    <div
      ref={scrollViewportRef}
      onScroll={(e) => {
        const el = e.currentTarget;
        const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
        setPinnedBottom(dist < 90);
      }}
      className="pipa-scroll-thin relative flex-1 overflow-y-auto px-4 py-5"
    >
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-5">
        {messagesQuery.isLoading ? (
          <div className="flex flex-col gap-4">
            <Skeleton className="h-10 w-2/3 self-end" />
            <Skeleton className="h-5 w-40" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : visibleMessages.length === 0 && !isRunning ? (
          <div className="flex flex-col items-center justify-center gap-4 py-14 text-center">
            <div className="flex size-10 items-center justify-center rounded-xl border border-border bg-muted text-foreground">
              <Sparkles className="size-4" />
            </div>
            <div className="flex flex-col gap-1">
              <h2 className="text-lg font-semibold tracking-tight text-foreground">
                {currentProject ? currentProject.title : "总管家已就绪"}
              </h2>
              <p className="text-sm text-muted-foreground">
                {currentProject
                  ? `独立项目空间 · 当前主管：${actorName} · 对话与全局总管家互不干扰`
                  : "全站对话主入口，支持跨项目统筹、任务派工与知识文档读写"}
              </p>
            </div>
            <div className="grid w-full max-w-lg gap-2">
              {starterSuggestions.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => {
                    setDraft(s);
                    textareaRef.current?.focus();
                  }}
                  className="cursor-pointer rounded-lg border border-border bg-card px-3.5 py-2 text-left text-sm text-muted-foreground transition-colors hover:border-input hover:bg-accent/50 hover:text-foreground"
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : (
          visibleMessages.map((msg) => {
            if (msg.kind === "silent_ack") {
              return (
                <div
                  key={msg.id}
                  className="flex items-center gap-2 border-l-2 border-border pl-2.5 text-xs text-muted-foreground"
                >
                  <VolumeX className="size-3.5 shrink-0" />
                  <span>
                    {msg.silentReason
                      ? SILENT_REASON_TEXT[msg.silentReason]
                      : "已收到，当前无需回复"}
                  </span>
                </div>
              );
            }

            if (msg.role === "user") {
              return (
                <div key={msg.id} className="group flex flex-col items-end gap-1">
                  <div className="max-w-[85%] rounded-xl border border-border bg-muted/60 px-3.5 py-2.5 text-sm whitespace-pre-wrap text-foreground">
                    {msg.text}
                  </div>
                  <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                    <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                      {formatDateTime(msg.createdAt)}
                    </span>
                    <CopyButton value={msg.text} label="复制" />
                  </div>
                </div>
              );
            }

            const catMeta = msg.category ? CONCIERGE_CATEGORY_META[msg.category] : null;
            const hidePersistedTraceForLive =
              Boolean(
                liveInspection.dedupePersistedTraceForTurnId &&
                  msg.turnId === liveInspection.dedupePersistedTraceForTurnId,
              );
            const hasTrace =
              !hidePersistedTraceForLive &&
              Boolean(msg.traceSteps && msg.traceSteps.length > 0);

            return (
              <article key={msg.id} className="flex min-w-0 flex-col gap-2 pl-0">
                {/* 顶层 Trace 与正文完全左对齐（pl-0）；无 Trace 时显示紧凑单行元信息 */}
                {hasTrace ? (
                  <AgentTraceTimeline
                    steps={msg.traceSteps!}
                    isLive={false}
                    actorName={actorName}
                    onOpenDoc={handleOpenDoc}
                    trailing={
                      <div className="flex items-center gap-2">
                        <span className="text-[11px] text-muted-foreground">{actorName}</span>
                        <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                          {formatDateTime(msg.createdAt)}
                        </span>
                        {catMeta ? (
                          <Badge size="sm" variant={catMeta.variant}>
                            {catMeta.label}
                          </Badge>
                        ) : null}
                        {msg.text ? <CopyButton value={msg.text} label="复制回答" /> : null}
                      </div>
                    }
                  />
                ) : (
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-medium text-foreground">{actorName}</span>
                    <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                      {formatDateTime(msg.createdAt)}
                    </span>
                    {catMeta ? (
                      <Badge size="sm" variant={catMeta.variant}>
                        {catMeta.label}
                      </Badge>
                    ) : null}
                    {msg.text ? (
                      <CopyButton value={msg.text} label="复制回答" className="ms-auto" />
                    ) : null}
                  </div>
                )}

                {msg.text ? (
                  <MarkdownRenderer content={msg.text} onOpenDoc={handleOpenDoc} />
                ) : null}

                {msg.attachedOutputs && msg.attachedOutputs.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    {msg.attachedOutputs.map((uri) => (
                      <button
                        key={uri}
                        type="button"
                        onClick={() => handleOpenDoc(uri)}
                        className="inline-flex h-[22px] max-w-full cursor-pointer items-center gap-1 rounded-md border border-border bg-muted/60 px-2 font-mono text-[11px] text-foreground transition-colors hover:bg-accent"
                      >
                        <FileText className="size-3 shrink-0 text-muted-foreground" />
                        <span className="max-w-[260px] truncate">{uri}</span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </article>
            );
          })
        )}

        {/* 实时流式输出（Flush-Left，经 turnId 去重守卫防僵尸块与 post_message 重复正文） */}
        {liveInspection.showLiveBlock && liveStream ? (
          <article className="flex min-w-0 flex-col gap-2 pl-0">
            <AgentTraceTimeline
              steps={liveStream.trace.steps}
              isLive
              actorName={actorName}
              onOpenDoc={handleOpenDoc}
              trailing={
                <Badge size="sm" variant={liveVm?.activeRetryId ? "warning" : "info"}>
                  <Spinner className="size-2.5" />
                  <span>{liveVm?.activeRetryId ? "重试中" : "回复中"}</span>
                </Badge>
              }
            />
            {liveVm?.text && !liveInspection.suppressLiveText ? (
              <MarkdownRenderer content={liveVm.text} onOpenDoc={handleOpenDoc} />
            ) : null}
          </article>
        ) : null}
      </div>

      {!pinnedBottom ? (
        <div className="sticky bottom-3 mt-4 flex justify-center">
          <Button variant="outline" size="xs" onClick={() => scrollToBottom("smooth")}>
            <ArrowDown />
            <span>回到底部</span>
          </Button>
        </div>
      ) : null}
    </div>
  );
}
