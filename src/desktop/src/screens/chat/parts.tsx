import { Clipboard, computed, LayoutAnimation, reduceMotion, Text, View } from "nsh";
import type { TranscriptItem } from "../../client/types";
import {
  alpha,
  colors,
  finish,
  Icon,
  type IconName,
  Press,
  radius,
  Spinner,
  tints,
  type Tone,
  toneColor,
  toneTint,
} from "../../ui";

export interface ChatToolView {
  id: string;
  name: string;
  args?: string;
  state: "running" | "done" | "error" | "unknown";
  durationMs?: number;
  output?: string;
}

export interface AssistantStepView {
  key: string;
  thinking?: string;
  thinkingStartedAt?: number | null;
  thinkingSeconds?: number | null;
  tools: ChatToolView[];
  text: string;
}

export function hasWorkProcess(steps?: AssistantStepView[]): boolean {
  return steps?.some((step) => !!step.thinking || step.tools.length > 0) ?? false;
}

const TOOL_META: Record<string, { icon: IconName; label: string; primary?: string }> = {
  status: { icon: "tasks", label: "工作台状态" },
  set_task: { icon: "edit", label: "更新任务", primary: "id" },
  dispatch: { icon: "play", label: "派工 Worker", primary: "id" },
  ask: { icon: "inbox", label: "发起待决", primary: "question" },
  notify: { icon: "bell", label: "发送通知", primary: "title" },
  read: { icon: "file", label: "读取", primary: "path" },
  write: { icon: "edit", label: "写入", primary: "path" },
  edit: { icon: "edit", label: "编辑", primary: "path" },
  find: { icon: "search", label: "查找文件", primary: "pattern" },
  grep: { icon: "search", label: "搜索内容", primary: "pattern" },
  bash: { icon: "terminal", label: "运行命令", primary: "command" },
};

export function triggerExpandLayoutAnimation() {
  if (reduceMotion()) return;
  LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
}

export function formatShortTime(stamp?: string): string {
  if (!stamp) return "";
  const m = stamp.match(/(\d{2}:\d{2})/);
  return m ? m[1] : stamp;
}

export function formatDurationMs(ms?: number): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

export function formatTurnSummary(durationMs: number, totalTokens: number): string {
  const parts: string[] = [];
  const dur = formatDurationMs(durationMs);
  if (dur) parts.push(dur);
  if (totalTokens > 0) parts.push(`${totalTokens.toLocaleString()} tokens`);
  return parts.join(" · ");
}

export function formatUsageSummary(item?: TranscriptItem): string {
  if (!item) return "";
  const total = item.usage ? item.usage.input + item.usage.output : 0;
  return formatTurnSummary(item.durationMs ?? 0, total);
}

function summarizeToolArgs(raw?: string, primary?: string): string {
  if (!raw?.trim()) return "";
  let preview = raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const args = parsed as Record<string, unknown>;
      const target = primary ? args[primary] : undefined;
      if (typeof target === "string" && target.trim()) preview = target;
      else {
        const first = Object.entries(args).find(([, value]) =>
          (typeof value === "string" && value.trim() !== "") || typeof value === "number" || typeof value === "boolean",
        );
        preview = first ? `${first[0]} ${first[1]}` : "";
      }
    }
  } catch {
    // 字符串参数也可以按一行原文展示。
  }
  const singleLine = preview.replace(/\s+/g, " ").trim();
  return singleLine.length > 180 ? `${singleLine.slice(0, 179)}…` : singleLine;
}

