import type { AnimatedValue, InputStyle, JSX, MotionSpec, TextStyle, ViewStyle } from "nsh";
import { createMotion, Easing, reduceMotion, Text, token, View } from "nsh";
import type { CommandEntry, CommandGroup, SelectEntry, SelectGroup } from "nsh/base";
import { Icon, type IconName } from "./icons";
import {
  alpha,
  colors,
  density,
  finish,
  focusRing,
  follow,
  ghostFill,
  hovered,
  isDark,
  motion,
  radius,
  tints,
} from "./theme";

export type Live<T> = T | (() => T);
const read = <T,>(v: Live<T> | undefined): T | undefined => (typeof v === "function" ? (v as () => T)() : v);

// ─── Motion & Press ──────────────────────────────────────────────────────────

export const pressEasing = { transitionDuration: 150, transitionTimingFunction: "ease-out" } satisfies ViewStyle;

export function pressTransition(also?: string): ViewStyle {
  return { transitionProperty: also ? `${also}, transform` : "transform", ...pressEasing };
}

export function pressSink(scale = 0.97, also?: string) {
  return {
    get activeStyle(): ViewStyle {
      return reduceMotion() ? {} : { transform: [{ scale }] };
    },
    transition: pressTransition(also),
  };
}

// ─── Popups ──────────────────────────────────────────────────────────────────

export type PopupSide = "top" | "bottom" | "left" | "right";
const origins: Record<PopupSide, string> = { bottom: "top", top: "bottom", left: "right", right: "left" };

export const popupSurface = (): ViewStyle => ({
  borderRadius: 10,
  borderWidth: 1,
  padding: 4,
  ...finish.menu,
});

export function popIn(side: PopupSide = "bottom", distance = 4): MotionSpec {
  const away = side === "top" || side === "left" ? distance : -distance;
  const axis = side === "top" || side === "bottom" ? "translateY" : "translateX";
  return {
    duration: 150,
    easing: Easing.bezier(0.16, 1, 0.3, 1),
    keyframes: { opacity: [0, 1], scale: [0.96, 1], [axis]: [away, 0] },
  };
}

export function popInStyles(side: PopupSide = "bottom", distance = 4): { style: ViewStyle; starting?: ViewStyle } {
  if (reduceMotion()) return { style: {} };
  const away = side === "top" || side === "left" ? distance : -distance;
  const slide = side === "top" || side === "bottom" ? { translateY: away } : { translateX: away };
  return {
    style: {
      transformOrigin: origins[side],
      transitionProperty: "opacity, transform",
      transitionDuration: 150,
      transitionTimingFunction: "cubic-bezier(0.16, 1, 0.3, 1)",
    },
    starting: { opacity: 0, transform: [{ scale: 0.96 }, slide] },
  };
}

export function PopIn(props: { side?: PopupSide; class?: string; style?: ViewStyle; children: JSX.Element }) {
  const m = createMotion({ enter: popIn(props.side) });
  return (
    <View class={props.class} style={[props.style ?? null, { transformOrigin: origins[props.side ?? "bottom"], ...m.style }]}>
      {props.children}
    </View>
  );
}

export function createPresence(side: PopupSide = "top") {
  const m = createMotion({ initial: { opacity: 0 } });
  return {
    style: { transformOrigin: origins[side], ...m.style } satisfies ViewStyle,
    show: () => {
      if (reduceMotion()) m.opacity.set(1);
      else void m.play(popIn(side, 3));
    },
    hide: () => {
      m.stop();
      m.opacity.set(0);
    },
  };
}

// ─── Buttons ─────────────────────────────────────────────────────────────────

export type ButtonKind = "primary" | "accent" | "secondary" | "ghost" | "danger";
export type ButtonSize = "small" | "regular" | "large";

export interface ButtonLookOptions {
  size?: Live<ButtonSize | undefined>;
  selected?: Live<boolean | undefined>;
  disabled?: Live<boolean | undefined>;
  busy?: Live<boolean | undefined>;
  style?: Live<ViewStyle | undefined>;
}

export const buttonSizes: Record<ButtonSize, { height: number; font: number; icon: number; pad: number }> = {
  small: { height: 24, font: 12, icon: 12, pad: 8 },
  regular: { height: 28, font: 13, icon: 14, pad: 12 },
  large: { height: 34, font: 14, icon: 15, pad: 16 },
};

const sink = (scale: number): ViewStyle => pressSink(scale).activeStyle;
const btnTransition = pressTransition("background-color, border-color, box-shadow, opacity");
const dimensions = (o?: ButtonLookOptions) => buttonSizes[read(o?.size) ?? "regular"];
const filled = (kind: ButtonKind) => kind === "primary" || kind === "accent";

