import logoDark from "../../assets/logo-dark.svg";
import logoLight from "../../assets/logo-light.svg";
import type { InputRef, InputStyle, JSX, SubmitBehavior, ViewStyle } from "nsh";
import { createAnimatedValue, effect, Image, platform, reduceMotion, Text, token, View } from "nsh";
import {
  AlertDialog,
  type AlertDialogOptions,
  Button as BaseButton,
  Command as BaseCommand,
  Dialog as BaseDialog,
  Input as BaseInput,
  Menu as BaseMenu,
  MenuItem as BaseMenuItem,
  MenuSeparator as BaseMenuSeparator,
  Popover as BasePopover,
  Switch as BaseSwitch,
  Tab as BaseTab,
  Tabs as BaseTabs,
  TitleBar as BaseTitleBar,
  Tooltip as BaseTooltip,
  type CommandEntry,
  type CommandGroup,
} from "nsh/base";
import { Icon, type IconName } from "./icons";
import {
  backdrop,
  buttonGlyph,
  buttonLabel,
  buttonLook,
  type ButtonLookOptions,
  type ButtonSize,
  commandClasses,
  CommandEmpty,
  CommandHeading,
  CommandRow,
  createPresence,
  dialogCard,
  dialogText,
  dialogTitle,
  fieldLook,
  fieldText,
  iconButtonGlyph,
  iconButtonLook,
  insetSurface,
  menuItemGlyph,
  menuItemLabel,
  menuItemLook,
  menuItemNote,
  menuPopup,
  menuSeparator,
  PopIn,
  popoverLook,
  type PopupSide,
  pressSink,
  roundButtonGlyph,
  roundButtonLook,
  sectionSurface,
  segmentedLook,
  switchLook,
  tabsLook,
  TabTitle,
  tooltipLook,
  tooltipNote,
  tooltipText,
} from "./looks";
import {
  alpha,
  colors,
  density,
  finish,
  focusRing,
  isDark,
  motion,
  radius,
  type Tone,
  toneColor,
  toneTint,
} from "./theme";

export * from "./theme";
export * from "./looks";
export { Icon, type IconName } from "./icons";
export { Select, type SelectOption } from "./Select";
export { CheckboxRow, ChoiceCard, RadioGroup, RadioRow } from "./Choice";
export { Markdown } from "./Markdown";
export { dismissToast, toast, Toaster, type ToastContent, type ToastKind } from "./Toast";

export const isTerminal = platform.idiom === "terminal";

export type ButtonVariant = "primary" | "secondary" | "accent" | "ghost" | "danger";

export function Press(props: {
  onPress?: () => void;
  disabled?: boolean;
  scale?: number;
  style?: ViewStyle;
  role?: "button" | "tab" | "switch" | "link";
  accessibilityLabel?: string;
  accessibilityState?: { selected?: boolean; checked?: boolean; disabled?: boolean; expanded?: boolean };
  hoverStyle?: ViewStyle;
  testID?: string;
  children: JSX.Element;
}) {
  return (
    <View
      testID={props.testID}
      onPress={props.onPress}
      disabled={props.disabled}
      hoverStyle={props.disabled ? undefined : (props.hoverStyle ?? { opacity: 0.86 })}
      activeStyle={props.disabled ? undefined : pressSink(props.scale).activeStyle}
      role={props.role ?? "button"}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={props.accessibilityState}
      style={[props.style ?? null, { ...pressSink().transition, opacity: props.disabled ? 0.45 : 1 }]}
      focusVisibleStyle={focusRing()}
    >
      {props.children}
    </View>
  );
}

export function Appear(props: { index?: number; flex?: boolean; children: JSX.Element }) {
  const t = createAnimatedValue(reduceMotion() ? 1 : 0);
  if (!reduceMotion()) {
    t.timing(1, { ...motion.enter, delay: Math.min(8, props.index ?? 0) * 40 });
  }
  return (
    <View
      style={{
        flex: props.flex ? 1 : undefined,
        opacity: t,
        transform: [{ translateY: t.interpolate({ inputRange: [0, 1], outputRange: [12, 0] }) }],
      }}
    >
      {props.children}
    </View>
  );
}