function prettyJson(raw?: string): string {
  if (!raw) return "";
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

/** 流式输入光标：跟在当前输出末端的脉冲竖块。 */
export function Caret() {
  return (
    <View
      style={{
        width: 7,
        height: 15,
        marginLeft: 2,
        borderRadius: 2,
        backgroundColor: colors.accent,
        ...(reduceMotion()
          ? {}
          : {
              animationName: "pulse",
              animationDuration: 900,
              animationIterationCount: "infinite",
            }),
      }}
    />
  );
}

/** Router 头像徽标。 */
export function AssistantAvatar() {
  return (
    <View
      style={{
        width: 26,
        height: 26,
        borderRadius: 8,
        borderCurve: "continuous",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: colors.raised,
        ...finish.raised,
        borderWidth: 1,
        borderColor: colors.border,
      }}
    >
      <Icon name="spark" size={14} tint={colors.accent} />
    </View>
  );
}

/** 按本地日期分割对话流。 */
export function DateSeparator(props: { label: string }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 10 }}>
      <View style={{ flex: 1, height: 1, backgroundColor: colors.line }} />
      <Text style={{ fontSize: 12, fontWeight: "500", color: colors.faint }}>{props.label}</Text>
      <View style={{ flex: 1, height: 1, backgroundColor: colors.line }} />
    </View>
  );
}

function ThinkingRow(props: {
  text: string;
  open: boolean;
  active?: boolean;
  seconds?: number | null;
  liveElapsed?: number;
  onToggle: () => void;
}) {
  const label = () => {
    if (props.active) {
      const secs = Math.max(0, props.liveElapsed ?? 0);
      return `正在思考… ${secs} s`;
    }
    if (typeof props.seconds === "number" && props.seconds > 0) {
      return `已思考 ${props.seconds} s`;
    }
    return "思考过程";
  };

  return (
    <View>
      <Press
        scale={1}
        onPress={props.onToggle}
        accessibilityLabel={label()}
        accessibilityState={{ expanded: props.open }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7, minHeight: 25 }}>
          <If when={!!props.active} else={<Icon name="brain" size={14} tint={colors.muted} />}>
            <Spinner size={14} tint={colors.muted} />
          </If>
          <Text style={{ fontSize: 13, color: colors.muted, fontVariant: ["tabular-nums"] }}>
            {label()}
          </Text>
          <Icon name={props.open ? "chevron-down" : "chevron"} size={12} tint={colors.faint} />
        </View>
      </Press>
      <If when={props.open && !!props.text}>
        <View style={{ marginLeft: 21, paddingTop: 2, paddingBottom: 6 }}>
          <Text style={{ userSelect: "text", fontSize: 13, lineHeight: 19, color: colors.muted }}>
            {props.text}
          </Text>
        </View>
      </If>
    </View>
  );
}

function ToolDetail(props: { label: string; value: string; error?: boolean }) {
  return (
    <View style={{ gap: 2 }}>
      <Text style={{ fontSize: 11, fontWeight: "600", color: props.error ? colors.danger : colors.faint }}>
        {props.label}
      </Text>
      <Text style={{ userSelect: "text", fontFamily: "monospace", fontSize: 11.5, lineHeight: 17, color: props.error ? colors.danger : colors.text }}>
        {prettyJson(props.value)}
      </Text>
    </View>
  );
}