function buttonRest(kind: ButtonKind, selected: boolean, disabled = false): ViewStyle {
  if (filled(kind) && disabled) return finish.raised;
  if (filled(kind)) return { ...finish.accent, opacity: selected ? 0.88 : 1 };
  if (kind === "danger") {
    return {
      boxShadow: finish.raised.boxShadow,
      backgroundColor: selected ? alpha(colors.danger, 0.2) : tints.danger,
      backgroundImage: "none",
      borderColor: alpha(colors.danger, 0.32),
    };
  }
  if (kind === "ghost") return { backgroundColor: selected ? token("accent") : ghostFill(), borderColor: "transparent" };
  return selected ? finish.on : finish.raised;
}

export function buttonLook(kind: Live<ButtonKind> = "secondary", o?: ButtonLookOptions) {
  const k = () => read(kind) ?? "secondary";
  const idle = () => !!read(o?.disabled) || !!read(o?.busy);
  return {
    get style(): ViewStyle {
      const dims = dimensions(o);
      return {
        height: dims.height,
        paddingHorizontal: dims.pad,
        borderRadius: radius.control,
        borderCurve: "continuous",
        borderWidth: 1,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        ...buttonRest(k(), !!read(o?.selected), !!read(o?.disabled)),
        ...btnTransition,
        ...read(o?.style),
      };
    },
    get hoverStyle(): ViewStyle | undefined {
      if (idle() || read(o?.selected)) return undefined;
      const kindNow = k();
      if (filled(kindNow)) return { opacity: 0.94 };
      if (kindNow === "danger") return { backgroundColor: alpha(colors.danger, 0.16) };
      return kindNow === "ghost" ? hovered() : finish.hover;
    },
    get activeStyle(): ViewStyle | undefined {
      if (idle()) return undefined;
      const kindNow = k();
      const shade: ViewStyle = filled(kindNow)
        ? { opacity: 0.88 }
        : kindNow === "danger"
          ? { backgroundColor: alpha(colors.danger, 0.22), boxShadow: "none" }
          : finish.pressed;
      return { ...shade, ...sink(0.97) };
    },
    get focusVisibleStyle(): ViewStyle {
      return focusRing();
    },
    disabledStyle: { opacity: 0.5 } as ViewStyle,
  };
}

function buttonInk(live: Live<ButtonKind>, disabled = false) {
  const kind = read(live) ?? "secondary";
  if (filled(kind) && disabled) return colors.muted;
  return filled(kind) ? colors.onAccent : kind === "danger" ? colors.danger : colors.text;
}

export function buttonLabel(kind: Live<ButtonKind> = "secondary", o?: ButtonLookOptions): TextStyle {
  return {
    get color() {
      return buttonInk(kind, !!read(o?.disabled));
    },
    get fontSize() {
      return dimensions(o).font;
    },
    fontWeight: "500",
    numberOfLines: 1,
  };
}

export function buttonGlyph(kind: Live<ButtonKind> = "secondary", o?: ButtonLookOptions) {
  return {
    get size() {
      return dimensions(o).icon;
    },
    get tint() {
      return buttonInk(kind, !!read(o?.disabled));
    },
  };
}

export interface IconButtonLookOptions {
  on?: Live<boolean | undefined>;
  tone?: "danger";
  variant?: "ghost" | "secondary";
  size?: number;
  disabled?: Live<boolean | undefined>;
}

export function iconButtonLook(o: IconButtonLookOptions = {}) {
  const side = o.size ?? 28;
  const raised = o.variant === "secondary";
  return {
    get style(): ViewStyle {
      const on = !!read(o.on);
      return {
        width: side,
        height: side,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: radius.control,
        borderCurve: "continuous",
        borderWidth: 1,
        borderColor: "transparent",
        backgroundColor: on ? tints.accent : ghostFill(),
        ...(raised && !on ? finish.raised : {}),
        ...btnTransition,
      };
    },
    get hoverStyle(): ViewStyle | undefined {
      if (read(o.on) || read(o.disabled)) return undefined;
      return o.tone === "danger" ? { backgroundColor: tints.danger } : raised ? finish.hover : hovered();
    },
    get activeStyle(): ViewStyle | undefined {
      if (read(o.disabled)) return undefined;
      return { ...(raised ? finish.pressed : { backgroundColor: alpha(colors.text, 0.1) }), ...sink(0.9) };
    },
    get focusVisibleStyle(): ViewStyle {
      return focusRing();
    },
    disabledStyle: { opacity: 0.5 } as ViewStyle,
  };
}

export function iconButtonGlyph(o: IconButtonLookOptions = {}) {
  return {
    size: o.size ? Math.round(o.size * 0.54) : 15,
    get tint() {
      return read(o.on) ? colors.accent : o.tone === "danger" ? colors.danger : o.variant === "secondary" ? colors.text : colors.muted;
    },
  };
}

export function roundButtonLook(variant: "primary" | "secondary" = "primary", o: { size?: number; disabled?: Live<boolean | undefined> } = {}) {
  const side = o.size ?? 28;
  const primary = variant === "primary";
  return {
    get style(): ViewStyle {
      return {
        width: side,
        height: side,
        borderRadius: side / 2,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
        ...(primary ? finish.accent : finish.raised),
        ...btnTransition,
      };
    },
    get hoverStyle(): ViewStyle | undefined {
      if (read(o.disabled)) return undefined;
      return primary ? { opacity: 0.94 } : finish.hover;
    },
    get activeStyle(): ViewStyle | undefined {
      return read(o.disabled) ? undefined : sink(0.92);
    },
    get focusVisibleStyle(): ViewStyle {
      return focusRing();
    },
    disabledStyle: { opacity: 0.5 } as ViewStyle,
  };
}

