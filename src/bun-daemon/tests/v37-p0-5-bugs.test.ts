// PiPa v3.7 ALNI-66 P0-5 隐性缺陷清零回归测试：
// 1. 暂缓通知去重键按 projectId + bypassKind/urgency + title + 时间窗口归并（不刷屏 + 跨窗口正常发）
// 2. schedules kind: "idle" 下次触发计算、活跃推后、空闲到期触发与不热循环
// 3. POST /hooks/email 入站路由（Bearer/HMAC 验签、RFC 5322 与 JSON 解析、子地址路由、actorKind: external 与幂等去重）
// 4. 全链路版本号一致性（PIPA_VERSION / package.json / /health / /healthz / settings.info / index.html / StudioPage）
import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PIPA_DISPLAY_VERSION, PIPA_VERSION, type ScheduleFireMeta } from "@pipa/protocol";
import { signHmacSha256 } from "@pipa/connectors";
import { computeNextFireAt } from "@pipa/core";
import { createScriptedTestModels } from "@pipa/runtime";
import { createBunDaemonApp } from "../src/index.ts";
import {
  buildDeferredPushSourceRef,
  createMessaging,
  DEFERRED_PUSH_DEDUPE_WINDOW_MS,
} from "../src/messaging.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const SECRET = "p0-5-test-secret";