function ToolCallRow(props: { tool: ChatToolView; open: boolean; onToggle: () => void }) {
  const meta = () => Object.hasOwn(TOOL_META, props.tool.name)
    ? TOOL_META[props.tool.name]
    : { icon: "terminal" as const, label: props.tool.name };
  const preview = () => summarizeToolArgs(props.tool.args, meta().primary);
  const args = () => props.tool.args?.trim() ?? "";
  const hasArgs = () => !!args() && args() !== "{}";
  const hasDetails = () => hasArgs() || !!props.tool.output;
  const failed = () => props.tool.state === "error";
  const duration = () => formatDurationMs(props.tool.durationMs);
  const status = () => {
    if (props.tool.state === "running") return "执行中";
    if (props.tool.state === "unknown") return "无执行结果";
    if (failed()) return duration() ? `失败 · ${duration()}` : "失败";
    return duration() || "完成";
  };

  const line = () => (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 7, minHeight: 25 }}>
      <Icon name={meta().icon} size={14} tint={failed() ? colors.danger : colors.muted} />
      <Text style={{ flex: 1, minWidth: 0, fontSize: 13, color: colors.text, numberOfLines: 1 }}>
        {meta().label}{preview() ? `  ${preview()}` : ""}
      </Text>
      <If when={props.tool.state === "running"}>
        <Spinner size={11} tint={colors.info} />
      </If>
      <Text style={{ flexShrink: 0, fontSize: 11.5, color: failed() ? colors.danger : colors.muted, fontVariant: ["tabular-nums"] }}>
        {status()}
      </Text>
      <View style={{ width: 12 }}>
        <If when={hasDetails()}>
          <Icon name={props.open ? "chevron-down" : "chevron"} size={12} tint={colors.faint} />
        </If>
      </View>
    </View>
  );

  return (
    <View>
      <If when={hasDetails()} else={line()}>
        <Press
          testID={`chat-tool-${props.tool.id}`}
          onPress={props.onToggle}
          scale={1}
          accessibilityLabel={`${meta().label}，${status()}，${props.open ? "收起详情" : "展开详情"}`}
          accessibilityState={{ expanded: props.open }}
        >
          {line()}
        </Press>
      </If>
      <If when={props.open && hasDetails()}>
        <View style={{ marginLeft: 21, paddingTop: 2, paddingBottom: 6, gap: 6 }}>
          <If when={hasArgs()}>
            <ToolDetail label="参数" value={args()} />
          </If>
          <If when={!!props.tool.output}>
            <ToolDetail label={failed() ? "错误输出" : "返回结果"} value={props.tool.output ?? ""} error={failed()} />
          </If>
        </View>
      </If>
    </View>
  );
}

export function WorkProcess(props: {
  steps: AssistantStepView[];
  busy?: boolean;
  elapsedMs?: number;
  now?: () => number;
  testID?: string;
  open: boolean;
  onToggle: () => void;
  isOpen: (kind: "think" | "tool", id: string) => boolean;
  toggle: (kind: "think" | "tool", id: string) => void;
}) {
  const tools = computed(() => props.steps.flatMap((step) => step.tools));
  const callCount = () => tools().length ? `${tools().length} 次工具调用` : "";
  const failureCount = computed(() => {
    const count = tools().filter((tool) => tool.state === "error").length;
    return count ? `${count} 次失败` : "";
  });
  const elapsed = () => {
    const ms = props.elapsedMs ?? 0;
    if (ms < 1000) return formatDurationMs(ms);
    const seconds = Math.floor(ms / 1000);
    if (seconds >= 60) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
    return seconds > 0 ? `${seconds} 秒` : "";
  };
  const label = () => props.busy ? "正在工作" : elapsed() ? `工作了 ${elapsed()}` : "工作过程";
  return (
    <If when={hasWorkProcess(props.steps)}>
      <View>
        <Press
          testID={props.testID ?? "chat-work-process"}
          onPress={props.onToggle}
          scale={1}
          accessibilityLabel={[label(), callCount(), failureCount()].filter(Boolean).join("，")}
          accessibilityState={{ expanded: props.open }}
          style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 25 }}
        >
          <Text style={{ fontSize: 13, color: colors.muted, fontVariant: ["tabular-nums"] }}>{label()}</Text>
          <If when={!!callCount()}>
            <Text style={{ fontSize: 12, color: colors.muted }}>{callCount()}</Text>
          </If>
          <If when={!!failureCount()}>
            <Text style={{ fontSize: 12, color: colors.danger }}>{failureCount()}</Text>
          </If>
          <Icon name={props.open ? "chevron-down" : "chevron"} size={12} tint={colors.faint} />
        </Press>
        <If when={props.open}>
          <View style={{ marginLeft: 6, paddingLeft: 9, marginTop: 2, borderLeftWidth: 1, borderLeftColor: colors.line }}>
            <Each of={props.steps} key={(step) => step.key}>
              {(step) => {
                const active = () => step().thinkingStartedAt != null && step().thinkingSeconds == null;
                return (
                  <View>
                    <If when={!!step().thinking}>
                      <ThinkingRow
                        text={step().thinking ?? ""}
                        active={active()}
                        seconds={step().thinkingSeconds}
                        liveElapsed={active() ? Math.floor(((props.now?.() ?? 0) - step().thinkingStartedAt!) / 1000) : undefined}
                        open={props.isOpen("think", step().key)}
                        onToggle={() => props.toggle("think", step().key)}
                      />
                    </If>
                    <Each of={step().tools} key={(tool) => tool.id}>
                      {(tool) => (
                        <ToolCallRow tool={tool()} open={props.isOpen("tool", tool().id)} onToggle={() => props.toggle("tool", tool().id)} />
                      )}
                    </Each>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>
      </View>
    </If>
  );
}

/** 回复底部动作图标按钮。 */
export function ReplyActionButton(props: {
  icon: IconName;
  label: string;
  active?: boolean;
  tone?: Tone;
  onPress: () => void;
}) {
  return (
    <Press onPress={props.onPress} scale={0.88} accessibilityLabel={props.label} accessibilityState={{ selected: props.active }}>
      <View style={{ width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center" }}>
        <View
          style={{
            position: "absolute",
            width: 28,
            height: 28,
            borderRadius: 14,
            backgroundColor: props.active ? toneTint(props.tone ?? "up") : "transparent",
          }}
        />
        <Icon name={props.icon} size={15} tint={props.active ? toneColor(props.tone ?? "up") : colors.muted} />
      </View>
    </Press>
  );
}

/** 异常提示条：支持一键清除或重试。 */
export function ErrorBannerRow(props: { message: string; onRetry?: () => void; onDismiss?: () => void }) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        padding: 12,
        borderRadius: radius.inset,
        borderCurve: "continuous",
        backgroundColor: tints.danger,
        borderWidth: 1,
        borderColor: alpha(colors.danger, 0.32),
      }}
    >
      <Icon name="alert" size={17} tint={colors.danger} />
      <Text style={{ flex: 1, fontSize: 13.5, lineHeight: 19, color: colors.text }}>{props.message}</Text>
      <If when={!!props.onRetry}>
        <Press onPress={props.onRetry} accessibilityLabel="重试">
          <View
            style={{
              height: 30,
              paddingHorizontal: 12,
              borderRadius: 15,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              backgroundColor: colors.light,
              ...finish.light,
            }}
          >
            <Icon name="refresh" size={13} tint={colors.onLight} />
            <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.onLight }}>重试</Text>
          </View>
        </Press>
      </If>
      <If when={!!props.onDismiss}>
        <Press onPress={props.onDismiss} accessibilityLabel="关闭错误提示">
          <View style={{ width: 28, height: 28, borderRadius: 14, alignItems: "center", justifyContent: "center" }}>
            <Icon name="close" size={13} tint={colors.muted} />
          </View>
        </Press>
      </If>
    </View>
  );
}