export function Inset(props: { gap?: number; padding?: number; style?: ViewStyle; children: JSX.Element }) {
  return (
    <View style={[{ padding: props.padding ?? density.pad, gap: props.gap ?? density.gap }, props.style ?? null]}>
      {props.children}
    </View>
  );
}

export function Well(props: { padding?: number; gap?: number; style?: ViewStyle; children: JSX.Element }) {
  return (
    <View
      style={[
        insetSurface(),
        { padding: props.padding ?? density.pad, gap: props.gap ?? density.gap },
        props.style ?? null,
      ]}
    >
      {props.children}
    </View>
  );
}

function SectionHead(props: { title: string; subtitle?: string | JSX.Element; right?: JSX.Element }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-end", justifyContent: "space-between", gap: 8, paddingHorizontal: 2 }}>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={{ fontSize: density.title, fontWeight: "600", color: colors.text }}>{props.title}</Text>
        <If when={props.subtitle !== undefined}>
          {typeof props.subtitle === "string" ? (
            <Text style={{ fontSize: density.note, color: colors.muted }}>{props.subtitle}</Text>
          ) : (
            props.subtitle
          )}
        </If>
      </View>
      <If when={props.right}>
        <View>{props.right}</View>
      </If>
    </View>
  );
}

export function Card(props: {
  title?: string;
  subtitle?: string | JSX.Element;
  right?: JSX.Element;
  flush?: boolean;
  style?: ViewStyle;
  children?: JSX.Element;
}) {
  return (
    <View style={[{ gap: 8 }, props.style ?? null]}>
      <If when={props.title}>
        <SectionHead title={props.title!} subtitle={props.subtitle} right={props.right} />
      </If>
      <View style={{ ...sectionSurface(), overflow: "hidden" }}>
        <If when={!props.flush} else={props.children}>
          <Inset>{props.children}</Inset>
        </If>
      </View>
    </View>
  );
}

export function Section(props: { title: string; note?: string; right?: JSX.Element; flush?: boolean; style?: ViewStyle; children: JSX.Element }) {
  return (
    <Card
      title={props.title}
      flush={props.flush}
      right={
        props.right ??
        (props.note ? (
          <Text style={{ fontSize: density.note, color: colors.faint, fontVariant: ["tabular-nums"] }}>{props.note}</Text>
        ) : undefined)
      }
      style={props.style}
    >
      {props.children}
    </Card>
  );
}

export function Caption(props: { label: string; note?: string }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
      <Text style={{ flex: 1, fontSize: density.body, color: colors.muted }}>{props.label}</Text>
      <If when={props.note}>
        <Text style={{ fontSize: density.note, color: colors.faint, fontVariant: ["tabular-nums"] }}>{props.note}</Text>
      </If>
    </View>
  );
}

export function Figure(props: { value: string; unit?: string; note?: string; tone?: Tone }) {
  return (
    <Text style={{ fontSize: 28, fontWeight: "600", color: colors.text, fontVariant: ["tabular-nums"], letterSpacing: -0.5 }}>
      {props.value}
      <If when={props.unit}>
        <Text style={{ fontSize: 15, fontWeight: "400", color: colors.muted }}> {props.unit}</Text>
      </If>
      <If when={props.note}>
        <Text style={{ fontSize: 13, fontWeight: "500", color: toneColor(props.tone ?? "accent") }}> {props.note}</Text>
      </If>
    </Text>
  );
}

