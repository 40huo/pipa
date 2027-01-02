import { describe, expect, test } from "bun:test";
import {
  encodeImCardCallbackData,
  type ImStreamSocket,
  type ImStreamTransportFactory,
} from "@pipa/connectors";
import { createScriptedTestModels } from "@pipa/runtime";
import { createBunDaemonApp } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

async function hmacBase64(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  let s = "";
  for (const b of new Uint8Array(mac)) s += String.fromCharCode(b);
  return btoa(s);
}

async function feishuSignature(ts: string, nonce: string, key: string, rawBody: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${ts}${nonce}${key}${rawBody}`),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

class MockSocket implements ImStreamSocket {
  readonly sent: string[] = [];
  private openCb?: () => void;
  private msgCb?: (data: string | Uint8Array) => void;
  private closeCb?: (ev: { code?: number; reason?: string }) => void;
  private errorCb?: (err: unknown) => void;

  send(data: string | Uint8Array): void {
    this.sent.push(typeof data === "string" ? data : new TextDecoder().decode(data));
  }
  close(code?: number, reason?: string): void {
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
  emitClose(): void {
    this.closeCb?.({ code: 1006, reason: "lost" });
  }
}

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("P1-4b：三端 IM 交互审批卡片、验签幂等与无公网入站模式（Daemon 集成）", () => {
  test("回调验签拒绝非法请求 + 渠道身份绑定拦截 + ActionGate 仅本次/本任务同类允许/拒绝与并发幂等", async () => {
    const outCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      outCalls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 555 } }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    let resolvedCount = 0;
    const orch = await PipaLocalOrchestrator.open({
      fetchImpl: mockFetch,
      masterSecret: "master-sec",
      autoStartImIngress: false,
      onGateResolved: () => {
        resolvedCount += 1;
      },
      modelsForProject: () => createScriptedTestModels(() => ({ text: "ok" })),
    });

    try {
      await orch.imChannels.upsert({
        id: "ch-feishu",
        name: "飞书审批",
        kind: "feishu",
        endpointUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/fs1",
        chatId: "oc_group_1",
        secret: "fs-channel-sec",
        allowedSenderIds: ["ou_owner"],
        enabled: true,
      });
      await orch.imChannels.upsert({
        id: "ch-dingtalk",
        name: "钉钉审批",
        kind: "dingtalk",
        endpointUrl: "https://oapi.dingtalk.com/robot/send?access_token=dt1",
        chatId: "cid_1",
        secret: "dt-channel-sec",
        allowedSenderIds: ["staff_owner"],
        enabled: true,
      });
      await orch.imChannels.upsert({
        id: "ch-telegram",
        name: "Telegram 审批",
        kind: "telegram",
        endpointUrl: "https://api.telegram.org/bottest/sendMessage",
        chatId: "8888",
        secret: "tg-channel-sec",
        allowedSenderIds: ["10001"],
        enabled: true,
      });

      const app = createBunDaemonApp(orch, {
        masterSecret: "master-sec",
        feishuEncryptKey: "fs-enc-key",
        dingtalkSecret: "dt-hook-sec",
        telegramSecret: "tg-hook-sec",
        fetchImpl: mockFetch,
      });

      // 创建任务与带范围的 ActionGate（自动推三端交互卡片）
      const task = await orch.workspace.createTask({
        projectId: "personal-ops",
        title: "调用外部 API",
        dispatchMode: "backlog_only",
      });
      const gate1 = await orch.gates.create({
        projectId: "personal-ops",
        focusId: "concierge",
        businessTaskId: task.id,
        toolName: "http_request",
        kind: "approve",
        title: "HTTP POST https://api.example.com/v1/deploy",
        preview: "部署服务",
        payload: { method: "POST", url: "https://api.example.com/v1/deploy" },
      });

      // 验证三端自动收到交互卡片（飞书 interactive / 钉钉 actionCard / Telegram inline_keyboard）
      expect(outCalls.some((c) => c.body.msg_type === "interactive")).toBe(true);
      expect(outCalls.some((c) => c.body.msgtype === "actionCard")).toBe(true);
      expect(
        outCalls.some(
          (c) => Boolean((c.body.reply_markup as { inline_keyboard?: unknown[] } | undefined)?.inline_keyboard),
        ),
      ).toBe(true);

      // 1. 飞书错误签名必须 401 拒绝
      const fsPayload = JSON.stringify({
        schema: "2.0",
        header: { event_id: "ev-bad-1", event_type: "card.action.trigger" },
        event: {
          operator: { open_id: "ou_owner" },
          context: { open_chat_id: "oc_group_1", open_message_id: "om_1" },
          action: {
            value: { action: "gate.approve_once", targetId: gate1.id, payloadHash: gate1.payloadHash },
          },
        },
      });
      const badFsRes = await app.request("/hooks/feishu", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-lark-request-timestamp": "1700000000",
          "x-lark-request-nonce": "n1",
          "x-lark-signature": "bad-sig",
        },
        body: fsPayload,
      });
      expect(badFsRes.status).toBe(401);
      expect((await orch.gates.get(gate1.id))?.status).toBe("pending");

      // 2. Telegram 错误密钥必须 401 拒绝
      const tgApproveSimilarCode = encodeImCardCallbackData({
        action: "gate.approve_task_similar",
        targetId: gate1.id,
        payloadHash: gate1.payloadHash,
      });
      const badTgRes = await app.request("/hooks/telegram", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "wrong-token",
        },
        body: JSON.stringify({
          update_id: 1,
          callback_query: {
            id: "cq-1",
            from: { id: 10001 },
            message: { message_id: 555, chat: { id: 8888 }, text: "审批" },
            data: tgApproveSimilarCode,
          },
        }),
      });
      expect(badTgRes.status).toBe(401);

      // 3. 合法签名但未绑定发送者必须 403 拒绝
      const unauthTgRes = await app.request("/hooks/telegram", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "tg-hook-sec",
        },
        body: JSON.stringify({
          update_id: 2,
          callback_query: {
            id: "cq-unauth",
            from: { id: 99999 },
            message: { message_id: 555, chat: { id: 8888 }, text: "审批" },
            data: tgApproveSimilarCode,
          },
        }),
      });
      expect(unauthTgRes.status).toBe(403);
      expect((await orch.gates.get(gate1.id))?.status).toBe("pending");

      // 4. 篡改 payloadHash 必须 409 拒绝
      const tamperedCode = encodeImCardCallbackData({
        action: "gate.approve_task_similar",
        targetId: gate1.id,
        payloadHash: "deadbeef1234",
      });
      const tamperedRes = await app.request("/hooks/telegram", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "tg-hook-sec",
        },
        body: JSON.stringify({
          update_id: 3,
          callback_query: {
            id: "cq-tamper",
            from: { id: 10001 },
            message: { message_id: 555, chat: { id: 8888 }, text: "审批" },
            data: tamperedCode,
          },
        }),
      });
      expect(tamperedRes.status).toBe(409);
      expect((await orch.gates.get(gate1.id))?.status).toBe("pending");

      // 5. 并发 5 次点击「本任务同类允许」（含不同 callback_query.id）-> 仅执行 1 次，全部平滑返回已处理并回写 Telegram
      outCalls.length = 0;
      const concurrentResponses = await Promise.all(
        [1, 2, 3, 4, 5].map((i) =>
          app.request("/hooks/telegram", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-telegram-bot-api-secret-token": "tg-hook-sec",
            },
            body: JSON.stringify({
              update_id: 10 + i,
              callback_query: {
                id: `cq-race-${i}`,
                from: { id: 10001, username: "owner" },
                message: { message_id: 555, chat: { id: 8888 }, text: "需要确认：部署服务" },
                data: tgApproveSimilarCode,
              },
            }),
          }),
        ),
      );
      expect(concurrentResponses.every((r) => r.status === 200)).toBe(true);
      const bodies = (await Promise.all(
        concurrentResponses.map((r) => r.json()),
      )) as Array<{ ok: boolean; alreadyHandled: boolean }>;
      expect(bodies.filter((b) => !b.alreadyHandled)).toHaveLength(1);
      expect(bodies.filter((b) => b.alreadyHandled)).toHaveLength(4);
      expect(resolvedCount).toBe(1);

      const settledGate1 = await orch.gates.get(gate1.id);
      expect(settledGate1?.status).toBe("approved");
      expect(settledGate1?.grantScope).toBe("task_similar");

      // 校验复用 P1-5 任务内同类授权：同任务同类 HTTP POST 直接自动放行
      const autoApproved = await orch.gates.tryAutoApproveWithGrant({
        projectId: "personal-ops",
        focusId: "concierge",
        businessTaskId: task.id,
        toolName: "http_request",
        title: "HTTP POST https://api.example.com/v1/status",
        preview: "查询部署结果",
        payload: { method: "POST", url: "https://api.example.com/v1/status" },
      });
      expect(autoApproved?.gate.status).toBe("approved");
      expect(autoApproved?.gate.grantScope).toBe("task_similar");

      // 校验 Telegram 即时回写了 answerCallbackQuery 与 editMessageText（清除按钮）
      expect(outCalls.some((c) => c.url.endsWith("/answerCallbackQuery"))).toBe(true);
      expect(
        outCalls.some(
          (c) =>
            c.url.endsWith("/editMessageText") &&
            Array.isArray(
              (c.body.reply_markup as { inline_keyboard?: unknown[] } | undefined)?.inline_keyboard,
            ) &&
            ((c.body.reply_markup as { inline_keyboard?: unknown[] })?.inline_keyboard?.length ?? 1) === 0,
        ),
      ).toBe(true);

      // 6. 飞书一键「仅本次批准」+ 同 callbackId 幂等重放 + 返回已处理卡片
      const gate2 = await orch.gates.create({
        projectId: "personal-ops",
        focusId: "concierge",
        kind: "approve",
        title: "发送周报邮件",
        preview: "外发邮件给团队",
        payload: { action: "send_mail", to: "team@example.com" },
      });
      const fsApproveBody = JSON.stringify({
        schema: "2.0",
        header: { event_id: "ev-fs-approve-2", event_type: "card.action.trigger" },
        event: {
          operator: { open_id: "ou_owner" },
          context: { open_chat_id: "oc_group_1", open_message_id: "om_2" },
          action: {
            value: { action: "gate.approve_once", targetId: gate2.id, payloadHash: gate2.payloadHash },
          },
        },
      });
      const fsTs = "1700000010";
      const fsNonce = "nonce-2";
      const fsSig = await feishuSignature(fsTs, fsNonce, "fs-enc-key", fsApproveBody);

      const fsRes1 = await app.request("/hooks/feishu/card", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-lark-request-timestamp": fsTs,
          "x-lark-request-nonce": fsNonce,
          "x-lark-signature": fsSig,
        },
        body: fsApproveBody,
      });
      expect(fsRes1.status).toBe(200);
      const fsJson1 = (await fsRes1.json()) as {
        ok: boolean;
        alreadyHandled: boolean;
        card?: { elements?: Array<{ tag: string }> };
      };
      expect(fsJson1.ok).toBe(true);
      expect(fsJson1.alreadyHandled).toBe(false);
      // 回写卡片中已移除 action 按钮区
      expect(fsJson1.card?.elements?.some((e) => e.tag === "action")).toBe(false);
      expect((await orch.gates.get(gate2.id))?.grantScope).toBe("once");

      // 相同 event_id 重复投递走 clientMutationId 幂等回放
      const fsRes2 = await app.request("/hooks/feishu/card", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-lark-request-timestamp": fsTs,
          "x-lark-request-nonce": fsNonce,
          "x-lark-signature": fsSig,
        },
        body: fsApproveBody,
      });
      expect(fsRes2.status).toBe(200);
      const fsJson2 = (await fsRes2.json()) as { ok: boolean; alreadyHandled: boolean };
      expect(fsJson2.alreadyHandled).toBe(true);
      expect(resolvedCount).toBe(2);

      // 7. 钉钉签名校验与一键拒绝
      const gate3 = await orch.gates.create({
        projectId: "personal-ops",
        focusId: "concierge",
        kind: "approve",
        title: "删除旧索引",
        preview: "高危删除",
        payload: { action: "drop_index" },
      });
      const dtTs = "1700000099000";
      const dtSign = await hmacBase64("dt-hook-sec", `${dtTs}\ndt-hook-sec`);
      const dtRejectRes = await app.request("/hooks/dingtalk/card", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          timestamp: dtTs,
          sign: dtSign,
        },
        body: JSON.stringify({
          eventId: "dt-reject-3",
          senderStaffId: "staff_owner",
          conversationId: "cid_1",
          content: JSON.stringify({
            cardPrivateData: {
              params: { action: "gate.reject", targetId: gate3.id, payloadHash: gate3.payloadHash },
            },
          }),
        }),
      });
      expect(dtRejectRes.status).toBe(200);
      expect((await orch.gates.get(gate3.id))?.status).toBe("rejected");
    } finally {
      await orch.close();
    }
  });

  test("一键采纳/忽略 inbox_plan 与确认 in_review 任务 done/退回重做（含自动推卡与幂等）", async () => {
    const outCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      outCalls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 901 } }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const orch = await PipaLocalOrchestrator.open({
      fetchImpl: mockFetch,
      masterSecret: "master-sec",
      autoStartImIngress: false,
      modelsForProject: () => createScriptedTestModels(() => ({ text: "ok" })),
    });

    try {
      await orch.recordUserActivity();
      await orch.notificationPolicy.updatePolicy({ suppressImWhenWebActive: false });
      await orch.imChannels.upsert({
        id: "ch-tg",
        name: "TG 手机端",
        kind: "telegram",
        endpointUrl: "https://api.telegram.org/bottest/sendMessage",
        chatId: "7777",
        secret: "tg-sec",
        allowedSenderIds: ["42"],
        enabled: true,
      });
      const app = createBunDaemonApp(orch, {
        masterSecret: "master-sec",
        telegramSecret: "tg-sec",
        fetchImpl: mockFetch,
      });

      // 1. 保存 inbox_plan 草案 -> 自动向 IM 发送交互卡片
      const item1 = orch.inbox.create({ title: "重构监控告警", bodyMd: "合并重复告警规则" });
      const plan1 = orch.inbox.savePlan(
        {
          title: "早间规划",
          summaryMd: "共 1 项建议",
          proposedActions: [
            {
              title: "重构监控告警",
              inboxItemIds: [item1.id],
              projectId: "personal-ops",
              dispatchMode: "backlog_only",
              reason: "减少噪音",
              needsHumanDecision: true,
            },
          ],
        },
        "concierge",
      );
      await orch.waitAllIdle();
      expect(
        outCalls.some((c) => String(c.body.text ?? "").includes("每日规划草案待确认")),
      ).toBe(true);

      // 一键采纳并派发（连续点击两次，验证只建 1 个任务且幂等）
      const promoteCode = encodeImCardCallbackData({
        action: "inbox_plan.promote_all",
        targetId: plan1.id,
      });
      const pRes1 = await app.request("/hooks/telegram", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "tg-sec",
        },
        body: JSON.stringify({
          update_id: 100,
          callback_query: {
            id: "cq-plan-1",
            from: { id: 42 },
            message: { message_id: 901, chat: { id: 7777 }, text: "规划草案" },
            data: promoteCode,
          },
        }),
      });
      expect(pRes1.status).toBe(200);
      const pJson1 = (await pRes1.json()) as { ok: boolean; alreadyHandled: boolean; data?: { taskIds?: string[] } };
      expect(pJson1.ok).toBe(true);
      expect(pJson1.alreadyHandled).toBe(false);
      expect(pJson1.data?.taskIds).toHaveLength(1);
      expect(orch.inbox.getPlan(plan1.id)?.status).toBe("approved");

      // 再次点击（不同 callback_query.id）不重复建任务
      const pRes2 = await app.request("/hooks/telegram", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "tg-sec",
        },
        body: JSON.stringify({
          update_id: 101,
          callback_query: {
            id: "cq-plan-2",
            from: { id: 42 },
            message: { message_id: 901, chat: { id: 7777 }, text: "规划草案" },
            data: promoteCode,
          },
        }),
      });
      expect(pRes2.status).toBe(200);
      expect(((await pRes2.json()) as { alreadyHandled: boolean }).alreadyHandled).toBe(true);

      // 2. 另一份规划草案一键「忽略」
      const item2 = orch.inbox.create({ title: "无关推广邮件", bodyMd: "可忽略" });
      const plan2 = orch.inbox.savePlan(
        {
          title: "次要规划",
          summaryMd: "1 项",
          proposedActions: [
            {
              title: "处理推广邮件",
              inboxItemIds: [item2.id],
              projectId: "personal-ops",
              dispatchMode: "backlog_only",
              reason: "低优",
              needsHumanDecision: true,
            },
          ],
        },
        "concierge",
      );
      const dismissCode = encodeImCardCallbackData({
        action: "inbox_plan.dismiss",
        targetId: plan2.id,
      });
      const dRes = await app.request("/hooks/telegram", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "tg-sec",
        },
        body: JSON.stringify({
          update_id: 102,
          callback_query: {
            id: "cq-plan-dismiss",
            from: { id: 42 },
            message: { message_id: 902, chat: { id: 7777 }, text: "规划草案" },
            data: dismissCode,
          },
        }),
      });
      expect(dRes.status).toBe(200);
      expect(orch.inbox.getPlan(plan2.id)?.status).toBe("archived");
      expect(orch.inbox.list({ status: "dismissed" }).some((i) => i.id === item2.id)).toBe(true);

      // 3. 任务进入 in_review -> 自动发验收卡片 -> 一键确认 done
      const reviewTask = await orch.workspace.createTask({
        projectId: "personal-ops",
        title: "整理季度复盘文档",
        dispatchMode: "backlog_only",
      });
      outCalls.length = 0;
      await orch.workspace.updateTask(reviewTask.id, { status: "in_review" }, "agent");
      await orch.waitAllIdle();
      expect(
        outCalls.some((c) => String(c.body.text ?? "").includes("任务待验收：整理季度复盘文档")),
      ).toBe(true);

      const doneCode = encodeImCardCallbackData({
        action: "task.approve_done",
        targetId: reviewTask.id,
      });
      const doneRes = await app.request("/hooks/telegram", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "tg-sec",
        },
        body: JSON.stringify({
          update_id: 103,
          callback_query: {
            id: "cq-task-done",
            from: { id: 42 },
            message: { message_id: 903, chat: { id: 7777 }, text: "待验收任务" },
            data: doneCode,
          },
        }),
      });
      expect(doneRes.status).toBe(200);
      expect((await orch.workspace.getTask(reviewTask.id))?.status).toBe("done");

      // 4. 另一项 in_review 任务一键「退回重做」
      const redoTask = await orch.workspace.createTask({
        projectId: "personal-ops",
        title: "补充接口文档",
        dispatchMode: "backlog_only",
      });
      await orch.workspace.updateTask(redoTask.id, { status: "in_review" }, "agent");
      const redoCode = encodeImCardCallbackData({
        action: "task.request_redo",
        targetId: redoTask.id,
      });
      const redoRes = await app.request("/hooks/telegram", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "tg-sec",
        },
        body: JSON.stringify({
          update_id: 104,
          callback_query: {
            id: "cq-task-redo",
            from: { id: 42 },
            message: { message_id: 904, chat: { id: 7777 }, text: "待验收任务" },
            data: redoCode,
          },
        }),
      });
      expect(redoRes.status).toBe(200);
      expect((await orch.workspace.getTask(redoTask.id))?.status).toBe("todo");

      // 5. 未配置任何 webhook/通道密钥时，HTTP 卡片回调必须 401 拒绝（防止公网裸奔审批）
      const noSecretApp = createBunDaemonApp(orch, { masterSecret: "master-sec", fetchImpl: mockFetch });
      await orch.imChannels.upsert({
        id: "ch-tg-nosec",
        name: "无密钥通道",
        kind: "telegram",
        endpointUrl: "https://api.telegram.org/bottest2/sendMessage",
        chatId: "5555",
        enabled: true,
      });
      const unverifiedRes = await noSecretApp.request("/hooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 105,
          callback_query: {
            id: "cq-nosec",
            from: { id: 42 },
            message: { message_id: 905, chat: { id: 5555 }, text: "待验收" },
            data: doneCode,
          },
        }),
      });
      expect(unverifiedRes.status).toBe(401);
    } finally {
      await orch.close();
    }
  });

  test("无公网接入生命周期：im.upsert 模式校验、Telegram Polling 断点落库与飞书 Stream 断线重连及优雅停机", async () => {
    const streamSockets: MockSocket[] = [];
    const transport: ImStreamTransportFactory = () => {
      const s = new MockSocket();
      streamSockets.push(s);
      setTimeout(() => s.emitOpen(), 5);
      return s;
    };

    let pollCount = 0;
    const pollOffsets: Array<number | undefined> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/getUpdates")) {
        pollCount += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as { offset?: number };
        pollOffsets.push(body.offset);
        if (pollCount === 1) {
          return new Response(
            JSON.stringify({
              ok: true,
              result: [
                {
                  update_id: 500,
                  message: {
                    message_id: 21,
                    chat: { id: 3344 },
                    from: { id: 88, username: "selfhost" },
                    text: "/status",
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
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
      }
      if (url.includes("open.feishu.cn/callback/ws/endpoint")) {
        return new Response(
          JSON.stringify({ code: 0, data: { URL: "wss://ws.feishu.local/connect" } }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const orch = await PipaLocalOrchestrator.open({
      fetchImpl: mockFetch,
      imStreamTransport: transport,
      imIngressOptions: { pollTimeoutSec: 1, baseBackoffMs: 15, maxBackoffMs: 40 },
      masterSecret: "master-sec",
      modelsForProject: () => createScriptedTestModels(() => ({ text: "ok" })),
    });

    try {
      const app = createBunDaemonApp(orch, { masterSecret: "master-sec", fetchImpl: mockFetch });
      const rpc = async (method: string, params: Record<string, unknown> = {}) => {
        const res = await app.request("/rpc", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer master-sec",
          },
          body: JSON.stringify({
            id: `rpc-${Math.random().toString(36).slice(2)}`,
            method,
            params,
          }),
        });
        return { status: res.status, body: (await res.json()) as { ok: boolean; result?: unknown; error?: { code: string } } };
      };

      // 不兼容模式校验：飞书不支持 polling
      const invalidMode = await rpc("im.upsert", {
        name: "错误配置",
        kind: "feishu",
        ingressMode: "polling",
        endpointUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/x",
      });
      expect(invalidMode.status).toBe(400);
      expect(invalidMode.body.error?.code).toBe("INVALID_INGRESS_MODE");

      // 1. 启用 Telegram Long Polling 通道 -> 自动拉起轮询并持久化 offset=501
      const tgUpsert = await rpc("im.upsert", {
        id: "tg-poll-ch",
        name: "本机 TG 轮询",
        kind: "telegram",
        ingressMode: "polling",
        endpointUrl: "https://api.telegram.org/botlocal/sendMessage",
        chatId: "3344",
        allowedSenderIds: ["88"],
      });
      expect(tgUpsert.status).toBe(200);
      await waitFor(() => pollCount >= 2);
      expect(pollOffsets[1]).toBe(501);

      const storedTg = await orch.imChannels.getStored("tg-poll-ch");
      expect(storedTg?.ingressCursor).toBe("501");

      // 2. 启用飞书 Stream 长连接通道 -> 自动建立连接并支持断线重连
      const fsUpsert = await rpc("im.upsert", {
        id: "fs-stream-ch",
        name: "本机飞书长连接",
        kind: "feishu",
        ingressMode: "stream",
        endpointUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/fs-local",
        appId: "cli_fs_1",
        secret: "sec_fs_1",
      });
      expect(fsUpsert.status).toBe(200);
      await waitFor(() => streamSockets.length >= 1 && orch.imIngress.getStatus({
        id: "fs-stream-ch",
        kind: "feishu",
        enabled: true,
        ingressMode: "stream",
      }).state === "connected");

      // 模拟断线重连
      streamSockets[0]!.emitClose();
      await waitFor(() => streamSockets.length >= 2 && orch.imIngress.getStatus({
        id: "fs-stream-ch",
        kind: "feishu",
        enabled: true,
        ingressMode: "stream",
      }).state === "connected");

      // 3. im.list 返回实时 runtimeStatus 供 Studio 展示
      const listRes = await rpc("im.list");
      expect(listRes.status).toBe(200);
      const profiles = listRes.body.result as Array<{
        id: string;
        ingressMode?: string;
        runtimeStatus?: { state: string; cursor?: string | null };
      }>;
      const tgProf = profiles.find((p) => p.id === "tg-poll-ch");
      const fsProf = profiles.find((p) => p.id === "fs-stream-ch");
      expect(tgProf?.ingressMode).toBe("polling");
      expect(tgProf?.runtimeStatus?.state).toBe("connected");
      expect(tgProf?.runtimeStatus?.cursor).toBe("501");
      expect(fsProf?.ingressMode).toBe("stream");
      expect(fsProf?.runtimeStatus?.state).toBe("connected");

      // 4. 优雅停机停止所有轮询与长连接
      await orch.gracefulShutdown({ timeoutMs: 2000 });
      expect(
        orch.imIngress.getStatus({
          id: "tg-poll-ch",
          kind: "telegram",
          enabled: true,
          ingressMode: "polling",
        }).state,
      ).toBe("stopped");
      expect(
        orch.imIngress.getStatus({
          id: "fs-stream-ch",
          kind: "feishu",
          enabled: true,
          ingressMode: "stream",
        }).state,
      ).toBe("stopped");
    } finally {
      await orch.close();
    }
  });
});
