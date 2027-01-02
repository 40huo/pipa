import { describe, expect, test } from "bun:test";
import type { DomainEvent } from "@pipa/protocol";
import { BunSqliteDB } from "@pipa/platform/bun";
import { applyCoreMigrations, UnifiedBlackboard, WorkspaceService } from "@pipa/core";
import {
  ExternalIngressService,
  normalizeDingtalkEvent,
  normalizeFeishuEvent,
  normalizeGenericWebhook,
  normalizeTelegramUpdate,
  parseRawEmail,
  resolveEmailProjectSlug,
  sendImPush,
  signHmacSha256,
  verifyHmacSha256,
} from "../src/index.ts";

describe("@pipa/connectors（全渠道接入：Email Workers / Telegram / Signed Webhooks）", () => {
  test("Pipa Mail 原始邮件解析 + 子地址直达项目 + 幂等去重", async () => {
    expect(resolveEmailProjectSlug("inbox@agent.you.com")).toBeNull();
    expect(resolveEmailProjectSlug("tokyo-trip@agent.you.com")).toBe("tokyo-trip");
    expect(resolveEmailProjectSlug("Pipa <inbox+tokyo-trip@agent.you.com>")).toBe("tokyo-trip");

    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const bb = new UnifiedBlackboard(db);
    const workspace = new WorkspaceService(db, bb);
    await workspace.createProject({ id: "tokyo-trip", slug: "tokyo-trip", title: "东京出差" });

    const dispatched: Array<{ projectId: string; event: DomainEvent; inboxUri: string }> = [];
    const ingress = new ExternalIngressService({
      db,
      bb,
      workspace,
      onDispatch: async (projectId, event, inboxUri) => {
        dispatched.push({ projectId, event, inboxUri });
      },
    });

    const rawMime = [
      "From: ANA <booking@ana.example>",
      "To: tokyo-trip@agent.you.com",
      "Subject: NH962 航班变更通知",
      "Message-ID: <msg-nh962-001@ana.example>",
      'Content-Type: multipart/alternative; boundary="b123"',
      "",
      "--b123",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "您的 NH962 航班已调整至 09:45 起飞。",
      "--b123",
      "Content-Type: text/html; charset=utf-8",
      "",
      "<p>HTML 版本</p>",
      "--b123--",
    ].join("\r\n");

    const parsed = parseRawEmail(rawMime);
    expect(parsed.subject).toBe("NH962 航班变更通知");
    expect(parsed.text).toContain("09:45 起飞");

    // 首次投递：写入统一黑板并直达 tokyo-trip 项目主管
    const r1 = await ingress.ingestRawEmail(rawMime);
    expect(r1.deduplicated).toBe(false);
    expect(r1.targetProjectId).toBe("tokyo-trip");
    expect(r1.inboxUri).toMatch(/^bb:\/\/inbox\/email-/);
    expect(dispatched).toHaveLength(1);

    const saved = await bb.read(r1.inboxUri!);
    expect(saved?.entry.body).toContain("NH962 航班已调整至 09:45 起飞");
    expect(saved?.entry.tags).toContain("email");

    // 重复投递同一 Message-ID：幂等丢弃，不重复建黑板笔记也不重复唤醒
    const r2 = await ingress.ingestRawEmail(rawMime);
    expect(r2.deduplicated).toBe(true);
    expect(dispatched).toHaveLength(1);

    db.close();
  });

  test("HMAC-SHA256 Webhook 验签 + Telegram #项目 定向路由", async () => {
    const body = JSON.stringify({ action: "opened", issue: { number: 42, title: "Fix login" } });
    const secret = "whsec_test_999";
    const validSig = await signHmacSha256(body, secret);

    expect(await verifyHmacSha256(body, validSig, secret)).toBe(true);
    expect(await verifyHmacSha256(body, "sha256=deadbeef", secret)).toBe(false);
    expect(await verifyHmacSha256(`${body} `, validSig, secret)).toBe(false);

    const ghSig = normalizeGenericWebhook({
      source: "github",
      rawBody: body,
      deliveryId: "del-42",
      eventHeader: "issues",
      projectSlug: "pipa-v2",
    });
    expect(ghSig.idempotencyKey).toBe("del-42");
    expect(ghSig.projectSlug).toBe("pipa-v2");

    const tg = normalizeTelegramUpdate({
      update_id: 10001,
      message: {
        message_id: 9,
        from: { username: "40huo" },
        chat: { id: 888 },
        text: "#tokyo-trip 帮我查一下新宿到羽田的利木津巴士时刻表",
      },
    });
    expect(tg?.idempotencyKey).toBe("tg:10001");
    expect(tg?.projectSlug).toBe("tokyo-trip");
    expect(tg?.body).toBe("帮我查一下新宿到羽田的利木津巴士时刻表");
  });

  test("入站失败恢复：onDispatch 中途失败后重投可完整续跑，不因提前去重丢消息", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const bb = new UnifiedBlackboard(db);
    const workspace = new WorkspaceService(db, bb);
    await workspace.ensureEvergreenProject();

    let attempts = 0;
    const delivered: string[] = [];
    const ingress = new ExternalIngressService({
      db,
      bb,
      workspace,
      onDispatch: async (_projectId, _event, inboxUri) => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("模拟下游 ProjectDO 瞬时不可达");
        }
        delivered.push(inboxUri);
      },
    });

    const sig = normalizeGenericWebhook({
      source: "github",
      rawBody: JSON.stringify({ action: "opened", number: 7 }),
      deliveryId: "retry-delivery-7",
    });

    // 第一次投递：写黑板后 onDispatch 抛错
    await expect(ingress.ingestSignal(sig)).rejects.toThrow("瞬时不可达");

    // 第二次重投：不应被误判去重，复用了同一确定性 inboxUri 并成功完成唤醒
    const r2 = await ingress.ingestSignal(sig);
    expect(r2.deduplicated).toBe(false);
    expect(delivered).toEqual([r2.inboxUri!]);
    expect((await bb.read(r2.inboxUri!))?.entry.rev).toBe(1);

    // 第三次重复投递：完整成功后正确去重
    const r3 = await ingress.ingestSignal(sig);
    expect(r3.deduplicated).toBe(true);
    expect(delivered).toHaveLength(1);

    db.close();
  });

  test("IM 引用消息上下文提取、原生 reply_to_message_id 回推与未命中 #slug 标记", async () => {
    const feishu = normalizeFeishuEvent({
      header: { event_id: "ev-fs-1", event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_id: { open_id: "ou_1" } },
        message: {
          message_id: "om_child_1",
          parent_id: "om_parent_0",
          chat_id: "oc_group_1",
          content: JSON.stringify({ text: "#alpha 请跟进这条回复" }),
        },
      },
    });
    expect(feishu.signal?.projectSlug).toBe("alpha");
    expect(feishu.signal?.replyTarget?.replyToMessageId).toBe("om_child_1");
    expect(feishu.signal?.rawMeta?.quotedMessageId).toBe("om_parent_0");

    const ding = normalizeDingtalkEvent({
      msgId: "dt_msg_2",
      originalMsgId: "dt_origin_1",
      conversationId: "cid_1",
      senderNick: "小明",
      text: { content: "#alpha 确认进度" },
    });
    expect(ding?.replyTarget?.replyToMessageId).toBe("dt_msg_2");
    expect(ding?.rawMeta?.quotedMessageId).toBe("dt_origin_1");

    const tg = normalizeTelegramUpdate({
      update_id: 20002,
      message: {
        message_id: 42,
        chat: { id: 999 },
        from: { username: "dev" },
        reply_to_message: { message_id: 41 },
        text: "收到",
      },
    });
    expect(tg?.replyTarget?.replyToMessageId).toBe("42");
    expect(tg?.rawMeta?.quotedMessageId).toBe("41");

    // 校验三端出站 reply_to_message_id 透传（含飞书 Open API /messages/:id/reply 与自定义机器人）
    const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      captured.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const baseMsg = { title: "回复", body: "已收到", urgency: "normal" as const };
    await sendImPush(
      {
        id: "tg-1",
        name: "TG",
        kind: "telegram",
        endpointUrl: "https://api.telegram.org/bottest/sendMessage",
        chatId: "999",
        secret: "",
        hasSecret: false,
        secretHint: "",
        enabled: true,
        updatedAt: 1,
      },
      baseMsg,
      mockFetch,
      1000,
      { replyToMessageId: "42" },
    );
    await sendImPush(
      {
        id: "fs-api",
        name: "Feishu OpenAPI",
        kind: "feishu",
        endpointUrl: "https://open.feishu.cn/open-apis/im/v1/messages",
        chatId: "oc_1",
        secret: "",
        hasSecret: false,
        secretHint: "",
        enabled: true,
        updatedAt: 1,
      },
      baseMsg,
      mockFetch,
      1000,
      { replyToMessageId: "om_child_1" },
    );
    await sendImPush(
      {
        id: "fs-bot",
        name: "Feishu Bot",
        kind: "feishu",
        endpointUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/abc",
        chatId: "",
        secret: "fs-sec",
        hasSecret: true,
        secretHint: "fs***",
        enabled: true,
        updatedAt: 1,
      },
      baseMsg,
      mockFetch,
      1000,
      { replyToMessageId: "om_child_2" },
    );
    await sendImPush(
      {
        id: "dt-bot",
        name: "DingTalk Bot",
        kind: "dingtalk",
        endpointUrl: "https://oapi.dingtalk.com/robot/send?access_token=abc",
        chatId: "",
        secret: "dt-sec",
        hasSecret: true,
        secretHint: "dt***",
        enabled: true,
        updatedAt: 1,
      },
      baseMsg,
      mockFetch,
      1000,
      { replyToMessageId: "dt_msg_2" },
    );

    expect(captured[0]?.body.reply_to_message_id).toBe(42);
    expect(captured[1]?.url).toBe("https://open.feishu.cn/open-apis/im/v1/messages/om_child_1/reply");
    expect(captured[2]?.body.reply_to_message_id).toBe("om_child_2");
    expect(captured[2]?.body.sign).toBeTruthy();
    expect(captured[3]?.body.reply_to_message_id).toBe("dt_msg_2");

    // 校验未命中 #slug 时标记 projectMatched=false 与 unresolvedProjectSlug
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const bb = new UnifiedBlackboard(db);
    const workspace = new WorkspaceService(db, bb);
    let capturedUnresolved: unknown = null;
    const ingress = new ExternalIngressService({
      db,
      bb,
      workspace,
      onDispatch: async (_projectId, _event, _uri, signal) => {
        capturedUnresolved = signal.rawMeta?.unresolvedProjectSlug ?? null;
      },
    });
    const missed = await ingress.ingestSignal({
      source: "telegram",
      idempotencyKey: "tg-miss-1",
      sender: "@dev",
      title: "TG",
      body: "你好",
      projectSlug: "ghost-proj",
      tags: ["inbox", "telegram"],
    });
    expect(missed.projectMatched).toBe(false);
    expect(missed.unresolvedProjectSlug).toBe("ghost-proj");
    expect(missed.targetProjectId).toBe("personal-ops");
    expect(capturedUnresolved).toBe("ghost-proj");
    db.close();
  });
});
