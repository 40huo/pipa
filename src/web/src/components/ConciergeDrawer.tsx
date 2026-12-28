// 全局总管家（Concierge）常驻对话抽屉，基于 UIArc Pro Drawer / AgentStatus / ReasoningBlock / ToolCall / Button / Badge
// v3.3 补齐：三态在场胶囊（Active/Present/Away）、holdingUpdates 柔和暂存条 + 立即查看、用户触发静默分割行、结构化 post_message 分类与交付芯片
import type {
  ConciergeNextWakeHint,
  ConciergeStatus,
  FocusStreamChunk,
  PresenceState,
  Project,
  SilentReason,
} from "@pipa/protocol";
import {
  BellOff,
  Bot,
  Compass,
  FileText,
  RefreshCw,
  Send,
  Sparkles,
  VolumeX,
  Wrench,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CONCIERGE_CATEGORY_META,
  extractBbUris,
  formatDateTime,
  PRESENCE_STATE_META,
  SILENT_REASON_TEXT,
  WAKE_KIND_LABEL,
} from "../lib/format.ts";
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

export interface ConciergeRuntimeMeta {
  presenceState: PresenceState;
  holdingUpdatesCount: number;
  nextWakeHint?: ConciergeNextWakeHint | null;
  lastSilentReason?: SilentReason | null;
  lastSilentAt?: number | null;
  lastSilentUserInitiated?: boolean;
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
  meta: ConciergeRuntimeMeta | null;
  onMetaSync?: (next: ConciergeRuntimeMeta) => void;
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
  meta,
  onMetaSync,
  onResetLive,
  onOpenDoc,
  onOpenTasks,
  onDataChanged,
}: ConciergeDrawerProps) {
  const [status, setStatus] = useState<ConciergeStatus | null>(null);
  const [messages, setMessages] = useState<ConciergeMessageItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [projectId, setProjectId] = useState(initialProjectId);
  const [input, setInput] = useState(initialDraft);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const metaRef = useRef(meta);
  metaRef.current = meta;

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
      if (st.presenceState && onMetaSync) {
        const cur = metaRef.current;
        onMetaSync({
          presenceState: st.presenceState,
          holdingUpdatesCount: st.holdingUpdatesCount ?? 0,
          nextWakeHint: st.nextWakeHint ?? null,
          lastSilentReason: cur?.lastSilentReason ?? null,
          lastSilentAt: cur?.lastSilentAt ?? null,
          lastSilentUserInitiated: cur?.lastSilentUserInitiated,
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [onMetaSync]);

  useEffect(() => {
    if (open) {
      void loadConcierge();
    }
  }, [open, loadConcierge]);

  // 收到新的静默收口回执时（例如用户发话后总管家选择 no_reply_needed），刷新对话流
  const lastSilentAtRef = useRef(meta?.lastSilentAt ?? null);
  useEffect(() => {
    const nextAt = meta?.lastSilentAt ?? null;
    if (open && nextAt && nextAt !== lastSilentAtRef.current) {
      lastSilentAtRef.current = nextAt;
      void loadConcierge();
    }
  }, [open, meta?.lastSilentAt, loadConcierge]);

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

  // 过滤后端传来的纯后台静默事件：仅用户触发（isUserInitiated === true）的 silent_ack 才展示 1 行极细静音提示
  const visibleMessages = useMemo(
    () =>
      messages.filter((m) => {
        if (m.kind === "silent_ack") {
          return m.isUserInitiated === true;
        }
        return true;
      }),
    [messages],
  );

  useEffect(() => {
    if (open) {
      bottomRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [open, visibleMessages.length, live.streamingText, live.tools.length]);

  const isRunning = live.streamState === "running" || sending;
  const presenceState: PresenceState | undefined = meta?.presenceState ?? status?.presenceState;
  const holdingUpdatesCount = meta?.holdingUpdatesCount ?? status?.holdingUpdatesCount ?? 0;
  const nextWakeHint = meta?.nextWakeHint ?? status?.nextWakeHint ?? null;
  const presenceMeta = presenceState ? PRESENCE_STATE_META[presenceState] : null;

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
        kind: "message",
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

  const handleFlushHolding = async () => {
    setFlushing(true);
    setError(null);
    try {
      await rpcCall("concierge.flushHolding", {}, { mutate: true });
      await loadConcierge();
      onDataChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setFlushing(false);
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

  const idleLabel = holdingUpdatesCount > 0 ? "节制静默中" : "常驻待命";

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
          {/* 状态条 + 三态在场感知胶囊 + 刷新 */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
            <AgentStatus
              status={agentRunStatus}
              idleLabel={idleLabel}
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
            <div className="flex items-center gap-1.5">
              {presenceMeta && (
                <Badge
                  size="sm"
                  tone={presenceMeta.tone}
                  outline
                  dot
                  title={presenceMeta.tooltip}
                >
                  <span>{presenceMeta.label}</span>
                  <span className="text-[var(--text-muted)]">· {presenceMeta.shortHint}</span>
                </Badge>
              )}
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
          </div>

          {/* 节制暂存提示条（holdingUpdatesCount > 0）：柔和中性，不弹红点，允许人工主动拉取 */}
          {holdingUpdatesCount > 0 && (
            <div className="pipa-surface-muted flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[12px]">
              <div className="flex min-w-0 items-center gap-2 text-[var(--text-secondary)]">
                <BellOff
                  className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <span className="truncate">
                  已暂存 <strong className="pipa-num font-medium text-[var(--foreground)]">{holdingUpdatesCount}</strong> 条后台进展
                  {nextWakeHint ? ` · ${WAKE_KIND_LABEL[nextWakeHint.kind]}` : " · 稍后合并汇报"}
                </span>
              </div>
              <Button
                variant="secondary"
                size="sm"
                loading={flushing}
                onClick={() => void handleFlushHolding()}
              >
                立即查看
              </Button>
            </div>
          )}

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
            {visibleMessages.length === 0 && !hasLiveContent && !loading && (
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

            {visibleMessages.map((m, idx) => {
              // 显式静默收口（仅限用户发起轮次）：1 行极细静音系统提示，绝不渲染聊天大气泡
              if (m.kind === "silent_ack") {
                const reasonText = m.silentReason
                  ? SILENT_REASON_TEXT[m.silentReason]
                  : m.text || "总管家已阅，保持静默";
                return (
                  <div
                    key={`${m.id}-${idx}`}
                    className="flex items-center justify-center gap-2 py-1 text-[11px] text-[var(--text-muted)]"
                  >
                    <span className="h-px flex-1 bg-[var(--border-subtle)]" aria-hidden="true" />
                    <span className="inline-flex items-center gap-1">
                      <VolumeX className="h-3 w-3 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                      <span>{reasonText}</span>
                      {m.createdAt ? (
                        <span className="pipa-num opacity-75">· {formatDateTime(m.createdAt)}</span>
                      ) : null}
                    </span>
                    <span className="h-px flex-1 bg-[var(--border-subtle)]" aria-hidden="true" />
                  </div>
                );
              }

              const isUser = m.role === "user";
              const categoryMeta =
                !isUser && m.kind === "catch_up_digest"
                  ? { label: "离线期间汇总", tone: "info" as const }
                  : !isUser && m.category
                    ? CONCIERGE_CATEGORY_META[m.category]
                    : null;

              // 优先使用结构化 attachedOutputs，历史纯文本消息退回正则提取
              const docUris = !isUser
                ? m.attachedOutputs && m.attachedOutputs.length > 0
                  ? [...new Set(m.attachedOutputs)]
                  : extractBbUris(m.text)
                : [];

              return (
                <div
                  key={`${m.id}-${idx}`}
                  className={`flex flex-col ${isUser ? "items-end" : "items-start"}`}
                >
                  <div
                    className={`max-w-[90%] rounded-[var(--radius-panel)] px-3.5 py-2.5 text-[13px] leading-relaxed whitespace-pre-wrap ${
                      isUser
                        ? "bg-[var(--accent)] text-[var(--accent-foreground)]"
                        : "border border-[var(--border)] bg-[var(--surface-muted)] text-[var(--foreground)]"
                    }`}
                  >
                    {categoryMeta && (
                      <div className="mb-1.5 flex items-center gap-1.5">
                        <Badge size="sm" tone={categoryMeta.tone} dot>
                          {categoryMeta.label}
                        </Badge>
                      </div>
                    )}
                    <div>{m.text}</div>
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
