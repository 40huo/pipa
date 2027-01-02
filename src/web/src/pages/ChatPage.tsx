import { useEffect, useRef } from "react";
import { Link } from "@tanstack/react-router";
import {
  FolderKanban,
  MessageSquare,
  Minimize2,
  MoreHorizontal,
  PanelLeft,
  Plus,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import { Badge } from "@/components/ui/badge.tsx";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "@/components/ui/menu.tsx";
import { Sheet, SheetPopup } from "@/components/ui/sheet.tsx";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip.tsx";
import { WAKE_KIND_LABEL } from "../lib/format.ts";
import { qk } from "../lib/query.ts";
import { rpcCall } from "../lib/rpc.ts";
import { createTypingYieldController, DEFAULT_TYPING_TTL_MS } from "../lib/typing-yield.ts";
import { StatusDot } from "../components/StatusDot.tsx";
import { useChat, type ChatPageProps } from "./chat/useChat.ts";
import { ChatThreads } from "./chat/ChatThreads.tsx";
import { ChatMessages } from "./chat/ChatMessages.tsx";
import { ChatComposer } from "./chat/ChatComposer.tsx";
import { ContextUsageIndicator } from "./chat/ContextUsageIndicator.tsx";

export function ChatPage(props: ChatPageProps) {
  const {
    navigate, qc, threadListOpen, setThreadListOpen, mobileThreadsOpen, setMobileThreadsOpen,
    statusQuery, scopeFilter, resolvedThreadId, activeThread, currentProjectId, currentProject,
    actorName, flushMutation, createThreadMutation, compactMutation, contextUsage, isRunning,
    effectivePresence, presenceMeta, effectiveHolding, threads, messages, composer,
  } = useChat(props);

  // 独立打字礼让上报挂载（捕获阶段监听输入/提交/失焦，不入侵 useChat 或 ChatComposer）
  const typingRef = useRef<ReturnType<typeof createTypingYieldController> | null>(null);
  useEffect(() => {
    const controller = createTypingYieldController({
      ttlMs: DEFAULT_TYPING_TTL_MS,
      send(typing, ttlMs) {
        void rpcCall("notifications.typing", {
          threadId: resolvedThreadId,
          typing,
          ttlMs,
        }).catch(() => {
          // 轻量心跳失败静默忽略，不影响用户输入
        });
      },
    });
    typingRef.current = controller;
    return () => {
      controller.dispose();
      typingRef.current = null;
    };
  }, [resolvedThreadId]);

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden">
      {/* 桌面紧凑会话栏：236px */}
      {threadListOpen ? (
        <aside className="hidden w-[236px] shrink-0 border-r border-border lg:block">
          <ChatThreads {...threads} />
        </aside>
      ) : null}

      {/* 主对话画布 */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {/* 顶栏 44px 与左侧栏齐平 */}
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border bg-background px-3 sm:px-4">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Button
              variant="ghost"
              size="icon-xs"
              className="hidden lg:inline-flex"
              aria-label={threadListOpen ? "收起会话列表" : "展开会话列表"}
              onClick={() => setThreadListOpen((v) => !v)}
            >
              <PanelLeft />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              className="lg:hidden"
              aria-label="打开会话列表"
              onClick={() => setMobileThreadsOpen(true)}
            >
              <MessageSquare />
            </Button>

            {currentProject ? (
              <Breadcrumb className="min-w-0">
                <BreadcrumbList>
                  <BreadcrumbItem className="hidden sm:inline-flex">
                    <BreadcrumbLink render={<Link to="/projects/$projectId/overview" params={{ projectId: currentProject.id }} />}>
                      <span className="max-w-[140px] truncate">{currentProject.title}</span>
                    </BreadcrumbLink>
                  </BreadcrumbItem>
                  <BreadcrumbSeparator className="hidden sm:inline-flex" />
                  <BreadcrumbItem>
                    <BreadcrumbPage className="max-w-[180px] truncate">
                      {activeThread?.title ?? "独立对话"}
                    </BreadcrumbPage>
                  </BreadcrumbItem>
                </BreadcrumbList>
              </Breadcrumb>
            ) : (
              <div className="flex min-w-0 items-center gap-2">
                <Badge variant="outline" size="sm" className="shrink-0">
                  <Sparkles className="size-3" />
                  <span>全局</span>
                </Badge>
                <h1 className="min-w-0 truncate text-[13.5px] font-medium text-foreground">
                  {activeThread?.title ?? "总管家"}
                </h1>
              </div>
            )}

            {currentProject ? (
              <Badge variant="secondary" size="sm" className="hidden shrink-0 xl:inline-flex">
                {actorName}
              </Badge>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <ContextUsageIndicator
              usage={contextUsage}
              isRunning={isRunning}
              compacting={compactMutation.isPending}
              onCompact={(focus) => compactMutation.mutate(focus)}
            />

            {!currentProject && effectiveHolding > 0 ? (
              <Button
                variant="outline"
                size="xs"
                loading={flushMutation.isPending}
                onClick={() => flushMutation.mutate()}
              >
                立即汇报 <span className="font-mono tabular-nums">{effectiveHolding}</span> 项
              </Button>
            ) : null}

            {/* 全局在场状态 */}
            {!currentProject ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span className="hidden cursor-default items-center px-1 sm:inline-flex">
                      <StatusDot
                        status={
                          effectivePresence === "active"
                            ? "online"
                            : effectivePresence === "present"
                              ? "degraded"
                              : "idle"
                        }
                        label={presenceMeta.label}
                      />
                    </span>
                  }
                />
                <TooltipPopup side="bottom">
                  {presenceMeta.tooltip}
                  {statusQuery.data?.nextWakeHint
                    ? ` · 下次：${WAKE_KIND_LABEL[statusQuery.data.nextWakeHint.kind]}`
                    : ""}
                </TooltipPopup>
              </Tooltip>
            ) : null}

            <Menu>
              <MenuTrigger
                render={
                  <Button variant="ghost" size="icon-xs" aria-label="会话操作" />
                }
              >
                <MoreHorizontal />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem
                  disabled={isRunning || compactMutation.isPending}
                  onClick={() => compactMutation.mutate(undefined)}
                >
                  <Minimize2 />
                  <span>阶段交接 / 压缩上下文</span>
                </MenuItem>
                <MenuItem
                  onClick={() => {
                    void qc.invalidateQueries({ queryKey: qk.chatMessages(resolvedThreadId) });
                    void qc.invalidateQueries({ queryKey: qk.chatContext(resolvedThreadId) });
                    void qc.invalidateQueries({ queryKey: ["chat", "threads"] });
                  }}
                >
                  <RefreshCw />
                  <span>刷新对话历史</span>
                </MenuItem>
                <MenuItem
                  onClick={() =>
                    createThreadMutation.mutate(
                      scopeFilter ??
                        (currentProjectId ? `project:${currentProjectId}` : "global"),
                    )
                  }
                >
                  <Plus />
                  <span>新建同域对话</span>
                </MenuItem>
                {currentProject ? (
                  <>
                    <MenuSeparator />
                    <MenuItem
                      onClick={() =>
                        void navigate({
                          to: "/projects/$projectId/overview",
                          params: { projectId: currentProject.id },
                        })
                      }
                    >
                      <FolderKanban />
                      <span>跳转到项目概览</span>
                    </MenuItem>
                  </>
                ) : null}
              </MenuPopup>
            </Menu>
          </div>
        </div>

        <ChatMessages {...messages} />
        <div
          onInputCapture={(e) => {
            const target = e.target;
            if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
              typingRef.current?.onInput(target.value.trim().length > 0);
            }
          }}
          onKeyDownCapture={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              typingRef.current?.onStop();
            }
          }}
          onSubmitCapture={() => typingRef.current?.onStop()}
          onBlurCapture={() => typingRef.current?.onStop()}
        >
          <ChatComposer {...composer} />
        </div>
      </div>

      {/* 移动端会话抽屉 */}
      <Sheet open={mobileThreadsOpen} onOpenChange={setMobileThreadsOpen}>
        <SheetPopup side="left" showCloseButton={false} className="w-[260px] max-w-[82vw] p-0">
          <ChatThreads {...threads} />
        </SheetPopup>
      </Sheet>
    </div>
  );
}