export function roundButtonGlyph(variant: "primary" | "secondary" = "primary", size?: number) {
  return {
    size: Math.round((size ?? 28) * 0.44),
    get tint() {
      return variant === "primary" ? colors.onAccent : colors.text;
    },
  };
}

// ─── Surfaces & Rows ─────────────────────────────────────────────────────────

export const controlSize = {
  row: 40,
  padding: 6,
  gap: 10,
  label: 14,
  detail: 12,
  control: 16,
  corner: 5,
  check: 12,
  dot: 6,
  tabs: 30,
  line: 32,
  clear: 16,
} as const;

export function sectionSurface(o?: { padded?: boolean }): ViewStyle {
  return {
    backgroundColor: colors.surface,
    borderRadius: density.surface,
    borderCurve: "continuous",
    borderWidth: 1,
    borderColor: colors.border,
    ...(o?.padded ? { padding: density.pad } : {}),
  };
}

export function insetSurface(): ViewStyle {
  return {
    backgroundColor: colors.inset,
    borderWidth: 1,
    borderColor: colors.line,
    borderRadius: radius.inset,
    borderCurve: "continuous",
    ...finish.inset,
  };
}

export const ROW_BLEED = 8;

export function listRow(o?: { first?: boolean; start?: number; disabled?: Live<boolean | undefined>; style?: Live<ViewStyle | undefined> }) {
  return {
    get style(): ViewStyle {
      return {
        minHeight: controlSize.row,
        flexDirection: "row",
        alignItems: "center",
        gap: controlSize.gap,
        paddingVertical: controlSize.padding,
        paddingTop: controlSize.padding + (o?.first ? 0 : 1),
        marginHorizontal: -ROW_BLEED,
        paddingStart: ROW_BLEED + (o?.start ?? 0),
        paddingEnd: ROW_BLEED,
        borderRadius: ROW_BLEED,
        ...(read(o?.style) ?? {}),
      };
    },
    get hoverStyle(): ViewStyle | undefined {
      return read(o?.disabled) ? undefined : { backgroundColor: token("accent") };
    },
    activeStyle: { opacity: 0.7 } as ViewStyle,
    get focusVisibleStyle(): ViewStyle {
      return focusRing();
    },
    disabledStyle: { opacity: 0.5 } as ViewStyle,
  };
}

export function RowDivider(props: { show: boolean }) {
  return (
    <If when={props.show}>
      <View
        style={{
          pointerEvents: "none",
          position: "absolute",
          top: 0,
          left: ROW_BLEED,
          right: ROW_BLEED,
          height: 1,
          backgroundColor: colors.line,
        }}
      />
    </If>
  );
}

// ─── Fields ──────────────────────────────────────────────────────────────────

export const fieldSize = { height: 32, font: 13, pad: 10 } as const;

export interface FieldLookOptions {
  invalid?: Live<boolean>;
  readonly?: Live<boolean>;
  disabled?: Live<boolean>;
  multiline?: boolean;
  style?: Live<InputStyle>;
}

export function edgeClass(o: {
  rest: string;
  hover?: string;
  hoverVariant?: string;
  invalid?: boolean;
  focus?: "focus" | "focus-within" | "focus-visible";
}): string {
  const tone = o.invalid ? "destructive" : "brand";
  const focus = o.focus ?? "focus-within";
  const hover = o.hoverVariant ?? "hover";
  return [
    o.rest,
    o.hover ? `${hover}:${o.hover} ${hover}:${focus}:border-${tone}` : "",
    `${focus}:border-${tone}`,
    `outline-2 -outline-offset-1 outline-${tone}/0 ${focus}:outline-${tone}`,
    "transition-colors duration-150 motion-reduce:transition-none",
  ]
    .filter(Boolean)
    .join(" ");
}

function fieldEdge(o: FieldLookOptions | undefined): string {
  const invalid = !!read(o?.invalid);
  const flat = !!read(o?.readonly) || !!read(o?.disabled);
  if (invalid) return edgeClass({ rest: "border-destructive", invalid });
  return flat ? edgeClass({ rest: "border-line" }) : edgeClass({ rest: "border-input", hover: "border-faint" });
}

function fieldFrame(o: FieldLookOptions | undefined): ViewStyle {
  const flat = !!read(o?.readonly) || !!read(o?.disabled);
  return {
    borderRadius: radius.control,
    borderCurve: "continuous",
    borderWidth: 1,
    backgroundColor: colors.field,
    ...(flat ? {} : finish.field),
  };
}

