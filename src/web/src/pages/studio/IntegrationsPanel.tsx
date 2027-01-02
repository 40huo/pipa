import { errorMessage } from "@/lib/utils.ts";
import type { ImChannelProfile, ImIngressMode } from "@pipa/protocol";
import { Pencil, RefreshCw, Trash2 } from "lucide-react";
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

export function formatIngressModeLabel(mode?: ImIngressMode): string {
  if (mode === "polling") return "Long Polling（无公网）";
  if (mode === "stream") return "Stream 长连接（无公网）";
  return "Webhook 回调";
}

export function formatIngressStatusMeta(ch: ImChannelProfile): {
  label: string;
  dotClass: string;
  variant: "outline" | "secondary" | "success" | "warning" | "error";
  detail?: string;
} {
  const mode = ch.ingressMode ?? "webhook";
  const st = ch.runtimeStatus;
  if (!ch.enabled || st?.state === "stopped") {
    return { label: "已停用", dotClass: "bg-muted-foreground/50", variant: "secondary" };
  }
  if (mode === "webhook" || st?.state === "webhook") {
    return { label: "Webhook 就绪", dotClass: "bg-sky-500", variant: "outline" };
  }
  if (st?.state === "connected") {
    return {
      label: mode === "polling" ? "轮询运行中" : "长连接在线",
      dotClass: "bg-emerald-500",
      variant: "success",
      detail: st.cursor ? `offset=${st.cursor}` : undefined,
    };
  }
  if (st?.state === "connecting") {
    return { label: "连接中", dotClass: "bg-amber-500", variant: "warning" };
  }
  if (st?.state === "reconnecting") {
    return {
      label: `重连中${st.reconnectAttempts > 0 ? ` (${st.reconnectAttempts})` : ""}`,
      dotClass: "bg-amber-500",
      variant: "warning",
      detail: st.lastError ?? undefined,
    };
  }
  if (st?.state === "error") {
    return {
      label: "连接异常",
      dotClass: "bg-red-500",
      variant: "error",
      detail: st.lastError ?? undefined,
    };
  }
  return { label: "待启动", dotClass: "bg-muted-foreground/50", variant: "outline" };
}

export function IntegrationsPanel({
  qc,
  imQuery,
  notificationPolicyQuery,
  showNotice,
  openCreateImDialog,
  openEditImDialog,
}: ReturnType<typeof useStudio>["integrations"]) {
  return (
    <div className="flex flex-col gap-6">
      <NotificationPolicyPanel
        policy={notificationPolicyQuery.data}
        isLoading={notificationPolicyQuery.isLoading}
        onNotice={showNotice}
      />
      <div className="flex flex-col gap-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">IM 推送与交互审批通道</h2>
          <Button
            variant="outline"
            size="xs"
            onClick={() => void qc.invalidateQueries({ queryKey: qk.im() })}
          >
            <RefreshCw />
            <span>刷新连接状态</span>
          </Button>
        </div>
        {(imQuery.data ?? []).length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>暂无外部通道</EmptyTitle>
              <EmptyDescription>
                配置飞书、钉钉或 Telegram 通道（支持 Webhook 或无需公网域名的 Long Polling / Stream 长连接），在手机端一键完成审批卡片操作。
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="outline" onClick={() => openCreateImDialog()}>
                添加通道
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <Frame>
            <FramePanel className="divide-y divide-border p-0">
              {(imQuery.data ?? []).map((ch) => {
                const statusMeta = formatIngressStatusMeta(ch);
                return (
                  <div
                    key={ch.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                  >
                    <div className="flex min-w-0 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-foreground">{ch.name}</span>
                        <Badge size="sm" variant="outline">
                          {ch.kind}
                        </Badge>
                        <Badge size="sm" variant="secondary">
                          {formatIngressModeLabel(ch.ingressMode)}
                        </Badge>
                        <Badge size="sm" variant={statusMeta.variant}>
                          <span
                            aria-hidden="true"
                            className={`mr-1 inline-block size-1.5 rounded-full ${statusMeta.dotClass}`}
                          />
                          {statusMeta.label}
                        </Badge>
                      </div>
                      <div className="truncate font-mono text-xs text-muted-foreground">
                        {ch.endpointUrl}
                        {ch.chatId ? ` · chat=${ch.chatId}` : ""}
                        {statusMeta.detail ? ` · ${statusMeta.detail}` : ""}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`编辑通道 ${ch.name}`}
                        onClick={() => openEditImDialog(ch)}
                      >
                        <Pencil />
                      </Button>
                      <Button
                        variant="outline"
                        size="xs"
                        onClick={async () => {
                          try {
                            await rpcCall("im.test", { id: ch.id });
                            showNotice("success", `通道「${ch.name}」测试消息已送达`);
                          } catch (err) {
                            showNotice("danger", errorMessage(err));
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
                );
              })}
            </FramePanel>
          </Frame>
        )}
      </div>
    </div>
  );
}
