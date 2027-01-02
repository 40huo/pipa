import type { ImChannelKind, ImIngressMode } from "@pipa/protocol";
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
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field.tsx";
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

const IM_KIND_ITEMS: Array<{ value: ImChannelKind; label: string }> = [
  { value: "feishu", label: "飞书" },
  { value: "dingtalk", label: "钉钉" },
  { value: "telegram", label: "Telegram" },
  { value: "webhook", label: "通用 Webhook" },
];

/** 按通道类型返回可选入站模式列表（Webhook vs 无公网域名模式） */
export function getIngressModeOptions(
  kind: ImChannelKind,
): Array<{ value: ImIngressMode; label: string }> {
  if (kind === "telegram") {
    return [
      { value: "webhook", label: "Webhook 回调（需公网域名）" },
      { value: "polling", label: "Long Polling 长轮询（无需公网域名）" },
    ];
  }
  if (kind === "feishu" || kind === "dingtalk") {
    return [
      { value: "webhook", label: "Webhook 回调（需公网域名）" },
      { value: "stream", label: "Stream 长连接（无需公网域名）" },
    ];
  }
  return [{ value: "webhook", label: "Webhook 回调" }];
}

export function ImChannelDialog({
  imDialogOpen,
  setImDialogOpen,
  imEditingId,
  imName,
  setImName,
  imKind,
  setImKind,
  imIngressMode,
  setImIngressMode,
  imUrl,
  setImUrl,
  imChatId,
  setImChatId,
  imAppId,
  setImAppId,
  imSecret,
  setImSecret,
  imAllowedSenders,
  setImAllowedSenders,
  saveImMutation,
}: ReturnType<typeof useStudio>["channel"]) {
  const ingressOptions = getIngressModeOptions(imKind);
  const urlPlaceholder =
    imKind === "telegram"
      ? "https://api.telegram.org/bot<TOKEN>/sendMessage"
      : imKind === "feishu"
        ? "https://open.feishu.cn/open-apis/bot/v2/hook/..."
        : imKind === "dingtalk"
          ? "https://oapi.dingtalk.com/robot/send?access_token=..."
          : "https://...";

  return (
    <Dialog open={imDialogOpen} onOpenChange={setImDialogOpen}>
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{imEditingId ? "编辑外部通道" : "添加外部推送通道"}</DialogTitle>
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
              <FieldLabel>入站接入模式</FieldLabel>
              <Select
                items={ingressOptions}
                value={imIngressMode}
                onValueChange={(v) => {
                  if (v) setImIngressMode(v);
                }}
              >
                <SelectTrigger aria-label="入站接入模式">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {ingressOptions.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <FieldDescription>
                {imIngressMode === "polling"
                  ? "使用 Telegram getUpdates 主动长轮询并持久化 offset 断点，本机或无公网 VPS 即可双向对话与卡片审批。"
                  : imIngressMode === "stream"
                    ? "主动向外建立长连接接收消息与审批卡片回调，无需公网域名与反向代理。"
                    : "需将公网回调地址指向 /hooks/feishu、/hooks/dingtalk 或 /hooks/telegram。"}
              </FieldDescription>
            </Field>

            <Field>
              <FieldLabel>
                {imKind === "telegram" ? "Bot API URL *" : "Webhook / 推送 URL *"}
              </FieldLabel>
              <Input
                value={imUrl}
                onChange={(e) => setImUrl(e.target.value)}
                placeholder={urlPlaceholder}
                className="font-mono"
                required
              />
            </Field>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel>会话 / Chat ID</FieldLabel>
                <Input
                  value={imChatId}
                  onChange={(e) => setImChatId(e.target.value)}
                  placeholder={imKind === "telegram" ? "如 123456789" : "可选，用于绑定审批会话"}
                  className="font-mono"
                />
              </Field>
              {imIngressMode === "stream" ? (
                <Field>
                  <FieldLabel>{imKind === "feishu" ? "飞书 App ID" : "钉钉 Client ID"}</FieldLabel>
                  <Input
                    value={imAppId}
                    onChange={(e) => setImAppId(e.target.value)}
                    placeholder="长连接应用标识"
                    className="font-mono"
                  />
                </Field>
              ) : null}
            </div>

            <Field>
              <FieldLabel>
                {imIngressMode === "stream"
                  ? imKind === "feishu"
                    ? "App Secret / 回调签名密钥"
                    : "Client Secret / 回调签名密钥"
                  : "签名密钥 / Secret Token"}
              </FieldLabel>
              <SecretInput
                aria-label="签名密钥"
                value={imSecret}
                onChange={(e) => setImSecret(e.target.value)}
                placeholder={imEditingId ? "留空保持原密钥不变" : "用于出站签名与交互卡片验签"}
                showLabel="显示密钥"
                hideLabel="隐藏密钥"
              />
            </Field>

            <Field>
              <FieldLabel>允许卡片审批的身份 ID（可选）</FieldLabel>
              <Input
                value={imAllowedSenders}
                onChange={(e) => setImAllowedSenders(e.target.value)}
                placeholder="多个 ID 用逗号分隔（open_id / staffId / Telegram user_id）"
                className="font-mono"
              />
              <FieldDescription>
                配置后仅白名单内的绑定身份可点击交互卡片执行 ActionGate 审批、规划采纳与任务验收。
              </FieldDescription>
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