export function fieldLook(o?: FieldLookOptions) {
  return {
    get class(): string {
      return fieldEdge(o);
    },
    get style(): InputStyle {
      return { flexDirection: "row", alignItems: o?.multiline ? "flex-start" : "center", ...fieldFrame(o), ...read(o?.style) };
    },
    disabledStyle: { opacity: 0.5 } as ViewStyle,
  };
}

export function fieldText(o?: { multiline?: boolean; inWell?: boolean }): InputStyle {
  const edge = o?.inWell ? 2 : 0;
  const box = o?.multiline
    ? { minHeight: fieldSize.height - edge, paddingTop: 7 - edge / 2, paddingBottom: 7 - edge / 2 }
    : { height: fieldSize.height - edge };
  return {
    flex: 1,
    paddingHorizontal: fieldSize.pad,
    fontSize: fieldSize.font,
    color: colors.text,
    placeholderColor: colors.muted,
    caretColor: colors.accent,
    selectionColor: colors.accent,
    ...box,
  };
}

export function inputLook(o?: FieldLookOptions) {
  const look = fieldLook(o);
  return {
    get class(): string {
      return look.class;
    },
    get style(): InputStyle {
      const text = fieldText({ multiline: o?.multiline });
      return { ...fieldFrame(o), ...text, flex: undefined, ...read(o?.style) } as InputStyle;
    },
    disabledStyle: look.disabledStyle,
  };
}

// ─── Switch ──────────────────────────────────────────────────────────────────

const switchGeometry = { width: 28, height: 16, border: 1, inset: 1, knob: 12 };

export function switchLook(on: () => boolean) {
  const g = switchGeometry;
  const travel = g.width - 2 * (g.border + g.inset) - g.knob;
  const t = follow(() => (on() ? 1 : 0), motion.move);
  const x = t.interpolate({ inputRange: [0, 1], outputRange: [0, travel] });
  return {
    trackClass: "rtl:-scale-x-100",
    get trackStyle(): ViewStyle {
      return {
        width: g.width,
        height: g.height,
        borderRadius: g.height / 2,
        padding: g.inset,
        backgroundColor: t.interpolate({ inputRange: [0, 1], outputRange: [colors.track, colors.accentFill] }),
        borderWidth: g.border,
        borderColor: on() ? finish.fill.borderColor : finish.track.borderColor,
        boxShadow: on() ? finish.fill.boxShadow : finish.track.boxShadow,
        transitionProperty: "border-color, box-shadow",
        transitionDuration: 150,
      };
    },
    get thumbStyle(): ViewStyle {
      return {
        position: "absolute",
        left: g.inset,
        top: g.inset,
        width: g.knob,
        height: g.knob,
        borderRadius: g.knob / 2,
        borderWidth: 1,
        ...(on() ? finish.knobOn : finish.knob),
        transform: [{ translateX: x }],
      };
    },
  };
}

// ─── Checkbox & Radio ────────────────────────────────────────────────────────

export type CheckboxMarkKind = "check" | "dash" | null;

export const choiceWell = (o?: { disabled?: boolean }): ViewStyle =>
  isDark()
    ? {
        backgroundColor: alpha(colors.fieldBorder, 0.3),
        backgroundImage: "none",
        borderColor: alpha(colors.text, o?.disabled ? 0.4 : 0.2),
        boxShadow: finish.field.boxShadow,
      }
    : {
        backgroundColor: colors.field,
        backgroundImage: "none",
        borderColor: colors.fieldBorder,
        boxShadow: finish.field.boxShadow,
      };

export const choiceSink = "transition-transform duration-150 ease-out group-active:scale-90 motion-reduce:transition-none";

export function checkboxLook(o?: { round?: boolean; disabled?: Live<boolean | undefined> }) {
  return {
    indicatorClass: choiceSink,
    get indicatorStyle(): ViewStyle {
      return {
        width: controlSize.control,
        height: controlSize.control,
        borderRadius: o?.round ? controlSize.control / 2 : controlSize.corner,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
        ...choiceWell({ disabled: !!read(o?.disabled) }),
      };
    },
  };
}

function ChoiceLight(props: { on: AnimatedValue; radius: number }) {
  return (
    <View
      style={{
        pointerEvents: "none",
        position: "absolute",
        top: -1,
        left: -1,
        right: -1,
        bottom: -1,
        borderRadius: props.radius,
        borderWidth: 1,
        ...finish.light,
        opacity: props.on,
      }}
    />
  );
}

const centeredBox: ViewStyle = {
  position: "absolute",
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  alignItems: "center",
  justifyContent: "center",
};