export function Badge(props: { label: string; tone?: Tone; outline?: boolean }) {
  const tone = () => props.tone ?? "neutral";
  return (
    <View
      style={{
        paddingHorizontal: 8,
        height: 20,
        borderRadius: 10,
        justifyContent: "center",
        alignSelf: "flex-start",
        backgroundColor: props.outline ? "transparent" : tone() === "neutral" ? token("muted") : toneTint(tone()),
        borderWidth: props.outline ? 1 : 0,
        borderColor: props.outline ? toneColor(tone()) : undefined,
        transitionProperty: "colors",
        transitionDuration: 160,
      }}
    >
      <Text
        style={{
          fontSize: 11.5,
          fontWeight: "500",
          color: tone() === "neutral" ? colors.text : toneColor(tone()),
          numberOfLines: 1,
          fontVariant: ["tabular-nums"],
        }}
      >
        {props.label}
      </Text>
    </View>
  );
}

export function Status(props: { label: string; tone?: Tone }) {
  const tinted = () => props.tone != null && props.tone !== "neutral";
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <View
        style={{
          width: 7,
          height: 7,
          borderRadius: 3.5,
          backgroundColor: tinted() ? toneColor(props.tone!) : colors.faint,
          transitionProperty: "colors",
          transitionDuration: 160,
        }}
      />
      <Text
        style={{
          fontSize: 12,
          fontWeight: tinted() ? "500" : "400",
          color: tinted() ? toneColor(props.tone!) : colors.muted,
          numberOfLines: 1,
        }}
      >
        {props.label}
      </Text>
    </View>
  );
}

export function Stat(props: { label: string; value: string; tone?: Tone; width?: `${number}%`; truncate?: boolean }) {
  return (
    <View style={{ width: props.width, gap: 3, paddingVertical: 4 }}>
      <Text style={{ fontSize: 12, color: colors.muted }}>{props.label}</Text>
      <Text
        style={{
          fontSize: 15,
          color: props.tone ? toneColor(props.tone) : colors.text,
          fontVariant: ["tabular-nums"],
          numberOfLines: props.truncate ? 1 : undefined,
          paddingRight: props.truncate ? 8 : undefined,
        }}
      >
        {props.value}
      </Text>
    </View>
  );
}

export function Row(props: { first?: boolean; onPress?: () => void; style?: ViewStyle; children: JSX.Element }) {
  return (
    <View
      onPress={props.onPress}
      focusable={!!props.onPress}
      focusVisibleStyle={props.onPress ? focusRing() : undefined}
      hoverStyle={props.onPress ? { backgroundColor: alpha(colors.text, 0.04) } : undefined}
      activeStyle={props.onPress ? { backgroundColor: colors.raised } : undefined}
      style={[
        {
          minHeight: density.row,
          paddingVertical: 8,
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          borderTopWidth: props.first ? 0 : 1,
          borderTopColor: colors.line,
        },
        props.style ?? null,
      ]}
    >
      {props.children}
    </View>
  );
}

export function Spinner(props: { size: number; tint: string }) {
  return (
    <View
      style={{
        width: props.size,
        height: props.size,
        borderRadius: props.size / 2,
        borderWidth: Math.max(1.5, props.size / 8),
        borderColor: alpha(props.tint, 0.25),
        borderTopColor: props.tint,
        animationName: "spin",
        animationDuration: 800,
        animationTimingFunction: "linear",
        animationIterationCount: "infinite",
      }}
    />
  );
}

