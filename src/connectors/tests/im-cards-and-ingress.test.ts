import { describe, expect, test } from "bun:test";
import type { ActionGate, InboxPlan, ImIngressRuntimeStatus, Task } from "@pipa/protocol";
import type { StoredImChannel } from "@pipa/core";
import {
  buildActionGateCard,
  buildInboxPlanCard,
  buildTaskReviewCard,
  decodeImCardCallbackData,
  encodeImCardCallbackData,
  ImStreamClient,
  normalizeDingtalkCardCallback,
  normalizeFeishuCardCallback,
  normalizeTelegramCallbackQuery,
  sendImPush,
  TelegramPollingClient,
  type ImCardCallbackEvent,
  type ImStreamSocket,
  type ImStreamTransportFactory,
} from "../src/index.ts";

function makeChannel(overrides: Partial<StoredImChannel>): StoredImChannel {
  return {
    id: "ch-1",
    name: "Test Channel",
    kind: "feishu",
    endpointUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/test",
    chatId: "chat-1",
    secret: "sec-123",
    hasSecret: true,
    secretHint: "sec***",
    enabled: true,
    ingressMode: "webhook",
    appId: "",
    allowedSenderIds: [],
    ingressCursor: null,
    updatedAt: 1000,
    ...overrides,
  };
}

class MockStreamSocket implements ImStreamSocket {
  readonly sent: string[] = [];
  closed = false;
  private openCb?: () => void;
  private msgCb?: (data: string | Uint8Array) => void;
  private closeCb?: (ev: { code?: number; reason?: string }) => void;
  private errorCb?: (err: unknown) => void;