export function CheckboxMark(props: { mark: CheckboxMarkKind; round?: boolean }) {
  const on = follow(() => (props.mark ? 1 : 0));
  const check = follow(() => (props.mark === "check" ? 1 : 0));
  const dash = follow(() => (props.mark === "dash" ? 1 : 0));
  return (
    <View style={{ width: controlSize.control - 2, height: controlSize.control - 2 }}>
      <ChoiceLight on={on} radius={props.round ? controlSize.control / 2 : controlSize.corner} />
      <View
        style={{
          ...centeredBox,
          pointerEvents: "none",
          opacity: check,
          transform: [{ scale: check.interpolate({ inputRange: [0, 1], outputRange: [0.75, 1] }) }],
        }}
      >
        <Icon name="check" size={controlSize.check} tint={colors.onAccent} weight={3} />
      </View>
      <View
        style={{
          ...centeredBox,
          pointerEvents: "none",
          opacity: dash,
          transform: [{ scale: dash.interpolate({ inputRange: [0, 1], outputRange: [0.75, 1] }) }],
        }}
      >
        <Icon name="minus" size={controlSize.check} tint={colors.onAccent} weight={3} />
      </View>
    </View>
  );
}

export function RadioRing(props: { on: boolean; disabled?: boolean }) {
  const on = follow(() => (props.on ? 1 : 0));
  return (
    <View
      class={choiceSink}
      style={{
        width: controlSize.control,
        height: controlSize.control,
        borderRadius: controlSize.control / 2,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
        ...choiceWell({ disabled: props.disabled }),
      }}
    >
      <ChoiceLight on={on} radius={controlSize.control / 2} />
      <View
        style={{
          width: controlSize.dot,
          height: controlSize.dot,
          borderRadius: controlSize.dot / 2,
          backgroundColor: colors.onAccent,
          opacity: on,
          transform: [{ scale: on.interpolate({ inputRange: [0, 1], outputRange: [0.5, 1] }) }],
        }}
      />
    </View>
  );
}

export function choiceTileLook(on: Live<boolean>, o?: { disabled?: Live<boolean | undefined>; style?: Live<ViewStyle | undefined> }) {
  const sinkNow = pressSink(0.97);
  const lit = () => !!read(on);
  return {
    get style(): ViewStyle {
      const active = lit();
      return {
        flex: 1,
        minWidth: 0,
        padding: 12,
        borderRadius: radius.inset,
        borderCurve: "continuous",
        borderWidth: 1,
        borderColor: active ? colors.accent : colors.border,
        backgroundColor: active ? tints.accent : colors.raised,
        boxShadow: active ? "none" : finish.raised.boxShadow,
        transitionProperty: "transform, border-color, background-color, box-shadow",
        transitionDuration: reduceMotion() ? 0 : 150,
        transitionTimingFunction: "ease-out",
        ...(read(o?.style) ?? {}),
      };
    },
    get hoverStyle(): ViewStyle | undefined {
      return read(o?.disabled) || lit() ? undefined : { borderColor: colors.faint };
    },
    get activeStyle(): ViewStyle {
      return sinkNow.activeStyle;
    },
    get focusVisibleStyle(): ViewStyle {
      return focusRing();
    },
    disabledStyle: { opacity: 0.5 } as ViewStyle,
  };
}

// ─── Segmented & Tabs ────────────────────────────────────────────────────────

export interface TabState {
  selected: Live<boolean | undefined>;
  disabled?: Live<boolean | undefined>;
}

const hoverOf = (state: TabState) => (read(state.selected) || read(state.disabled) ? undefined : hovered());

export function segmentedLook(o?: { size?: "small" | "regular"; fill?: boolean }) {
  const small = o?.size === "small";
  const spread = !!o?.fill;
  const inset = 2;
  const height = small ? 24 : 30;
  const corner = 6;
  const thumb = (): ViewStyle => ({ borderRadius: corner, borderCurve: "continuous", borderWidth: 1, ...finish.thumb });
  return {
    get style(): ViewStyle {
      return {
        height,
        flexDirection: "row",
        alignSelf: spread ? "stretch" : "flex-start",
        padding: inset,
        borderRadius: 9,
        borderCurve: "continuous",
        backgroundColor: colors.inset,
        boxShadow: finish.track.boxShadow,
        borderWidth: 1,
        borderColor: colors.border,
      };
    },
    get indicatorStyle(): ViewStyle {
      return { top: inset, bottom: inset, ...thumb() };
    },
    segment(state: TabState) {
      return {
        style: {
          ...(spread ? { flex: 1, paddingHorizontal: 7 } : { paddingHorizontal: 9 }),
          borderRadius: corner,
          borderCurve: "continuous" as const,
          borderWidth: 1,
          borderColor: "transparent",
          flexDirection: "row" as const,
          alignItems: "center" as const,
          justifyContent: "center" as const,
          gap: 5,
        },
        get hoverStyle() {
          return hoverOf(state);
        },
        get focusVisibleStyle() {
          return focusRing();
        },
        disabledStyle: { opacity: 0.5 } as ViewStyle,
      };
    },
    label(selected: Live<boolean | undefined>): TextStyle {
      return {
        numberOfLines: 1,
        fontSize: 12,
        fontWeight: "500",
        color: read(selected) ? colors.text : colors.muted,
      };
    },
    get count(): TextStyle {
      return { fontSize: 11, color: colors.faint, fontVariant: ["tabular-nums"] };
    },
  };
}

