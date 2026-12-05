import {
  cleanup,
  computed,
  createAnimatedValue,
  effect,
  type InputRef,
  keymap,
  List,
  type ListRef,
  reduceMotion,
  Overlay,
  Scroll,
  signal,
  Text,
  View,
  type ViewStyle,
} from "nsh";
import {
  abortRouter,
  chatDraft,
  clearRouterError,
  connError,
  connStatus,
  initializeApp,
  modelsInfo,
  offlineQueue,
  openDecisionById,
  optimisticUserMessage,
  pendingCount,
  pendingDecisions,
  routerBusy,
  routerDisplayName,
  routerError,
  routerInfo,
  routerLive,
  sendRouterMessage,
  setChatDraft,
  snapshot,
  switchRouterModel,
} from "../client/store";
import { WriteOutcomeUnknown } from "../client/transport";
import type { ConnStatus } from "../client/transport";
import type { TranscriptItem } from "../client/types";
import {
  alpha,
  Appear,
  Badge,
  Button,
  colors,
  ComposerInput,
  finish,
  Icon,
  type IconName,
  Markdown,
  motion,
  Press,
  radius,
  RoundButton,
  scrollbarTheme,
  Select,
  type SelectOption,
  Spinner,
  tints,
  toast,
  toneTint,
} from "../ui";
import {
  AssistantAvatar,
  type AssistantStepView,
  Caret,
  type ChatToolView,
  copyMessageText,
  DateSeparator,
  ErrorBannerRow,
  formatShortTime,
  formatTurnSummary,
  hasWorkProcess,
  ReplyActionButton,
  triggerExpandLayoutAnimation,
  WakeMessageRow,
  WorkProcess,
} from "./chat/parts";

interface ChatRowItem {
  key: string;
  kind: "date" | "user" | "wake" | "assistant" | "live" | "error";
  text?: string;
  at?: string;
  waiting?: boolean;
  steps?: AssistantStepView[];
  durationMs?: number;
  totalTokens?: number;
  outcome?: "stop" | "error" | "aborted";
  error?: string;
}

const COLUMN_STYLE: ViewStyle = {
  width: "100%",
  maxWidth: 820,
  alignSelf: "center",
};

const WAKE_RE =
  /^(?:\[\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\]|\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?（周[一二三四五六日]）)/;

const STARTER_CARDS: readonly {
  id: string;
  icon: IconName;
  title: string;
  note: string;
  prompt: string;
}[] = [
  {
    id: "workspace",
    icon: "tasks",
    title: "梳理今日工作台",
    note: "汇总进行中、待做与阻塞任务",
    prompt: "帮我梳理今天的工作台状态、重点任务和下一步建议。",
  },
  {
    id: "review",
    icon: "circle-check",
    title: "检查待验收事项",
    note: "查看 Worker 已完成等待确认的交付",
    prompt: "列出所有待验收（review）的任务，并概括各自的完成情况。",
  },
  {
    id: "decisions",
    icon: "inbox",
    title: "核对当前待决",
    note: "梳理阻塞任务等待回复的问题",
    prompt: "现在有哪些待决问题需要我确认？请按优先级简明说明。",
  },
  {
    id: "schedules",
    icon: "clock",
    title: "回顾定时日程",
    note: "查看接下来的自动巡检与提醒安排",
    prompt: "帮我检查近期激活的定时日程与上次执行情况。",
  },
];

function formatDateLabel(dateStr: string, today?: string): string {
  if (today && dateStr === today) return "今天";
  if (today) {
    const base = new Date(`${today}T00:00:00`);
    if (!Number.isNaN(base.getTime())) {
      base.setDate(base.getDate() - 1);
      const pad = (n: number) => String(n).padStart(2, "0");
      const yesterday = `${base.getFullYear()}-${pad(base.getMonth() + 1)}-${pad(base.getDate())}`;
      if (dateStr === yesterday) return "昨天";
    }
  }
  const parts = dateStr.split("-");
  if (parts.length === 3) {
    return `${Number(parts[1])}月${Number(parts[2])}日`;
  }
  return dateStr;
}

function collectAssistantCopyText(steps?: AssistantStepView[]): string {
  return (steps ?? [])
    .map((s) => s.text.trim())
    .filter(Boolean)
    .join("\n\n");
}

