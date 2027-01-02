import { useRef, useState } from "react";
import {
  AlertCircle,
  AtSign,
  FileText,
  FolderKanban,
  Paperclip,
  RotateCcw,
  Search,
  Upload,
  X,
} from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group.tsx";
import { Kbd } from "@/components/ui/kbd.tsx";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "@/components/ui/menu.tsx";
import { Popover, PopoverPopup, PopoverTrigger } from "@/components/ui/popover.tsx";
import { Spinner } from "@/components/ui/spinner.tsx";
import { cn } from "@/lib/utils.ts";
import { ChatModelMenu } from "../../components/ModelMenu.tsx";
import {
  type DraftAttachment,
  extractPastedFiles,
  formatFileSize,
} from "../../lib/chat-attachments.ts";
import { buildAttachmentUrl } from "../../lib/rpc.ts";
import type { useChat } from "./useChat.ts";

export function DraftAttachmentBar({
  items,
  onRemove,
  onRetry,
}: {
  items: readonly DraftAttachment[];
  onRemove: (localId: string) => void;
  onRetry: (localId: string) => void;
}) {
  if (items.length === 0) return null;

  return (
    <div
      aria-label="待发送附件"
      className="flex flex-wrap items-center gap-2 border-b border-border/70 px-3 pt-2.5 pb-2"
    >
      {items.map((item) => {
        const previewSrc =
          item.localPreviewUrl ??
          (item.uploaded?.kind === "image"
            ? buildAttachmentUrl(item.uploaded.id, { inline: true })
            : null);

        if (item.isImage && previewSrc) {
          return (
            <div
              key={item.localId}
              className={cn(
                "group relative size-14 shrink-0 overflow-hidden rounded-lg border bg-muted/40",
                item.status === "error" ? "border-destructive" : "border-border",
              )}
              title={item.error ? `${item.filename}：${item.error}` : `${item.filename} (${formatFileSize(item.sizeBytes)})`}
            >
              <img
                src={previewSrc}
                alt={item.filename}
                className="size-full object-cover"
              />
              {item.status === "uploading" ? (
                <div className="absolute inset-0 flex items-center justify-center bg-background/70">
                  <Spinner className="size-4" />
                </div>
              ) : null}
              {item.status === "error" ? (
                <button
                  type="button"
                  aria-label={`重试上传 ${item.filename}`}
                  onClick={() => onRetry(item.localId)}
                  className="absolute inset-0 flex flex-col items-center justify-center gap-0.5 bg-background/85 text-[10px] font-medium text-destructive-foreground"
                >
                  <RotateCcw className="size-3.5" />
                  <span>重试</span>
                </button>
              ) : null}
              <button
                type="button"
                aria-label={`移除附件 ${item.filename}`}
                onClick={() => onRemove(item.localId)}
                className="absolute top-0.5 right-0.5 flex size-4 cursor-pointer items-center justify-center rounded-full bg-background/90 text-foreground shadow-xs transition-colors hover:bg-destructive hover:text-destructive-foreground"
              >
                <X className="size-2.5" />
              </button>
            </div>
          );
        }

        return (
          <div
            key={item.localId}
            className={cn(
              "flex max-w-[230px] items-center gap-2 rounded-lg border bg-muted/40 px-2.5 py-1.5 text-xs",
              item.status === "error" ? "border-destructive" : "border-border",
            )}
            title={item.error ? `${item.filename}：${item.error}` : item.filename}
          >
            {item.status === "uploading" ? (
              <Spinner className="size-3.5 shrink-0" />
            ) : item.status === "error" ? (
              <AlertCircle className="size-3.5 shrink-0 text-destructive-foreground" />
            ) : (
              <FileText className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium text-foreground">{item.filename}</div>
              <div className="truncate font-mono text-[10.5px] text-muted-foreground">
                {item.status === "uploading"
                  ? "上传中…"
                  : item.status === "error"
                    ? item.error || "上传失败"
                    : formatFileSize(item.sizeBytes)}
              </div>
            </div>
            {item.status === "error" ? (
              <button
                type="button"
                aria-label={`重试上传 ${item.filename}`}
                onClick={() => onRetry(item.localId)}
                className="cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <RotateCcw className="size-3" />
              </button>
            ) : null}
            <button
              type="button"
              aria-label={`移除附件 ${item.filename}`}
              onClick={() => onRemove(item.localId)}
              className="cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function ChatComposer({
  draft, setDraft, draftAttachments, sendState, addFiles, retryAttachment, removeAttachment,
  fileInputRef, contextProjectId, setContextProjectId, sendError, docPickerOpen,
  setDocPickerOpen, docSearch, setDocSearch, textareaRef, projects, resolvedThreadId,
  currentProject, activeRole, actorName, isRunning, sendMutation, abortMutation, filteredDocRefs,
  handleSubmit,
}: ReturnType<typeof useChat>["composer"]) {
  const [dragging, setDragging] = useState(false);
  const dragDepthRef = useRef(0);
  const trimmedDraft = draft.trimStart();
  const isCompactDraft =
    trimmedDraft === "/compact" || /^\/compact\s/.test(trimmedDraft);

  return (
    <div className="shrink-0 bg-background px-4 pt-1 pb-3">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
        {sendError ? (
          <Alert variant="error">
            <AlertTitle>发送失败</AlertTitle>
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
              <span>{sendError}</span>
              <Button
                variant="outline"
                size="xs"
                disabled={!sendState.canSend}
                onClick={() => handleSubmit(isRunning ? "steer" : "queue")}
              >
                重试
              </Button>
            </AlertDescription>
          </Alert>
        ) : null}

        <div
          onDragEnter={(e) => {
            if (!e.dataTransfer?.types?.includes("Files")) return;
            e.preventDefault();
            dragDepthRef.current += 1;
            setDragging(true);
          }}
          onDragOver={(e) => {
            if (!e.dataTransfer?.types?.includes("Files")) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
          }}
          onDragLeave={(e) => {
            if (!dragging) return;
            e.preventDefault();
            dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
            if (dragDepthRef.current === 0) setDragging(false);
          }}
          onDrop={(e) => {
            if (!e.dataTransfer?.files?.length) return;
            e.preventDefault();
            dragDepthRef.current = 0;
            setDragging(false);
            addFiles(Array.from(e.dataTransfer.files));
          }}
          className={cn(
            "relative rounded-xl border bg-card shadow-xs/5 transition-all focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/20",
            dragging
              ? "border-primary ring-[3px] ring-primary/25 bg-accent/20"
              : "border-input",
          )}
        >
          {dragging ? (
            <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-xl bg-background/80 backdrop-blur-[1px]">
              <div className="flex items-center gap-2 rounded-lg border border-primary/40 bg-card px-3.5 py-2 text-xs font-medium text-foreground shadow-sm">
                <Upload className="size-3.5 text-primary" />
                <span>松开以上传图片或文件（最多 5 个，单文件 ≤ 10 MiB）</span>
              </div>
            </div>
          ) : null}

          <DraftAttachmentBar
            items={draftAttachments}
            onRemove={removeAttachment}
            onRetry={retryAttachment}
          />

          <input
            ref={fileInputRef}
            type="file"
            multiple
            aria-label="选择上传附件"
            className="hidden"
            onChange={(e) => {
              const files = e.currentTarget.files ? Array.from(e.currentTarget.files) : [];
              e.currentTarget.value = "";
              if (files.length > 0) addFiles(files);
            }}
          />

          <textarea
            ref={textareaRef}
            aria-label="输入消息"
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              e.currentTarget.style.height = "auto";
              e.currentTarget.style.height = `${Math.min(200, e.currentTarget.scrollHeight)}px`;
            }}
            onPaste={(e) => {
              const { files, hasPlainText } = extractPastedFiles(e.clipboardData);
              if (files.length === 0) return;
              if (!hasPlainText) {
                e.preventDefault();
              }
              addFiles(files);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Escape" && isRunning) {
                e.preventDefault();
                abortMutation.mutate();
                return;
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (sendState.canSend) {
                  handleSubmit(isRunning ? "steer" : "queue");
                }
              }
            }}
            rows={1}
            placeholder={
              isRunning
                ? "回复进行中，输入纠偏或补充说明按 Enter 立即插话（Esc 中止）…"
                : currentProject
                  ? `给「${currentProject.title}」主管 ${actorName} 发消息，支持 /compact [关注焦点]、粘贴截图或拖拽文件…`
                  : "给总管家发消息，Enter 发送，支持 /compact [关注焦点]、粘贴截图或拖拽文件…"
            }
            className="min-h-16 max-h-[200px] w-full resize-none bg-transparent px-3.5 pt-2.5 pb-1.5 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none sm:min-h-[44px]"
          />

          <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 pt-1 pb-2">
            <div className="contents sm:flex sm:min-w-0 sm:flex-wrap sm:items-center sm:gap-1.5">
              <Popover open={docPickerOpen} onOpenChange={setDocPickerOpen}>
                <PopoverTrigger
                  render={<Button variant="ghost" size="xs" />}
                >
                  <AtSign />
                  <span>引用文档</span>
                </PopoverTrigger>
                <PopoverPopup align="start" className="w-72 p-2.5">
                  <div className="flex flex-col gap-2">
                    <InputGroup className="h-7">
                      <InputGroupAddon align="inline-start">
                        <Search className="size-3.5 text-muted-foreground" />
                      </InputGroupAddon>
                      <InputGroupInput
                        value={docSearch}
                        onChange={(e) => setDocSearch(e.target.value)}
                        placeholder="搜索文档标题或 URI…"
                        aria-label="搜索文档"
                        className="h-7 text-xs"
                      />
                    </InputGroup>
                    <div className="pipa-scroll-thin flex max-h-52 flex-col gap-0.5 overflow-y-auto">
                      {filteredDocRefs.map((d) => (
                        <button
                          key={d.uri}
                          type="button"
                          onClick={() => {
                            setDraft(
                              (prev) =>
                                `${prev}${prev && !prev.endsWith(" ") ? " " : ""}${d.uri} `,
                            );
                            setDocPickerOpen(false);
                            textareaRef.current?.focus();
                          }}
                          className="flex w-full cursor-pointer flex-col rounded-md px-2 py-1.5 text-left hover:bg-accent"
                        >
                          <span className="truncate text-xs font-medium text-foreground">
                            {d.title || d.uri}
                          </span>
                          <span className="truncate font-mono text-[11px] text-muted-foreground">
                            {d.uri}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                </PopoverPopup>
              </Popover>

              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-label="上传附件"
                title="上传图片或文件（最多 5 个，单文件 ≤ 10 MiB）"
                onClick={() => fileInputRef.current?.click()}
              >
                <Paperclip />
                <span>附件</span>
              </Button>

              {!currentProject && resolvedThreadId === "concierge" && projects.length > 0 ? (
                <Menu>
                  <MenuTrigger render={<Button variant="ghost" size="xs" />}>
                    <FolderKanban />
                    <span className="max-w-[140px] truncate">
                      {contextProjectId
                        ? `上下文：${projects.find((p) => p.id === contextProjectId)?.title ?? "项目"}`
                        : "全局上下文"}
                    </span>
                  </MenuTrigger>
                  <MenuPopup align="start">
                    <MenuItem onClick={() => setContextProjectId("")}>
                      全局上下文（不限定项目）
                    </MenuItem>
                    <MenuSeparator />
                    {projects
                      .filter((p) => p.status === "active")
                      .map((p) => (
                        <MenuItem key={p.id} onClick={() => setContextProjectId(p.id)}>
                          {p.title}
                        </MenuItem>
                      ))}
                  </MenuPopup>
                </Menu>
              ) : currentProject ? (
                <Badge variant="outline" size="sm" className="max-w-[160px]">
                  <span className="truncate">隔离：{currentProject.title}</span>
                </Badge>
              ) : null}
              <ChatModelMenu roleModelRef={activeRole?.modelRef} />
            </div>

            <div className="ms-auto flex shrink-0 items-center gap-1.5">
              {isCompactDraft ? (
                <span className="hidden text-xs text-muted-foreground sm:inline">
                  定向压缩早期上下文并保留完整原始记录
                </span>
              ) : null}
              {sendState.isUploading ? (
                <span className="text-xs text-muted-foreground">附件上传中…</span>
              ) : sendState.hasFailed ? (
                <span className="text-xs text-destructive-foreground">请重试或移除失败附件</span>
              ) : null}
              {isRunning ? (
                <>
                  <Button
                    variant="destructive-outline"
                    size="sm"
                    loading={abortMutation.isPending}
                    onClick={() => abortMutation.mutate()}
                  >
                    中止
                  </Button>
                  <Button
                    variant="default"
                    size="sm"
                    disabled={!sendState.canSend}
                    loading={sendMutation.isPending}
                    onClick={() => handleSubmit("steer")}
                  >
                    追加纠偏
                  </Button>
                </>
              ) : (
                <>
                  <Kbd className="hidden sm:inline-flex">↵</Kbd>
                  <Button
                    variant="default"
                    size="sm"
                    disabled={!sendState.canSend}
                    loading={sendMutation.isPending}
                    onClick={() => handleSubmit("queue")}
                  >
                    {isCompactDraft ? "执行压缩" : "发送"}
                  </Button>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