export function tabsLook() {
  const inset = 3;
  const inner = controlSize.tabs - 2 * (inset + 1);
  return {
    get style(): ViewStyle {
      return {
        height: controlSize.tabs,
        flexDirection: "row",
        gap: 2,
        padding: inset,
        borderRadius: controlSize.tabs / 2,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.inset,
        boxShadow: finish.track.boxShadow,
      };
    },
    get indicatorStyle(): ViewStyle {
      return { top: inset, bottom: inset, borderRadius: inner / 2, borderWidth: 1, ...finish.thumb };
    },
    tab(state: TabState) {
      return {
        style: {
          flex: 1,
          paddingHorizontal: 10,
          borderRadius: inner / 2,
          borderWidth: 1,
          borderColor: "transparent",
          alignItems: "center" as const,
          justifyContent: "center" as const,
        },
        get hoverStyle() {
          return hoverOf(state);
        },
        get focusVisibleStyle() {
          return focusRing();
        },
        disabledStyle: { opacity: 0.5 } as ViewStyle,
      };
    },
  };
}

export function TabTitle(props: { name: string; selected: boolean; count?: number; icon?: IconName }) {
  const on = follow(() => (props.selected ? 1 : 0), motion.move);
  const away = on.interpolate({ inputRange: [0, 1], outputRange: [1, 0] });
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
      <If when={props.icon}>
        <View style={{ width: 14, height: 14 }}>
          <View style={{ position: "absolute", opacity: away }}>
            <Icon name={props.icon!} size={14} tint={colors.muted} />
          </View>
          <View style={{ position: "absolute", opacity: on }}>
            <Icon name={props.icon!} size={14} tint={colors.text} />
          </View>
        </View>
      </If>
      <Text
        style={{
          numberOfLines: 1,
          fontSize: 13,
          fontWeight: "500",
          color: on.interpolate({ inputRange: [0, 1], outputRange: [colors.muted, colors.text] }),
        }}
      >
        {props.name}
      </Text>
      <If when={props.count !== undefined}>
        <View
          style={{
            minWidth: 18,
            height: 16,
            paddingHorizontal: 5,
            borderRadius: 8,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: colors.inset,
            borderWidth: 1,
            borderColor: colors.line,
          }}
        >
          <Text style={{ fontSize: 10, fontWeight: "600", color: colors.muted, fontVariant: ["tabular-nums"] }}>{props.count}</Text>
        </View>
      </If>
    </View>
  );
}

// ─── Overlays, Dialog, Menu, Toast ───────────────────────────────────────────

export function backdrop(): ViewStyle {
  return { backgroundColor: token("scrim") };
}

export function tooltipLook(o?: { rich?: boolean }) {
  return {
    class: o?.rich
      ? "gap-2 rounded-lg border border-border bg-popover p-2.5"
      : "flex-row items-center gap-2 rounded-md border border-border bg-popover px-2 py-1",
  };
}

export const tooltipText = "text-xs text-popover-foreground";
export const tooltipNote = "text-xs text-muted-foreground";

export function popoverLook(o?: { width?: number; compact?: boolean }): ViewStyle {
  const room: ViewStyle = o?.compact ? { padding: 10, gap: 4 } : { padding: 14, gap: 12 };
  return { ...popupSurface(), ...room, width: o?.width };
}

export function dialogCard(width?: number): ViewStyle {
  return {
    ...(width === undefined ? {} : { margin: "auto", width, maxWidth: "90%" }),
    borderRadius: 14,
    borderCurve: "continuous",
    borderWidth: 1,
    borderColor: colors.border,
    padding: 20,
    gap: 12,
    backgroundColor: colors.surface,
    boxShadow: finish.menu.boxShadow,
  };
}

export function dialogTitle(): TextStyle {
  return { fontSize: 16, fontWeight: "600", color: colors.text };
}

export function dialogText(): TextStyle {
  return { fontSize: 13, lineHeight: 19, color: colors.muted };
}

export const menuHighlight = (): ViewStyle => ({ backgroundColor: token("accent") });
export const menuPressed = (): ViewStyle => ({ backgroundColor: alpha(colors.text, 0.1) });

export function menuItemLook(o?: { style?: ViewStyle }) {
  return {
    get style(): ViewStyle {
      return {
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        height: 26,
        paddingHorizontal: 8,
        borderRadius: 6,
        borderCurve: "continuous",
        ...o?.style,
      };
    },
    get hoverStyle(): ViewStyle {
      return menuHighlight();
    },
    get focusStyle(): ViewStyle {
      return menuHighlight();
    },
    get activeStyle(): ViewStyle {
      return menuPressed();
    },
    disabledStyle: { opacity: 0.5 } as ViewStyle,
  };
}

export function menuItemLabel(o?: { danger?: boolean }): TextStyle {
  return { numberOfLines: 1, flexGrow: 1, flexShrink: 0, fontSize: 13, color: o?.danger ? colors.danger : colors.text };
}

export function menuItemNote(): TextStyle {
  return { fontSize: 11.5, color: colors.faint };
}