export function ChatScreen() {
  const composing = signal(false);
  const slashOpen = signal(false);
  const slashIndex = signal(0);
  const inputRef = signal<InputRef | null>(null);
  const inputFocused = signal(false);
  const sending = signal(false);
  const inputHeight = signal(22);
  const expanded = signal<Record<string, boolean>>({});
  const copiedKey = signal<string | null>(null);
  const following = signal(true);
  const nowTick = signal(Date.now());
  const liveEpoch = signal(0);
  const banner = signal<"offline" | "error" | "online" | null>(null);

  let listRef: ListRef | undefined;
  let dragging = false;
  let lastOffsetY = 0;
  let thinkingTicker: ReturnType<typeof setInterval> | undefined;
  let bannerTimer: ReturnType<typeof setTimeout> | undefined;
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  let prevConn: ConnStatus | null = null;
  let prevLiveActive = false;
  let lastReplyBeforeLive: string | undefined;

  const slashCommands = () => {
    const query = chatDraft().slice(1).toLowerCase();
    return (routerInfo()?.commands ?? []).filter((cmd) =>
      `${cmd.name} ${cmd.description ?? ""}`.toLowerCase().includes(query),
    );
  };

  const updateDraft = (value: string) => {
    setChatDraft(value);
    slashIndex.set(0);
    slashOpen.set(!composing() && /^\/[^\s]*$/.test(value));
  };

  const selectCommand = (name: string) => {
    const value = `/${name} `;
    setChatDraft(value);
    slashOpen.set(false);
    inputRef()?.focus();
    inputRef()?.setSelection(value.length);
  };

  // 原生输入框保留自己的键，补全打开且持有焦点时才注册优先快捷键。
  effect(() => {
    if (!inputFocused() || composing() || !slashOpen()) return;
    const commands = slashCommands();
    const bindings: Record<string, () => void> = {
      escape: () => slashOpen.set(false),
    };
    if (commands.length > 0) {
      const complete = () => selectCommand((commands[slashIndex()] ?? commands[0]).name);
      bindings.down = () => slashIndex.set((slashIndex() + 1) % commands.length);
      bindings.up = () => slashIndex.set((slashIndex() + commands.length - 1) % commands.length);
      bindings.enter = complete;
      bindings.tab = complete;
    }
    return keymap.bind(bindings, { when: "always", repeat: true });
  });

  const stopThinkingTicker = () => {
    if (thinkingTicker !== undefined) {
      clearInterval(thinkingTicker);
      thinkingTicker = undefined;
    }
  };

  const clearBannerTimer = () => {
    if (bannerTimer !== undefined) {
      clearTimeout(bannerTimer);
      bannerTimer = undefined;
    }
  };

  effect(() => {
    const status = connStatus();
    if (status === "reconnecting" || status === "error" || (status === "disconnected" && prevConn === "connected")) {
      clearBannerTimer();
      banner.set(status === "error" ? "error" : "offline");
    } else if (status === "connected") {
      if (prevConn === "reconnecting" || prevConn === "error" || (prevConn === "disconnected" && banner() === "offline")) {
        clearBannerTimer();
        banner.set("online");
        bannerTimer = setTimeout(() => {
          bannerTimer = undefined;
          if (connStatus() === "connected") banner.set(null);
        }, 1400);
      } else if (banner() !== "online") {
        banner.set(null);
      }
    }
    prevConn = status;
  });

  const jumpAnim = createAnimatedValue(following() ? 0 : 1);
  effect(() => {
    const target = following() ? 0 : 1;
    if (reduceMotion()) jumpAnim.set(target);
    else void jumpAnim.spring(target, motion.settle);
  });

  cleanup(() => {
    stopThinkingTicker();
    clearBannerTimer();
    if (copiedTimer !== undefined) clearTimeout(copiedTimer);
  });

  const toggleExpand = (key: string, currentOpen: boolean) => {
    triggerExpandLayoutAnimation();
    expanded.set({ ...expanded(), [key]: !currentOpen });
  };

  const isOpen = (key: string) => !!expanded()[key];
  const toggle = (key: string) => toggleExpand(key, isOpen(key));
  const liveWorkKey = () => `work:live:${liveEpoch()}`;
  const liveSteps = computed((): AssistantStepView[] => routerLive().steps.map((step) => ({
    ...step,
    key: `${liveWorkKey()}:${step.id}`,
  })));

  const handleCopy = (key: string, text: string) => {
    copyMessageText(text);
    copiedKey.set(key);
    if (copiedTimer !== undefined) clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => {
      if (copiedKey() === key) copiedKey.set(null);
    }, 1600);
  };

  const jumpToLatest = () => {
    following.set(true);
    listRef?.scrollToEnd({ animated: !reduceMotion() });
  };

  const rows = computed((): ChatRowItem[] => {
    const list: ChatRowItem[] = [];
    const transcript = routerInfo()?.transcript ?? [];
    const today = snapshot()?.today;
    const toolResults = new Map<string, TranscriptItem>();

    for (const item of transcript) {
      if (item.role === "toolResult" && item.toolCallId) {
        toolResults.set(item.toolCallId, item);
      }
    }

    let lastDate: string | null = null;
    const pushDateIfNeeded = (at?: string) => {
      const dateStr = at?.slice(0, 10);
      if (dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr) && dateStr !== lastDate) {
        lastDate = dateStr;
        list.push({
          key: `date-${dateStr}`,
          kind: "date",
          text: formatDateLabel(dateStr, today),
        });
      }
    };

    for (let i = 0; i < transcript.length; i += 1) {
      const item = transcript[i];
      if (item.role === "toolResult") continue;
      if (item.role === "user") {
        pushDateIfNeeded(item.at);
        const trimmed = item.text.trimStart();
        if (WAKE_RE.test(trimmed)) {
          list.push({
            key: `tr-${i}-wake-${item.at ?? ""}`,
            kind: "wake",
            text: item.text,
            at: item.at,
          });
        } else {
          list.push({
            key: `tr-${i}-user-${item.at ?? ""}`,
            kind: "user",
            text: item.text,
            at: item.at,
          });
        }
      } else {
        const tools: ChatToolView[] = (item.calls ?? []).map((c) => {
          const res = toolResults.get(c.id);
          return {
            id: c.id,
            name: c.name,
            args: c.args,
            state: !res ? "unknown" : res.isError ? "error" : "done",
            durationMs: res?.durationMs,
            output: res?.text,
          };
        });
        const step: AssistantStepView = {
          key: `step-${i}`,
          thinking: item.thinking || undefined,
          tools,
          text: item.text ?? "",
        };
        const modelDuration = typeof item.durationMs === "number" && Number.isFinite(item.durationMs) ? item.durationMs : 0;
        // 同一步的工具结果从同一模型结束时间计时，取最晚完成者，避免重复计算并行调用。
        const toolDuration = tools.reduce((max, tool) => Math.max(max, tool.durationMs ?? 0), 0);
        const stepDuration = modelDuration + toolDuration;
        const stepTokens = item.usage ? item.usage.input + item.usage.output : 0;
        const prev = list[list.length - 1];
        // 同一轮对话中的连续 assistant 步骤（调工具前与调工具后）合并为一个回复气泡头与合计页脚。
        if (prev && prev.kind === "assistant") {
          prev.steps?.push(step);
          prev.durationMs = (prev.durationMs ?? 0) + stepDuration;
          prev.totalTokens = (prev.totalTokens ?? 0) + stepTokens;
          if (item.at) prev.at = item.at;
          if (item.outcome) prev.outcome = item.outcome;
        } else {
          pushDateIfNeeded(item.at);
          list.push({
            key: `tr-${i}-assistant-${item.at ?? ""}`,
            kind: "assistant",
            steps: [step],
            durationMs: stepDuration,
            totalTokens: stepTokens,
            at: item.at,
            outcome: item.outcome,
          });
        }
      }
    }

    const opt = optimisticUserMessage();
    if (opt) {
      const tailMatched = transcript
        .slice(-6)
        .some((item) => item.role === "user" && item.text.trim() === opt.text.trim());
      if (!tailMatched) {
        pushDateIfNeeded(opt.at);
        list.push({
          key: `opt-${opt.id}`,
          kind: "user",
          text: opt.text,
          at: opt.at,
        });
      }
    }

    for (const q of offlineQueue()) {
      pushDateIfNeeded(q.at);
      list.push({
        key: `queue-${q.id}`,
        kind: "user",
        text: q.text,
        at: q.at,
        waiting: true,
      });
    }

    const live = routerLive();
    if (routerBusy() || live.active) {
      list.push({ key: "live-turn", kind: "live" });
    }

    const err = routerError();
    if (err) {
      list.push({ key: "router-error", kind: "error", error: err });
    }

    return list;
  });

  effect(() => {
    const { active, steps } = routerLive();
    const wasActive = prevLiveActive;
    prevLiveActive = active;
    if (active !== wasActive) {
      const reply = rows().findLast((row) => row.kind === "assistant");
      if (active) {
        lastReplyBeforeLive = reply?.key;
        liveEpoch.set(liveEpoch() + 1);
      } else if (reply && reply.key !== lastReplyBeforeLive && isOpen(liveWorkKey())) {
        // 正式转录接手后保留工作过程的展开状态。工具详情直接沿用调用 ID。
        expanded.set({ ...expanded(), [`work:${reply.key}`]: true });
      }
    }
    const isThinking = active && isOpen(liveWorkKey()) &&
      steps.some((step) => step.thinkingStartedAt !== null && step.thinkingSeconds === null);
    if (isThinking && thinkingTicker === undefined) {
      nowTick.set(Date.now());
      thinkingTicker = setInterval(() => nowTick.set(Date.now()), 1000);
    } else if (!isThinking) {
      stopThinkingTicker();
    }
  });

  const modelOptions = (): SelectOption[] =>
    (modelsInfo()?.models ?? []).map((m) => ({
      value: m.ref,
      label: m.label,
      detail: m.provider,
      note: m.reasoning ? "推理" : undefined,
    }));

  const submitText = async (raw: string) => {
    const text = raw.trim();
    if (!text || sending()) return;
    slashOpen.set(false);
    following.set(true);
    sending.set(true);
    try {
      await sendRouterMessage(text);
      setTimeout(() => following() && listRef?.scrollToEnd({ animated: !reduceMotion() }), 30);
    } catch (err) {
      void toast({
        kind: err instanceof WriteOutcomeUnknown ? "warning" : "error",
        title: err instanceof WriteOutcomeUnknown ? "发送结果待确认" : "发送消息失败",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      sending.set(false);
    }
  };

  const submit = async () => {
    if (composing()) return;
    await submitText(chatDraft());
  };

  const firstPending = () => pendingDecisions()[0];
  const isOffline = () => connStatus() !== "connected";
  const bannerKind = () => banner() ?? "offline";

  const empty = (
    <View style={{ ...COLUMN_STYLE, flex: 1, justifyContent: "center", paddingHorizontal: 20, paddingVertical: 24, gap: 24 }}>
      <Appear>
        <View style={{ alignItems: "center", gap: 12 }}>
          <View
            style={{
              width: 52,
              height: 52,
              borderRadius: 14,
              borderCurve: "continuous",
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: colors.surface,
              ...finish.card,
              borderWidth: 1,
              borderColor: colors.border,
            }}
          >
            <Icon name="spark" size={24} tint={colors.accent} />
          </View>
          <Text style={{ fontSize: 21, fontWeight: "600", color: colors.text }}>有什么可以帮你？</Text>
          <Text style={{ fontSize: 14, lineHeight: 20, color: colors.muted, textAlign: "center", maxWidth: 440 }}>
            与 {routerDisplayName()} 对话，随时汇报进展、创建或派工任务、检查定时日程与待决事项。输入 / 可快速插入命令。
          </Text>
        </View>
      </Appear>

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
        <Each of={STARTER_CARDS}>
          {(card, idx) => (
            <View style={{ width: "47%", flexGrow: 1 }}>
              <Appear index={idx() + 1}>
                <Press onPress={() => void submitText(card().prompt)} accessibilityLabel={card().title}>
                  <View
                    style={{
                      minHeight: 96,
                      padding: 14,
                      gap: 7,
                      borderRadius: radius.inset,
                      borderCurve: "continuous",
                      backgroundColor: colors.surface,
                      ...finish.card,
                      borderWidth: 1,
                      borderColor: colors.border,
                    }}
                  >
                    <Icon name={card().icon} size={18} tint={colors.accent} />
                    <Text style={{ fontSize: 14, fontWeight: "600", color: colors.text }}>{card().title}</Text>
                    <Text style={{ fontSize: 12.5, lineHeight: 17, color: colors.muted }}>{card().note}</Text>
                  </View>
                </Press>
              </Appear>
            </View>
          )}
        </Each>
      </View>
    </View>
  );

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <If when={pendingCount() > 0 && firstPending()}>
        <View style={{ paddingHorizontal: 18, paddingTop: 12 }}>
          <View style={COLUMN_STYLE}>
            <Press
              testID="chat-pending-banner"
              onPress={() => void openDecisionById(firstPending()!.id)}
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                paddingHorizontal: 14,
                paddingVertical: 10,
                borderRadius: radius.inset,
                borderCurve: "continuous",
                borderWidth: 1,
                borderColor: alpha(colors.warn, 0.45),
                backgroundColor: tints.warn,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flex: 1, minWidth: 0 }}>
                <Icon name="inbox" size={16} tint={colors.warn} />
                <Text style={{ flex: 1, fontSize: 13, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>
                  有 {pendingCount()} 项待决等待确认：{firstPending()!.question}
                </Text>
              </View>
              <Badge label="立即处理" tone="warn" />
            </Press>
          </View>
        </View>
      </If>

      <View style={{ flex: 1 }}>
        <If when={rows().length > 0} else={empty}>
          <View selectable style={{ flex: 1 }}>
            <List
              ref={(r) => {
                listRef = r;
              }}
              testID="chat-message-list"
              each={rows()}
              keyExtractor={(row) => row.key}
              estimatedItemSize={140}
              alignment="bottom"
              initialScrollAtEnd
              maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 40 }}
              scrollEventThrottle={100}
              scrollbar={scrollbarTheme}
              keyboardDismissMode="interactive"
              style={{ flex: 1 }}
              contentStyle={{ paddingHorizontal: 18, paddingTop: 14, paddingBottom: 20, gap: 12 }}
              onScrollDragStart={() => {
                dragging = true;
              }}
              onScroll={(e) => {
                const atBottom = e.offset.y + e.size.height >= e.contentSize.height - 44;
                if (dragging || e.offset.y < lastOffsetY - 2) {
                  following.set(atBottom);
                } else if (atBottom && !following()) {
                  following.set(true);
                }
                lastOffsetY = e.offset.y;
              }}
              onMomentumEnd={() => {
                dragging = false;
              }}
              onScrollEnd={() => {
                dragging = false;
              }}
            >
              {(row) => (
                <View style={COLUMN_STYLE}>
                  <If when={row().kind === "date"}>
                    <DateSeparator label={row().text ?? ""} />
                  </If>

                  <If when={row().kind === "wake"}>
                    <WakeMessageRow
                      text={row().text ?? ""}
                      at={row().at}
                      open={!!expanded()[row().key]}
                      onToggle={() => toggleExpand(row().key, !!expanded()[row().key])}
                    />
                  </If>

                  <If when={row().kind === "user"}>
                    <View style={{ alignItems: "flex-end", paddingLeft: 64, paddingVertical: 4, gap: 6 }}>
                      <View
                        style={{
                          maxWidth: "82%",
                          paddingHorizontal: 14,
                          paddingVertical: 10,
                          borderRadius: 20,
                          borderBottomRightRadius: 6,
                          borderCurve: "continuous",
                          backgroundColor: colors.raised,
                          borderWidth: 1,
                          borderColor: colors.border,
                        }}
                      >
                        <Text style={{ userSelect: "text", fontSize: 15, lineHeight: 21, color: colors.text }}>
                          {row().text ?? ""}
                        </Text>
                      </View>
                      <If when={!!row().waiting}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <Spinner size={12} tint={colors.warn} />
                          <Text style={{ fontSize: 12, color: colors.muted }}>等待恢复连接后发送</Text>
                        </View>
                      </If>
                      <If when={!row().waiting && !!row().at}>
                        <Text style={{ fontSize: 11, color: colors.faint, fontVariant: ["tabular-nums"] }}>
                          {formatShortTime(row().at)}
                        </Text>
                      </If>
                    </View>
                  </If>

                  <If when={row().kind === "assistant"}>
                    <View style={{ paddingTop: 6, paddingBottom: 4, gap: 10 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, height: 26 }}>
                        <AssistantAvatar />
                        <Text style={{ fontSize: 13, fontWeight: "600", color: colors.muted }}>
                          {routerDisplayName()}
                        </Text>
                        <If when={!!row().at}>
                          <Text style={{ fontSize: 11.5, color: colors.faint, fontVariant: ["tabular-nums"] }}>
                            {formatShortTime(row().at)}
                          </Text>
                        </If>
                        <If when={row().outcome === "aborted"}>
                          <Badge label="已中止" tone="warn" />
                        </If>
                        <If when={row().outcome === "error"}>
                          <Badge label="异常结束" tone="danger" />
                        </If>
                      </View>

                      <WorkProcess
                        steps={row().steps ?? []}
                        elapsedMs={row().durationMs}
                        open={isOpen(`work:${row().key}`)}
                        onToggle={() => toggle(`work:${row().key}`)}
                        isOpen={(kind, id) => isOpen(kind === "tool" ? `tool:${id}` : `think:${row().key}:${id}`)}
                        toggle={(kind, id) => toggle(kind === "tool" ? `tool:${id}` : `think:${row().key}:${id}`)}
                      />

                      <Each of={row().steps ?? []} key={(step) => step.key}>
                        {(step) => <If when={!!step().text}><Markdown md={step().text} /></If>}
                      </Each>

                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginLeft: -6, marginTop: -2 }}>
                        <If when={!!collectAssistantCopyText(row().steps)}>
                          <ReplyActionButton
                            icon={copiedKey() === row().key ? "check" : "copy"}
                            label="复制回复"
                            active={copiedKey() === row().key}
                            tone="up"
                            onPress={() => handleCopy(row().key, collectAssistantCopyText(row().steps))}
                          />
                        </If>
                        <If when={!!formatTurnSummary(hasWorkProcess(row().steps) ? 0 : row().durationMs ?? 0, row().totalTokens ?? 0)}>
                          <Text style={{ fontSize: 11.5, color: colors.faint, fontVariant: ["tabular-nums"] }}>
                            {formatTurnSummary(hasWorkProcess(row().steps) ? 0 : row().durationMs ?? 0, row().totalTokens ?? 0)}
                          </Text>
                        </If>
                      </View>
                    </View>
                  </If>

                  <If when={row().kind === "live"}>
                    <View style={{ paddingTop: 6, paddingBottom: 6, gap: 10 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, height: 26 }}>
                        <AssistantAvatar />
                        <Text style={{ flex: 1, fontSize: 13, fontWeight: "600", color: colors.muted }}>
                          {routerDisplayName()}
                        </Text>
                        <Spinner size={12} tint={colors.accent} />
                      </View>

                      <If
                        when={routerLive().steps.some((s) => !!s.thinking || s.tools.length > 0 || !!s.text)}
                        else={
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, height: 24 }}>
                            <Caret />
                            <Text style={{ fontSize: 13, color: colors.muted }}>正在等待模型响应…</Text>
                          </View>
                        }
                      >
                        <View style={{ gap: 10 }}>
                          <WorkProcess
                            steps={liveSteps()}
                            busy={routerBusy()}
                            now={nowTick}
                            testID="chat-work-process-live"
                            open={isOpen(liveWorkKey())}
                            onToggle={() => toggle(liveWorkKey())}
                            isOpen={(kind, id) => isOpen(`${kind}:${id}`)}
                            toggle={(kind, id) => toggle(`${kind}:${id}`)}
                          />
                          <Each of={liveSteps()} key={(step) => step.key}>
                            {(step, idx) => {
                              const streaming = () => routerBusy() && idx() === liveSteps().length - 1;
                              return (
                                <If when={!!step().text}>
                                  <Markdown md={step().text} streaming={streaming()} caret={streaming() ? <Caret /> : undefined} />
                                </If>
                              );
                            }}
                          </Each>
                        </View>
                      </If>
                    </View>
                  </If>

                  <If when={row().kind === "error" && !!row().error}>
                    <ErrorBannerRow message={row().error!} onDismiss={clearRouterError} />
                  </If>
                </View>
              )}
            </List>
          </View>
        </If>

        {/* 浮动的“回到底部”圆按钮（参考 NSH Gallery Chat）。 */}
        <View
          style={{
            pointerEvents: following() ? "none" : "auto",
            position: "absolute",
            right: 22,
            bottom: 12,
            opacity: jumpAnim,
            transform: [{ scale: jumpAnim.interpolate({ inputRange: [0, 1], outputRange: [0.75, 1] }) }],
          }}
        >
          <View>
            <RoundButton
              testID="chat-jump-latest-btn"
              icon="arrow-down"
              label="回到底部"
              variant="secondary"
              size={36}
              onPress={jumpToLatest}
            />
            <If when={routerBusy() || routerLive().active}>
              <View
                style={{
                  position: "absolute",
                  top: 0,
                  right: 0,
                  width: 9,
                  height: 9,
                  borderRadius: 4.5,
                  backgroundColor: colors.accent,
                  borderWidth: 2,
                  borderColor: colors.background,
                }}
              />
            </If>
          </View>
        </View>

        {/* Go offline：离线 / 重连 / 恢复连接浮动提示条。 */}
        <If when={banner() !== null}>
          <View
            style={{
              position: "absolute",
              top: 10,
              left: 18,
              right: 18,
            }}
          >
            <Appear>
              <View style={COLUMN_STYLE}>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 12,
                    minHeight: 46,
                    paddingHorizontal: 14,
                    paddingVertical: 8,
                    borderRadius: radius.inset,
                    borderCurve: "continuous",
                    ...finish.menu,
                    borderWidth: 1,
                    borderColor: alpha(
                      bannerKind() === "online" ? colors.up : bannerKind() === "error" ? colors.danger : colors.warn,
                      0.38,
                    ),
                  }}
                >
                  <View
                    style={{
                      width: 28,
                      height: 28,
                      borderRadius: 14,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: toneTint(
                        bannerKind() === "online" ? "up" : bannerKind() === "error" ? "danger" : "warn",
                      ),
                    }}
                  >
                    <Icon
                      name={bannerKind() === "online" ? "check" : bannerKind() === "error" ? "alert" : "wifi-off"}
                      size={14}
                      tint={bannerKind() === "online" ? colors.up : bannerKind() === "error" ? colors.danger : colors.warn}
                    />
                  </View>
                  <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                    <Text style={{ fontSize: 13.5, fontWeight: "600", color: colors.text }}>
                      {bannerKind() === "online"
                        ? "已恢复连接"
                        : bannerKind() === "error"
                          ? "后台连接异常"
                          : "当前处于离线状态"}
                    </Text>
                    <Text style={{ fontSize: 12.5, color: colors.muted, numberOfLines: 1 }}>
                      {bannerKind() === "online"
                        ? "正在同步最新状态并发送本地排队消息。"
                        : connError() || "发送的消息会先保存在本地队列，恢复连接后自动发送。"}
                    </Text>
                  </View>
                  <If when={bannerKind() === "error" || (bannerKind() === "offline" && connStatus() === "disconnected")}>
                    <Button
                      testID="chat-banner-reconnect-btn"
                      label="重新连接"
                      icon="refresh"
                      variant="secondary"
                      size="small"
                      onPress={() => void initializeApp({ autoLaunchDaemon: true })}
                    />
                  </If>
                </View>
              </View>
            </Appear>
          </View>
        </If>
      </View>

      {/* 圆角浮起输入底座（参考 NSH Gallery Chat Composer）。 */}
      <View style={{ paddingHorizontal: 18, paddingTop: 6, paddingBottom: 14 }}>
        <View style={COLUMN_STYLE}>
          <View
            style={{
              borderRadius: 22,
              borderCurve: "continuous",
              ...finish.menu,
              backdropFilter: undefined,
              borderWidth: 1,
              borderColor: isOffline() ? alpha(colors.warn, 0.35) : colors.border,
              padding: 8,
              gap: 6,
            }}
          >
            <ComposerInput
              testID="chat-composer-input"
              ref={(ref) => inputRef.set(ref)}
              value={chatDraft()}
              submitBehavior="submit"
              height={inputHeight() + 20}
              placeholder={
                isOffline()
                  ? "当前离线 · 可继续输入，发送后将暂存并在恢复连接后自动发出…"
                  : `给 ${routerDisplayName()} 发消息（Enter 发送，Shift+Enter 换行，/ 查看命令）…`
              }
              accessibilityLabel="Router 对话输入框"
              onChange={updateDraft}
              onFocus={() => {
                inputFocused.set(true);
                slashOpen.set(/^\/[^\s]*$/.test(chatDraft()));
              }}
              onBlur={() => inputFocused.set(false)}
              onCompositionChange={(isComp) => composing.set(isComp)}
              onContentSizeChange={(size) => inputHeight.set(Math.min(110, Math.max(22, size.height)))}
              onSubmit={() => {
                if (!composing()) void submit();
              }}
            />

            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <If when={slashOpen() && !composing()}>
                  <Overlay
                    testID="chat-slash-suggestions"
                    anchor={inputRef()}
                    placement="top"
                    align="start"
                    offset={8}
                    margin={8}
                    onPressOutside={() => slashOpen.set(false)}
                    onCancel={() => slashOpen.set(false)}
                    style={{ width: 320, padding: 8, borderRadius: radius.inset, ...finish.menu }}
                  >
                    <View style={{ gap: 4 }}>
                      <Text style={{ fontSize: 11, fontWeight: "600", color: colors.faint, paddingHorizontal: 6, paddingVertical: 2 }}>
                        可用命令
                      </Text>
                      <If
                        when={slashCommands().length > 0}
                        else={
                          <Text style={{ fontSize: 12, color: colors.muted, padding: 6 }}>
                            {(routerInfo()?.commands?.length ?? 0) > 0
                              ? "没有匹配的命令"
                              : "暂无注册命令（可在 Vault 的 90-Meta/prompts/ 或 skills/ 中添加）"}
                          </Text>
                        }
                      >
                        <Scroll style={{ maxHeight: 260 }} scrollbar={scrollbarTheme}>
                          <View style={{ gap: 2 }}>
                            <Each of={slashCommands()}>
                              {(cmd) => (
                                <Press
                                  testID={`chat-slash-${cmd().name}`}
                                  onPress={() => selectCommand(cmd().name)}
                                  hoverStyle={{ backgroundColor: tints.accent }}
                                  style={{
                                    paddingHorizontal: 8,
                                    paddingVertical: 6,
                                    borderRadius: radius.control,
                                    gap: 2,
                                    backgroundColor: slashCommands()[slashIndex()]?.name === cmd().name ? tints.accent : undefined,
                                  }}
                                >
                                  <Text style={{ fontSize: 13, fontWeight: "600", color: colors.text }}>/{cmd().name}</Text>
                                  <If when={!!cmd().description}>
                                    <Text style={{ fontSize: 11.5, color: colors.muted }}>{cmd().description}</Text>
                                  </If>
                                </Press>
                              )}
                            </Each>
                          </View>
                        </Scroll>
                      </If>
                    </View>
                  </Overlay>
                </If>

                <Select
                  testID="chat-model-select"
                  options={modelOptions()}
                  value={modelsInfo()?.current ?? routerInfo()?.model ?? null}
                  placeholder="选择模型"
                  icon="spark"
                  style={{ width: 200 }}
                  onChange={(ref) => void switchRouterModel(ref)}
                />
              </View>

              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <If when={offlineQueue().length > 0}>
                  <Badge label={`待发送 ${offlineQueue().length}`} tone="warn" />
                </If>
                <If
                  when={
                    routerInfo()?.contextUsage?.percent !== null &&
                    routerInfo()?.contextUsage?.percent !== undefined
                  }
                >
                  <Text style={{ fontSize: 11.5, color: colors.faint, fontVariant: ["tabular-nums"] }}>
                    上下文 {Math.round(routerInfo()!.contextUsage!.percent!)}%
                  </Text>
                </If>
                <If when={routerBusy()}>
                  <Button
                    testID="chat-abort-btn"
                    label="停止"
                    icon="stop"
                    variant="danger"
                    size="small"
                    onPress={() => void abortRouter()}
                  />
                </If>
                <RoundButton
                  testID="chat-send-btn"
                  icon="arrow-up"
                  label="发送消息"
                  size={34}
                  disabled={!chatDraft().trim() || sending()}
                  onPress={() => void submit()}
                />
              </View>
            </View>
          </View>
        </View>
      </View>
    </View>
  );
}
