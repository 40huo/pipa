// ADE 级统一执行轨迹组件（总管家 / 项目主管 / Worker 任务详情三处 100% 复用）
// 基于 UIArc Pro ReasoningBlock + ToolCall/ToolCallGroup + JsonViewer + CodeBlock + CopyButton。
// 实时流与刷新后的历史持久化账本经过同一 reduceTraceSteps() 归约，视觉与交互完全同构。
import type { TraceStep } from "@pipa/protocol";
import {
  AlertCircle,
  ExternalLink,
  FilePenLine,
  FileText,
  GitBranch,
  MessageSquare,
  Plug,
  Radio,
  Send,
  Sparkles,
  Terminal,
  Wrench,
} from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { api } from "../lib/query.ts";
import {
  type NormalizedToolStep,
  reduceTraceSteps,
  resolveSpillUriKind,
} from "../lib/trace-adapter.ts";
import { Alert } from "./arc/alert/alert.tsx";
import { Button } from "./arc/button/button.tsx";
import { CodeBlock } from "./arc/code-block/code-block.tsx";
import { CopyButton } from "./arc/copy-button/copy-button.tsx";
import { Dialog, DialogContent } from "./arc/dialog/dialog.tsx";
import { JsonViewer } from "./arc/json-viewer/json-viewer.tsx";
import { ReasoningBlock } from "./arc/reasoning-block/reasoning-block.tsx";
import SegmentedControl from "./arc/segmented-control/segmented-control.tsx";
import { ToolCallGroup } from "./arc/tool-call/tool-call.tsx";
import type { ToolCallData, ToolCallInput, ToolCallOutput } from "./arc/tool-call/tool-call-types.ts";

export interface AgentTraceTimelineProps {
  steps: TraceStep[];
  isLive?: boolean;
  /** 模型或角色名称，用于 ReasoningBlock 标题 */
  actorName?: string;
  onOpenDoc?: (uri: string) => void;
  /** 没有思考或工具步骤时是否静默隐藏（默认 true） */
  hideWhenEmpty?: boolean;
  className?: string;
}

function getToolMark(toolName: string): ReactNode {
  const name = toolName.toLowerCase();
  const iconCls = "h-3.5 w-3.5";
  if (name.includes("read") || name.includes("list") || name.includes("search") || name.includes("bb_get")) {
    return <FileText className={iconCls} strokeWidth={1.75} />;
  }
  if (name.includes("write") || name.includes("put") || name.includes("charter")) {
    return <FilePenLine className={iconCls} strokeWidth={1.75} />;
  }
  if (name.includes("dispatch")) {
    return <GitBranch className={iconCls} strokeWidth={1.75} />;
  }
  if (name.includes("task")) {
    return <Send className={iconCls} strokeWidth={1.75} />;
  }
  if (name.includes("watch")) {
    return <Radio className={iconCls} strokeWidth={1.75} />;
  }
  if (name.includes("shell") || name.includes("bash") || name.includes("exec") || name.includes("sandbox")) {
    return <Terminal className={iconCls} strokeWidth={1.75} />;
  }
  if (name.includes("message") || name.includes("silent") || name.includes("reply") || name.includes("notify")) {
    return <MessageSquare className={iconCls} strokeWidth={1.75} />;
  }
  if (name.includes("mcp") || name.includes("__")) {
    return <Plug className={iconCls} strokeWidth={1.75} />;
  }
  return <Wrench className={iconCls} strokeWidth={1.75} />;
}

function isDeepJson(obj: Record<string, unknown> | null): boolean {
  if (!obj) return false;
  const keys = Object.keys(obj);
  if (keys.length > 8) return true;
  return keys.some((k) => {
    const v = obj[k];
    return v !== null && typeof v === "object";
  });
}

function toToolCallOutput(call: NormalizedToolStep): ToolCallOutput | undefined {
  if (call.status === "error" && call.errorText) {
    return { type: "text", text: call.errorText };
  }
  const preview = call.resultPreview?.trim();
  if (!preview) return undefined;
  try {
    const parsed = JSON.parse(preview) as unknown;
    if (parsed && typeof parsed === "object") {
      return { type: "json", value: parsed };
    }
  } catch {
    // 非 JSON 回执按纯文本安全展示
  }
  return { type: "text", text: preview };
}

function ToolInputInspector({ argsJson, parsed }: { argsJson: string; parsed: Record<string, unknown> | null }) {
  const [mode, setMode] = useState<"tree" | "raw">(() => (isDeepJson(parsed) ? "tree" : "raw"));
  if (!parsed) {
    return <CodeBlock code={argsJson || "{}"} language="text" maxLines={10} />;
  }
  return (
    <div className="space-y-2">
      {isDeepJson(parsed) ? (
        <div className="flex items-center justify-end">
          <SegmentedControl
            label="入参视图"
            options={[
              { value: "tree", label: "树形检索" },
              { value: "raw", label: "原始 JSON" },
            ]}
            value={mode}
            onValueChange={(v) => setMode(v as "tree" | "raw")}
          />
        </div>
      ) : null}
      {mode === "tree" ? (
        <JsonViewer
          data={parsed}
          rootName="args"
          defaultExpandDepth={2}
          searchable
          copyable
          maxHeight={280}
        />
      ) : (
        <CodeBlock code={JSON.stringify(parsed, null, 2)} language="json" maxLines={12} />
      )}
    </div>
  );
}

