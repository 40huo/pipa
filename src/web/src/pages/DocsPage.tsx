import {
  AlertCircle,
  AlertTriangle,
  BookOpen,
  ChevronDown,
  History,
  MessageSquare,
  PanelLeft,
  PanelRight,
  Plus,
  Save,
} from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty.tsx";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@/components/ui/menu.tsx";
import { Sheet, SheetPopup } from "@/components/ui/sheet.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { CopyButton } from "../components/CopyButton.tsx";
import { InlineTitleEdit } from "../components/InlineTitleEdit.tsx";
import { TipTapDocEditor } from "../components/TipTapDocEditor.tsx";
import { qk } from "../lib/query.ts";
import { useDocs, type DocsPageProps } from "./docs/useDocs.ts";
import { DocTree } from "./docs/DocTree.tsx";
import { DocReviewPanel } from "./docs/DocReviewPanel.tsx";
import { DocDialogs } from "./docs/DocDialogs.tsx";

export function DocsPage(props: DocsPageProps) {
  const {
    qc, isXlDesktop, selectedUri, editorMode, setEditorMode, draftBody, setDraftBody, setLoadedRev,
    dirty, setDirty, conflict, setConflict, saveError, setSaveNoteDialogOpen, leftOpen, setLeftOpen,
    rightOpen, setRightOpen, rightTab, setRightTab, mobileTreeOpen, setMobileTreeOpen,
    setCreateOpen, setCommentAnchor, setCommentContext, docQuery, openComments, saveMutation,
    renameMutation, entry, tree, review, dialogs,
  } = useDocs(props);

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden">
      {/* 左侧紧凑文档树：216px */}
      {leftOpen ? (
        <aside className="hidden w-[216px] shrink-0 border-r border-border md:block">
          <DocTree {...tree} />
        </aside>
      ) : null}

      {/* 中间编辑画布 */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {/* 顶栏 44px 齐平 */}
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border bg-background px-3 sm:px-4">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <Button
              variant="ghost"
              size="icon-xs"
              className="hidden md:inline-flex"
              aria-label={leftOpen ? "收起文档树" : "展开文档树"}
              onClick={() => setLeftOpen((v) => !v)}
            >
              <PanelLeft />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              className="md:hidden"
              aria-label="打开文档树"
              onClick={() => setMobileTreeOpen(true)}
            >
              <PanelLeft />
            </Button>

            {entry ? (
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <InlineTitleEdit
                  value={entry.title || entry.uri}
                  ariaLabel="文档标题"
                  className="max-w-[220px] text-[13.5px]"
                  onSave={(next) => renameMutation.mutate(next)}
                />
                <Badge size="sm" variant="outline" className="hidden font-mono sm:inline-flex">
                  {entry.versionToken ?? `v${entry.rev}`}
                </Badge>
                <span className="hidden min-w-0 truncate font-mono text-[11px] text-muted-foreground lg:inline">
                  {entry.uri}
                </span>
                {dirty ? (
                  <span
                    className="size-1.5 shrink-0 rounded-full bg-warning"
                    title="有未保存修改"
                  />
                ) : null}
                <div className="hidden lg:inline-flex">
                  <CopyButton value={entry.uri} label="复制 URI" />
                </div>
              </div>
            ) : (
              <span className="text-[13.5px] font-medium text-foreground">知识库</span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              variant={rightOpen && rightTab === "comments" ? "secondary" : "ghost"}
              size="xs"
              onClick={() => {
                if (rightOpen && rightTab === "comments") {
                  setRightOpen(false);
                } else {
                  setRightOpen(true);
                  setRightTab("comments");
                }
              }}
            >
              <MessageSquare />
              <span className="hidden sm:inline">
                批注{openComments.length > 0 ? ` (${openComments.length})` : ""}
              </span>
            </Button>
            <Button
              variant={rightOpen && rightTab === "history" ? "secondary" : "ghost"}
              size="xs"
              onClick={() => {
                if (rightOpen && rightTab === "history") {
                  setRightOpen(false);
                } else {
                  setRightOpen(true);
                  setRightTab("history");
                }
              }}
            >
              <History />
              <span className="hidden sm:inline">历史</span>
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={rightOpen ? "关闭审阅面板" : "打开审阅面板"}
              onClick={() => setRightOpen((v) => !v)}
            >
              <PanelRight />
            </Button>
            {entry ? (
              <div className="flex items-center gap-1">
                <Button
                  size="sm"
                  disabled={!dirty || saveMutation.isPending}
                  loading={saveMutation.isPending}
                  onClick={() => saveMutation.mutate(undefined)}
                >
                  <Save />
                  <span>保存</span>
                </Button>
                <Menu>
                  <MenuTrigger
                    render={<Button variant="outline" size="icon-sm" aria-label="更多保存选项" />}
                  >
                    <ChevronDown />
                  </MenuTrigger>
                  <MenuPopup align="end">
                    <MenuItem disabled={!dirty} onClick={() => setSaveNoteDialogOpen(true)}>
                      带提交说明保存
                    </MenuItem>
                    <MenuItem
                      onClick={() => {
                        setRightOpen(true);
                        setRightTab("history");
                      }}
                    >
                      <History />
                      <span>查看版本历史</span>
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              </div>
            ) : null}
          </div>
        </div>

        {/* 编辑滚动区 */}
        <div className="pipa-scroll-thin flex-1 overflow-y-auto px-4 py-5 sm:px-6">
          <div className="mx-auto flex max-w-3xl flex-col gap-3">
            {conflict ? (
              <Alert variant="warning">
                <AlertTriangle />
                <AlertTitle>检测到版本冲突（OCC）</AlertTitle>
                <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    远端已被 {conflict.updatedBy} 更新至 v{conflict.latestRev}，本地草稿已保留。
                  </span>
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => {
                      setDraftBody(conflict.latestBody);
                      setLoadedRev(conflict.latestRev);
                      setConflict(null);
                      setDirty(false);
                      void qc.invalidateQueries({ queryKey: qk.docDetail(selectedUri) });
                    }}
                  >
                    载入远端最新
                  </Button>
                </AlertDescription>
              </Alert>
            ) : null}

            {saveError ? (
              <Alert variant="error">
                <AlertCircle />
                <AlertTitle>保存失败</AlertTitle>
                <AlertDescription>{saveError}</AlertDescription>
              </Alert>
            ) : null}

            {!selectedUri ? (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <BookOpen />
                  </EmptyMedia>
                  <EmptyTitle>知识库为空</EmptyTitle>
                  <EmptyDescription>
                    创建你的第一篇通用 Markdown 文档，支持 YAML Front Matter、GFM 表格与人工锁定段落。
                  </EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <Button onClick={() => setCreateOpen(true)}>
                    <Plus />
                    <span>新建文档</span>
                  </Button>
                </EmptyContent>
              </Empty>
            ) : docQuery.isLoading ? (
              <div className="flex flex-col gap-3">
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-64 w-full" />
              </div>
            ) : !entry ? (
              <Alert variant="warning">
                <AlertTriangle />
                <AlertTitle>未找到文档</AlertTitle>
                <AlertDescription className="font-mono text-xs">{selectedUri}</AlertDescription>
              </Alert>
            ) : (
              <TipTapDocEditor
                docKey={entry.uri}
                markdown={draftBody}
                mode={editorMode}
                onModeChange={setEditorMode}
                onChange={(next) => {
                  setDraftBody(next);
                  setDirty(next !== entry.body);
                }}
                onRequestComment={(quote, ctx) => {
                  setCommentAnchor(quote);
                  setCommentContext(ctx);
                  setRightOpen(true);
                  setRightTab("comments");
                }}
              />
            )}
          </div>
        </div>
      </div>

      {/* 右侧审阅面板（宽屏侧栏，窄屏 Sheet） */}
      {rightOpen && isXlDesktop ? (
        <aside className="w-[320px] shrink-0 border-l border-border">
          <DocReviewPanel {...review} />
        </aside>
      ) : null}

      <Sheet open={rightOpen && !isXlDesktop} onOpenChange={(o) => !o && setRightOpen(false)}>
        <SheetPopup side="right" className="w-[320px] max-w-[92vw] p-0">
          <DocReviewPanel {...review} />
        </SheetPopup>
      </Sheet>

      <Sheet open={mobileTreeOpen} onOpenChange={setMobileTreeOpen}>
        <SheetPopup side="left" showCloseButton={false} className="w-[248px] max-w-[82vw] p-0">
          <DocTree {...tree} />
        </SheetPopup>
      </Sheet>

      <DocDialogs {...dialogs} />
    </div>
  );
}
