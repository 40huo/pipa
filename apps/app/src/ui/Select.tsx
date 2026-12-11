import { signal, type ViewStyle } from "nsh";
import { Select as BaseSelect, type SelectEntry } from "nsh/base";
import { type IconName } from "./icons";
import { ListboxEmpty, listboxProps, OptionRow, Picker } from "./looks";

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  detail?: string;
  note?: string;
  disabled?: boolean;
}

export function Select<T extends string = string>(props: {
  options: readonly SelectOption<T>[];
  value: T | null;
  onChange: (value: T) => void;
  placeholder?: string;
  disabled?: boolean;
  invalid?: boolean;
  icon?: IconName;
  kind?: "field" | "outline";
  accessibilityLabel?: string;
  style?: ViewStyle;
  testID?: string;
}) {
  const open = signal(false);
  const byValue = () => {
    const map = new Map<string, SelectOption<T>>();
    for (const o of props.options) map.set(o.value, o);
    return map;
  };
  const current = () => (props.value !== null ? byValue().get(props.value) : undefined);

  return (
    <BaseSelect
      testID={props.testID}
      items={props.options.map((o) => ({ value: o.value, title: o.label, disabled: o.disabled }))}
      value={props.value}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      onOpenChange={({ open: next }) => open.set(next)}
      onChange={({ value }) => {
        if (typeof value === "string") props.onChange(value as T);
      }}
      {...listboxProps()}
      trigger={() => (
        <Picker
          title={current()?.label ?? props.placeholder ?? "请选择"}
          open={open()}
          disabled={props.disabled}
          invalid={props.invalid}
          placeholder={!current()}
          icon={props.icon}
          kind={props.kind}
          style={props.style}
        />
      )}
      renderItem={(item: SelectEntry) => {
        const opt = byValue().get(item.value);
        return <OptionRow item={item} note={opt?.note} detail={opt?.detail} />;
      }}
      empty={<ListboxEmpty label="暂无可选项" />}
    />
  );
}