export function AgentTraceTimeline({
  steps,
  isLive = false,
  actorName = "Agent",
  onOpenDoc,
  hideWhenEmpty = true,
  className = "",
}: AgentTraceTimelineProps) {
  const [spillModal, setSpillModal] = useState<{
    uri: string;
    loading: boolean;
    text: string | null;
    error: string | null;
  } | null>(null);

  const vm = useMemo(() => reduceTraceSteps(steps, { isLive }), [steps, isLive]);

  const callById = useMemo(() => {
    const map = new Map<string, NormalizedToolStep>();
    for (const seg of vm.segments) {
      if (seg.kind !== "tools") continue;
      for (const c of seg.calls) map.set(c.callId, c);
    }
    return map;
  }, [vm.segments]);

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

  if (hideWhenEmpty && vm.segments.length === 0) return null;

  return (
    <div className={`space-y-2.5 min-w-0 ${className}`}>
      {vm.segments.map((seg) => {
        if (seg.kind === "thinking") {
          return (
            <ReasoningBlock
              key={seg.id}
              reasoning={seg.text}
              status={seg.status}
              seconds={seg.durationSec}
              variant="plain"
              model={{
                name: actorName,
                mark: <Sparkles className="h-3.5 w-3.5" strokeWidth={1.75} />,
              }}
            />
          );
        }

        if (seg.kind === "error") {
          return (
            <Alert key={seg.id} tone="danger" title="执行错误">
              <div className="pipa-mono whitespace-pre-wrap text-xs">{seg.text}</div>
            </Alert>
          );
        }

        const callsData: ToolCallData[] = seg.calls.map((c) => ({
          id: c.callId,
          tool: { name: c.toolName, mark: getToolMark(c.toolName) },
          title: c.summary || c.toolName,
          titles: {
            running: `正在执行 ${c.summary || c.toolName}`,
          },
          status: c.status,
          input: c.parsedInput ? (c.parsedInput as ToolCallInput) : undefined,
          output: toToolCallOutput(c),
          durationMs: c.durationMs,
          message: c.status === "error" ? (c.errorText || "调用失败") : undefined,
        }));

        const hasErrorInGroup = seg.calls.some((c) => c.status === "error");
        const isGroupActive = isLive && seg.calls.some((c) => c.status === "running");

        return (
          <ToolCallGroup
            key={seg.id}
            calls={callsData}
            variant="card"
            active={isGroupActive || hasErrorInGroup}
            autoCollapse={!hasErrorInGroup}
            renderInput={(call) => {
              const raw = callById.get(call.id);
              if (!raw) return undefined;
              return {
                label: "入参（已脱敏）",
                copy: raw.argsJson,
                bare: true,
                body: <ToolInputInspector argsJson={raw.argsJson} parsed={raw.parsedInput} />,
              };
            }}
            renderOutput={(call) => {
              const raw = callById.get(call.id);
              if (!raw) return undefined;
              const isErr = raw.status === "error";
              const outputText = isErr ? (raw.errorText ?? raw.resultPreview ?? "") : (raw.resultPreview ?? "");
              if (!outputText && !raw.spillUri) return undefined;
              return (
                <div className="space-y-2">
                  {outputText ? (
                    <div
                      className={
                        isErr
                          ? "rounded-lg border border-[color-mix(in_oklab,var(--danger)_35%,transparent)] bg-[color-mix(in_oklab,var(--danger)_8%,var(--surface))] p-1.5"
                          : undefined
                      }
                    >
                      {isErr ? (
                        <div className="mb-1 flex items-center gap-1.5 px-1 text-xs font-medium text-[var(--danger)]">
                          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                          <span>错误详情</span>
                        </div>
                      ) : null}
                      <CodeBlock code={outputText} language="text" maxLines={12} />
                    </div>
                  ) : null}
                  {raw.spillUri ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-muted)] px-2.5 py-1.5 text-xs">
                      <span className="pipa-mono min-w-0 truncate text-[var(--text-secondary)]">
                        完整输出已外溢：{raw.spillUri}
                      </span>
                      <div className="flex shrink-0 items-center gap-1">
                        <CopyButton value={raw.spillUri} label="复制 URI" />
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => void openSpill(raw.spillUri!)}
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                          <span>查看全文</span>
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            }}
          />
        );
      })}

      {/* trace:// 外溢纯文本安全查看弹窗（禁止直接渲染工具返回的 HTML） */}
      <Dialog open={Boolean(spillModal)} onOpenChange={(o) => !o && setSpillModal(null)}>
        <DialogContent
          title="工具外溢全文"
          description={spillModal?.uri ?? ""}
        >
          {spillModal?.loading ? (
            <div className="py-6 text-center text-sm text-[var(--text-muted)]">正在加载外溢全文…</div>
          ) : spillModal?.error ? (
            <Alert tone="danger" title="加载失败">
              {spillModal.error}
            </Alert>
          ) : (
            <div className="max-h-[60vh] overflow-auto">
              <CodeBlock code={spillModal?.text ?? ""} language="text" maxLines={200} />
            </div>
          )}
          <div className="mt-4 flex justify-end gap-2">
            {spillModal?.text ? <CopyButton value={spillModal.text} label="复制全文" /> : null}
            <Button variant="secondary" onClick={() => setSpillModal(null)}>
              关闭
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