export function menuItemGlyph(o?: { danger?: boolean }) {
  return {
    size: 14,
    get tint() {
      return o?.danger ? colors.danger : colors.muted;
    },
  };
}

export function menuPopup(o?: { side?: PopupSide; minWidth?: number }) {
  return {
    get popupStyle(): ViewStyle {
      return { ...popupSurface(), minWidth: o?.minWidth ?? 200, ...popInStyles(o?.side).style };
    },
    get popupStartingStyle(): ViewStyle | undefined {
      return popInStyles(o?.side).starting;
    },
    get backdropStyle(): ViewStyle {
      return backdrop();
    },
  };
}

export function menuSeparator(): ViewStyle {
  return { height: 1, marginTop: 4, marginBottom: 5, marginHorizontal: 4, backgroundColor: colors.line, boxShadow: finish.groove.boxShadow };
}

export function toastLook(): ViewStyle {
  return {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderRadius: radius.inset,
    borderCurve: "continuous",
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.raised,
    ...finish.raised,
  };
}

export function toastTitle(): TextStyle {
  return { fontSize: 13, fontWeight: "600", color: colors.text };
}

export function toastText(): TextStyle {
  return { fontSize: 12, color: colors.muted, fontVariant: ["tabular-nums"] };
}

export function toastActionLook() {
  return buttonLook("primary", { size: "small", style: { paddingHorizontal: 10 } });
}

export function toastActionLabel(): TextStyle {
  return buttonLabel("primary", { size: "small" });
}

export function toastCloseLook() {
  return {
    style: {
      width: 24,
      height: 24,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      borderRadius: 12,
      ...pressTransition("background-color"),
    } as ViewStyle,
    get hoverStyle(): ViewStyle {
      return hovered();
    },
    get activeStyle(): ViewStyle {
      return { backgroundColor: alpha(colors.text, 0.1), ...pressSink(0.9).activeStyle };
    },
    get focusVisibleStyle(): ViewStyle {
      return focusRing();
    },
  };
}

// ─── Listbox (Select) ────────────────────────────────────────────────────────

export function listboxPopup(o?: { minWidth?: number }): ViewStyle {
  return {
    backgroundColor: colors.raised,
    borderRadius: radius.inset,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 6,
    ...finish.raised,
    ...(o?.minWidth ? { minWidth: o.minWidth } : {}),
    ...popInStyles().style,
  };
}

export function listboxPopupStarting(): ViewStyle | undefined {
  return popInStyles().starting;
}

export const optionClass =
  "group rounded-[7px] border border-transparent transition-colors duration-100 motion-reduce:transition-none focus:border-brand/30 focus:bg-brand-tint active:opacity-70 disabled:opacity-50";

export function listboxProps(o?: { minWidth?: number }) {
  return {
    offset: 4,
    margin: 8,
    get popupStyle() {
      return listboxPopup(o);
    },
    get popupStartingStyle() {
      return listboxPopupStarting();
    },
    get backdropStyle() {
      return backdrop();
    },
    itemClass: optionClass,
  };
}

export function PickerChevron(props: { open: boolean; hidden?: boolean }) {
  return (
    <View
      class="transition-transform duration-150 motion-reduce:transition-none"
      style={{
        display: props.hidden ? "none" : "flex",
        marginHorizontal: -controlSize.check / 4,
        transform: [{ rotate: props.open ? "-90deg" : "90deg" }],
      }}
    >
      <Icon name="chevron" size={controlSize.check} tint={colors.muted} />
    </View>
  );
}

export function pickerLook(o?: {
  open?: Live<boolean>;
  disabled?: Live<boolean>;
  invalid?: Live<boolean>;
  kind?: "field" | "outline";
  style?: Live<ViewStyle>;
}) {
  const invalid = () => !!read(o?.invalid);
  return {
    get style(): ViewStyle {
      return {
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        height: controlSize.line,
        minWidth: 140,
        flexShrink: 1,
        paddingHorizontal: 10,
        borderRadius: radius.control,
        borderWidth: 1,
        ...(o?.kind === "outline" ? { backgroundColor: colors.raised, ...finish.raised } : { backgroundColor: colors.field, ...finish.field }),
        borderColor: invalid() ? colors.danger : read(o?.open) ? colors.faint : o?.kind === "outline" ? colors.border : colors.fieldBorder,
        outlineStyle: "solid",
        outlineWidth: 2,
        outlineOffset: -1,
        outlineColor: alpha(invalid() ? colors.danger : colors.accent, 0),
        opacity: read(o?.disabled) ? 0.5 : 1,
        transitionProperty: "border-color, outline-color, opacity",
        transitionDuration: reduceMotion() ? 0 : 120,
        ...read(o?.style),
      };
    },
    get hoverStyle(): ViewStyle | undefined {
      return read(o?.disabled) || invalid() ? undefined : { borderColor: colors.faint };
    },
    activeStyle: { opacity: 0.7 } as ViewStyle,
    get focusVisibleStyle(): ViewStyle {
      const tone = invalid() ? colors.danger : colors.accent;
      return { borderColor: tone, outlineColor: tone };
    },
    disabledStyle: { opacity: 0.5 } as ViewStyle,
  };
}