/** 内核定时/事件唤醒消息：默认安静折叠为单行胶囊，可点开查看原文。 */
export function WakeMessageRow(props: { text: string; at?: string; open: boolean; onToggle: () => void }) {
  const preview = () => props.text.replace(/\s+/g, " ").trim();
  return (
    <Press
      onPress={props.onToggle}
      scale={0.99}
      style={{
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: radius.inset,
        borderCurve: "continuous",
        borderWidth: 1,
        borderColor: colors.line,
        backgroundColor: colors.inset,
        gap: 6,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon name="clock" size={13} tint={colors.muted} />
        <Text style={{ flex: 1, fontSize: 12.5, color: colors.muted, numberOfLines: props.open ? undefined : 1 }}>
          {props.open ? `内核唤醒${props.at ? ` · ${formatShortTime(props.at)}` : ""}` : `内核唤醒 · ${preview()}`}
        </Text>
        <View
          class="transition-transform duration-200 motion-reduce:transition-none"
          style={{
            transform: [{ rotate: props.open ? "0deg" : "-90deg" }],
          }}
        >
          <Icon name="chevron-down" size={13} tint={colors.faint} />
        </View>
      </View>
      <If when={props.open}>
        <Text style={{ userSelect: "text", fontSize: 13, lineHeight: 19, color: colors.text }}>{props.text}</Text>
      </If>
    </Press>
  );
}

export function copyMessageText(text: string) {
  void Clipboard.writeText(text);
}
