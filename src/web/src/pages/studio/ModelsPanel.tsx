import { errorMessage } from "@/lib/utils.ts";
import type { LlmProbeResult } from "@pipa/protocol";
import { Trash2 } from "lucide-react";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty.tsx";
import { Frame, FramePanel } from "@/components/ui/frame.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { StatusDot } from "../../components/StatusDot.tsx";
import { ProviderModelMenu } from "../../components/ModelMenu.tsx";
import { BudgetUsagePanel } from "../../components/studio/BudgetUsagePanel.tsx";
import { formatContextWindow } from "../../lib/format.ts";
import { refreshLlmQueries } from "../../lib/query.ts";
import { rpcCall } from "../../lib/rpc.ts";
import type { useStudio } from "./useStudio.ts";

export function ModelsPanel({
  qc, llmQuery, runtimesQuery, usageSummaryQuery, usageDays, setUsageDays, showNotice, setLlmEditor,
}: ReturnType<typeof useStudio>["models"]) {
  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-2.5">
        <h2 className="text-sm font-semibold text-foreground">LLM 供应商</h2>
        {llmQuery.isLoading ? (
          <Skeleton className="h-24 w-full rounded-xl" />
        ) : (llmQuery.data?.providers ?? []).length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>尚未配置模型供应商</EmptyTitle>
              <EmptyDescription>
                添加 OpenAI 兼容、Anthropic 或 Gemini 端点后即可驱动总管家与 Worker。
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button onClick={() => setLlmEditor({})}>添加供应商</Button>
            </EmptyContent>
          </Empty>
        ) : (
          <Frame>
            <FramePanel className="divide-y divide-border p-0">
              {(llmQuery.data?.providers ?? []).map((p) => {
                const isDefault = llmQuery.data?.activeProviderId === p.id;
                return (
                  <div
                    key={p.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-3 py-3 sm:px-4"
                  >
                    <div className="flex min-w-0 max-w-full flex-1 basis-56 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="max-w-full truncate text-sm font-medium" title={p.name}>{p.name}</span>
                        {isDefault ? (
                          <Badge size="sm" variant="info">
                            默认
                          </Badge>
                        ) : null}
                        <Badge size="sm" variant="outline" className="font-mono">
                          {p.protocol}
                        </Badge>
                      </div>
                      <div className="truncate font-mono text-xs" title={p.defaultModel}>
                        {p.defaultModel}
                        {p.models.length > 1 ? <span className="text-muted-foreground"> · 共 {p.models.length} 个模型</span> : null}
                      </div>
                      {(() => {
                        const resolved = p.resolvedModels?.[p.defaultModel];
                        if (!resolved) return null;
                        return (
                          <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
                            <span>窗口 {formatContextWindow(resolved.contextWindow)}</span>
                            <span>·</span>
                            <span>
                              $/1M: {resolved.cost.input}/{resolved.cost.output}
                              {resolved.cost.cacheRead > 0 ? ` (缓存 ${resolved.cost.cacheRead})` : ""}
                            </span>
                            {resolved.source === "custom" ? (
                              <Badge size="sm" variant="info">
                                自定义单价
                              </Badge>
                            ) : null}
                          </div>
                        );
                      })()}
                      <div className="truncate text-xs text-muted-foreground" title={p.baseUrl}>
                        {p.baseUrl} · {p.apiKeyHint || "未设置密钥"}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        variant="outline"
                        size="xs"
                        onClick={async () => {
                          try {
                            const res = await rpcCall<LlmProbeResult>("llm.test", {
                              id: p.id,
                              protocol: p.protocol,
                              baseUrl: p.baseUrl,
                              model: p.defaultModel,
                            });
                            if (!res.ok) throw new Error(res.message);
                            showNotice(
                              "success",
                              `「${p.name}」连通正常（${res.latencyMs}ms）`,
                            );
                          } catch (err) {
                            showNotice(
                              "danger",
                              errorMessage(err),
                            );
                          }
                        }}
                      >
                        探测
                      </Button>
                      <Button variant="outline" size="xs" onClick={() => setLlmEditor({ provider: p })}>
                        编辑
                      </Button>
                      <ProviderModelMenu provider={p} />
                      <AlertDialog>
                        <AlertDialogTrigger
                          render={
                            <Button variant="ghost" size="icon-xs" aria-label="删除供应商" />
                          }
                        >
                          <Trash2 />
                        </AlertDialogTrigger>
                        <AlertDialogPopup>
                          <AlertDialogHeader>
                            <AlertDialogTitle>删除供应商「{p.name}」？</AlertDialogTitle>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogClose render={<Button variant="outline" />}>
                              取消
                            </AlertDialogClose>
                            <AlertDialogClose
                              render={
                                <Button
                                  variant="destructive"
                                  onClick={async () => {
                                    await rpcCall("llm.delete", { id: p.id }, { mutate: true });
                                    refreshLlmQueries(qc);
                                  }}
                                />
                              }
                            >
                              删除
                            </AlertDialogClose>
                          </AlertDialogFooter>
                        </AlertDialogPopup>
                      </AlertDialog>
                    </div>
                  </div>
                );
              })}
            </FramePanel>
          </Frame>
        )}
      </section>

      <BudgetUsagePanel
        summary={usageSummaryQuery.data}
        isLoading={usageSummaryQuery.isLoading}
        days={usageDays}
        onDaysChange={setUsageDays}
        onNotice={showNotice}
      />

      <section className="flex flex-col gap-2.5">
        <h2 className="text-sm font-semibold text-foreground">Runtime 执行节点</h2>
        <Frame>
          <FramePanel className="divide-y divide-border p-0">
            {(runtimesQuery.data ?? []).map((rt) => (
              <div
                key={rt.id}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
              >
                <div className="flex items-center gap-2.5">
                  <StatusDot status={rt.ok ? "online" : "offline"} showLabel={false} />
                  <div>
                    <div className="font-mono text-xs font-medium text-foreground">
                      {rt.id}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {rt.kind}
                      {rt.detail ? ` · ${rt.detail}` : ""}
                    </div>
                  </div>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {rt.capabilities.streaming ? (
                    <Badge size="sm" variant="secondary">
                      流式
                    </Badge>
                  ) : null}
                  {rt.capabilities.durablePause ? (
                    <Badge size="sm" variant="secondary">
                      可暂停
                    </Badge>
                  ) : null}
                  {rt.capabilities.supportsMcpAttach ? (
                    <Badge size="sm" variant="secondary">
                      MCP
                    </Badge>
                  ) : null}
                </div>
              </div>
            ))}
          </FramePanel>
        </Frame>
      </section>
    </div>
  );
}
