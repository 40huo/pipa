// PiPa v3.8 P1-4a 离线全链路回归测试（ALNI-75）：
// 1. Quiet Hours 跨午夜时段判定、同日时段判定、时区校验与 RPC 持久化
// 2. 三级对人打断门控（L0 静默 / L1 只进主对话或暂缓 / L2 主动打断穿透 Quiet Hours 与打字礼让）
// 3. Web 打字礼让（Typing Yield）：打字期暂缓普通推送、停止输入后合批吐出、TTL 自动过期恢复
// 4. Web active 抑制重复 IM 推送、切到 present 恢复 IM 推送、away 关键告警穿透
// 5. IM #project-slug 路由至真实项目独立线程（未命中回退全局总管家并友好提示）+ reply_to_message_id 透传
// 6. IM 快捷命令（严格边界匹配）：/status（0-Token）、/abort、/compact [focus] 及 external 来源拦截
import { describe, expect, test } from "bun:test";
import type { ConciergeMessageItem, NotificationPolicy, TypingHeartbeatResult } from "@pipa/protocol";
import {
  classifyPushDelivery,
  DEFAULT_NOTIFICATION_POLICY,
  isInQuietHours,
  parseImQuickCommand,
} from "@pipa/core";
import { createScriptedTestModels } from "@pipa/runtime";
import { createBunDaemonApp } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

const SECRET = "p1-4a-test-secret";