export function Button(props: {
  label: string;
  accessibilityLabel?: string;
  variant?: ButtonVariant;
  icon?: IconName;
  disabled?: boolean;
  busy?: boolean;
  flex?: number;
  size?: ButtonSize;
  selected?: boolean;
  style?: ViewStyle;
  testID?: string;
  onPress: () => void;
}) {
  const options: ButtonLookOptions = {
    size: () => props.size,
    selected: () => props.selected,
    disabled: () => props.disabled,
    busy: () => props.busy,
    style: () => (props.flex !== undefined ? { flex: props.flex, ...(props.style ?? {}) } : props.style),
  };
  const variant = () => props.variant ?? "primary";
  const look = buttonLook(variant, options);
  const glyphLook = buttonGlyph(variant, options);
  const glyph = createAnimatedValue(1);
  let shownGlyph = props.busy ? "busy" : props.icon;
  effect(() => {
    const next = props.busy ? "busy" : props.icon;
    if (next === shownGlyph) return;
    shownGlyph = next;
    if (reduceMotion()) return;
    glyph.set(0);
    glyph.spring(1, motion.control);
  });
  return (
    <BaseButton
      testID={props.testID}
      onPress={() => !props.busy && props.onPress()}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      selected={props.selected}
      {...look}
    >
      <If when={!!(props.busy || props.icon)}>
        <View
          style={{
            opacity: glyph,
            transform: [{ scale: glyph.interpolate({ inputRange: [0, 1], outputRange: [0.5, 1] }) }],
          }}
        >
          <If when={props.busy} else={<Icon name={props.icon!} size={glyphLook.size} tint={glyphLook.tint} />}>
            <Spinner size={glyphLook.size} tint={glyphLook.tint} />
          </If>
        </View>
      </If>
      <Text style={buttonLabel(variant, options)}>{props.label}</Text>
    </BaseButton>
  );
}

export function ToggleButton(props: { label: string; on: boolean; onPress: () => void; testID?: string }) {
  const look = { size: "small" as const, selected: () => props.on };
  return (
    <BaseButton
      testID={props.testID}
      onPress={props.onPress}
      selected={props.on}
      accessibilityLabel={props.label}
      {...buttonLook("secondary", { ...look, style: { gap: 6 } })}
    >
      <View
        style={{
          width: 6,
          height: 6,
          borderRadius: 3,
          backgroundColor: props.on ? colors.accent : colors.faint,
          transitionProperty: "colors",
          transitionDuration: 150,
        }}
      />
      <Text style={buttonLabel("secondary", look)}>{props.label}</Text>
    </BaseButton>
  );
}

export function ToolButton(props: {
  icon: IconName;
  label: string;
  on?: boolean;
  tone?: "danger";
  variant?: "ghost" | "secondary";
  size?: number;
  disabled?: boolean;
  testID?: string;
  onPress: () => void;
}) {
  const look = iconButtonLook({
    on: () => props.on,
    tone: props.tone,
    variant: props.variant,
    size: props.size,
    disabled: () => props.disabled,
  });
  const glyph = iconButtonGlyph({
    on: () => props.on,
    tone: props.tone,
    variant: props.variant,
    size: props.size,
  });
  return (
    <BaseButton testID={props.testID} onPress={props.onPress} disabled={props.disabled} accessibilityLabel={props.label} {...look}>
      <Icon name={props.icon} size={glyph.size} tint={glyph.tint} />
    </BaseButton>
  );
}

/** 专供 Popover / ActionMenu 使用的纯 View 触发器，由弹窗原语接管按压与锚点，避免嵌套 Button 冲突。 */
export function PopupTrigger(props: {
  label?: string;
  icon?: IconName;
  open?: boolean;
  variant?: "secondary" | "ghost";
  size?: ButtonSize;
  iconSize?: number;
  accessibilityLabel?: string;
  style?: ViewStyle;
  testID?: string;
}) {
  const variant = () => props.variant ?? "secondary";
  const btnOptions: ButtonLookOptions = {
    size: () => props.size,
    selected: () => props.open,
    style: () => props.style,
  };
  const btnLook = buttonLook(variant, btnOptions);
  const btnGlyph = buttonGlyph(variant, btnOptions);
  const iconLook = iconButtonLook({
    on: () => props.open,
    variant: props.variant,
    size: props.iconSize,
  });
  const iconGlyph = iconButtonGlyph({
    on: () => props.open,
    variant: props.variant,
    size: props.iconSize,
  });
  return (
    <If
      when={!!props.label}
      else={
        <View
          testID={props.testID}
          accessibilityLabel={props.accessibilityLabel}
          accessibilityState={props.open !== undefined ? { selected: props.open } : undefined}
          style={[iconLook.style, props.style ?? null]}
          hoverStyle={iconLook.hoverStyle}
          activeStyle={iconLook.activeStyle}
          focusVisibleStyle={iconLook.focusVisibleStyle}
        >
          <If when={!!props.icon}>
            <Icon name={props.icon!} size={iconGlyph.size} tint={iconGlyph.tint} />
          </If>
        </View>
      }
    >
      <View
        testID={props.testID}
        accessibilityLabel={props.accessibilityLabel ?? props.label}
        accessibilityState={props.open !== undefined ? { selected: props.open } : undefined}
        style={btnLook.style}
        hoverStyle={btnLook.hoverStyle}
        activeStyle={btnLook.activeStyle}
        focusVisibleStyle={btnLook.focusVisibleStyle}
      >
        <If when={!!props.icon}>
          <Icon name={props.icon!} size={btnGlyph.size} tint={btnGlyph.tint} />
        </If>
        <Text style={buttonLabel(variant, btnOptions)}>{props.label}</Text>
      </View>
    </If>
  );
}