describe("PiPa P0-5 隐性缺陷清零（ALNI-66）", () => {
  test("1. 暂缓通知去重键：同窗口同标题归并防刷屏，异标题/异级别/异项目/跨窗口正常记录", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "pipa-p05-push-"));
    let nowMs = 600_000; // 正好落在 1 分钟桶起点（bucket = 10）
    const orch = await PipaLocalOrchestrator.open({
      dbPath: join(tmp, "pipa.sqlite"),
      now: () => nowMs,
      masterSecret: SECRET,
      modelsForProject: () => createScriptedTestModels(() => ({ text: "ok" })),
    });

    try {
      // 无人工活跃记录 -> Away，普通通知会进入 deferred_push 暂存队列
      expect((await orch.conciergeState.getSnapshot(nowMs)).presenceState).toBe("away");

      const baseMsg = {
        projectId: "proj-a",
        title: "API 速率告警",
        body: "第 1 次触发",
        urgency: "normal" as const,
      };
      const ref1 = buildDeferredPushSourceRef(baseMsg, nowMs);
      const ref2 = buildDeferredPushSourceRef(
        { ...baseMsg, body: "第 2 次触发（不同正文与毫秒）" },
        nowMs + 15_432,
      );
      expect(ref1).toBe(ref2);
      expect(ref1).not.toContain(String(nowMs + 15_432));

      // 同窗口内连续投递 3 次同一项目/级别/标题，即使毫秒时间戳与正文不同，也仅保留 1 条
      const messaging = createMessaging(orch, {}, () => nowMs, new Set(), new Set());
      await messaging.dispatchPush(baseMsg);
      nowMs += 5_123;
      await messaging.dispatchPush({ ...baseMsg, body: "第 2 次触发" });
      nowMs += 20_456;
      await messaging.dispatchPush({ ...baseMsg, body: "第 3 次触发" });

      // 同窗口内不同标题 -> 单独保留
      await messaging.dispatchPush({ ...baseMsg, title: "磁盘空间告警", body: "剩余 5%" });
      // 同窗口内不同级别 -> 单独保留
      await messaging.dispatchPush({ ...baseMsg, urgency: "critical", body: "升级为紧急" });
      // 同窗口内不同项目 -> 单独保留
      await messaging.dispatchPush({ ...baseMsg, projectId: "proj-b", body: "另一项目告警" });

      // 跨时间窗口（进入下一分钟桶） -> 同一标题应允许重新记录
      nowMs = 600_000 + DEFERRED_PUSH_DEDUPE_WINDOW_MS + 100;
      await messaging.dispatchPush({ ...baseMsg, body: "下一窗口新告警" });

      const held = await orch.conciergeState.listUnflushedUpdates(50);
      expect(held).toHaveLength(5);
      expect(held.filter((h) => h.summary.startsWith("API 速率告警："))).toHaveLength(4);
      expect(held.filter((h) => h.summary.startsWith("磁盘空间告警："))).toHaveLength(1);
    } finally {
      await orch.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("2. schedules kind='idle'：计算下次触发点、用户活跃自动推后、空闲到期触发且不热循环", async () => {
    const MIN = 60_000;
    const baseSpec = {
      kind: "idle" as const,
      expr: "30m",
      timezone: "Asia/Shanghai",
      startAt: null,
      endAt: null,
      activeWindow: null,
      maxRuns: null,
      runsCount: 0,
      createdAt: 1_000_000,
    };

    // 纯函数校验：无活跃记录回退 createdAt；有活跃记录从活跃时刻起算；已超阈值时 inclusive 返回当前时刻
    expect(computeNextFireAt({ ...baseSpec, lastUserActivityAt: null }, 1_000_000, { inclusive: true })).toBe(
      1_000_000 + 30 * MIN,
    );
    expect(
      computeNextFireAt(
        { ...baseSpec, lastUserActivityAt: 1_000_000 + 10 * MIN },
        1_000_000 + 15 * MIN,
        { inclusive: true },
      ),
    ).toBe(1_000_000 + 40 * MIN);
    expect(
      computeNextFireAt(
        { ...baseSpec, lastUserActivityAt: 1_000_000 },
        1_000_000 + 45 * MIN,
        { inclusive: true },
      ),
    ).toBe(1_000_000 + 45 * MIN);
    expect(
      computeNextFireAt(
        { ...baseSpec, lastUserActivityAt: 1_000_000, endAt: 1_000_000 + 20 * MIN },
        1_000_000,
        { inclusive: true },
      ),
    ).toBeNull();
    expect(
      computeNextFireAt(
        { ...baseSpec, maxRuns: 1, runsCount: 1, lastUserActivityAt: 1_000_000 },
        1_000_000 + 60 * MIN,
        { inclusive: true },
      ),
    ).toBeNull();

    // 端到端校验：活跃推后 + 二次核验 + 到期触发推进下一轮
    const tmp = await mkdtemp(join(tmpdir(), "pipa-p05-idle-"));
    let nowMs = Date.parse("2026-12-20T01:00:00+08:00");
    const firedMetas: ScheduleFireMeta[] = [];
    const orch = await PipaLocalOrchestrator.open({
      dbPath: join(tmp, "pipa.sqlite"),
      now: () => nowMs,
      masterSecret: SECRET,
      onScheduleFired: (_pid, meta) => {
        firedMetas.push(meta);
      },
      modelsForProject: () => createScriptedTestModels(() => ({ text: "idle-ok" })),
    });

    try {
      await orch.recordUserActivity(nowMs);
      const unit = await orch.getOrOpenProject("personal-ops");
      const created = await unit.schedules.create(
        {
          title: "闲时记忆整理",
          kind: "idle",
          expr: "30m",
          timezone: "Asia/Shanghai",
          wakePrompt: "沉淀今日对话记忆",
        },
        "human",
      );
      expect(created.status).toBe("active");
      expect(created.nextFireAt).toBe(nowMs + 30 * MIN);

      // 10 分钟后用户再次活跃 -> 日程主动推后到 +40m
      const tActive1 = nowMs + 10 * MIN;
      nowMs = tActive1;
      await orch.recordUserActivity(tActive1);
      let list = await unit.schedules.list();
      expect(list[0]?.nextFireAt).toBe(tActive1 + 30 * MIN);

      // 原先的 +30m 时刻不触发
      nowMs = tActive1 + 20 * MIN;
      await orch.tickAlarms(nowMs);
      expect(firedMetas).toHaveLength(0);

      // 模拟直接更新 concierge_wake_state（绕过 deferIdleSchedules），验证 onAlarm 二次核验仍推后
      const tActive2 = tActive1 + 25 * MIN;
      await orch.db.run(
        `UPDATE concierge_wake_state SET last_user_activity_at = ? WHERE id = 'singleton'`,
        [tActive2],
      );
      nowMs = tActive1 + 30 * MIN;
      await orch.tickAlarms(nowMs);
      expect(firedMetas).toHaveLength(0);
      list = await unit.schedules.list();
      expect(list[0]?.nextFireAt).toBe(tActive2 + 30 * MIN);

      // 空闲满 30m -> 正常触发一次，并推进到下个闲时周期且不重复连发
      nowMs = tActive2 + 30 * MIN;
      await orch.tickAlarms(nowMs);
      await orch.waitAllIdle();
      expect(firedMetas).toHaveLength(1);
      expect(firedMetas[0]?.scheduleId).toBe(created.id);

      list = await unit.schedules.list();
      expect(list[0]?.status).toBe("active");
      expect(list[0]?.runsCount).toBe(1);
      expect(list[0]?.nextFireAt).toBe(nowMs + 30 * MIN);

      // 同一时刻重复 tick 绝不热循环连发
      await orch.tickAlarms(nowMs);
      expect(firedMetas).toHaveLength(1);
    } finally {
      await orch.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("3. POST /hooks/email：Bearer/HMAC 验签、RFC 5322 与 JSON 解析、子地址路由、external 降级与幂等", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "pipa-p05-email-"));
    const orch = await PipaLocalOrchestrator.open({
      dbPath: join(tmp, "pipa.sqlite"),
      masterSecret: SECRET,
      modelsForProject: () => createScriptedTestModels(() => ({ text: "mail-ok" })),
    });

    try {
      const targetProject = await orch.workspace.createProject({
        slug: "tokyo-trip",
        title: "东京行程",
      });
      const emailSecret = "mail-hook-secret";
      const app = createBunDaemonApp(orch, {
        masterSecret: SECRET,
        webhookSecret: "generic-webhook-secret",
        emailWebhookSecret: emailSecret,
      });

      const rawMime = [
        "From: Hotel <booking@example.com>",
        "To: Pipa <inbox+tokyo-trip@pipa.local>",
        "Subject: 酒店入住确认",
        "Message-ID: <hotel-001@example.com>",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "入住日期：2027-01-10",
      ].join("\r\n");

      // 无凭据与错误凭据 -> 401
      const noAuth = await app.request("/hooks/email", {
        method: "POST",
        headers: { "content-type": "message/rfc822" },
        body: rawMime,
      });
      expect(noAuth.status).toBe(401);

      const wrongBearer = await app.request("/hooks/email", {
        method: "POST",
        headers: {
          "content-type": "message/rfc822",
          authorization: "Bearer wrong-secret",
        },
        body: rawMime,
      });
      expect(wrongBearer.status).toBe(401);

      // 空载荷 / 非法 JSON -> 400
      const emptyRes = await app.request("/hooks/email", {
        method: "POST",
        headers: {
          "content-type": "message/rfc822",
          authorization: `Bearer ${emailSecret}`,
        },
        body: "   ",
      });
      expect(emptyRes.status).toBe(400);

      const badJsonRes = await app.request("/hooks/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${emailSecret}`,
        },
        body: "{bad-json",
      });
      expect(badJsonRes.status).toBe(400);

      // 合法 HMAC 签名提交 RFC 5322 -> 路由到 tokyo-trip + actorKind: external + 落盘黑板
      const sig = await signHmacSha256(rawMime, emailSecret);
      const okMime = await app.request("/hooks/email", {
        method: "POST",
        headers: {
          "content-type": "message/rfc822",
          "x-pipa-signature": sig,
        },
        body: rawMime,
      });
      expect(okMime.status).toBe(200);
      const mimeBody = (await okMime.json()) as {
        ok: boolean;
        deduplicated: boolean;
        targetProjectId: string;
        inboxUri: string;
      };
      expect(mimeBody.ok).toBe(true);
      expect(mimeBody.deduplicated).toBe(false);
      expect(mimeBody.targetProjectId).toBe(targetProject.id);
      expect(mimeBody.inboxUri).toMatch(/^bb:\/\/inbox\/email-/);

      const savedDoc = await orch.bb.read(mimeBody.inboxUri);
      expect(savedDoc?.entry.body).toContain("入住日期：2027-01-10");
      expect(savedDoc?.entry.tags).toContain("email");

      // 重放同一邮件 -> 幂等去重
      const dupMime = await app.request("/hooks/email", {
        method: "POST",
        headers: {
          "content-type": "message/rfc822",
          authorization: `Bearer ${emailSecret}`,
        },
        body: rawMime,
      });
      expect(dupMime.status).toBe(200);
      expect(((await dupMime.json()) as { deduplicated: boolean }).deduplicated).toBe(true);

      // JSON 结构化邮件载荷 + Bearer 鉴权
      const jsonPayload = JSON.stringify({
        from: "Billing <billing@example.com>",
        to: "inbox@pipa.local",
        subject: "账单提醒",
        text: "本月账单已出。",
        messageId: "bill-002",
      });
      const okJson = await app.request("/hooks/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${emailSecret}`,
        },
        body: jsonPayload,
      });
      expect(okJson.status).toBe(200);
      const jsonBody = (await okJson.json()) as {
        ok: boolean;
        deduplicated: boolean;
        targetProjectId: string;
        inboxUri: string;
      };
      expect(jsonBody.ok).toBe(true);
      expect(jsonBody.deduplicated).toBe(false);
      expect(jsonBody.targetProjectId).toBe("personal-ops");

      // origin_messages 必须保持 actor_kind='external' 信任降级
      const origins = await orch.db.query<{ channel: string; actor_kind: string }>(
        `SELECT channel, actor_kind FROM origin_messages ORDER BY created_at DESC LIMIT 10`,
      );
      expect(origins.length).toBeGreaterThanOrEqual(2);
      for (const o of origins) {
        expect(o.channel).toBe("email");
        expect(o.actor_kind).toBe("external");
      }

      // 未显式配置 emailWebhookSecret 时应回退复用 webhookSecret
      const fallbackApp = createBunDaemonApp(orch, {
        masterSecret: SECRET,
        webhookSecret: "fallback-secret",
      });
      const fbReject = await fallbackApp.request("/hooks/email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: jsonPayload,
      });
      expect(fbReject.status).toBe(401);
      const fbOk = await fallbackApp.request("/hooks/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer fallback-secret",
        },
        body: JSON.stringify({
          from: "a@example.com",
          to: "inbox@pipa.local",
          subject: "回退验签测试",
          text: "ok",
          messageId: "fb-003",
        }),
      });
      expect(fbOk.status).toBe(200);
    } finally {
      await orch.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("4. 版本号一致性：package.json、/health、/healthz、settings.info 与 Web 标题全部对齐", async () => {
    const pkgPaths = [
      "package.json",
      "src/protocol/package.json",
      "src/platform/package.json",
      "src/core/package.json",
      "src/runtime/package.json",
      "src/connectors/package.json",
      "src/bun-daemon/package.json",
      "src/web/package.json",
    ];
    for (const rel of pkgPaths) {
      const pkg = JSON.parse(await readFile(join(REPO_ROOT, rel), "utf8")) as { version: string };
      expect(pkg.version).toBe(PIPA_VERSION);
    }

    const indexHtml = await readFile(join(REPO_ROOT, "src/web/index.html"), "utf8");
    expect(indexHtml).toContain(`PiPa ${PIPA_DISPLAY_VERSION}`);
    expect(indexHtml).not.toContain("v3.4");

    const tmp = await mkdtemp(join(tmpdir(), "pipa-p05-ver-"));
    const orch = await PipaLocalOrchestrator.open({
      dbPath: join(tmp, "pipa.sqlite"),
      masterSecret: SECRET,
      modelsForProject: () => createScriptedTestModels(() => ({ text: "ok" })),
    });
    try {
      const app = createBunDaemonApp(orch, { masterSecret: SECRET });
      const healthRes = await app.request("/health");
      expect(healthRes.status).toBe(200);
      expect(((await healthRes.json()) as { version: string }).version).toBe(PIPA_VERSION);

      const healthzRes = await app.request("/healthz");
      expect(healthzRes.status).toBe(200);
      expect(((await healthzRes.json()) as { version: string }).version).toBe(PIPA_VERSION);

      const rpcRes = await app.request("/rpc", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${SECRET}`,
        },
        body: JSON.stringify({ id: "ver-1", method: "settings.info", params: {} }),
      });
      expect(rpcRes.status).toBe(200);
      const rpcBody = (await rpcRes.json()) as { result: { version: string } };
      expect(rpcBody.result.version).toBe(PIPA_VERSION);
    } finally {
      await orch.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
