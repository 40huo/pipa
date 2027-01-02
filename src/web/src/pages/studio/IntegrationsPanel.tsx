import { errorMessage } from "@/lib/utils.ts";
import { Trash2 } from "lucide-react";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty.tsx";
import { Frame, FramePanel } from "@/components/ui/frame.tsx";
import { NotificationPolicyPanel } from "../../components/studio/NotificationPolicyPanel.tsx";
import { qk } from "../../lib/query.ts";
import { rpcCall } from "../../lib/rpc.ts";
import type { useStudio } from "./useStudio.ts";

export function IntegrationsPanel({
  qc, imQuery, notificationPolicyQuery, showNotice, setImDialogOpen,
}: ReturnType<typeof useStudio>["integrations"]) {
  return (
    <div className="flex flex-col gap-6">
      <NotificationPolicyPanel
        policy={notificationPolicyQuery.data}
        isLoading={notificationPolicyQuery.isLoading}
        onNotice={showNotice}
      />
      <div className="flex flex-col gap-4">
        <h2 className="text-sm font-semibold text-foreground">IM 推送通道</h2>
      {(imQuery.data ?? []).length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>暂无外部通道</EmptyTitle>
            <EmptyDescription>
              配置飞书、钉钉或 Telegram Webhook 以接收审批提醒与汇报通知。
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button variant="outline" onClick={() => setImDialogOpen(true)}>
              添加通道
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <Frame>
          <FramePanel className="divide-y divide-border p-0">
            {(imQuery.data ?? []).map((ch) => (
              <div
                key={ch.id}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-foreground">{ch.name}</span>
                    <Badge size="sm" variant="outline">
                      {ch.kind}
                    </Badge>
                  </div>
                  <div className="truncate font-mono text-xs text-muted-foreground">
                    {ch.endpointUrl}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={async () => {
                      try {
                        await rpcCall("im.test", { id: ch.id });
                        showNotice("success", `通道「${ch.name}」测试消息已送达`);
                      } catch (err) {
                        showNotice(
                          "danger",
                          errorMessage(err),
                        );
                      }
                    }}
                  >
                    测试发送
                  </Button>
                  <AlertDialog>
                    <AlertDialogTrigger
                      render={
                        <Button variant="ghost" size="icon-xs" aria-label="删除通道" />
                      }
                    >
                      <Trash2 />
                    </AlertDialogTrigger>
                    <AlertDialogPopup>
                      <AlertDialogHeader>
                        <AlertDialogTitle>删除通道「{ch.name}」？</AlertDialogTitle>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogClose render={<Button variant="outline" />}>
                          取消
                        </AlertDialogClose>
                        <AlertDialogClose
                          render={
                            <Button
                              variant="destructive"
                              onClick={async () => {
                                await rpcCall("im.delete", { id: ch.id }, { mutate: true });
                                await qc.invalidateQueries({ queryKey: qk.im() });
                              }}
                            />
                          }
                        >
                          删除
                        </AlertDialogClose>
                      </AlertDialogFooter>
                    </AlertDialogPopup>
                  </AlertDialog>
                </div>
              </div>
            ))}
          </FramePanel>
        </Frame>
      )}
      </div>
    </div>
  );
}