export function Picker(props: {
  title: string;
  open: boolean;
  disabled?: boolean;
  placeholder?: boolean;
  invalid?: boolean;
  icon?: IconName;
  lead?: JSX.Element;
  kind?: "field" | "outline";
  style?: ViewStyle;
}) {
  return (
    <View
      {...pickerLook({
        open: () => props.open,
        disabled: () => !!props.disabled,
        invalid: () => !!props.invalid,
        kind: props.kind,
        style: () => props.style ?? {},
      })}
    >
      <If when={props.icon}>
        <Icon name={props.icon!} size={15} tint={colors.muted} />
      </If>
      {props.lead}
      <Text style={{ flex: 1, numberOfLines: 1, fontSize: fieldSize.font, color: props.placeholder ? colors.muted : colors.text }}>
        {props.title}
      </Text>
      <PickerChevron open={props.open} />
    </View>
  );
}

export function OptionRow(props: { item: SelectEntry; note?: string; detail?: string }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: props.detail ? 38 : 30, paddingHorizontal: 4 }}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text class="font-normal group-selected:font-semibold" style={{ numberOfLines: 1, fontSize: 13, color: colors.text }}>
          {props.item.title}
        </Text>
        <If when={props.detail}>
          <Text style={{ numberOfLines: 1, fontSize: 11, color: colors.muted }}>{props.detail}</Text>
        </If>
      </View>
      <If when={props.note}>
        <Text style={{ fontSize: 11, color: colors.faint, fontVariant: ["tabular-nums"] }}>{props.note}</Text>
      </If>
      <View class="opacity-0 group-selected:opacity-100" style={{ width: 16, alignItems: "center" }}>
        <Icon name="check" size={14} tint={colors.accent} />
      </View>
    </View>
  );
}

export function ListboxHeader(props: { group: SelectGroup }) {
  return (
    <Text style={{ fontSize: 11, fontWeight: "600", color: colors.muted, paddingHorizontal: 8, paddingTop: 8, paddingBottom: 4 }}>
      {props.group.title}
    </Text>
  );
}

export function ListboxEmpty(props: { label: string }) {
  return <Text style={{ paddingVertical: 18, textAlign: "center", fontSize: 13, color: colors.muted }}>{props.label}</Text>;
}

// ─── Command Palette ─────────────────────────────────────────────────────────

export const commandClasses = {
  root: "overflow-hidden rounded-xl border border-border bg-card",
  searchBar: "flex-row items-center gap-2 border-b border-border px-3",
  search: "flex-1 h-11 text-sm text-foreground placeholder:text-muted-foreground",
  list: "p-1.5",
  group: "px-2 pt-2.5 pb-1",
  separator: "-mx-1.5 my-1 h-px bg-border",
  item:
    "group rounded-md border border-transparent transition-colors duration-100 motion-reduce:transition-none " +
    "hover:bg-hover focus:border-brand/30 focus:bg-brand-tint active:opacity-70 disabled:opacity-50",
};

export function Kbd(props: { label: string; style?: ViewStyle }) {
  return (
    <View class="rounded border border-border bg-raised px-1.5" style={[{ height: 20, justifyContent: "center" }, props.style ?? null]}>
      <Text style={{ fontSize: 11, fontWeight: "500", color: colors.muted, fontVariant: ["tabular-nums"], numberOfLines: 1 }}>
        {props.label}
      </Text>
    </View>
  );
}

export function CommandHeading(props: { group: CommandGroup }) {
  return (
    <Text style={{ fontSize: 11, fontWeight: "600", letterSpacing: 0.6, color: colors.faint }}>
      {props.group.heading.toUpperCase()}
    </Text>
  );
}

export function CommandRow(props: { entry: CommandEntry; icon?: IconName; detail?: string; note?: string }) {
  return (
    <View style={{ height: props.detail ? 44 : 34, flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 8 }}>
      <If when={props.icon}>
        <Icon name={props.icon!} size={15} tint={colors.muted} />
      </If>
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Text style={{ fontSize: 13, color: colors.text, numberOfLines: 1 }}>{props.entry.label}</Text>
        <If when={props.detail}>
          <Text style={{ fontSize: 11, color: colors.muted, numberOfLines: 1 }}>{props.detail}</Text>
        </If>
      </View>
      <If when={props.note}>
        <Text style={{ fontSize: 11, color: colors.faint, fontVariant: ["tabular-nums"] }}>{props.note}</Text>
      </If>
      <If when={props.entry.shortcutLabel}>
        <Kbd label={props.entry.shortcutLabel!} />
      </If>
      <If when={props.entry.checked}>
        <Icon name="check" size={14} tint={colors.text} />
      </If>
    </View>
  );
}

export function CommandEmpty(props: { label: string }) {
  return <Text style={{ paddingVertical: 24, textAlign: "center", fontSize: 13, color: colors.muted }}>{props.label}</Text>;
}
