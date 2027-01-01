import { Button } from "@/components/ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog.tsx";
import { Field, FieldLabel } from "@/components/ui/field.tsx";
import { Input } from "@/components/ui/input.tsx";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.tsx";
import { SecretInput } from "../../components/SecretInput.tsx";
import type { useStudio } from "./useStudio.ts";

const IM_KIND_ITEMS = [
  { value: "feishu", label: "飞书" },
  { value: "dingtalk", label: "钉钉" },
  { value: "telegram", label: "Telegram" },
  { value: "webhook", label: "通用 Webhook" },
];

export function ImChannelDialog({
  imDialogOpen, setImDialogOpen, imName, setImName, imKind, setImKind, imUrl, setImUrl, imSecret,
  setImSecret, saveImMutation,
}: ReturnType<typeof useStudio>["channel"]) {
  return (
    <Dialog open={imDialogOpen} onOpenChange={setImDialogOpen}>
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>添加外部推送通道</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <form
            id="create-im-form"
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              saveImMutation.mutate();
            }}
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel>通道名称 *</FieldLabel>
                <Input
                  value={imName}
                  onChange={(e) => setImName(e.target.value)}
                  required
                />
              </Field>
              <Field>
                <FieldLabel>通道类型</FieldLabel>
                <Select
                  items={IM_KIND_ITEMS}
                  value={imKind}
                  onValueChange={(v) => {
                    if (v) setImKind(v);
                  }}
                >
                  <SelectTrigger aria-label="通道类型">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {IM_KIND_ITEMS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>
            </div>
            <Field>
              <FieldLabel>Webhook URL *</FieldLabel>
              <Input
                value={imUrl}
                onChange={(e) => setImUrl(e.target.value)}
                placeholder="https://..."
                className="font-mono"
              />
            </Field>
            <Field>
              <FieldLabel>签名密钥</FieldLabel>
              <SecretInput
                aria-label="签名密钥"
                value={imSecret}
                onChange={(e) => setImSecret(e.target.value)}
                showLabel="显示密钥"
                hideLabel="隐藏密钥"
              />
            </Field>
          </form>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>取消</DialogClose>
          <Button type="submit" form="create-im-form" loading={saveImMutation.isPending}>
            保存
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
