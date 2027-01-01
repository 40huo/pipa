import { AlertCircle, Check, RotateCcw } from "lucide-react";
import { cn } from "@/lib/utils.ts";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Checkbox } from "@/components/ui/checkbox.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { toastManager } from "@/components/ui/toast.tsx";
import { formatDateTime } from "../../lib/format.ts";
import { qk } from "../../lib/query.ts";
import { rpcCall } from "../../lib/rpc.ts";
import type { useDocs } from "./useDocs.ts";

export function DocReviewPanel({
  qc, selectedUri, rightTab, setRightTab, commentAnchor, commentText, setCommentText,
  proposeRuleOnComment, setProposeRuleOnComment, diffTargetRev, diffLines, setDiffLines, diffError,
  diffLoading, activeRules, docQuery, revisionsQuery, openComments, addCommentMutation,
  resolveCommentMutation, handleLoadDiff,
}: ReturnType<typeof useDocs>["review"]) {
  return (
    <Tabs
      value={rightTab}
      onValueChange={(v) => setRightTab(v as "comments" | "history" | "rules")}
      className="flex h-full min-h-0 flex-col gap-0 bg-sidebar"
    >
      <div className="flex h-11 shrink-0 items-center border-b border-sidebar-border px-3">
        <TabsList variant="underline">
          <TabsTab value="comments" size="sm">
            批注 ({openComments.length})
          </TabsTab>
          <TabsTab value="history" size="sm">
            版本历史
          </TabsTab>
          <TabsTab value="rules" size="sm">
            口径
          </TabsTab>
        </TabsList>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="p-3">
          <TabsPanel value="comments" className="m-0 flex flex-col gap-3">
            <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-2.5">
              {commentAnchor ? (
                <div className="border-l-2 border-info pl-2 text-xs text-muted-foreground">
                  “{commentAnchor}”
                </div>
              ) : null}
              <Textarea
                aria-label="新增批注"
                value={commentText}
                onChange={(e) => setCommentText(e.target.value)}
                rows={2}
                placeholder="输入修改意见或审阅反馈…"
              />
              <div className="flex items-center justify-between gap-2">
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                  <Checkbox
                    checked={proposeRuleOnComment}
                    onCheckedChange={(c) => setProposeRuleOnComment(Boolean(c))}
                  />
                  <span>沉淀为口径</span>
                </label>
                <Button
                  size="xs"
                  disabled={!commentText.trim()}
                  loading={addCommentMutation.isPending}
                  onClick={() => addCommentMutation.mutate()}
                >
                  发送批注
                </Button>
              </div>
            </div>

            {openComments.length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">
                暂无未解决批注。在编辑器中划选文本即可锚定批注。
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {openComments.map((c) => (
                  <div
                    key={c.id}
                    className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-2.5 text-xs"
                  >
                    <div className="border-l-2 border-info pl-2 text-muted-foreground">
                      {c.anchorQuote}
                    </div>
                    <p className="text-sm text-foreground">{c.body}</p>
                    <div className="flex items-center justify-between text-muted-foreground">
                      <span className="font-mono text-[11px] tabular-nums">
                        v{c.docRev} · {formatDateTime(c.createdAt)}
                      </span>
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => resolveCommentMutation.mutate(c.id)}
                      >
                        <Check />
                        <span>已解决</span>
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </TabsPanel>

          <TabsPanel value="history" className="m-0 flex flex-col gap-2.5">
            {revisionsQuery.isLoading ? (
              <div className="flex flex-col gap-2">
                <Skeleton className="h-14 w-full" />
                <Skeleton className="h-14 w-full" />
              </div>
            ) : (revisionsQuery.data ?? []).length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">暂无历史版本</p>
            ) : (
              <div className="flex flex-col gap-2">
                {(revisionsQuery.data ?? []).map((rev) => (
                  <div
                    key={rev.rev}
                    className="flex flex-col gap-1 rounded-lg border border-border bg-card p-2.5 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-medium text-foreground">
                        v{rev.rev} · #{rev.contentHash.slice(0, 8)}
                      </span>
                      <span className="text-[11px] text-muted-foreground">{rev.updatedBy}</span>
                    </div>
                    <div className="text-muted-foreground">{rev.message || "文档更新"}</div>
                    <div className="flex items-center justify-between pt-1">
                      <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                        {formatDateTime(rev.createdAt)}
                      </span>
                      <div className="flex items-center gap-1">
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={() => void handleLoadDiff(rev.rev)}
                        >
                          对比
                        </Button>
                        {docQuery.data && rev.rev !== docQuery.data.rev ? (
                          <AlertDialog>
                            <AlertDialogTrigger render={<Button variant="ghost" size="xs" />}>
                              <RotateCcw />
                              <span>回滚</span>
                            </AlertDialogTrigger>
                            <AlertDialogPopup>
                              <AlertDialogHeader>
                                <AlertDialogTitle>恢复到版本 v{rev.rev}？</AlertDialogTitle>
                                <AlertDialogDescription>
                                  将生成一个新的修订版本，历史版本不会被删除。
                                </AlertDialogDescription>
                              </AlertDialogHeader>
                              <AlertDialogFooter>
                                <AlertDialogClose render={<Button variant="outline" />}>
                                  取消
                                </AlertDialogClose>
                                <AlertDialogClose
                                  render={
                                    <Button
                                      onClick={async () => {
                                        await rpcCall(
                                          "docs.restore",
                                          { uri: selectedUri, targetRev: rev.rev },
                                          { mutate: true },
                                        );
                                        toastManager.add({
                                          title: `已恢复到 v${rev.rev}`,
                                          type: "success",
                                        });
                                        await qc.invalidateQueries({
                                          queryKey: qk.docDetail(selectedUri),
                                        });
                                        await qc.invalidateQueries({
                                          queryKey: qk.docRevisions(selectedUri),
                                        });
                                      }}
                                    />
                                  }
                                >
                                  确认恢复
                                </AlertDialogClose>
                              </AlertDialogFooter>
                            </AlertDialogPopup>
                          </AlertDialog>
                        ) : null}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {diffLoading ? <Skeleton className="h-24 w-full" /> : null}

            {diffError ? (
              <Alert variant="error">
                <AlertCircle />
                <AlertTitle>版本对比失败</AlertTitle>
                <AlertDescription>{diffError}</AlertDescription>
              </Alert>
            ) : null}

            {diffLines && diffTargetRev !== null ? (() => {
              const addedCount = diffLines.filter((l) => l.kind === "added").length;
              const removedCount = diffLines.filter((l) => l.kind === "removed").length;
              // 只展示变更行及其上下 2 行上下文，避免未变动的头部 Front Matter 淹没实际变更
              const visibleIndices = new Set<number>();
              diffLines.forEach((line, idx) => {
                if (line.kind === "added" || line.kind === "removed") {
                  for (let k = Math.max(0, idx - 2); k <= Math.min(diffLines.length - 1, idx + 2); k++) {
                    visibleIndices.add(k);
                  }
                }
              });
              const rowsToShow =
                visibleIndices.size > 0
                  ? diffLines.map((line, i) => ({ line, i })).filter(({ i }) => visibleIndices.has(i))
                  : diffLines.slice(0, 40).map((line, i) => ({ line, i }));
              return (
                <div className="flex flex-col gap-2 border-t border-border pt-3">
                  <div className="flex items-center justify-between gap-2 text-xs font-medium">
                    <div className="flex items-center gap-1.5 font-mono tabular-nums">
                      <span>
                        v{diffTargetRev} → v{docQuery.data?.rev}
                      </span>
                      <span className="text-success-foreground">+{addedCount}</span>
                      <span className="text-destructive-foreground">-{removedCount}</span>
                    </div>
                    <Button variant="ghost" size="xs" onClick={() => setDiffLines(null)}>
                      关闭
                    </Button>
                  </div>
                  <div className="pipa-scroll-thin max-h-80 overflow-auto rounded-lg border border-border bg-code font-mono text-[11.5px]">
                    {rowsToShow.map(({ line, i }, pos) => {
                      const prevIdx = pos > 0 ? rowsToShow[pos - 1]!.i : i - 1;
                      const showGap = pos > 0 && i - prevIdx > 1;
                      return (
                        <div key={i}>
                          {showGap ? (
                            <div className="border-y border-border bg-muted/60 px-2 py-0.5 text-[10.5px] text-muted-foreground">
                              ⋯ 省略 {i - prevIdx - 1} 行未变更上下文 ⋯
                            </div>
                          ) : null}
                          <div
                            className={cn(
                              "grid grid-cols-[28px_16px_minmax(0,1fr)] whitespace-pre-wrap px-2 py-0.5 leading-5",
                              line.kind === "added" && "pipa-diff-added",
                              line.kind === "removed" && "pipa-diff-removed",
                              line.kind !== "added" &&
                                line.kind !== "removed" &&
                                "text-muted-foreground",
                            )}
                          >
                            <span className="select-none tabular-nums opacity-60">{i + 1}</span>
                            <span
                              className={cn(
                                "select-none font-semibold",
                                line.kind === "added" && "text-success-foreground",
                                line.kind === "removed" && "text-destructive-foreground",
                              )}
                            >
                              {line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "}
                            </span>
                            <span className="break-all">{line.text}</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })() : null}
          </TabsPanel>

          <TabsPanel value="rules" className="m-0 flex flex-col gap-2">
            {activeRules.length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">
                暂无生效中的审阅口径规则。
              </p>
            ) : (
              activeRules.map((rule) => (
                <div
                  key={rule.id}
                  className="flex flex-col gap-1 rounded-lg border border-border bg-card p-2.5 text-xs"
                >
                  <div className="font-medium text-foreground">{rule.title}</div>
                  <div className="text-muted-foreground">{rule.ruleText}</div>
                </div>
              ))
            )}
          </TabsPanel>
        </div>
      </ScrollArea>
    </Tabs>
  );
}