export function RoundButton(props: {
  icon: IconName;
  label: string;
  variant?: "primary" | "secondary";
  size?: number;
  disabled?: boolean;
  testID?: string;
  onPress: () => void;
}) {
  const variant = () => props.variant ?? "primary";
  return (
    <BaseButton
      testID={props.testID}
      onPress={props.onPress}
      disabled={props.disabled}
      accessibilityLabel={props.label}
      {...roundButtonLook(variant(), { size: props.size, disabled: () => props.disabled })}
    >
      <Icon name={props.icon} {...roundButtonGlyph(variant(), props.size)} />
    </BaseButton>
  );
}

export function Toggle(props: { value: boolean; onChange: (value: boolean) => void; label?: string; disabled?: boolean; testID?: string }) {
  const look = switchLook(() => props.value);
  return (
    <BaseSwitch
      testID={props.testID}
      checked={props.value}
      disabled={props.disabled}
      onChange={({ checked }) => props.onChange(checked)}
      accessibilityLabel={props.label}
      style={{ margin: -4, padding: 4 }}
      trackClass={look.trackClass}
      trackStyle={look.trackStyle}
      thumbStyle={look.thumbStyle}
    />
  );
}

export function Segmented<T extends string>(props: {
  options: readonly { value: T; label: string; count?: number }[];
  value: T;
  onChange: (value: T) => void;
  size?: "small" | "regular";
  fill?: boolean;
  testID?: string;
}) {
  const look = segmentedLook({ size: props.size, fill: props.fill });
  return (
    <BaseTabs testID={props.testID} style={look.style} indicatorStyle={look.indicatorStyle}>
      <Each of={props.options}>
        {(option) => (
          <BaseTab
            testID={props.testID ? `${props.testID}-${option().value}` : undefined}
            selected={props.value === option().value}
            onPress={() => {
              if (option().value !== props.value) props.onChange(option().value);
            }}
            {...look.segment({ selected: () => props.value === option().value })}
          >
            <Text style={look.label(props.value === option().value)}>{option().label}</Text>
            <If when={option().count !== undefined}>
              <Text style={look.count}>{option().count}</Text>
            </If>
          </BaseTab>
        )}
      </Each>
    </BaseTabs>
  );
}

export function TabBar<T extends string>(props: {
  options: readonly { value: T; label: string; count?: number; icon?: IconName }[];
  value: T;
  onChange: (value: T) => void;
  testID?: string;
}) {
  const look = tabsLook();
  return (
    <BaseTabs testID={props.testID} style={look.style} indicatorStyle={look.indicatorStyle}>
      <Each of={props.options}>
        {(option) => (
          <BaseTab
            testID={props.testID ? `${props.testID}-${option().value}` : undefined}
            selected={props.value === option().value}
            onPress={() => {
              if (option().value !== props.value) props.onChange(option().value);
            }}
            {...look.tab({ selected: () => props.value === option().value })}
          >
            <TabTitle
              name={option().label}
              selected={props.value === option().value}
              count={option().count}
              icon={option().icon}
            />
          </BaseTab>
        )}
      </Each>
    </BaseTabs>
  );
}

