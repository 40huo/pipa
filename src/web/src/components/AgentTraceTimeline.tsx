// Multica 风格 Flush-Left 可整块折叠 ADE 执行轨迹组件
// 总管家对话、项目主管对话、Worker 任务详情（实时流与历史回放）三处 100% 复用。
// 遵循用户已定稿基准：
// - 无左侧头像列、无大块左缩进（pl-0 与正文完全左对齐），仅 16px 图标/圆点细纵线轨道
// - 顶层「已工作 Xs · N 步」一键整块折叠/展开，底部「思考完成 / 执行中断」封口
// - 连续只读查阅按 read_group 归并为「查阅 N 个文件」+ 行内文件药丸
// - 单步点击就地展开（pl-6），无双重卡片/双重缩进
import type { TraceStep } from "@pipa/protocol";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileSearch,
  FileText,
  LayoutGrid,
  Sparkles,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { cn } from "@/lib/utils";
import { api } from "../lib/query.ts";
import {
  buildTraceDisplayRows,
  extractToolTargetLabel,
  formatToolCompactArgs,
  type NormalizedToolStep,
  reduceTraceSteps,
  resolveSpillUriKind,
} from "../lib/trace-adapter.ts";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { CodeBlock } from "./CodeBlock.tsx";
import { CopyButton } from "./CopyButton.tsx";

export interface AgentTraceTimelineProps {
  steps: TraceStep[];
  isLive?: boolean;
  actorName?: string;
  onOpenDoc?: (uri: string) => void;
  hideWhenEmpty?: boolean;
  /** 可选：右侧辅助元信息（如角色名 · 时间 · 状态徽标） */
  trailing?: ReactNode;
  className?: string;
}

function formatArgsJson(raw?: string): string {
  const text = raw?.trim() ? raw : "{}";
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return raw ?? "";
  }
}

function formatTotalSeconds(ms: number): string {
  if (ms < 100) return "0.1";
  const sec = ms / 1000;
  return sec >= 10 ? sec.toFixed(0) : sec.toFixed(1);
}

