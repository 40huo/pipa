import type { ChatThread } from "@pipa/protocol";
import { Link } from "@tanstack/react-router";
import { FolderKanban, Search, SquarePen } from "lucide-react";
import { cn } from "@/lib/utils.ts";
import { Button } from "@/components/ui/button.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip.tsx";
import { formatRelativeTime } from "../../lib/format.ts";
import type { useChat } from "./useChat.ts";

export function ChatThreads({
  lockedProjectId, chatStreams, threadSearch, setThreadSearch, projects, scopeFilter,
  threadsLoading, resolvedThreadId, createThreadMutation, filteredThreads, globalThreads,
  threadsByProject, selectThread,
}: ReturnType<typeof useChat>["threads"]) {
  const renderThreadItem = (thread: ChatThread) => {
    const selected = thread.id === resolvedThreadId;
    const running = Boolean(chatStreams[thread.id]?.active);
    return (
      <button
        key={thread.id}
        type="button"
        onClick={() => selectThread(thread)}
        className={cn(
          "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors",
          selected
            ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
            : "text-sidebar-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {running ? (
            <span className="size-1.5 shrink-0 rounded-full bg-info" />
          ) : (
            <span
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                selected ? "bg-foreground" : "bg-transparent",
              )}
            />
          )}
          <span className="truncate text-[12.5px] leading-snug">
            {thread.title || "未命名对话"}
          </span>
        </div>
        <span className="shrink-0 font-mono text-[11px] tabular-nums leading-snug text-muted-foreground">
          {formatRelativeTime(thread.updatedAt)}
        </span>
      </button>
    );
  };

  return (
    <div className="flex h-full flex-col bg-sidebar text-sidebar-foreground">
      {/* 顶栏 44px 与主侧栏、主画布齐平 */}
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-sidebar-border px-2.5">
        <span className="text-[13px] font-medium text-foreground">
          {lockedProjectId ? "项目会话" : "会话"}
        </span>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={lockedProjectId ? "新建项目对话" : "新建对话"}
                loading={createThreadMutation.isPending}
                onClick={() => createThreadMutation.mutate(scopeFilter ?? "global")}
              />
            }
          >
            <SquarePen />
          </TooltipTrigger>
          <TooltipPopup side="bottom">
            {lockedProjectId ? "新建项目对话" : "新建对话"}
          </TooltipPopup>
        </Tooltip>
      </div>

      {/* 紧凑搜索框 */}
      <div className="border-b border-sidebar-border px-2 py-1.5">
        <InputGroup className="h-[26px]">
          <InputGroupAddon align="inline-start">
            <Search className="size-3.5 text-muted-foreground" />
          </InputGroupAddon>
          <InputGroupInput
            value={threadSearch}
            onChange={(e) => setThreadSearch(e.target.value)}
            placeholder="搜索会话…"
            aria-label="搜索会话"
            className="h-[26px] text-xs"
          />
        </InputGroup>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-2.5 px-2 py-2">
          {threadsLoading ? (
            <div className="flex flex-col gap-1.5 px-1">
              <Skeleton className="h-6 w-full" />
              <Skeleton className="h-6 w-4/5" />
              <Skeleton className="h-6 w-full" />
            </div>
          ) : (
            <>
              {!lockedProjectId ? (
                <div className="flex flex-col gap-0.5">
                  <div className="px-2 pb-0.5 text-[11px] font-medium text-muted-foreground">
                    全局总管家
                  </div>
                  {globalThreads.length > 0 ? (
                    globalThreads.map(renderThreadItem)
                  ) : (
                    <div className="px-2 py-1 text-xs text-muted-foreground">暂无全局会话</div>
                  )}
                </div>
              ) : null}

              <div className="flex flex-col gap-2">
                <div className="px-2 text-[11px] font-medium text-muted-foreground">
                  {lockedProjectId ? "本项目对话线程" : "项目独立对话"}
                </div>

                {lockedProjectId ? (
                  <div className="flex flex-col gap-0.5">
                    {filteredThreads.map(renderThreadItem)}
                  </div>
                ) : threadsByProject.size === 0 ? (
                  <div className="px-2 py-1 text-xs text-muted-foreground">暂无项目会话</div>
                ) : (
                  [...threadsByProject.entries()].map(([pid, list]) => {
                    const proj = projects.find((p) => p.id === pid);
                    return (
                      <div key={pid} className="flex flex-col gap-0.5">
                        <div className="flex items-center justify-between px-2 py-0.5 text-[11px] text-muted-foreground">
                          <Link
                            to="/projects/$projectId/overview"
                            params={{ projectId: pid }}
                            className="flex min-w-0 items-center gap-1 text-inherit no-underline hover:text-foreground"
                          >
                            <FolderKanban className="size-3 shrink-0 opacity-75" />
                            <span className="truncate">{proj?.title ?? pid}</span>
                          </Link>
                          <span className="font-mono tabular-nums">{list.length}</span>
                        </div>
                        {list.map(renderThreadItem)}
                      </div>
                    );
                  })
                )}
              </div>
            </>
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