export function Field(props: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  multiline?: boolean;
  masked?: boolean;
  numberOfLines?: number;
  disabled?: boolean;
  readonly?: boolean;
  invalid?: boolean;
  leading?: JSX.Element;
  trailing?: JSX.Element;
  accessibilityLabel?: string;
  style?: ViewStyle;
  inputStyle?: InputStyle;
  ref?: (r: InputRef) => void;
  onSubmit?: (text: string) => void;
  submitBehavior?: SubmitBehavior;
  onKeyPress?: (key: string) => void;
  onCompositionChange?: (composing: boolean) => void;
  testID?: string;
}) {
  const look = fieldLook({
    multiline: props.multiline,
    disabled: () => !!props.disabled,
    readonly: () => !!props.readonly,
    invalid: () => !!props.invalid,
    style: () => props.style ?? {},
  });
  return (
    <View class={look.class} style={look.style}>
      <If when={props.leading}>
        <View style={{ paddingLeft: 10 }}>{props.leading}</View>
      </If>
      <BaseInput
        testID={props.testID}
        ref={props.ref}
        value={props.value}
        placeholder={props.placeholder}
        multiline={props.multiline}
        masked={props.masked}
        disabled={props.disabled}
        readonly={props.readonly}
        accessibilityLabel={props.accessibilityLabel}
        style={[
          fieldText({ multiline: props.multiline, inWell: true }),
          props.multiline && props.numberOfLines ? { minHeight: props.numberOfLines * 19 + 14 } : null,
          props.leading ? { paddingLeft: 6 } : null,
          props.trailing ? { paddingRight: 6 } : null,
          props.inputStyle ?? null,
        ]}
        onChange={({ value }) => props.onChange(value)}
        submitBehavior={props.submitBehavior}
        onSubmit={({ text }) => props.onSubmit?.(text)}
        onKeyPress={({ key }) => props.onKeyPress?.(key)}
        onCompositionChange={({ composing }) => props.onCompositionChange?.(composing)}
      />
      <If when={props.trailing}>
        <View style={{ paddingRight: 8 }}>{props.trailing}</View>
      </If>
    </View>
  );
}

/** 用于圆角对话输入底座的无边框多行输入框，保持与外部容器一体。 */
export function ComposerInput(props: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  accessibilityLabel?: string;
  height?: number;
  submitBehavior?: SubmitBehavior;
  ref?: (ref: InputRef) => void;
  onSubmit?: (text: string) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  onCompositionChange?: (composing: boolean) => void;
  onContentSizeChange?: (size: { width: number; height: number }) => void;
  testID?: string;
}) {
  return (
    <BaseInput
      testID={props.testID}
      ref={props.ref}
      value={props.value}
      placeholder={props.placeholder}
      multiline
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      submitBehavior={props.submitBehavior ?? (platform.desktop ? "submit" : "newline")}
      style={{
        placeholderColor: colors.muted,
        caretColor: colors.accent,
        selectionColor: colors.accent,
        height: props.height ?? 40,
        fontSize: 15,
        lineHeight: 20,
        color: colors.text,
        paddingHorizontal: 10,
        paddingVertical: 10,
      }}
      onChange={({ value }) => props.onChange(value)}
      onSubmit={({ text }) => props.onSubmit?.(text)}
      onFocus={() => props.onFocus?.()}
      onBlur={() => props.onBlur?.()}
      onCompositionChange={({ composing }) => props.onCompositionChange?.(composing)}
      onContentSizeChange={({ size }) => props.onContentSizeChange?.(size)}
    />
  );
}