function formatMs(ms?: number): string {
  if (ms === undefined || ms <= 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function extractBbUri(call: NormalizedToolStep): string | null {
  const input = call.parsedInput;
  if (input && typeof input.uri === "string" && input.uri.startsWith("bb://")) {
    return input.uri;
  }
  const match = call.summary.match(/bb:\/\/[^\s)]+/);
  return match ? match[0] : null;
}

function ToolDetailBody({
  call,
  onOpenSpill,
}: {
  call: NormalizedToolStep;
  onOpenSpill: (uri: string) => void;
}) {
  const formattedArgs = useMemo(() => formatArgsJson(call.argsJson), [call.argsJson]);
  const isErr = call.status === "error";
  const outputText = isErr
    ? (call.errorText ?? call.resultPreview ?? "")
    : (call.resultPreview ?? "");

  return (
    <div className="flex flex-col gap-2 py-1.5">
      <div className="flex flex-col gap-1">
        <span className="font-mono text-[11px] text-muted-foreground">入参</span>
        <CodeBlock
          code={formattedArgs}
          language="json"
          maxLines={0}
          maxHeightClassName="max-h-64 overflow-y-auto"
        />
      </div>

      {/* 输出 / 报错 */}
      {isErr ? (
        <Alert variant="error">
          <AlertCircle />
          <AlertTitle>调用失败</AlertTitle>
          <AlertDescription className="font-mono text-xs whitespace-pre-wrap">
            {outputText || "未知错误"}
          </AlertDescription>
        </Alert>
      ) : outputText ? (
        <div className="flex flex-col gap-1">
          <span className="font-mono text-[11px] text-muted-foreground">输出预览</span>
          <CodeBlock code={outputText} language="text" maxLines={10} />
        </div>
      ) : null}

      {/* 外溢全文条 */}
      {call.spillUri ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/50 px-2.5 py-1.5 text-xs">
          <span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground">
            外溢：{call.spillUri}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <CopyButton value={call.spillUri} label="复制 URI" />
            <Button variant="outline" size="xs" onClick={() => onOpenSpill(call.spillUri!)}>
              <ExternalLink />
              <span>查看全文</span>
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** 单条时间线行：统一 16px 纵线轨道，pl-0 Flush-Left */
function TimelineRow({
  marker,
  isFirstLine = false,
  isLastLine = false,
  compactMarker = false,
  children,
}: {
  marker: ReactNode;
  isFirstLine?: boolean;
  isLastLine?: boolean;
  compactMarker?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="relative grid grid-cols-[16px_minmax(0,1fr)] gap-x-2">
      <div className="relative flex justify-center">
        {isLastLine ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-0 left-[7.5px] h-3 w-px bg-input"
          />
        ) : (
          <span
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute bottom-0 left-[7.5px] w-px bg-input",
              isFirstLine ? "top-2.5" : "top-0",
            )}
          />
        )}
        <span
          className={cn(
            "relative z-10 flex items-center justify-center bg-background",
            compactMarker ? "mt-2 size-2.5 rounded-full" : "mt-1 size-4",
          )}
        >
          {marker}
        </span>
      </div>
      <div className="min-w-0 pb-1">{children}</div>
    </div>
  );
}

export function AgentTraceTimeline({
  steps,
  isLive = false,
  actorName = "Agent",
  onOpenDoc,
  hideWhenEmpty = true,
  trailing,
  className,
}: AgentTraceTimelineProps) {
  const vm = useMemo(() => reduceTraceSteps(steps, { isLive }), [steps, isLive]);
  const { rows, logicalStepCount } = useMemo(
    () => buildTraceDisplayRows(vm.segments),
    [vm.segments],
  );

  const shouldDefaultOpen = isLive || vm.hasError;
  const [outerOpen, setOuterOpen] = useState(shouldDefaultOpen);
  const [expandedRowIds, setExpandedRowIds] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const r of rows) {
      if (r.kind === "tool" && r.call.status === "error") {
        initial.add(r.id);
      }
    }
    return initial;
  });
  const [selectedReadCall, setSelectedReadCall] = useState<NormalizedToolStep | null>(null);
  const [spillModal, setSpillModal] = useState<{
    uri: string;
    loading: boolean;
    text: string | null;
    error: string | null;
  } | null>(null);

  // 运行中或新出现错误时自动展开外层 Trace，避免隐藏故障
  useEffect(() => {
    if (isLive || vm.hasError) {
      setOuterOpen(true);
    }
  }, [isLive, vm.hasError, vm.activeRetryId]);

  const toggleRow = (id: string) => {
    setExpandedRowIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const openSpill = async (uri: string) => {
    const kind = resolveSpillUriKind(uri);
    if (kind === "bb" && onOpenDoc) {
      onOpenDoc(uri);
      return;
    }
    setSpillModal({ uri, loading: true, text: null, error: null });
    try {
      const text = await api.spillRead(uri);
      setSpillModal({
        uri,
        loading: false,
        text: text ?? "(未找到对应外溢记录，可能已清理或无权限)",
        error: null,
      });
    } catch (err) {
      setSpillModal({
        uri,
        loading: false,
        text: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  // running、usage 等帧没有展示行。首包等待与隐藏空时间线必须依据同一份行数据。
  if (hideWhenEmpty && rows.length === 0) {
    if (!isLive || vm.text.trim()) return null;
    return (
      <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
        <Spinner className="size-3.5 shrink-0 text-info" />
        <span className="wrap-anywhere">{actorName} 正在思考…</span>
      </div>
    );
  }

  const isRunning = isLive && (vm.state === "running" || vm.state === "waiting_gate");
  const isTurnAborted =
    vm.state === "failed" || vm.state === "aborted" || vm.state === "cancelled";
  const hasToolErrors = vm.hasError && !isTurnAborted;

  const summaryText = isRunning
    ? `正在工作 · ${logicalStepCount} 步`
    : `已工作 ${formatTotalSeconds(vm.totalDurationMs)}s · ${logicalStepCount} 步`;

  return (
    <div className={cn("min-w-0 pl-0", className)}>
      <Collapsible open={outerOpen} onOpenChange={setOuterOpen}>
        {/* 顶层一键整块折叠摘要头：与正文 Flush-Left 左对齐 */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CollapsibleTrigger
            className="inline-flex h-7 cursor-pointer items-center gap-2 rounded-md text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={outerOpen ? "折叠执行过程" : "展开执行过程"}
          >
            <span className="flex size-4 shrink-0 items-center justify-center">
              {isRunning ? (
                <Spinner className="size-3.5 text-info" />
              ) : (
                <LayoutGrid className="size-3.5 opacity-80" />
              )}
            </span>
            <span className="font-mono tabular-nums">{summaryText}</span>
            {outerOpen ? (
              <ChevronDown className="size-3.5 opacity-70" />
            ) : (
              <ChevronRight className="size-3.5 opacity-70" />
            )}
          </CollapsibleTrigger>
          {trailing ? <div className="flex min-w-0 items-center gap-2">{trailing}</div> : null}
        </div>

        <CollapsiblePanel>
          <div className="pt-0.5">
            {rows.map((row, rowIndex) => {
              const isFirstLine = rowIndex === 0;
              if (row.kind === "thinking") {
                const isOpen = expandedRowIds.has(row.id) || (isRunning && row.status === "thinking");
                const singleLine = row.text.replace(/\s+/g, " ").trim();
                const preview =
                  singleLine.length > 64 ? `${singleLine.slice(0, 63)}…` : singleLine;
                return (
                  <TimelineRow
                    key={row.id}
                    isFirstLine={isFirstLine}
                    marker={
                      row.status === "thinking" ? (
                        <Spinner className="size-3 text-info" />
                      ) : (
                        <Sparkles className="size-3.5 text-muted-foreground" />
                      )
                    }
                  >
                    <button
                      type="button"
                      onClick={() => toggleRow(row.id)}
                      className="flex w-full cursor-pointer items-baseline gap-2 rounded-md py-0.5 text-left text-xs transition-colors hover:bg-accent/50"
                    >
                      <span className="shrink-0 font-medium text-muted-foreground">思考</span>
                      <span className="min-w-0 flex-1 truncate text-muted-foreground/90">
                        {preview || `${actorName} 推理中…`}
                      </span>
                      {row.durationSec && row.durationSec > 0 ? (
                        <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                          {row.durationSec}s
                        </span>
                      ) : null}
                      {isOpen ? (
                        <ChevronDown className="size-3 shrink-0 self-center text-muted-foreground" />
                      ) : (
                        <ChevronRight className="size-3 shrink-0 self-center text-muted-foreground" />
                      )}
                    </button>
                    {isOpen ? (
                      <div className="mt-1 mb-1.5 rounded-md border border-border bg-muted/35 px-3 py-2 text-xs leading-relaxed text-muted-foreground whitespace-pre-wrap">
                        {row.text}
                      </div>
                    ) : null}
                  </TimelineRow>
                );
              }

              if (row.kind === "retry") {
                const current = row.id === vm.activeRetryId;
                return (
                  <TimelineRow
                    key={row.id}
                    isFirstLine={isFirstLine}
                    marker={<AlertCircle className="size-3.5 text-warning-foreground" />}
                  >
                    <Alert variant="warning" role={current ? "status" : "note"} className="my-1 gap-y-1">
                      <AlertTitle className="flex flex-wrap items-baseline gap-x-2 text-xs">
                        <span>上游模型请求异常，{current ? "正在" : ""}第 {row.attempt} 次重试</span>
                        <span className="font-mono font-normal text-muted-foreground">
                          {new Date(row.retryAt).toLocaleTimeString("zh-CN", { hour12: false })}
                        </span>
                      </AlertTitle>
                      <AlertDescription className="max-h-40 min-w-0 overflow-y-auto font-mono text-xs whitespace-pre-wrap wrap-anywhere">
                        {row.error || "上游未返回错误详情"}
                      </AlertDescription>
                    </Alert>
                  </TimelineRow>
                );
              }

              if (row.kind === "error") {
                return (
                  <TimelineRow
                    key={row.id}
                    isFirstLine={isFirstLine}
                    marker={<AlertCircle className="size-3.5 text-destructive-foreground" />}
                  >
                    <Alert variant="error" className="my-1">
                      <AlertCircle />
                      <AlertTitle>执行错误</AlertTitle>
                      <AlertDescription className="min-w-0 font-mono text-xs whitespace-pre-wrap wrap-anywhere">
                        {row.text}
                      </AlertDescription>
                    </Alert>
                  </TimelineRow>
                );
              }

              if (row.kind === "read_group") {
                const dur = formatMs(row.durationMs);
                return (
                  <TimelineRow
                    key={row.id}
                    isFirstLine={isFirstLine}
                    marker={
                      row.isRunning ? (
                        <Spinner className="size-3 text-info" />
                      ) : (
                        <FileSearch className="size-3.5 text-muted-foreground" />
                      )
                    }
                  >
                    <div className="flex flex-col gap-1.5 py-0.5">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="text-muted-foreground">
                          查阅{" "}
                          <span className="font-mono font-medium tabular-nums text-foreground">
                            {row.calls.length}
                          </span>{" "}
                          个文件
                        </span>
                        {dur ? (
                          <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                            {dur}
                          </span>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {row.calls.map((c) => {
                          const target = extractToolTargetLabel(c);
                          const bbUri = extractBbUri(c);
                          const isSelected = selectedReadCall?.callId === c.callId;
                          return (
                            <button
                              key={c.callId}
                              type="button"
                              title={bbUri ? `${bbUri}（点击查看详情）` : c.summary}
                              onClick={() => {
                                if (isSelected) setSelectedReadCall(null);
                                else setSelectedReadCall(c);
                              }}
                              className={cn(
                                "inline-flex h-[22px] max-w-full cursor-pointer items-center gap-1 rounded-md border px-2 font-mono text-[11px] transition-colors",
                                isSelected
                                  ? "border-ring bg-accent text-foreground"
                                  : "border-border bg-muted/60 text-foreground hover:bg-accent",
                              )}
                            >
                              <FileText className="size-3 shrink-0 text-muted-foreground" />
                              <span className="truncate">{target}</span>
                            </button>
                          );
                        })}
                      </div>
                      {selectedReadCall &&
                      row.calls.some((c) => c.callId === selectedReadCall.callId) ? (
                        <div className="pt-1">
                          <div className="mb-1 flex items-center justify-between gap-2">
                            <span className="min-w-0 break-all font-mono text-[11px] text-foreground">
                              {selectedReadCall.toolName} · {extractToolTargetLabel(selectedReadCall)}
                            </span>
                            {extractBbUri(selectedReadCall) && onOpenDoc ? (
                              <Button
                                variant="outline"
                                size="xs"
                                onClick={() => onOpenDoc(extractBbUri(selectedReadCall)!)}
                              >
                                <ExternalLink />
                                <span>在文档库打开</span>
                              </Button>
                            ) : null}
                          </div>
                          <ToolDetailBody call={selectedReadCall} onOpenSpill={openSpill} />
                        </div>
                      ) : null}
                    </div>
                  </TimelineRow>
                );
              }

              // 常规工具调用单行
              const { call } = row;
              const isOpen = expandedRowIds.has(row.id);
              const compactArgs = formatToolCompactArgs(call);
              const dur = formatMs(call.durationMs);
              const isErr = call.status === "error";

              return (
                <TimelineRow
                  key={row.id}
                  isFirstLine={isFirstLine}
                  compactMarker={call.status !== "running"}
                  marker={
                    call.status === "running" ? (
                      <Spinner className="size-3 text-info" />
                    ) : (
                      <span
                        className={cn(
                          "size-1.5 rounded-full",
                          isErr ? "bg-destructive" : "bg-muted-foreground/75",
                        )}
                      />
                    )
                  }
                >
                  <button
                    type="button"
                    onClick={() => toggleRow(row.id)}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-md py-0.5 text-left text-xs transition-colors hover:bg-accent/50"
                  >
                    <span className="shrink-0 text-muted-foreground">运行</span>
                    <span
                      className={cn(
                        "shrink-0 font-mono font-medium",
                        isErr ? "text-destructive-foreground" : "text-foreground",
                      )}
                    >
                      {call.toolName}
                    </span>
                    {compactArgs ? (
                      <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">
                        {compactArgs}
                      </span>
                    ) : (
                      <span className="flex-1" />
                    )}
                    {dur ? (
                      <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                        {dur}
                      </span>
                    ) : null}
                    {isOpen ? (
                      <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
                    )}
                  </button>
                  {isOpen ? (
                    <ToolDetailBody call={call} onOpenSpill={openSpill} />
                  ) : null}
                </TimelineRow>
              );
            })}

            {/* 底部封口行：干净收束 1px 纵线 */}
            <TimelineRow
              isLastLine
              marker={
                isRunning ? (
                  <Spinner className="size-3 text-info" />
                ) : isTurnAborted ? (
                  <AlertCircle className="size-3.5 text-destructive-foreground" />
                ) : (
                  <CheckCircle2 className="size-3.5 text-muted-foreground" />
                )
              }
            >
              <span
                className={cn(
                  "inline-block py-0.5 text-xs",
                  isTurnAborted ? "text-destructive-foreground" : "text-muted-foreground",
                )}
              >
                {isRunning
                  ? "执行中…"
                  : isTurnAborted
                    ? "执行中断"
                    : hasToolErrors
                      ? "思考完成（含工具报错）"
                      : "思考完成"}
              </span>
            </TimelineRow>
          </div>
        </CollapsiblePanel>
      </Collapsible>

      {/* trace:// 外溢纯文本安全查看弹窗（禁止按 HTML 渲染） */}
      <Dialog open={Boolean(spillModal)} onOpenChange={(o) => !o && setSpillModal(null)}>
        <DialogPopup className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>工具外溢全文</DialogTitle>
            <DialogDescription className="font-mono text-xs break-all">
              {spillModal?.uri ?? ""}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {spillModal?.loading ? (
              <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
                <Spinner />
                <span>正在加载外溢全文…</span>
              </div>
            ) : spillModal?.error ? (
              <Alert variant="error">
                <AlertCircle />
                <AlertTitle>加载失败</AlertTitle>
                <AlertDescription>{spillModal.error}</AlertDescription>
              </Alert>
            ) : (
              <CodeBlock code={spillModal?.text ?? ""} language="text" maxLines={200} />
            )}
          </DialogPanel>
          <DialogFooter>
            {spillModal?.text ? (
              <CopyButton value={spillModal.text} label="复制全文" size="sm" />
            ) : null}
            <DialogClose render={<Button variant="outline" />}>关闭</DialogClose>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
