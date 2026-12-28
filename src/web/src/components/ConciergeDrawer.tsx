// 全局总管家（Concierge）常驻对话抽屉，基于 UIArc Pro Drawer / AgentStatus / ReasoningBlock / ToolCall / Button / Badge
import type { ConciergeStatus, FocusStreamChunk, Project } from "@pipa/protocol";
import {
  Bot,
  Compass,
  FileText,
  RefreshCw,
  Send,
  Sparkles,
  Wrench,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { extractBbUris, formatDateTime } from "../lib/format.ts";
import { type ConciergeMessageItem, rpcCall } from "../lib/rpc.ts";
import { AgentStatus } from "./arc/agent-status/agent-status.tsx";
import { Alert } from "./arc/alert/alert.tsx";
import { Badge } from "./arc/badge/badge.tsx";
import { Button } from "./arc/button/button.tsx";
import { Drawer, DrawerContent } from "./arc/drawer/drawer.tsx";
import { EmptyState } from "./arc/empty-state/empty-state.tsx";
import { ReasoningBlock } from "./arc/reasoning-block/reasoning-block.tsx";
import { ToolCall } from "./arc/tool-call/tool-call.tsx";

export interface LiveToolItem {
  callId: string;
  tool: string;
  summary: string;
  status: "running" | "ok" | "error";
  spillUri?: string;
}

export interface ConciergeLiveState {
  streamState: "idle" | "running" | "waiting_gate" | "done" | "aborted";
  streamingText: string;
  streamingThinking: string;
  tools: LiveToolItem[];
}

export function reduceConciergeStream(
  prev: ConciergeLiveState,
  chunk: FocusStreamChunk,
): ConciergeLiveState {
  switch (chunk.kind) {
    case "state": {
      if (chunk.state === "running") {
        return {
          streamState: "running",
          streamingText: prev.streamState === "running" ? prev.streamingText : "",
          streamingThinking: prev.streamState === "running" ? prev.streamingThinking : "",
          tools: prev.streamState === "running" ? prev.tools : [],
        };
      }
      return {
        ...prev,
        streamState: chunk.state,
      };
    }
    case "text_delta":
      return {
        ...prev,
        streamState: "running",
        streamingText: prev.streamingText + chunk.text,
      };
    case "thinking_delta":
      return {
        ...prev,
        streamState: "running",
        streamingThinking: prev.streamingThinking + chunk.text,
      };
    case "tool_start":
      return {
        ...prev,
        streamState: "running",
        tools: [
          ...prev.tools.filter((t) => t.callId !== chunk.callId),
          {
            callId: chunk.callId,
            tool: chunk.tool,
            summary: chunk.summary,
            status: "running",
          },
        ],
      };
    case "tool_end":
      return {
        ...prev,
        tools: prev.tools.map((t) =>
          t.callId === chunk.callId
            ? { ...t, status: chunk.ok ? "ok" : "error", spillUri: chunk.spillUri }
            : t,
        ),
      };
  }
}

export const EMPTY_CONCIERGE_LIVE: ConciergeLiveState = {
  streamState: "idle",
  streamingText: "",
  streamingThinking: "",
  tools: [],
};

interface ConciergeDrawerProps {
  open: boolean;
  onClose: () => void;
  projects: Project[];
  initialProjectId?: string;
  initialDraft?: string;
  live: ConciergeLiveState;
  onResetLive: () => void;
  onOpenDoc: (uri: string) => void;
  onOpenTasks: () => void;
  onDataChanged: () => void;
}

export function ConciergeDrawer({
  open,
  onClose,
  projects,
  initialProjectId = "",
  initialDraft = "",
  live,
  onResetLive,
  onOpenDoc,
  onOpenTasks,
  onDataChanged,
}: ConciergeDrawerProps) {
  const [status, setStatus] = useState<ConciergeStatus | null>(null);
  const [messages, setMessages] = useState<ConciergeMessageItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [projectId, setProjectId] = useState(initialProjectId);
  const [input, setInput] = useState(initialDraft);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (open && initialProjectId !== undefined) {
      setProjectId(initialProjectId);
    }
  }, [open, initialProjectId]);

  useEffect(() => {
    if (open && initialDraft) {
      setInput(initialDraft);
    }
  }, [open, initialDraft]);

  const loadConcierge = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [st, msgRes] = await Promise.all([
        rpcCall<ConciergeStatus>("concierge.status"),
        rpcCall<{ messages: ConciergeMessageItem[] }>("concierge.messages", { limit: 60 }),
      ]);
      setStatus(st);
      setMessages(msgRes.messages);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      void loadConcierge();
    }
  }, [open, loadConcierge]);

  // 当实时流从 running / waiting_gate 回到 idle / done 时刷新历史与全局快照
  const prevStreamStateRef = useRef(live.streamState);
  useEffect(() => {
    const prev = prevStreamStateRef.current;
    prevStreamStateRef.current = live.streamState;
    if (
      open &&
      (prev === "running" || prev === "waiting_gate") &&
      (live.streamState === "idle" || live.streamState === "done")
    ) {
      void loadConcierge().then(() => {
        onResetLive();
        onDataChanged();
      });
    }
  }, [live.streamState, open, loadConcierge, onResetLive, onDataChanged]);

  useEffect(() => {
    if (open) {
      bottomRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [open, messages.length, live.streamingText, live.tools.length]);

  const isRunning = live.streamState === "running" || sending;

  const handleSend = async (mode: "queue" | "steer" = "queue") => {
    const text = input.trim();
    if (!text) return;
    setSending(true);
    setError(null);
    setInput("");
    setMessages((prev) => [
      ...prev,
      {
        id: `optimistic-${Date.now()}`,
        role: "user",
        text: projectId ? `[项目上下文: ${projectId}] ${text}` : text,
        createdAt: Date.now(),
      },
    ]);
    try {
      await rpcCall(
        "concierge.send",
        {
          text,
          mode,
          wait: false,
          projectId: projectId || undefined,
        },
        { mutate: true },
      );
      window.setTimeout(() => {
        void loadConcierge();
        onDataChanged();
      }, 450);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setInput(text);
    } finally {
      setSending(false);
    }
  };

  const hasLiveContent =
    live.streamState === "running" ||
    live.streamState === "waiting_gate" ||
    live.streamingText.length > 0 ||
    live.streamingThinking.length > 0 ||
    live.tools.length > 0;

  const agentRunStatus =
    live.streamState === "running"
      ? ("working" as const)
      : live.streamState === "waiting_gate"
        ? ("needs-input" as const)
        : ("idle" as const);

  return (
    <Drawer open={open} onOpenChange={(next) => !next && onClose()}>
      <DrawerContent
        side="right"
        title={status?.roleName ?? "全局总管家"}
        description={
          status
            ? `${status.model}${status.hasRealModel ? "" : " (离线假模型)"} · 飞书 / 钉钉 / Telegram 同源会话`
            : "统一承接跨项目拆单、选角派发与活简报维护"
        }
        className="!w-full !max-w-[540px]"
      >
        <div className="flex h-full min-h-0 flex-col gap-3">
          {/* 状态条 + 可派发幕僚 */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
            <AgentStatus
              status={agentRunStatus}
              idleLabel="常驻待命"
              agent={{
                name: status?.roleName ?? "总管家",
                mark: <Sparkles className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />,
              }}
              activity={
                live.streamState === "running"
                  ? { label: "正在处理指令" }
                  : live.streamState === "waiting_gate"
                    ? { label: "等待 Action Gate 审批" }
                    : undefined
              }
            />
            <Button
              variant="ghost"
              size="sm"
              loading={loading}
              onClick={() => void loadConcierge()}
              aria-label="刷新总管家对话"
            >
              <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              刷新
            </Button>
          </div>

          {status && status.availableWorkerRoles.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-[var(--text-muted)]">
              <span>可派发角色:</span>
              {status.availableWorkerRoles.map((r) => (
                <Badge key={r.id} size="sm" tone="neutral" title={r.description}>
                  <Bot className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                  {r.name}
                </Badge>
              ))}
            </div>
          )}

          {error && (
            <Alert tone="danger" title="总管家暂不可用" onDismiss={() => setError(null)}>
              {error}
            </Alert>
          )}

          {/* 对话滚动区 */}
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
            {messages.length === 0 && !hasLiveContent && !loading && (
              <EmptyState
                icon={<Compass className="h-5 w-5" strokeWidth={1.75} aria-hidden="true" />}
                title="随口交代一件事"
                description="总管家会自动归类项目、拆轻量任务并选合适角色执行，结论留档文档库。"
                action={
                  <div className="flex flex-wrap justify-center gap-1.5">
                    {[
                      "整理本周各项目进展并更新活简报",
                      "派调研分析员搜集竞品更新并落盘文档",
                      "创建每天早 9 点的巡检日程",
                    ].map((prompt) => (
                      <Button
                        key={prompt}
                        variant="secondary"
                        size="sm"
                        onClick={() => setInput(prompt)}
                      >
                        {prompt}
                      </Button>
                    ))}
                  </div>
                }
              />
            )}

            {messages.map((m, idx) => {
              const docUris = m.role === "assistant" ? extractBbUris(m.text) : [];
              return (
                <div
                  key={`${m.id}-${idx}`}
                  className={`flex flex-col ${m.role === "user" ? "items-end" : "items-start"}`}
                >
                  <div
                    className={`max-w-[90%] rounded-[var(--radius-panel)] px-3.5 py-2.5 text-[13px] leading-relaxed whitespace-pre-wrap ${
                      m.role === "user"
                        ? "bg-[var(--accent)] text-[var(--accent-foreground)]"
                        : "border border-[var(--border)] bg-[var(--surface-muted)] text-[var(--foreground)]"
                    }`}
                  >
                    {m.text}
                  </div>
                  {docUris.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {docUris.map((uri) => (
                        <Button
                          key={uri}
                          variant="secondary"
                          size="sm"
                          onClick={() => {
                            onOpenDoc(uri);
                            onClose();
                          }}
                        >
                          <FileText className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                          <span className="pipa-mono text-[11px]">{uri}</span>
                        </Button>
                      ))}
                    </div>
                  )}
                  {m.createdAt && (
                    <span className="pipa-num mt-1 px-1 text-[11px] text-[var(--text-muted)]">
                      {formatDateTime(m.createdAt)}
                    </span>
                  )}
                </div>
              );
            })}

            {/* 实时流式轨迹（Arc ReasoningBlock + ToolCall + 流式回复） */}
            {hasLiveContent && (
              <div className="space-y-2.5 rounded-[var(--radius-panel)] border border-[var(--border)] bg-[var(--surface-muted)] p-3">
                {live.streamingThinking && (
                  <ReasoningBlock
                    variant="plain"
                    status={live.streamState === "running" ? "thinking" : "done"}
                    reasoning={live.streamingThinking}
                    model={{
                      name: status?.model ?? "Concierge",
                      mark: <Sparkles className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />,
                    }}
                  />
                )}

                {live.tools.length > 0 && (
                  <div className="space-y-1.5">
                    {live.tools.map((t) => {
                      const isDispatch = t.tool === "dispatch_task" || t.tool === "spawn_focus";
                      return (
                        <div key={t.callId} className="space-y-1">
                          <ToolCall
                            variant="flush"
                            tool={{
                              name: isDispatch ? `派发角色 (${t.tool})` : t.tool,
                              mark: isDispatch ? (
                                <Bot className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                              ) : (
                                <Wrench className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                              ),
                            }}
                            title={t.summary || t.tool}
                            status={
                              t.status === "running"
                                ? "running"
                                : t.status === "ok"
                                  ? "success"
                                  : "error"
                            }
                          />
                          {(t.spillUri || isDispatch) && (
                            <div className="flex flex-wrap gap-1.5 pl-6">
                              {t.spillUri && (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  onClick={() => {
                                    onOpenDoc(t.spillUri!);
                                    onClose();
                                  }}
                                >
                                  <FileText className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                                  打开落盘文档
                                </Button>
                              )}
                              {isDispatch && (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  onClick={() => {
                                    onOpenTasks();
                                    onClose();
                                  }}
                                >
                                  查看任务进展
                                </Button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {live.streamingText && (
                  <div className="rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface)] px-3 py-2 text-[13px] leading-relaxed whitespace-pre-wrap text-[var(--foreground)]">
                    {live.streamingText}
                  </div>
                )}
              </div>
            )}

            <div ref={bottomRef} />
          </div>

          {/* 底部发送区：项目上下文 + Queue / Steer */}
          <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-[var(--text-secondary)]">
              <label className="flex items-center gap-2">
                <span>项目上下文</span>
                <select
                  value={projectId}
                  onChange={(e) => setProjectId(e.target.value)}
                  className="pipa-field py-1 text-[12px]"
                >
                  <option value="">自动归类（不限定项目）</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title} ({p.slug})
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="flex items-end gap-2">
              <textarea
                rows={2}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSend(isRunning ? "steer" : "queue");
                  }
                }}
                placeholder={
                  isRunning
                    ? "总管家执行中，按 Enter 即时插话纠偏..."
                    : "交代任务、查询进度或安排巡检 (Enter 发送)"
                }
                className="pipa-field flex-1 resize-none"
              />
              {isRunning ? (
                <Button
                  variant="primary"
                  size="md"
                  disabled={!input.trim()}
                  onClick={() => void handleSend("steer")}
                >
                  <Zap className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                  插话
                </Button>
              ) : (
                <Button
                  variant="primary"
                  size="md"
                  loading={sending}
                  disabled={!input.trim()}
                  onClick={() => void handleSend("queue")}
                >
                  <Send className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                  发送
                </Button>
              )}
            </div>
          </div>
        </div>
      </DrawerContent>
    </Drawer>
  );
}
