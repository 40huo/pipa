import { AtSign, FolderKanban, Search } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group.tsx";
import { Kbd } from "@/components/ui/kbd.tsx";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "@/components/ui/menu.tsx";
import { Popover, PopoverPopup, PopoverTrigger } from "@/components/ui/popover.tsx";
import { ChatModelMenu } from "../../components/ModelMenu.tsx";
import type { useChat } from "./useChat.ts";

export function ChatComposer({
  draft, setDraft, contextProjectId, setContextProjectId, sendError, docPickerOpen,
  setDocPickerOpen, docSearch, setDocSearch, textareaRef, projects, resolvedThreadId,
  currentProject, activeRole, actorName, isRunning, sendMutation, abortMutation, filteredDocRefs,
  handleSubmit,
}: ReturnType<typeof useChat>["composer"]) {
  return (
    <div className="shrink-0 bg-background px-4 pt-1 pb-3">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
        {sendError ? (
          <Alert variant="error">
            <AlertTitle>发送失败</AlertTitle>
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
              <span>{sendError}</span>
              <Button variant="outline" size="xs" onClick={() => handleSubmit("queue")}>
                重试
              </Button>
            </AlertDescription>
          </Alert>
        ) : null}

        <div className="rounded-xl border border-input bg-card shadow-xs/5 transition-shadow focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/20">
          <textarea
            ref={textareaRef}
            aria-label="输入消息"
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              e.currentTarget.style.height = "auto";
              e.currentTarget.style.height = `${Math.min(200, e.currentTarget.scrollHeight)}px`;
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
                handleSubmit(isRunning ? "steer" : "queue");
              }
            }}
            rows={1}
            placeholder={
              currentProject
                ? `给「${currentProject.title}」主管 ${actorName} 发消息…`
                : "给总管家发消息，Enter 发送，Shift+Enter 换行…"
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
                    disabled={!draft.trim() || sendMutation.isPending}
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
                    disabled={!draft.trim()}
                    loading={sendMutation.isPending}
                    onClick={() => handleSubmit("queue")}
                  >
                    发送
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
