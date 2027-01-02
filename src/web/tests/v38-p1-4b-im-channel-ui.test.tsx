import { expect, test } from "bun:test";
import type { ImChannelProfile, NotificationPolicy } from "@pipa/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { getIngressModeOptions } from "../src/pages/studio/ImChannelDialog.tsx";
import {
  formatIngressModeLabel,
  formatIngressStatusMeta,
  IntegrationsPanel,
} from "../src/pages/studio/IntegrationsPanel.tsx";

const defaultPolicy: NotificationPolicy = {
  quietHoursEnabled: false,
  quietHoursStart: "23:00",
  quietHoursEnd: "08:00",
  quietHoursTimezone: "Asia/Shanghai",
  suppressImWhenWebActive: true,
  typingYieldTtlMs: 15_000,
  updatedAt: 1000,
};

test("getIngressModeOptions 按通道类型提供 Webhook 与无公网接入模式切换", () => {
  expect(getIngressModeOptions("telegram").map((o) => o.value)).toEqual(["webhook", "polling"]);
  expect(getIngressModeOptions("feishu").map((o) => o.value)).toEqual(["webhook", "stream"]);
  expect(getIngressModeOptions("dingtalk").map((o) => o.value)).toEqual(["webhook", "stream"]);
  expect(getIngressModeOptions("webhook").map((o) => o.value)).toEqual(["webhook"]);

  expect(formatIngressModeLabel("webhook")).toContain("Webhook");
  expect(formatIngressModeLabel("polling")).toContain("Long Polling");
  expect(formatIngressModeLabel("stream")).toContain("Stream");
});

test("IntegrationsPanel 渲染 Webhook vs 无公网模式标签与实时连接状态指示", () => {
  const channels: ImChannelProfile[] = [
    {
      id: "ch-tg",
      name: "手机 Telegram",
      kind: "telegram",
      endpointUrl: "https://api.telegram.org/bottest/sendMessage",
      chatId: "8888",
      hasSecret: true,
      secretHint: "tg***",
      enabled: true,
      ingressMode: "polling",
      ingressCursor: "501",
      runtimeStatus: {
        channelId: "ch-tg",
        kind: "telegram",
        ingressMode: "polling",
        state: "connected",
        lastEventAt: 2000,
        lastError: null,
        reconnectAttempts: 0,
        cursor: "501",
      },
      updatedAt: 1000,
    },
    {
      id: "ch-fs",
      name: "飞书长连接",
      kind: "feishu",
      endpointUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/abc",
      chatId: "oc_1",
      hasSecret: true,
      secretHint: "fs***",
      enabled: true,
      ingressMode: "stream",
      appId: "cli_123",
      runtimeStatus: {
        channelId: "ch-fs",
        kind: "feishu",
        ingressMode: "stream",
        state: "reconnecting",
        lastEventAt: null,
        lastError: "socket closed",
        reconnectAttempts: 2,
      },
      updatedAt: 1000,
    },
    {
      id: "ch-dt",
      name: "钉钉公网回调",
      kind: "dingtalk",
      endpointUrl: "https://oapi.dingtalk.com/robot/send?access_token=abc",
      chatId: "",
      hasSecret: true,
      secretHint: "dt***",
      enabled: true,
      ingressMode: "webhook",
      runtimeStatus: {
        channelId: "ch-dt",
        kind: "dingtalk",
        ingressMode: "webhook",
        state: "webhook",
        lastEventAt: null,
        lastError: null,
        reconnectAttempts: 0,
      },
      updatedAt: 1000,
    },
  ];

  expect(formatIngressStatusMeta(channels[0]!).label).toBe("轮询运行中");
  expect(formatIngressStatusMeta(channels[1]!).label).toBe("重连中 (2)");
  expect(formatIngressStatusMeta(channels[2]!).label).toBe("Webhook 就绪");

  const qc = new QueryClient();
  const html = renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntegrationsPanel
        qc={qc}
        imQuery={{ data: channels, isLoading: false } as never}
        notificationPolicyQuery={{ data: defaultPolicy, isLoading: false } as never}
        showNotice={() => {}}
        setImDialogOpen={() => {}}
        openCreateImDialog={() => {}}
        openEditImDialog={() => {}}
      />
    </QueryClientProvider>,
  );

  expect(html).toContain("IM 推送与交互审批通道");
  expect(html).toContain("Long Polling（无公网）");
  expect(html).toContain("轮询运行中");
  expect(html).toContain("offset=501");
  expect(html).toContain("Stream 长连接（无公网）");
  expect(html).toContain("重连中 (2)");
  expect(html).toContain("Webhook 回调");
  expect(html).toContain("Webhook 就绪");
});