export function Dialog(props: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  width?: number;
  footer?: JSX.Element;
  testID?: string;
  children: JSX.Element;
}) {
  return (
    <BaseDialog
      testID={props.testID}
      open={props.open}
      animation="fade"
      accessibilityLabel={props.title}
      accessibilityDescription={props.description}
      backdropStyle={backdrop()}
      style={{ margin: "auto", width: props.width ?? 480, maxWidth: "92%" }}
      onOpenChange={({ open }) => {
        if (!open) props.onClose();
      }}
    >
      <View style={dialogCard()}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 12 }}>
          <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
            <Text style={dialogTitle()}>{props.title}</Text>
            <If when={props.description}>
              <Text style={dialogText()}>{props.description}</Text>
            </If>
          </View>
          <ToolButton icon="close" label="关闭弹窗" size={26} onPress={props.onClose} />
        </View>
        {props.children}
        <If when={props.footer}>
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, paddingTop: 4 }}>{props.footer}</View>
        </If>
      </View>
    </BaseDialog>
  );
}

export function confirmAlert(options: AlertDialogOptions) {
  return AlertDialog.show(options);
}

export interface ActionMenuItem {
  id: string;
  label: string;
  icon?: IconName;
  note?: string;
  danger?: boolean;
  checked?: boolean;
  disabled?: boolean;
  separatorBefore?: boolean;
  onSelect: () => void;
}

export function ActionMenu(props: {
  items: readonly ActionMenuItem[];
  trigger: JSX.Element;
  placement?: PopupSide;
  align?: "start" | "center" | "end";
  minWidth?: number;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const look = menuPopup({ side: props.placement ?? "bottom", minWidth: props.minWidth ?? 200 });
  return (
    <BaseMenu
      open={props.open}
      placement={props.placement ?? "bottom"}
      align={props.align ?? "end"}
      offset={6}
      onOpenChange={({ open }) => props.onOpenChange?.(open)}
      trigger={props.trigger}
      {...look}
    >
      <Each of={props.items}>
        {(entry) => (
          <>
            <If when={entry().separatorBefore}>
              <BaseMenuSeparator style={menuSeparator()} />
            </If>
            <BaseMenuItem
              disabled={entry().disabled}
              destructive={entry().danger}
              checked={entry().checked}
              onSelect={() => entry().onSelect()}
              {...menuItemLook()}
            >
              <If when={entry().icon}>
                <Icon name={entry().icon!} {...menuItemGlyph({ danger: entry().danger })} />
              </If>
              <Text style={menuItemLabel({ danger: entry().danger })}>{entry().label}</Text>
              <If when={entry().note}>
                <Text style={menuItemNote()}>{entry().note}</Text>
              </If>
            </BaseMenuItem>
          </>
        )}
      </Each>
    </BaseMenu>
  );
}

export function Popover(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: JSX.Element;
  placement?: PopupSide;
  align?: "start" | "center" | "end";
  width?: number;
  compact?: boolean;
  children: JSX.Element;
}) {
  return (
    <BasePopover
      open={props.open}
      onOpenChange={({ open }) => props.onOpenChange(open)}
      placement={props.placement ?? "top"}
      align={props.align ?? "start"}
      offset={6}
      margin={8}
      trigger={props.trigger}
    >
      <PopIn side={props.placement ?? "top"} style={popoverLook({ width: props.width, compact: props.compact })}>
        {props.children}
      </PopIn>
    </BasePopover>
  );
}

export function Tip(props: { label: string; shortcut?: string; placement?: PopupSide; delay?: number }) {
  const presence = createPresence(props.placement ?? "top");
  return (
    <BaseTooltip placement={props.placement ?? "top"} delay={props.delay} onOpen={presence.show} onClose={presence.hide}>
      <View class={tooltipLook().class} style={presence.style}>
        <Text class={tooltipText}>{props.label}</Text>
        <If when={props.shortcut}>
          <Text class={tooltipNote} style={{ fontVariant: ["tabular-nums"] }}>
            {props.shortcut}
          </Text>
        </If>
      </View>
    </BaseTooltip>
  );
}

