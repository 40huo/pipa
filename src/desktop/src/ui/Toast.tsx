import { computed, createMotion, Overlay, safeArea, signal, Text, View } from "nsh";
import { Toast, type ToastEntry, ToastManager, ToastStack } from "nsh/base";
import { Icon, type IconName } from "./icons";
import { toastActionLabel, toastActionLook, toastCloseLook, toastLook, toastText, toastTitle } from "./looks";
import { colors } from "./theme";

export type ToastKind = "success" | "error" | "warning" | "info" | "loading";

export interface ToastContent {
  id?: string;
  title: string;
  description?: string;
  kind?: ToastKind;
  action?: string;
  close?: string;
  duration?: number;
}

const LIMIT = 3;
const TICK = 50;

const manager = new ToastManager();
const shown = signal<ToastEntry[]>([]);
const expanded = signal(false);
const contents = signal<Record<string, ToastContent>>({});
const answers = new Map<string, (answer: string | null) => void>();
const chosen = new Map<string, string>();
let ticking: ReturnType<typeof setInterval> | undefined;
let count = 0;

function sync() {
  shown.set(manager.visible(LIMIT));
}

function tick() {
  const advanced = manager.advance(expanded());
  for (const gone of advanced.removed) {
    answers.get(gone.id)?.(chosen.get(gone.id) ?? null);
    answers.delete(gone.id);
    chosen.delete(gone.id);
    const { [gone.id]: _removed, ...rest } = contents();
    contents.set(rest);
  }
  if (advanced.changed) sync();
  if (manager.isEmpty() && ticking !== undefined) {
    clearInterval(ticking);
    ticking = undefined;
  }
}

function run() {
  sync();
  ticking ??= setInterval(tick, TICK);
}

export function toast(content: ToastContent): Promise<string | null> {
  const id = content.id ?? `toast-${++count}`;
  answers.get(id)?.(null);
  contents.set({ ...contents(), [id]: content });
  manager.push(id, id, { timeout: content.duration ?? 4500 });
  run();
  return new Promise((resolve) => answers.set(id, resolve));
}

export function dismissToast(id?: string) {
  if (id === undefined) manager.dismissAll();
  else manager.dismiss(id);
  run();
}

function choose(id: string, action: string) {
  chosen.set(id, action);
  dismissToast(id);
}

const kinds: Record<ToastKind, { icon: IconName; tint: () => string }> = {
  success: { icon: "circle-check", tint: () => colors.up },
  error: { icon: "circle-x", tint: () => colors.danger },
  warning: { icon: "alert", tint: () => colors.warn },
  info: { icon: "info", tint: () => colors.info },
  loading: { icon: "refresh", tint: () => colors.muted },
};

function KindIcon(props: { kind: ToastKind }) {
  const m = createMotion(props.kind === "loading" ? {} : { enter: "zoomIn", duration: 200 });
  if (props.kind === "loading") void m.play("spin", { duration: 900 });
  return (
    <View style={{ width: 18, height: 18, ...m.style }}>
      <Icon name={kinds[props.kind].icon} size={18} tint={kinds[props.kind].tint()} />
    </View>
  );
}

function Item(props: { entry: ToastEntry }) {
  const content = () => contents()[props.entry.id] ?? { title: "" };
  const kind = computed(() => content().kind);
  return (
    <Toast
      transitionStatus={props.entry.status}
      accessibilityLabel={[content().title, content().description].filter(Boolean).join(". ")}
      onDismissRequest={() => dismissToast(props.entry.id)}
      class="transition-all duration-200 ease-out"
      startingClass="opacity-0 translate-y-4"
      endingClass="opacity-0 scale-95"
      swipingClass="transition-none"
      swipeDirection="right"
      style={toastLook()}
    >
      {() => (kind() ? <KindIcon kind={kind()!} /> : null)}
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={toastTitle()}>{content().title}</Text>
        <If when={content().description}>
          <Text style={toastText()}>{content().description}</Text>
        </If>
      </View>
      <If when={content().action}>
        <View role="button" onPress={() => choose(props.entry.id, content().action!)} {...toastActionLook()}>
          <Text style={toastActionLabel()}>{content().action}</Text>
        </View>
      </If>
      <If when={content().close ?? "关闭"}>
        <View
          role="button"
          accessibilityLabel={content().close ?? "关闭"}
          onPress={() => dismissToast(props.entry.id)}
          {...toastCloseLook()}
        >
          <Icon name="close" size={14} tint={colors.muted} />
        </View>
      </If>
    </Toast>
  );
}

export function Toaster() {
  return (
    <Overlay
      style={{
        pointerEvents: "box-none",
        left: 0,
        right: 0,
        bottom: 0,
        paddingHorizontal: 16,
        paddingTop: 16,
        paddingBottom: safeArea().bottom + 16,
        alignItems: "flex-end",
      }}
    >
      <ToastStack
        placement="bottomRight"
        style={{ width: 340, maxWidth: "100%" }}
        onExpandedChange={({ expanded: open }) => expanded.set(open)}
        onCancel={() => {
          const newest = shown().filter((e) => e.status !== "ending").at(-1);
          if (newest) dismissToast(newest.id);
        }}
      >
        <Each of={shown()} key={(e: ToastEntry) => e.id}>
          {(entry) => <Item entry={entry()} />}
        </Each>
      </ToastStack>
    </Overlay>
  );
}