function rpcClient(app: ReturnType<typeof createBunDaemonApp>) {
  return async <T>(
    method: string,
    params: Record<string, unknown> = {},
    clientMutationId: string = crypto.randomUUID(),
  ): Promise<{ status: number; ok: boolean; result: T; error?: { code: string; message: string } }> => {
    const res = await app.request("/rpc", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${SECRET}`,
      },
      body: JSON.stringify({ id: crypto.randomUUID(), method, params, clientMutationId }),
    });
    const json = (await res.json()) as {
      ok: boolean;
      result: T;
      error?: { code: string; message: string };
    };
    return { status: res.status, ...json };
  };
}

describe("PiPa v3.8 P1-4a：Quiet Hours、三级打断门控、打字礼让、IM 线程路由与快捷命令", () => {
  test("1. Quiet Hours 跨午夜时段判定、L0/L1/L2 决策矩阵与快捷命令边界解析", () => {
    const overnight: NotificationPolicy = {
      ...DEFAULT_NOTIFICATION_POLICY,
      quietHoursEnabled: true,
      quietHoursStart: "23:00",
      quietHoursEnd: "08:00",
      quietHoursTimezone: "Asia/Shanghai",
    };
    expect(isInQuietHours(overnight, Date.parse("2027-01-02T22:59:00+08:00"))).toBe(false);
    expect(isInQuietHours(overnight, Date.parse("2027-01-02T23:00:00+08:00"))).toBe(true);
    expect(isInQuietHours(overnight, Date.parse("2027-01-03T02:30:00+08:00"))).toBe(true);
    expect(isInQuietHours(overnight, Date.parse("2027-01-03T07:59:00+08:00"))).toBe(true);
    expect(isInQuietHours(overnight, Date.parse("2027-01-03T08:00:00+08:00"))).toBe(false);
    expect(isInQuietHours(overnight, Date.parse("2027-01-03T14:00:00+08:00"))).toBe(false);

    // 同日窗口（12:30–14:00）
    const daytime: NotificationPolicy = {
      ...overnight,
      quietHoursStart: "12:30",
      quietHoursEnd: "14:00",
    };
    expect(isInQuietHours(daytime, Date.parse("2027-01-02T12:29:00+08:00"))).toBe(false);
    expect(isInQuietHours(daytime, Date.parse("2027-01-02T13:00:00+08:00"))).toBe(true);
    expect(isInQuietHours(daytime, Date.parse("2027-01-02T14:00:00+08:00"))).toBe(false);

    // L0 / L1 / L2 纯决策校验
    const dL0 = classifyPushDelivery({
      msg: { title: "心跳", body: "静默记录", urgency: "silent" },
      presenceState: "present",
      policy: DEFAULT_NOTIFICATION_POLICY,
      quietHoursActive: false,
      typingActive: false,
    });
    expect(dL0).toMatchObject({ level: "L0", deliverWeb: false, deliverIm: false, deferToHeld: false });

    const dQuietNormal = classifyPushDelivery({
      msg: { title: "普通简报", body: "任务进展", urgency: "normal" },
      presenceState: "present",
      policy: overnight,
      quietHoursActive: true,
      typingActive: false,
    });
    expect(dQuietNormal).toMatchObject({ level: "L1", deferToHeld: true, reason: "quiet_hours" });

    const dQuietCritical = classifyPushDelivery({
      msg: { title: "紧急告警", body: "需立即处理", urgency: "critical" },
      presenceState: "away",
      policy: overnight,
      quietHoursActive: true,
      typingActive: true,
    });
    expect(dQuietCritical).toMatchObject({ level: "L2", deliverWeb: true, deliverIm: true, deferToHeld: false });

    const dTyping = classifyPushDelivery({
      msg: { title: "主动简报", body: "进展更新", urgency: "normal" },
      presenceState: "active",
      policy: DEFAULT_NOTIFICATION_POLICY,
      quietHoursActive: false,
      typingActive: true,
    });
    expect(dTyping).toMatchObject({ level: "L1", deferToHeld: true, reason: "typing_yield" });

    const dWebActive = classifyPushDelivery({
      msg: { title: "普通提醒", body: "已完成", urgency: "normal" },
      presenceState: "active",
      policy: { ...DEFAULT_NOTIFICATION_POLICY, suppressImWhenWebActive: true },
      quietHoursActive: false,
      typingActive: false,
    });
    expect(dWebActive).toMatchObject({
      level: "L1",
      deliverWeb: true,
      deliverIm: false,
      reason: "web_active_suppress_im",
    });

    // 严格快捷命令边界匹配
    expect(parseImQuickCommand("/status")).toEqual({ kind: "status" });
    expect(parseImQuickCommand("  /abort  ")).toEqual({ kind: "abort" });
    expect(parseImQuickCommand("/compact")).toEqual({ kind: "compact", focus: "" });
    expect(parseImQuickCommand("/compact 保留架构决策")).toEqual({
      kind: "compact",
      focus: "保留架构决策",
    });
    expect(parseImQuickCommand("/statusline")).toBeNull();
    expect(parseImQuickCommand("/aborted")).toBeNull();
    expect(parseImQuickCommand("/compaction")).toBeNull();
    expect(parseImQuickCommand("/status extra")).toBeNull();
    expect(parseImQuickCommand("请帮我查看 /status")).toBeNull();
  });

  test("2. Quiet Hours + 在场智能分流 + 打字礼让（打字期暂缓、停字合批、TTL 过期恢复）", async () => {
    let nowMs = Date.parse("2027-01-02T23:30:00+08:00");
    const imSent: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      imSent.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const orch = await PipaLocalOrchestrator.open({
      dbPath: ":memory:",
      masterSecret: SECRET,
      now: () => nowMs,
      fetchImpl: mockFetch,
      modelsForProject: () => createScriptedTestModels(() => ({ text: "digest ok" })),
    });
    const app = createBunDaemonApp(orch, { masterSecret: SECRET, fetchImpl: mockFetch });
    const rpc = rpcClient(app);

    try {
      await orch.imChannels.upsert({
        id: "tg-main",
        name: "Telegram 主通道",
        kind: "telegram",
        endpointUrl: "https://api.telegram.org/bottest/sendMessage",
        chatId: "123456",
        enabled: true,
      });

      // 通过 RPC 开启跨午夜免打扰时段 23:00–08:00
      const initPolicy = await rpc<NotificationPolicy>("notifications.policy.get");
      expect(initPolicy.result.quietHoursEnabled).toBe(false);
      expect(initPolicy.result.suppressImWhenWebActive).toBe(true);

      const badTime = await rpc("notifications.policy.update", { quietHoursStart: "25:00" });
      expect(badTime.ok).toBe(false);

      const updated = await rpc<NotificationPolicy>("notifications.policy.update", {
        quietHoursEnabled: true,
        quietHoursStart: "23:00",
        quietHoursEnd: "08:00",
        quietHoursTimezone: "Asia/Shanghai",
        suppressImWhenWebActive: true,
        typingYieldTtlMs: 15_000,
      });
      expect(updated.ok).toBe(true);
      expect(updated.result.quietHoursEnabled).toBe(true);

      // 23:30 处于 Quiet Hours：普通推送暂缓、L0 静默不落 Web/IM、L2 critical 穿透直达 IM
      await orch.recordUserActivity(nowMs); // active
      const ctx = {
        db: orch.db,
      };
      void ctx;

      await orch.imChannels.listStored(true);
      const concierge = await orch.getConcierge();
      await concierge.runtime.enqueue({
        idempotencyKey: "quiet-prep",
        text: "初始化",
        triggerHeader: "human.msg",
        userInitiated: true,
        wait: true,
      });

      // 通过 action_gate 验证 L2 穿透 Quiet Hours，通过 messaging 验证 L0/L1
      const { createMessaging } = await import("../src/messaging.ts");
      const msgSvc = createMessaging(orch, { fetchImpl: mockFetch }, () => nowMs, new Set(), new Set());

      await msgSvc.dispatchPush({ title: "L0静默", body: "不应展示", urgency: "silent" });
      expect(orch.pushedNotifications).toHaveLength(0);
      expect(imSent).toHaveLength(0);

      await msgSvc.dispatchPush({ title: "夜间普通简报", body: "暂缓到明早", urgency: "normal" });
      expect(orch.pushedNotifications).toHaveLength(0);
      expect(imSent).toHaveLength(0);
      expect((await orch.conciergeState.listUnflushedUpdates()).some((u) => u.summary.includes("夜间普通简报"))).toBe(true);

      // Quiet Hours 内 tickAlarms 不应提前吐出暂存更新
      await orch.tickAlarms(nowMs + 10 * 60_000);
      expect((await orch.conciergeState.listUnflushedUpdates()).length).toBeGreaterThanOrEqual(1);

      // L2 critical 穿透 Quiet Hours 直达 Web + IM
      await msgSvc.dispatchPush({ title: "夜间紧急告警", body: "立即核实", urgency: "critical" });
      expect(orch.pushedNotifications.some((n) => n.title === "夜间紧急告警")).toBe(true);
      expect(imSent.some((r) => String(r.body.text ?? "").includes("夜间紧急告警"))).toBe(true);

      // 推进至 09:00（退出 Quiet Hours），测试 Web active 抑制重复 IM 与切到 present 恢复 IM
      const webCountBefore = orch.pushedNotifications.length;
      const imCountBefore = imSent.length;
      nowMs = Date.parse("2027-01-03T09:00:00+08:00");
      await orch.recordUserActivity(nowMs); // active
      // 先清空夜间暂存
      const oldHeld = await orch.conciergeState.listUnflushedUpdates();
      await orch.conciergeState.markUpdatesFlushed(oldHeld.map((u) => u.id), nowMs);

      await msgSvc.dispatchPush({ title: "在场普通通知", body: "仅站内", urgency: "normal" });
      expect(orch.pushedNotifications.length).toBe(webCountBefore + 1);
      expect(imSent.length).toBe(imCountBefore); // Web active 抑制 IM

      // 超过 60s 无操作 -> present，IM 推送恢复
      nowMs += 90_000;
      await msgSvc.dispatchPush({ title: "离屏普通通知", body: "推到手机", urgency: "normal" });
      expect(orch.pushedNotifications.length).toBe(webCountBefore + 2);
      expect(imSent.length).toBe(imCountBefore + 1);

      // Away 态下，普通通知暂缓，action_gate 等 L2 穿透直达 IM
      nowMs += 35 * 60_000;
      await msgSvc.dispatchPush({ title: "Away普通通知", body: "暂缓", urgency: "normal" });
      expect(orch.pushedNotifications.length).toBe(webCountBefore + 2);
      expect(imSent.length).toBe(imCountBefore + 1);
      await orch.gates.create({
        projectId: "personal-ops",
        focusId: "concierge",
        kind: "approve",
        title: "审批穿透",
        preview: "需要人拍板",
        payload: { op: "send" },
      });
      expect(orch.pushedNotifications.some((n) => n.title.includes("审批穿透"))).toBe(true);
      expect(imSent.some((r) => String(r.body.text ?? "").includes("审批穿透"))).toBe(true);

      // 打字礼让（Typing Yield）：打字期间普通推送暂缓，停字后合批并入
      nowMs = Date.parse("2027-01-03T10:00:00+08:00");
      await orch.recordUserActivity(nowMs);
      const typingOn = await rpc<TypingHeartbeatResult>("notifications.typing", {
        threadId: "concierge",
        typing: true,
      });
      expect(typingOn.result.typingActive).toBe(true);
      expect(typingOn.result.expiresAt).toBe(nowMs + 15_000);

      const pushesBeforeTyping = orch.pushedNotifications.length;
      await msgSvc.dispatchPush({ title: "打字期间简报", body: "不要抢焦点", urgency: "normal" });
      expect(orch.pushedNotifications.length).toBe(pushesBeforeTyping);
      expect(
        (await orch.conciergeState.listUnflushedUpdates()).some((u) =>
          u.summary.includes("打字期间简报"),
        ),
      ).toBe(true);

      // 打字期间显式检查：quiet wake 不触发
      expect(
        await orch.conciergeState.checkAndEnqueueDueWake(nowMs + 5_000, {
          quietHoursActive: false,
          typingActive: true,
          forceFlushQuiet: true,
        }),
      ).toBeNull();

      // 停止输入 -> 自动合批吐出暂存更新
      const typingOff = await rpc<TypingHeartbeatResult>("notifications.typing", {
        threadId: "concierge",
        typing: false,
      });
      expect(typingOff.result.typingActive).toBe(false);
      await orch.waitAllIdle();
      expect(await orch.conciergeState.listUnflushedUpdates()).toHaveLength(0);

      // TTL 自动过期：设置 typing 后推进 16s，isTypingActive 自动变 false
      await rpc<TypingHeartbeatResult>("notifications.typing", {
        threadId: "concierge",
        typing: true,
      });
      expect(orch.conciergeState.isTypingActive(nowMs + 14_000)).toBe(true);
      expect(orch.conciergeState.isTypingActive(nowMs + 15_000)).toBe(false);
    } finally {
      await orch.close();
    }
  });

  test("3. IM #slug 独立项目线程路由、未命中回退提示与 reply_to_message_id 端到端透传", async () => {
    const sentPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
    const receivedPrompts: string[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      sentPayloads.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const orch = await PipaLocalOrchestrator.open({
      dbPath: ":memory:",
      masterSecret: SECRET,
      fetchImpl: mockFetch,
      modelsForProject: () =>
        createScriptedTestModels((req) => {
          receivedPrompts.push(req.lastUserText);
          return { text: "收到并已路由" };
        }),
    });
    const app = createBunDaemonApp(orch, { masterSecret: SECRET, fetchImpl: mockFetch });

    try {
      const alpha = await orch.workspace.createProject({ slug: "alpha", title: "Alpha 项目" });
      await orch.imChannels.upsert({
        id: "tg-route",
        name: "Telegram 路由通道",
        kind: "telegram",
        endpointUrl: "https://api.telegram.org/bottest/sendMessage",
        chatId: "777",
        enabled: true,
      });

      // 命中 #alpha -> 真正落入 project:<alpha.id> 独立线程，并携带引用消息上下文与 reply_to_message_id
      const hitRes = await app.request("/hooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 501,
          message: {
            message_id: 88,
            chat: { id: 777 },
            from: { username: "boss" },
            reply_to_message: { message_id: 87 },
            text: "#alpha 请整理发布清单",
          },
        }),
      });
      expect(hitRes.status).toBe(200);
      await orch.waitAllIdle();

      const alphaMsgs = await orch.listChatMessages(`project:${alpha.id}`, 20);
      const conciergeMsgs = await orch.listChatMessages("concierge", 20);
      expect(alphaMsgs.some((m) => m.text.includes("请整理发布清单"))).toBe(true);
      expect(alphaMsgs.some((m) => m.text.includes("引用消息：87"))).toBe(true);
      expect(conciergeMsgs.some((m) => m.text.includes("请整理发布清单"))).toBe(false);
      expect(sentPayloads.some((p) => p.body.reply_to_message_id === 88)).toBe(true);

      // 未命中 #missing-proj -> 回退全局 concierge 线程并友好提示
      const missRes = await app.request("/hooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 502,
          message: {
            message_id: 89,
            chat: { id: 777 },
            from: { username: "boss" },
            text: "#missing-proj 查下明天天气",
          },
        }),
      });
      expect(missRes.status).toBe(200);
      await orch.waitAllIdle();

      const conciergeAfterMiss = await orch.listChatMessages("concierge", 20);
      expect(conciergeAfterMiss.some((m) => m.text.includes("未找到项目 #missing-proj"))).toBe(true);
      const missReply = sentPayloads.find((p) => p.body.reply_to_message_id === 89);
      expect(String(missReply?.body.text ?? "")).toContain("未找到项目 #missing-proj");
    } finally {
      await orch.close();
    }
  });

  test("4. IM 快捷命令：/status（0-Token）、/abort、/compact [focus] 与 external 来源拦截", async () => {
    let llmCalls = 0;
    const sentPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      sentPayloads.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const orch = await PipaLocalOrchestrator.open({
      dbPath: ":memory:",
      masterSecret: SECRET,
      fetchImpl: mockFetch,
      modelsForProject: () =>
        createScriptedTestModels(() => {
          llmCalls += 1;
          return { text: "阶段交接摘要：保留关键结论" };
        }),
    });
    const app = createBunDaemonApp(orch, { masterSecret: SECRET, fetchImpl: mockFetch });
    const rpc = rpcClient(app);

    try {
      const alpha = await orch.workspace.createProject({ slug: "alpha", title: "Alpha" });
      await orch.workspace.createTask({ projectId: alpha.id, title: "Alpha 活跃任务" });
      await orch.gates.create({
        projectId: alpha.id,
        focusId: "concierge",
        kind: "approve",
        title: "待审批门控",
        preview: "测试",
        payload: { x: 1 },
      });
      await orch.budget.updateConfig({ enabled: true, dailyLimitUsd: 5 });
      await orch.imChannels.upsert({
        id: "tg-cmd",
        name: "Telegram 命令通道",
        kind: "telegram",
        endpointUrl: "https://api.telegram.org/bottest/sendMessage",
        chatId: "555",
        enabled: true,
      });

      // 1) /status 与 #alpha /status：严格 0 LLM Token
      const llmBeforeStatus = llmCalls;
      await app.request("/hooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 601,
          message: { message_id: 101, chat: { id: 555 }, from: { username: "u" }, text: "#alpha /status" },
        }),
      });
      expect(llmCalls).toBe(llmBeforeStatus);
      const statusReply = sentPayloads.find((p) => p.body.reply_to_message_id === 101);
      const statusText = String(statusReply?.body.text ?? "");
      expect(statusText).toContain("Alpha");
      expect(statusText).toContain("活跃任务：1 个");
      expect(statusText).toContain("待审批门控：1 个");
      expect(statusText).toContain("$5.00");

      // 2) /abort（空闲态也 0-Token 确认）
      await app.request("/hooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 602,
          message: { message_id: 102, chat: { id: 555 }, from: { username: "u" }, text: "#alpha /abort" },
        }),
      });
      expect(llmCalls).toBe(llmBeforeStatus);
      const abortReply = sentPayloads.find((p) => p.body.reply_to_message_id === 102);
      expect(String(abortReply?.body.text ?? "")).toContain("当前没有正在运行的对话");

      // 3) 先写入几条对话，再发送 #alpha /compact 聚焦发布
      await rpc("chat.threads.list", { scope: `project:${alpha.id}` });
      await orch.ensureProjectThread(alpha.id);
      await rpc("chat.send", {
        threadId: `project:${alpha.id}`,
        text: "讨论 Alpha 发布窗口与回滚预案",
        wait: true,
      });
      await rpc("chat.send", {
        threadId: `project:${alpha.id}`,
        text: "补充记录数据库迁移检查清单",
        wait: true,
      });

      const compactHook = await app.request("/hooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 603,
          message: {
            message_id: 103,
            chat: { id: 555 },
            from: { username: "u" },
            text: "#alpha /compact 聚焦发布",
          },
        }),
      });
      expect(compactHook.status).toBe(200);
      const compactReply = sentPayloads.find((p) => p.body.reply_to_message_id === 103);
      expect(String(compactReply?.body.text ?? "")).toContain("tokens");
      const alphaHistory = await rpc<{ messages: ConciergeMessageItem[] }>("chat.messages.list", {
        threadId: `project:${alpha.id}`,
      });
      expect(alphaHistory.result.messages.some((m) => m.kind === "compaction_boundary")).toBe(true);

      // 4) 不可信 external webhook 不得触发 IM 快捷命令
      const sentBeforeWebhook = sentPayloads.length;
      await app.request("/hooks/custom", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "/abort" }),
      });
      await orch.waitAllIdle();
      expect(sentPayloads.length).toBe(sentBeforeWebhook);
    } finally {
      await orch.close();
    }
  });
});