  send(data: string | Uint8Array): void {
    this.sent.push(typeof data === "string" ? data : new TextDecoder().decode(data));
  }
  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closeCb?.({ code, reason });
  }
  onOpen(cb: () => void): void {
    this.openCb = cb;
  }
  onMessage(cb: (data: string | Uint8Array) => void): void {
    this.msgCb = cb;
  }
  onClose(cb: (ev: { code?: number; reason?: string }) => void): void {
    this.closeCb = cb;
  }
  onError(cb: (err: unknown) => void): void {
    this.errorCb = cb;
  }

  emitOpen(): void {
    this.openCb?.();
  }
  emitMessage(payload: unknown): void {
    this.msgCb?.(typeof payload === "string" ? payload : JSON.stringify(payload));
  }
  emitClose(code = 1006, reason = "network_lost"): void {
    this.closed = true;
    this.closeCb?.({ code, reason });
  }
  emitError(err: unknown): void {
    this.errorCb?.(err);
  }
}

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("waitFor timeout");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("@pipa/connectors P1-4b：三端交互卡片、回调解析与无公网入站客户端", () => {
  test("三类交互卡片载荷组装、Telegram 64B 回调编码与纯文本降级兼容", async () => {
    const scopedGate: ActionGate = {
      id: "01JABCDEFGHJKMNPQRSTVWXYZ1",
      projectId: "proj-1",
      focusId: "run:r1",
      businessTaskId: "task-1",
      toolName: "http_request",
      scopeFingerprint: "http:POST:https://api.example.com",
      scopeSummary: "HTTP POST https://api.example.com",
      kind: "approve",
      title: "HTTP POST https://api.example.com/deploy",
      preview: "触发预发环境部署请求",
      payloadJson: "{}",
      payloadHash: "a1b2c3d4e5f60718293a4b5c6d7e8f901234567890abcdef1234567890abcdef",
      goalRevision: 1,
      snapshotHash: null,
      status: "pending",
      resolution: null,
      createdAt: 1000,
      resolvedAt: null,
    };

    const gateCard = buildActionGateCard(scopedGate);
    expect(gateCard.buttons.map((b) => b.action)).toEqual([
      "gate.approve_once",
      "gate.approve_task_similar",
      "gate.reject",
    ]);
    for (const btn of gateCard.buttons) {
      const encoded = encodeImCardCallbackData(btn);
      expect(new TextEncoder().encode(encoded).length).toBeLessThanOrEqual(64);
      const decoded = decodeImCardCallbackData(encoded);
      expect(decoded?.action).toBe(btn.action);
      expect(decoded?.targetId).toBe(scopedGate.id);
      expect(scopedGate.payloadHash.startsWith(decoded?.payloadHash ?? "")).toBe(true);
    }

    // 无法派生范围的 ActionGate 不展示「本任务同类允许」按钮
    const unscopedCard = buildActionGateCard({
      ...scopedGate,
      businessTaskId: null,
      scopeFingerprint: null,
      scopeSummary: null,
    });
    expect(unscopedCard.buttons.map((b) => b.action)).toEqual([
      "gate.approve_once",
      "gate.reject",
    ]);

    // inbox_plan 与 task_review 卡片
    const planCard = buildInboxPlanCard({
      id: "plan-001",
      title: "今日规划",
      status: "draft",
      planDate: "2027-01-02",
      summaryMd: "汇总 2 条收件箱线索",
      proposedActions: [
        { id: "a1", title: "修复登录态", inboxItemIds: ["i1"], reason: "高优", needsHumanDecision: true },
        { id: "a2", title: "补齐单测", inboxItemIds: ["i2"], reason: "回归保障", needsHumanDecision: true },
      ],
      createdByThreadId: "concierge",
      createdAt: 1000,
      updatedAt: 1000,
    } as InboxPlan);
    expect(planCard.buttons.map((b) => b.action)).toEqual([
      "inbox_plan.promote_all",
      "inbox_plan.dismiss",
    ]);

    const taskCard = buildTaskReviewCard({
      id: "task-review-1",
      projectId: "proj-1",
      title: "完成 IM 卡片开发",
      status: "in_review",
      docUri: "bb://tasks/1.md",
      requestText: "补齐审批卡片",
      note: "已通过全部检查",
      roleId: null,
      outcomeAt: null,
      createdAt: 1000,
      updatedAt: 1000,
    } as Task);
    expect(taskCard.buttons.map((b) => b.action)).toEqual([
      "task.approve_done",
      "task.request_redo",
    ]);

    // 三端出站载荷验证（含纯文本降级）
    const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      captured.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 7788 } }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const pushMsg = {
      title: `需要确认：${scopedGate.title}`,
      body: scopedGate.preview,
      urgency: "normal" as const,
      gateId: scopedGate.id,
      payloadHash: scopedGate.payloadHash,
      card: gateCard,
    };

    // 1. 飞书交互卡片
    await sendImPush(makeChannel({ kind: "feishu" }), pushMsg, mockFetch, 1_700_000_000_000);
    expect(captured[0]?.body.msg_type).toBe("interactive");
    expect(captured[0]?.body.sign).toBeTruthy();
    expect((captured[0]?.body.card as { elements?: unknown[] })?.elements?.length).toBeGreaterThanOrEqual(2);

    // 2. 钉钉 ActionCard
    await sendImPush(
      makeChannel({
        kind: "dingtalk",
        endpointUrl: "https://oapi.dingtalk.com/robot/send?access_token=dt-tok",
      }),
      pushMsg,
      mockFetch,
      1_700_000_000_000,
    );
    expect(captured[1]?.url).toContain("sign=");
    expect(captured[1]?.body.msgtype).toBe("actionCard");
    expect(
      ((captured[1]?.body.actionCard as { btns?: unknown[] })?.btns ?? []).length,
    ).toBe(3);

    // 3. Telegram Inline Keyboard
    const tgRes = await sendImPush(
      makeChannel({
        kind: "telegram",
        endpointUrl: "https://api.telegram.org/bottest/sendMessage",
        chatId: "9988",
      }),
      pushMsg,
      mockFetch,
      1_700_000_000_000,
    );
    expect(tgRes.externalRef).toBe("telegram:9988:7788");
    const kb = (
      captured[2]?.body.reply_markup as { inline_keyboard?: Array<Array<{ callback_data: string }>> }
    )?.inline_keyboard;
    expect(kb?.flat()).toHaveLength(3);

    // 4. 显式纯文本降级兼容
    await sendImPush(makeChannel({ kind: "feishu" }), pushMsg, mockFetch, 1_700_000_000_000, {
      plainTextFallback: true,
    });
    expect(captured[3]?.body.msg_type).toBe("text");
    expect((captured[3]?.body.content as { text?: string })?.text).toContain("需要确认");
  });

  test("三端交互卡片回调归一化解析（飞书 v2 / 钉钉 / Telegram callback_query）", () => {
    const cbData = encodeImCardCallbackData({
      action: "gate.approve_task_similar",
      targetId: "gate-99",
      payloadHash: "1234567890abcdef",
    });

    const fsCb = normalizeFeishuCardCallback({
      schema: "2.0",
      header: { event_id: "ev-card-1", event_type: "card.action.trigger" },
      event: {
        operator: { open_id: "ou_human_1" },
        context: { open_chat_id: "oc_chat_1", open_message_id: "om_msg_1" },
        action: {
          tag: "button",
          value: { action: "gate.approve_once", targetId: "gate-99", payloadHash: "1234567890abcdef" },
        },
      },
    });
    expect(fsCb?.channelKind).toBe("feishu");
    expect(fsCb?.action).toBe("gate.approve_once");
    expect(fsCb?.senderId).toBe("ou_human_1");
    expect(fsCb?.chatId).toBe("oc_chat_1");

    const dtCb = normalizeDingtalkCardCallback({
      eventId: "dt-cb-1",
      outTrackId: "track-1",
      senderStaffId: "staff-1",
      conversationId: "cid-1",
      content: JSON.stringify({
        cardPrivateData: {
          params: { cb: cbData },
        },
      }),
    });
    expect(dtCb?.channelKind).toBe("dingtalk");
    expect(dtCb?.action).toBe("gate.approve_task_similar");
    expect(dtCb?.targetId).toBe("gate-99");
    expect(dtCb?.senderId).toBe("staff-1");

    const tgCb = normalizeTelegramCallbackQuery({
      update_id: 501,
      callback_query: {
        id: "cq-501",
        from: { id: 4242, username: "boss" },
        message: { message_id: 88, chat: { id: 9988 }, text: "审批内容" },
        data: cbData,
      },
    });
    expect(tgCb?.channelKind).toBe("telegram");
    expect(tgCb?.callbackId).toBe("cq-501");
    expect(tgCb?.action).toBe("gate.approve_task_similar");
    expect(tgCb?.senderId).toBe("4242");
    expect(tgCb?.chatId).toBe("9988");
    expect(tgCb?.messageId).toBe("88");
  });

  test("TelegramPollingClient：断点续传 offset、文本与按钮回调、指数退避与优雅停机取消", async () => {
    const channel = makeChannel({
      id: "tg-poll-1",
      kind: "telegram",
      ingressMode: "polling",
      endpointUrl: "https://api.telegram.org/bottest-token/sendMessage",
      chatId: "9988",
      ingressCursor: "100",
    });

    const savedOffsets: number[] = [];
    const seenMessages: string[] = [];
    const seenCallbacks: ImCardCallbackEvent[] = [];
    const seenOffsetsSent: Array<number | undefined> = [];
    let callCount = 0;

    const cbCode = encodeImCardCallbackData({
      action: "task.approve_done",
      targetId: "task-77",
    });

    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { offset?: number };
      seenOffsetsSent.push(body.offset);

      // 第 1 次模拟短暂网络失败，验证指数退避重连
      if (callCount === 1) {
        throw new Error("simulated network timeout");
      }
      // 第 2 次返回 1 条文本消息 + 1 条 callback_query
      if (callCount === 2) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: [
              {
                update_id: 100,
                message: {
                  message_id: 10,
                  chat: { id: 9988 },
                  from: { id: 4242, username: "boss" },
                  text: "/status",
                },
              },
              {
                update_id: 101,
                callback_query: {
                  id: "cq-101",
                  from: { id: 4242, username: "boss" },
                  message: { message_id: 11, chat: { id: 9988 }, text: "待审任务" },
                  data: cbCode,
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      // 第 3 次挂起等待 AbortSignal，验证 stop() 立即取消优雅退出
      return await new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        sig?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    }) as unknown as typeof fetch;

    const statuses: ImIngressRuntimeStatus[] = [];
    const client = new TelegramPollingClient({
      channel,
      fetchImpl: mockFetch,
      pollTimeoutSec: 1,
      baseBackoffMs: 15,
      maxBackoffMs: 50,
      onSaveOffset: (offset) => {
        savedOffsets.push(offset);
      },
      onMessage: (signal) => {
        seenMessages.push(signal.body);
      },
      onCardCallback: (cb) => {
        seenCallbacks.push(cb);
      },
      onStatusChange: (s) => statuses.push(s),
    });

    client.start();
    await waitFor(() => callCount >= 3);

    expect(seenOffsetsSent[0]).toBe(100);
    expect(seenOffsetsSent[1]).toBe(100);
    expect(seenOffsetsSent[2]).toBe(102);
    expect(savedOffsets).toEqual([101, 102]);
    expect(seenMessages).toEqual(["/status"]);
    expect(seenCallbacks).toHaveLength(1);
    expect(seenCallbacks[0]?.action).toBe("task.approve_done");
    expect(statuses.some((s) => s.state === "reconnecting")).toBe(true);
    expect(client.getStatus().state).toBe("connected");
    expect(client.getOffset()).toBe(102);

    await client.stop();
    expect(client.getStatus().state).toBe("stopped");
  });

  test("ImStreamClient（钉钉 / 飞书长连接）：协议握手、Ping/Callback ACK 与断线自动重连", async () => {
    const dtChannel = makeChannel({
      id: "dt-stream-1",
      kind: "dingtalk",
      ingressMode: "stream",
      endpointUrl: "https://oapi.dingtalk.com/robot/send?access_token=abc",
      appId: "dt-client-id",
      secret: "dt-client-secret",
    });

    const sockets: MockStreamSocket[] = [];
    const connectedUrls: string[] = [];
    const transport: ImStreamTransportFactory = (url) => {
      connectedUrls.push(url);
      const s = new MockStreamSocket();
      sockets.push(s);
      setTimeout(() => s.emitOpen(), 5);
      return s;
    };

    const mockFetch = (async (url: string | URL | Request) => {
      if (String(url).includes("api.dingtalk.com/v1.0/gateway/connections/open")) {
        return new Response(
          JSON.stringify({ endpoint: "wss://wss-goofish.dingtalk.test/connect", ticket: "tk_123" }),
          { status: 200 },
        );
      }
      if (String(url).includes("open.feishu.cn/callback/ws/endpoint")) {
        return new Response(
          JSON.stringify({ code: 0, data: { URL: "wss://ws.feishu.test/v2", ClientConfig: { PingInterval: 60 } } }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const callbacks: ImCardCallbackEvent[] = [];
    const dtClient = new ImStreamClient({
      channel: dtChannel,
      fetchImpl: mockFetch,
      transport,
      baseBackoffMs: 15,
      maxBackoffMs: 60,
      onMessage: () => {},
      onCardCallback: (cb) => {
        callbacks.push(cb);
        return { ok: true, message: "已批准" };
      },
    });

    dtClient.start();
    await waitFor(() => dtClient.getStatus().state === "connected");
    expect(connectedUrls[0]).toBe("wss://wss-goofish.dingtalk.test/connect?ticket=tk_123");

    // 1. 收到钉钉 SYSTEM ping 帧应立即 ACK
    sockets[0]!.emitMessage({
      specVersion: "1.0",
      type: "SYSTEM",
      headers: { topic: "ping", messageId: "m-ping-1" },
      data: JSON.stringify({ opaque: "xyz" }),
    });
    await waitFor(() => sockets[0]!.sent.length >= 1);
    const pingAck = JSON.parse(sockets[0]!.sent[0]!) as { code: number; headers: { messageId: string } };
    expect(pingAck.code).toBe(200);
    expect(pingAck.headers.messageId).toBe("m-ping-1");

    // 2. 收到钉钉互动卡片回调并回传处理后 ACK
    sockets[0]!.emitMessage({
      specVersion: "1.0",
      type: "CALLBACK",
      headers: { topic: "/v1.0/card/instances/callback", messageId: "m-card-1" },
      data: JSON.stringify({
        eventId: "dt-ev-1",
        senderStaffId: "staff-9",
        conversationId: "cid-9",
        content: JSON.stringify({
          cardPrivateData: {
            params: { action: "inbox_plan.promote_all", targetId: "plan-8" },
          },
        }),
      }),
    });
    await waitFor(() => sockets[0]!.sent.length >= 2);
    expect(callbacks).toHaveLength(1);
    expect(callbacks[0]?.action).toBe("inbox_plan.promote_all");
    const cardAck = JSON.parse(sockets[0]!.sent[1]!) as { code: number; data: string };
    expect(cardAck.code).toBe(200);
    expect(JSON.parse(cardAck.data).message).toBe("已批准");

    // 3. 模拟链路断开，验证自动重连成功
    sockets[0]!.emitClose(1006, "broken_pipe");
    await waitFor(() => sockets.length >= 2 && dtClient.getStatus().state === "connected");
    expect(sockets).toHaveLength(2);
    await dtClient.stop();
    expect(dtClient.getStatus().state).toBe("stopped");

    // 4. 飞书长连接握手与 ping -> pong
    const fsSockets: MockStreamSocket[] = [];
    const fsClient = new ImStreamClient({
      channel: makeChannel({
        id: "fs-stream-1",
        kind: "feishu",
        ingressMode: "stream",
        appId: "cli_app_1",
        secret: "cli_secret_1",
      }),
      fetchImpl: mockFetch,
      transport: () => {
        const s = new MockStreamSocket();
        fsSockets.push(s);
        setTimeout(() => s.emitOpen(), 5);
        return s;
      },
      baseBackoffMs: 15,
      maxBackoffMs: 60,
      onMessage: () => {},
      onCardCallback: () => ({ toast: { type: "success", content: "ok" } }),
    });
    fsClient.start();
    await waitFor(() => fsClient.getStatus().state === "connected");
    fsSockets[0]!.emitMessage({ type: "ping" });
    await waitFor(() => fsSockets[0]!.sent.length >= 1);
    expect(JSON.parse(fsSockets[0]!.sent[0]!).type).toBe("pong");
    await fsClient.stop();
    expect(fsClient.getStatus().state).toBe("stopped");
  });
});