export interface PaletteItem {
  id: string;
  label: string;
  detail?: string;
  note?: string;
  icon?: IconName;
  shortcut?: string;
  checked?: boolean;
  group: string;
  keywords?: string[];
  onSelect: () => void;
}

export function CommandPaletteModal(props: {
  open: boolean;
  onClose: () => void;
  placeholder?: string;
  items: readonly PaletteItem[];
}) {
  const commandItems = () =>
    props.items.map((item) => ({
      id: item.id,
      label: item.label,
      group: item.group,
      keywords: item.keywords,
      shortcut: item.shortcut,
      checked: item.checked,
    }));
  const byId = () => new Map(props.items.map((item) => [item.id, item]));

  return (
    <BaseDialog
      testID="command-palette-dialog"
      open={props.open}
      animation="fade"
      accessibilityLabel="快速命令面板"
      backdropStyle={backdrop()}
      style={{ margin: "auto", width: 520, maxWidth: "90%" }}
      onOpenChange={({ open }) => {
        if (!open) props.onClose();
      }}
    >
      <BaseCommand
        items={commandItems()}
        autoFocus
        placeholder={props.placeholder ?? "搜索页面、任务、待决或操作…"}
        class={commandClasses.root}
        searchBarClass={commandClasses.searchBar}
        searchClass={commandClasses.search}
        listClass={`${commandClasses.list} max-h-80`}
        groupClass={commandClasses.group}
        separatorClass={commandClasses.separator}
        itemClass={commandClasses.item}
        style={{ boxShadow: finish.menu.boxShadow }}
        searchPrefix={<Icon name="search" size={16} tint={colors.muted} />}
        empty={<CommandEmpty label="没有匹配的命令" />}
        renderGroup={(group: CommandGroup) => <CommandHeading group={group} />}
        renderItem={(entry: CommandEntry) => {
          const item = byId().get(entry.id);
          return <CommandRow entry={entry} icon={item?.icon} detail={item?.detail} note={item?.note} />;
        }}
        onSelect={({ id }) => {
          const found = byId().get(id);
          props.onClose();
          found?.onSelect();
        }}
        onCancel={() => props.onClose()}
      />
    </BaseDialog>
  );
}

export function EmptyState(props: {
  icon: IconName;
  title: string;
  description: string;
  action?: JSX.Element;
}) {
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 32, gap: 10 }}>
      <View
        style={{
          width: 44,
          height: 44,
          borderRadius: 12,
          borderCurve: "continuous",
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.raised,
          ...finish.raised,
          alignItems: "center",
          justifyContent: "center",
          marginBottom: 4,
        }}
      >
        <Icon name={props.icon} size={20} tint={colors.muted} />
      </View>
      <Text style={{ fontSize: 15, fontWeight: "600", color: colors.text, textAlign: "center" }}>{props.title}</Text>
      <Text style={{ fontSize: 13, color: colors.muted, textAlign: "center", maxWidth: 360, lineHeight: 19 }}>
        {props.description}
      </Text>
      <If when={props.action}>
        <View style={{ marginTop: 6 }}>{props.action}</View>
      </If>
    </View>
  );
}

export function WindowTitleBar(props: { style?: ViewStyle; children?: JSX.Element }) {
  if (isTerminal) return <View style={props.style}>{props.children}</View>;
  return <BaseTitleBar style={props.style}>{props.children}</BaseTitleBar>;
}

export function Logo(props: { size?: number }) {
  const s = props.size ?? 24;
  return (
    <View
      style={{
        width: s,
        height: s,
        borderRadius: Math.round(s * 0.28),
        borderCurve: "continuous",
        borderWidth: 1,
        ...finish.accent,
        alignItems: "center",
        justifyContent: "center",
        overflow: "hidden",
      }}
    >
      <Image src={isDark() ? logoDark : logoLight} style={{ width: s, height: s }} />
    </View>
  );
}
