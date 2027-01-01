// 密钥/令牌输入框（基于 Coss InputGroup + 显隐切换按钮）
import { Eye, EyeOff } from "lucide-react";
import type { ComponentProps } from "react";
import { useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group.tsx";

interface SecretInputProps extends Omit<ComponentProps<typeof InputGroupInput>, "type"> {
  showLabel?: string;
  hideLabel?: string;
}

export function SecretInput({
  showLabel = "显示",
  hideLabel = "隐藏",
  ...props
}: SecretInputProps) {
  const [visible, setVisible] = useState(false);

  return (
    <InputGroup>
      <InputGroupInput type={visible ? "text" : "password"} {...props} />
      <InputGroupAddon align="inline-end">
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={visible ? hideLabel : showLabel}
          onClick={() => setVisible((v) => !v)}
        >
          {visible ? <EyeOff /> : <Eye />}
        </Button>
      </InputGroupAddon>
    </InputGroup>
  );
}
