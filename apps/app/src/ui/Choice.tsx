import { type JSX, Text, View, type ViewStyle } from "nsh";
import { Checkbox as BaseCheckbox, Radio as BaseRadio, RadioGroup as BaseRadioGroup } from "nsh/base";
import {
  checkboxLook,
  CheckboxMark,
  type CheckboxMarkKind,
  choiceTileLook,
  controlSize,
  listRow,
  RadioRing,
  RowDivider,
} from "./looks";
import { colors } from "./theme";

export function CheckboxRow(props: {
  label: string;
  detail?: string;
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  first?: boolean;
  strong?: boolean;
  onChange: (checked: boolean) => void;
  testID?: string;
}) {
  const mark = (): CheckboxMarkKind => (props.indeterminate ? "dash" : props.checked ? "check" : null);
  return (
    <BaseCheckbox
      testID={props.testID}
      class="group"
      checked={props.checked}
      indeterminate={props.indeterminate}
      disabled={props.disabled}
      onChange={({ checked }) => props.onChange(checked)}
      {...listRow({ first: props.first, disabled: () => props.disabled })}
      {...checkboxLook({ disabled: () => props.disabled })}
      indicator={<CheckboxMark mark={mark()} />}
    >
      <RowDivider show={!props.first} />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={{ fontSize: controlSize.label, fontWeight: props.strong ? "600" : "400", color: colors.text }}>
          {props.label}
        </Text>
        <If when={props.detail}>
          <Text style={{ fontSize: controlSize.detail, color: colors.muted }}>{props.detail}</Text>
        </If>
      </View>
    </BaseCheckbox>
  );
}

export function RadioGroup(props: {
  axis?: "horizontal" | "vertical";
  style?: ViewStyle;
  accessibilityLabel?: string;
  children?: JSX.Element;
}) {
  return (
    <BaseRadioGroup
      axis={props.axis}
      style={props.style}
      accessibilityLabel={props.accessibilityLabel}
    >
      {props.children}
    </BaseRadioGroup>
  );
}

export function RadioRow(props: {
  label: string;
  detail?: string;
  selected: boolean;
  onSelect: () => void;
  disabled?: boolean;
  first?: boolean;
  testID?: string;
}) {
  return (
    <BaseRadio
      testID={props.testID}
      class="group"
      checked={props.selected}
      disabled={props.disabled}
      onChange={({ checked }) => {
        if (checked) props.onSelect();
      }}
      {...listRow({ first: props.first, disabled: () => props.disabled })}
    >
      <RowDivider show={!props.first} />
      <RadioRing on={props.selected} disabled={props.disabled} />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={{ fontSize: controlSize.label, color: colors.text }}>{props.label}</Text>
        <If when={props.detail}>
          <Text style={{ fontSize: controlSize.detail, color: colors.muted }}>{props.detail}</Text>
        </If>
      </View>
    </BaseRadio>
  );
}

export function ChoiceCard(props: {
  title: string;
  detail?: string;
  selected: boolean;
  onSelect: () => void;
  disabled?: boolean;
  testID?: string;
}) {
  return (
    <BaseRadio
      testID={props.testID}
      class="group"
      checked={props.selected}
      disabled={props.disabled}
      onChange={({ checked }) => {
        if (checked) props.onSelect();
      }}
      {...choiceTileLook(() => props.selected, { disabled: () => props.disabled })}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <Text style={{ fontSize: 13, fontWeight: "600", color: colors.text }}>{props.title}</Text>
          <If when={props.detail}>
            <Text style={{ fontSize: 12, color: colors.muted, lineHeight: 17 }}>{props.detail}</Text>
          </If>
        </View>
        <RadioRing on={props.selected} disabled={props.disabled} />
      </View>
    </BaseRadio>
  );
}
