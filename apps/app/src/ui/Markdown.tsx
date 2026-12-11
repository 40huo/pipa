import { type JSX, type TextStyle } from "nsh";
import { TextView } from "nsh/base";
import { colors } from "./theme";

export function Markdown(props: {
  md: string;
  streaming?: boolean;
  caret?: JSX.Element;
  compact?: boolean;
}) {
  const fontSize = props.compact ? 13 : 15;
  const lineHeight = props.compact ? 19 : 22;
  const root: TextStyle = { gap: props.compact ? 8 : 12, fontSize, lineHeight, color: colors.text };
  return (
    <TextView
      markdown={props.md}
      options={{ streaming: !!props.streaming }}
      selectable
      links="open"
      codeBlockScrollbar={false}
      streamingCaret={props.caret}
      styles={{
        root,
        heading1: { fontSize: props.compact ? 17 : 20, lineHeight: props.compact ? 23 : 26 },
        heading2: { fontSize: props.compact ? 15 : 17, lineHeight: props.compact ? 20 : 22 },
        heading3: { fontSize: props.compact ? 14 : 15, lineHeight: props.compact ? 20 : 22 },
        code: { color: colors.code },
        codeBlockCode: { color: colors.code },
        link: { color: colors.accent },
      }}
      codeBlockActions={[{ id: "copy", label: "复制代码" }]}
    />
  );
}
