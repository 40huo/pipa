import type { ChatAttachmentSummary, ChatCompactionSummary } from "@pipa/protocol";
import { useState } from "react";
import {
  ArrowDown,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Download,
  FileText,
  Minimize2,
  Paperclip,
  Sparkles,
  VolumeX,
} from "lucide-react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { Spinner } from "@/components/ui/spinner.tsx";
import { formatFileSize } from "../../lib/chat-attachments.ts";
import {
  COMPACTION_TRIGGER_LABEL,
  CONCIERGE_CATEGORY_META,
  formatCompactTokens,
  formatDateTime,
  SILENT_REASON_TEXT,
} from "../../lib/format.ts";
import { buildAttachmentUrl } from "../../lib/rpc.ts";
import { AgentTraceTimeline } from "../../components/AgentTraceTimeline.tsx";
import { CopyButton } from "../../components/CopyButton.tsx";
import { MarkdownRenderer } from "../../components/MarkdownRenderer.tsx";
import type { useChat } from "./useChat.ts";

export function UserMessageAttachments({
  attachments,
  onPreviewImage,
  onOpenDoc,
}: {
  attachments: readonly ChatAttachmentSummary[];
  onPreviewImage: (att: ChatAttachmentSummary) => void;
  onOpenDoc: (uri: string) => void;
}) {
  if (attachments.length === 0) return null;
  const images = attachments.filter((a) => a.kind === "image");
  const files = attachments.filter((a) => a.kind !== "image");

  return (
    <div className="flex flex-col gap-2">
      {images.length > 0 ? (
        <div
          className={
            images.length === 1
              ? "flex flex-wrap gap-2"
              : "grid grid-cols-2 gap-2 sm:grid-cols-3"
          }
        >
          {images.map((att) => (
            <button
              key={att.id}
              type="button"
              onClick={() => onPreviewImage(att)}
              aria-label={`预览图片 ${att.filename}`}
              className="group/img relative cursor-pointer overflow-hidden rounded-lg border border-border bg-background/80 text-left transition-colors hover:border-ring"
            >
              <img
                src={buildAttachmentUrl(att.id, { inline: true })}
                alt={att.filename}
                loading="lazy"
                className={
                  images.length === 1
                    ? "max-h-56 max-w-[280px] object-cover"
                    : "h-28 w-full min-w-[100px] object-cover"
                }
              />
              <span className="sr-only">{att.filename}</span>
            </button>
          ))}
        </div>
      ) : null}

      {files.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {files.map((att) => (
            <div
              key={att.id}
              className="flex max-w-full items-center gap-2 rounded-lg border border-border bg-background/80 px-2.5 py-1.5 text-xs"
            >
              {att.kind === "text" ? (
                <FileText className="size-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <Paperclip className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <div className="min-w-0">
                <div className="max-w-[180px] truncate font-medium text-foreground" title={att.filename}>
                  {att.filename}
                </div>
                <div className="font-mono text-[10.5px] text-muted-foreground">
                  {formatFileSize(att.sizeBytes)}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {att.bbUri ? (
                  <button
                    type="button"
                    onClick={() => onOpenDoc(att.bbUri!)}
                    aria-label={`在 Docs 中打开 ${att.filename}`}
                    title="在 Docs 中打开归档副本"
                    className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-border bg-card px-1.5 text-[11px] text-foreground transition-colors hover:bg-accent"
                  >
                    <BookOpen className="size-3" />
                    <span>Docs</span>
                  </button>
                ) : null}
                <a
                  href={buildAttachmentUrl(att.id)}
                  download={att.filename}
                  aria-label={`下载 ${att.filename}`}
                  title={`下载 ${att.filename}`}
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-card px-1.5 text-[11px] text-foreground no-underline transition-colors hover:bg-accent"
                >
                  <Download className="size-3" />
                  <span>下载</span>
                </a>
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function CompactionBoundaryDivider({
  compaction,
  summaryText,
  createdAt,
  onOpenDoc,
}: {
  compaction?: ChatCompactionSummary;
  summaryText: string;
  createdAt: number;
  onOpenDoc: (uri: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const triggerLabel = compaction
    ? COMPACTION_TRIGGER_LABEL[compaction.trigger]
    : "阶段交接压缩";

  return (
    <div
      role="separator"
      aria-label="已压缩早期上下文"
      className="my-1 flex flex-col gap-2"
    >
      <div className="flex items-center gap-2.5">
        <div className="h-px flex-1 bg-border/80" />
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex cursor-pointer flex-wrap items-center gap-1.5 rounded-full border border-border bg-muted/50 px-3 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <Minimize2 className="size-3 shrink-0 text-primary" />
          <span className="font-medium text-foreground">已压缩早期上下文</span>
          <Badge size="sm" variant="secondary">
            {triggerLabel}
          </Badge>
          {compaction && compaction.preTokens > 0 ? (
            <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
              {formatCompactTokens(compaction.preTokens)} → {formatCompactTokens(compaction.postTokens)}
            </span>
          ) : null}
          {compaction?.focus ? (
            <span className="max-w-[180px] truncate text-[11px] text-muted-foreground" title={compaction.focus}>
              · 焦点：{compaction.focus}
            </span>
          ) : null}
          {expanded ? (
            <ChevronDown className="size-3 shrink-0" />
          ) : (
            <ChevronRight className="size-3 shrink-0" />
          )}
        </button>
        <div className="h-px flex-1 bg-border/80" />
      </div>

      {expanded ? (
        <div className="rounded-xl border border-border/80 bg-muted/30 px-3.5 py-2.5 text-xs">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span>Segment-Opening Handoff 摘要（原始对话与轨迹完整保留未删除）</span>
            <span className="font-mono tabular-nums">{formatDateTime(createdAt)}</span>
          </div>
          <MarkdownRenderer content={summaryText} onOpenDoc={onOpenDoc} />
        </div>
      ) : null}
    </div>
  );
}

export function ChatMessages({
  setDraft, pinnedBottom, scrollViewportRef, scrollContentRef, textareaRef, currentProject,
  actorName, messagesQuery, visibleMessages, liveStream, liveVm, liveInspection, isRunning,
  scrollToBottom, handleViewportScroll, handleOpenDoc,
}: ReturnType<typeof useChat>["messages"]) {
  const [lightboxImage, setLightboxImage] = useState<ChatAttachmentSummary | null>(null);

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
      onScroll={(e) => handleViewportScroll(e.currentTarget)}
      className="pipa-scroll-thin relative flex-1 overflow-y-auto px-4 py-5"
    >
      <div ref={scrollContentRef} className="mx-auto flex w-full max-w-3xl flex-col gap-5">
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
            if (msg.kind === "compaction_boundary") {
              return (
                <CompactionBoundaryDivider
                  key={msg.id}
                  compaction={msg.compaction}
                  summaryText={msg.text}
                  createdAt={msg.createdAt}
                  onOpenDoc={handleOpenDoc}
                />
              );
            }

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
              const hasAttachments = Boolean(msg.attachments && msg.attachments.length > 0);
              return (
                <div key={msg.id} className="group flex flex-col items-end gap-1">
                  <div className="flex max-w-[85%] flex-col gap-2 rounded-xl border border-border bg-muted/60 px-3.5 py-2.5 text-sm text-foreground">
                    {hasAttachments ? (
                      <UserMessageAttachments
                        attachments={msg.attachments!}
                        onPreviewImage={setLightboxImage}
                        onOpenDoc={handleOpenDoc}
                      />
                    ) : null}
                    {msg.text ? (
                      <div className="whitespace-pre-wrap">{msg.text}</div>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                    <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                      {formatDateTime(msg.createdAt)}
                    </span>
                    {msg.text ? <CopyButton value={msg.text} label="复制" /> : null}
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

      <Dialog
        open={Boolean(lightboxImage)}
        onOpenChange={(open) => {
          if (!open) setLightboxImage(null);
        }}
      >
        <DialogPopup className="max-w-4xl">
          {lightboxImage ? (
            <>
              <DialogHeader>
                <DialogTitle className="truncate pr-8 text-base">
                  {lightboxImage.filename}
                </DialogTitle>
                <DialogDescription className="font-mono text-xs">
                  {lightboxImage.mimeType}
                  {lightboxImage.width && lightboxImage.height
                    ? ` · ${lightboxImage.width}×${lightboxImage.height}`
                    : ""}
                  {` · ${formatFileSize(lightboxImage.sizeBytes)}`}
                </DialogDescription>
              </DialogHeader>
              <DialogPanel className="flex items-center justify-center bg-muted/30">
                <img
                  src={buildAttachmentUrl(lightboxImage.id, { inline: true })}
                  alt={lightboxImage.filename}
                  className="max-h-[70vh] max-w-full rounded-md object-contain"
                />
              </DialogPanel>
              <DialogFooter>
                <a
                  href={buildAttachmentUrl(lightboxImage.id)}
                  download={lightboxImage.filename}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-input bg-background px-3 text-xs font-medium text-foreground no-underline transition-colors hover:bg-accent"
                >
                  <Download className="size-3.5" />
                  <span>下载原图</span>
                </a>
              </DialogFooter>
            </>
          ) : null}
        </DialogPopup>
      </Dialog>
    </div>
  );
}
