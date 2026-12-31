// PiPa v3.3 Phase 3 离线单元测试（bypass_critical 策略）：
// - 三态在场感知（Active <1m / Present 1-30m / Away >30m）与被动 presence.update 绝不刷新活跃时间
// - SSE presence.update 多标签页聚合 + 断连自动清理 + concierge.state 实时推送 + concierge.status 扩展字段
// - Quiet Wake（停言 2m）、Time Limit Wake（holding_since ≥ 10m 防饿死）、Catch-up Wake（Away 回归 + 重启 Outbox 补送）
// - 空队列 concierge.flushHolding（零 LLM 调用返回 flushed: 0）
// - bypass_critical：Away 暂缓普通推送，仅待批 ActionGate 与 unknown_halt 穿透
// - post_message / no_reply_needed 强校验、Worker 物理不可见、迁移期兜底与结构化 concierge_messages
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ConciergeMessageItem,
  ConciergeStatus,
  ExecutionReceipt,
  ServerFrame,
} from "@pipa/protocol";
import {
  ACTIVE_THRESHOLD_MS,
  AWAY_THRESHOLD_MS,
  QUIET_WINDOW_MS,
  TIME_LIMIT_HOLD_MS,
} from "@pipa/core";
import { createScriptedTestModels, RoleCompiler } from "@pipa/runtime";
import { createBunDaemonApp, createBunDaemonServer } from "../src/index.ts";
import { openSseStream } from "./helpers/sse.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

const SECRET = "v33-phase3-secret";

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

describe("PiPa v3.3 Phase 3: 显式沉默、三态在场感知与防打扰唤醒", () => {
  test("三态阈值、被动 presence.update 多标签页聚合（不刷新活跃时间、断连清离）与空队列 flushHolding", async () => {
    let nowMs = 1_700_000_000_000;
    let llmCalls = 0;
    const models = createScriptedTestModels(() => {
      llmCalls += 1;
      return { text: "ok" };
    });
    const orch = await PipaLocalOrchestrator.open({
      dbPath: ":memory:",
      masterSecret: SECRET,
      now: () => nowMs,
      modelsForProject: () => models,
    });
    const srv = createBunDaemonServer(orch, { masterSecret: SECRET });
    const rpc = rpcClient(srv.app);

    try {
      // 初始无人工操作 -> Away
      const initStatus = await rpc<ConciergeStatus>("concierge.status");
      expect(initStatus.result.presenceState).toBe("away");
      expect(initStatus.result.lastUserActivityAt).toBeNull();
      expect(initStatus.result.holdingUpdatesCount).toBe(0);

      // 空队列 flushHolding：零 LLM 调用且 flushed: 0
      const emptyFlush = await rpc<{ flushed: number; wakeEnqueued: boolean }>(
        "concierge.flushHolding",
      );
      expect(emptyFlush.ok).toBe(true);
      expect(emptyFlush.result).toEqual({ flushed: 0, wakeEnqueued: false });
      expect(llmCalls).toBe(0);

      // recordUserActivity(nowMs) 后 -> Active -> Present -> Away
      const t0 = nowMs;
      expect((await orch.conciergeState.getSnapshot(t0)).presenceState).toBe("active");
      expect(
        (await orch.conciergeState.getSnapshot(t0 + ACTIVE_THRESHOLD_MS - 1)).presenceState,
      ).toBe("active");
      expect(
        (await orch.conciergeState.getSnapshot(t0 + ACTIVE_THRESHOLD_MS)).presenceState,
      ).toBe("present");
      expect(
        (await orch.conciergeState.getSnapshot(t0 + AWAY_THRESHOLD_MS)).presenceState,
      ).toBe("present");
      expect(
        (await orch.conciergeState.getSnapshot(t0 + AWAY_THRESHOLD_MS + 1)).presenceState,
      ).toBe("away");

      // 推进至 Away 后，建立两个全局 SSE 连接并发送被动 presence.update：绝不能刷新 lastUserActivityAt
      nowMs = t0 + AWAY_THRESHOLD_MS + 5_000;
      const ac1 = new AbortController();
      const ac2 = new AbortController();
      const sse1 = await openSseStream(
        await srv.app.request("/api/events", {
          headers: { authorization: `Bearer ${SECRET}` },
          signal: ac1.signal,
        }),
        ac1,
      );
      const sse2 = await openSseStream(
        await srv.app.request("/api/events", {
          headers: { authorization: `Bearer ${SECRET}` },
          signal: ac2.signal,
        }),
        ac2,
      );
      try {
        expect(
          (
            await rpc<{ applied: boolean }>("presence.update", {
              clientId: sse1.clientId,
              activeView: "docs",
              activeUri: "bb://memory/a.md",
              activeTaskId: null,
              conciergeOpen: false,
              visible: true,
            })
          ).result.applied,
        ).toBe(true);
        expect(
          (
            await rpc<{ applied: boolean }>("presence.update", {
              clientId: sse2.clientId,
              activeView: "tasks",
              activeUri: null,
              activeTaskId: "task-123",
              conciergeOpen: true,
              visible: false,
            })
          ).result.applied,
        ).toBe(true);

        const afterPassive = await orch.conciergeState.getSnapshot(nowMs);
        expect(afterPassive.presenceState).toBe("away");
        expect(afterPassive.lastUserActivityAt).toBe(t0);

        // 多标签页聚合：优先取 visible=true 的 sse1
        expect(orch.conciergeState.getViewContext()).toEqual({
          anyVisible: true,
          conciergeOpen: false,
          activeView: "docs",
          activeUri: "bb://memory/a.md",
          activeTaskId: null,
        });

        // 关闭 sse1 后自动清除该 Tab 在场态并回落到 sse2
        await sse1.close();
        expect(orch.conciergeState.getViewContext()).toEqual({
          anyVisible: false,
          conciergeOpen: false,
          activeView: "tasks",
          activeUri: null,
          activeTaskId: "task-123",
        });

        // 状态变更应实时广播 concierge.state
        await orch.emitConciergeState();
        await sse2.waitForMatch((f) => f.type === "concierge.state");

        // 关闭 sse2 后全局在场态清空
        await sse2.close();
        expect(orch.conciergeState.getViewContext()).toEqual({
          anyVisible: false,
          conciergeOpen: false,
          activeView: null,
          activeUri: null,
          activeTaskId: null,
        });
      } finally {
        await sse1.close();
        await sse2.close();
      }
    } finally {
      await orch.close();
    }
  });

  test("Quiet Wake / Time Limit Wake 防饿死 / Catch-up Wake 与崩溃重启 Outbox 补送", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pipa-v33-wake-"));
    const dbPath = join(dir, "wake.sqlite");
    let nowMs = 1_700_000_000_000;

    const orch1 = await PipaLocalOrchestrator.open({
      dbPath,
      masterSecret: SECRET,
      now: () => nowMs,
      deferDeliveryToOutbox: true,
      modelsForProject: () => createScriptedTestModels(() => ({ text: "digest ok" })),
    });
    try {
      // 1) Present 态下的 Quiet Wake（2 分钟无新活动触发）
      await orch1.recordUserActivity(nowMs);
      await orch1.conciergeState.enqueueHeldUpdate({
        sourceKind: "task_run",
        sourceRef: "run-q1",
        summary: "调研完成 1",
        nowMs,
      });
      expect(await orch1.conciergeState.checkAndEnqueueDueWake(nowMs + QUIET_WINDOW_MS - 1)).toBeNull();
      const quiet = await orch1.conciergeState.checkAndEnqueueDueWake(nowMs + QUIET_WINDOW_MS);
      expect(quiet?.kind).toBe("quiet");
      const updates1 = await orch1.conciergeState.listUnflushedUpdates();
      await orch1.conciergeState.markUpdatesFlushed(updates1.map((u) => u.id), nowMs + QUIET_WINDOW_MS);

      // 2) Time Limit Wake（holding_since ≥ 10 分钟防饿死，新 update 入队绝不重置截止线）
      const tHoldStart = nowMs + QUIET_WINDOW_MS + 10_000;
      await orch1.conciergeState.enqueueHeldUpdate({
        sourceKind: "task_run",
        sourceRef: "run-tl-0",
        summary: "持续更新 0",
        nowMs: tHoldStart,
      });
      // 每隔 90 秒持续入队，滑动 quiet_deadline_at 但不重置 time_limit_deadline_at
      for (let i = 1; i <= 6; i++) {
        const ti = tHoldStart + i * 90_000;
        await orch1.conciergeState.enqueueHeldUpdate({
          sourceKind: "task_run",
          sourceRef: `run-tl-${i}`,
          summary: `持续更新 ${i}`,
          nowMs: ti,
        });
      }
      const beforeLimit = await orch1.conciergeState.getSnapshot(tHoldStart + TIME_LIMIT_HOLD_MS - 1);
      expect(beforeLimit.timeLimitDeadlineAt).toBe(tHoldStart + TIME_LIMIT_HOLD_MS);
      expect(
        await orch1.conciergeState.checkAndEnqueueDueWake(tHoldStart + TIME_LIMIT_HOLD_MS - 1),
      ).toBeNull();
      const tlWake = await orch1.conciergeState.checkAndEnqueueDueWake(tHoldStart + TIME_LIMIT_HOLD_MS);
      expect(tlWake?.kind).toBe("time_limit");
      const updates2 = await orch1.conciergeState.listUnflushedUpdates();
      await orch1.conciergeState.markUpdatesFlushed(
        updates2.map((u) => u.id),
        tHoldStart + TIME_LIMIT_HOLD_MS,
      );
      // 标记前两轮测试用 wake 记录为已投递，确保重启补送精确验证 catch_up
      await orch1.db.run(
        `UPDATE outbox SET status = 'delivered', delivered_at = ?
         WHERE event_type = 'concierge.wake' AND status = 'pending'`,
        [tHoldStart + TIME_LIMIT_HOLD_MS],
      );

      // 3) Away 期间暂存更新 -> 回归触发 Catch-up Wake -> 模拟投递前崩溃重启补送
      const tAway = tHoldStart + AWAY_THRESHOLD_MS + 60_000;
      nowMs = tAway;
      await orch1.conciergeState.enqueueHeldUpdate({
        sourceKind: "url_watch",
        sourceRef: "watch-c1",
        summary: "外部状态变化：构建通过",
        nowMs: tAway,
      });
      // Away 态不触发 Quiet Wake
      expect(await orch1.conciergeState.checkAndEnqueueDueWake(tAway + QUIET_WINDOW_MS)).toBeNull();

      // 用户回归：只写 Outbox（因 deferDeliveryToOutbox=true），模拟投递前崩溃
      const returned = await orch1.recordUserActivity(tAway + 5_000);
      expect(returned.triggeredWake).toBe("catch_up");
      const pendingBeforeRestart = await orch1.outbox.listPending(tAway + 5_000, 20, "concierge.wake");
      expect(pendingBeforeRestart.some((i) => i.idempotencyKey.startsWith("wake:catch_up:"))).toBe(true);
      expect(pendingBeforeRestart.filter((i) => i.idempotencyKey.startsWith("wake:catch_up:"))).toHaveLength(1);
    } finally {
      await orch1.close();
    }

    // 重启同库文件，自动补送 Catch-up Wake 并标记 flushed_at
    const wokeHeaders: string[] = [];
    const digest = "回归汇总：外部构建已通过。https://ci.example.org/job?token=mock-digest";
    let digestSent = false;
    const orch2 = await PipaLocalOrchestrator.open({
      dbPath,
      masterSecret: SECRET,
      now: () => nowMs + 6_000,
      modelsForProject: () =>
        createScriptedTestModels((req) => {
          wokeHeaders.push(req.systemText);
          if (!digestSent) {
            digestSent = true;
            return {
              toolCalls: [
                {
                  id: "pm-digest",
                  name: "post_message",
                  arguments: { body: digest, category: "general", notify: false },
                },
              ],
            };
          }
          return { text: "已汇总。" };
        }),
    });
    try {
      await orch2.waitAllIdle();
      expect(await orch2.conciergeState.listUnflushedUpdates()).toHaveLength(0);
      const msgs = await orch2.conciergeState.listMessages(20);
      expect(msgs.find(m => m.kind === "catch_up_digest")?.text).toBe(digest);
      expect(wokeHeaders.some((h) => h.includes("wake.catch_up"))).toBe(true);
    } finally {
      await orch2.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("bypass_critical：Away 时普通推送暂缓，仅 ActionGate 与 unknown_halt 穿透提醒", async () => {
    const nowMs = 1_700_000_000_000;
    let awayPostSent = false;
    const orch = await PipaLocalOrchestrator.open({
      dbPath: ":memory:",
      masterSecret: SECRET,
      now: () => nowMs,
      modelsForProject: () =>
        createScriptedTestModels((req) => {
          if (req.systemText.includes("kind=concierge") && !awayPostSent) {
            awayPostSent = true;
            return {
              toolCalls: [
                {
                  id: "pm-away",
                  name: "post_message",
                  arguments: {
                    body: "需要确认普通文案修改",
                    category: "needs_you",
                    notify: true,
                  },
                },
              ],
            };
          }
          return { text: "ok" };
        }),
    });
    try {
      // 当前无人工活跃记录 -> Away
      expect((await orch.conciergeState.getSnapshot(nowMs)).presenceState).toBe("away");

      const concierge = await orch.getConcierge();
      await concierge.runtime.enqueue({
        idempotencyKey: "bg-normal-push",
        text: "后台通知",
        triggerHeader: "schedule.fired id=s1",
        userInitiated: false,
        wait: true,
      });

      // 普通 needs_you 推送被暂缓，不触达 pushedNotifications
      expect(orch.pushedNotifications).toHaveLength(0);
      const held = await orch.conciergeState.listUnflushedUpdates();
      expect(held.some((h) => h.sourceKind === "deferred_push")).toBe(true);

      // ActionGate 待批必须穿透 Away 强推
      await orch.gates.create({
        projectId: "personal-ops",
        focusId: "concierge",
        kind: "approve",
        title: "发送外部邮件",
        preview: "不可逆外发动作",
        payload: { to: "a@example.com" },
      });
      expect(orch.pushedNotifications.some((n) => n.title.includes("发送外部邮件") || n.gateId)).toBe(true);

      // unknown_halt 回执必须穿透 Away 强推
      const fakeReceipt: ExecutionReceipt = {
        id: "rc_1",
        gateId: "gate_1",
        idempotencyKey: "idem_1",
        action: "send_email",
        payloadHash: "hash_1",
        goalRevision: 1,
        snapshotHash: null,
        sessionStatus: "accepted",
        modelStatus: "completed",
        deliveryStatus: "unknown_halt",
        externalRef: null,
        attempts: 1,
        lastError: "timeout",
        claimedAt: nowMs,
        settledAt: null,
        updatedAt: nowMs,
      };
      await orch.notifyUnknownHalt(fakeReceipt);
      expect(orch.pushedNotifications.some((n) => n.title.includes("外部动作回执未知"))).toBe(true);
    } finally {
      await orch.close();
    }
  });

  test("post_message / no_reply_needed 强校验、Worker 物理不可见与迁移期未显式终结兜底", async () => {
    const toolReplies: Array<{ id: string; text: string; isError: boolean }> = [];
    const conciergeStepCalls = [
      { id: "bad-empty", name: "post_message", arguments: { body: "   " } },
      { id: "bad-size", name: "post_message", arguments: { body: "字".repeat(3000) } },
      { id: "bad-uri", name: "post_message", arguments: { body: "有交付", attached_outputs: ["bb://missing.md"] } },
      { id: "bad-extra", name: "post_message", arguments: { body: "多参数", extra_flag: true } },
      { id: "bad-reason", name: "no_reply_needed", arguments: { reason: "unknown_reason" } },
      { id: "ok-silent", name: "no_reply_needed", arguments: { reason: "nothing_to_add" } },
    ];
    let phase: "validate" | "implicit_user" | "implicit_bg" = "validate";
    let step = 0;

    const orch = await PipaLocalOrchestrator.open({
      dbPath: ":memory:",
      masterSecret: SECRET,
      modelsForProject: () =>
        createScriptedTestModels((req) => {
          const last = req.messages[req.messages.length - 1] as {
            role?: string;
            toolCallId?: string;
            content?: Array<{ text?: string }>;
            isError?: boolean;
          };
          if (last?.role === "toolResult") {
            toolReplies.push({
              id: last.toolCallId ?? "",
              text: last.content?.map((c) => c.text ?? "").join("") ?? "",
              isError: Boolean(last.isError),
            });
          }
          if (phase === "validate" && step < conciergeStepCalls.length) {
            return { toolCalls: [conciergeStepCalls[step++]!] };
          }
          if (phase === "implicit_user") return { text: "兜底透出给用户的文本" };
          if (phase === "implicit_bg") return { text: "后台纯文本不应强推" };
          return { text: "done" };
        }),
    });
    const app = createBunDaemonApp(orch, { masterSecret: SECRET });
    const rpc = rpcClient(app);

    try {
      // 1) 内置角色分工：concierge 用 post_message + no_reply_needed 替代 notify；monitor 保留 notify
      const conciergeRole = await orch.agents.getRole("concierge");
      expect(conciergeRole?.builtinTools).toContain("post_message");
      expect(conciergeRole?.builtinTools).toContain("no_reply_needed");
      expect(conciergeRole?.builtinTools).not.toContain("notify");
      const monitorRole = await orch.agents.getRole("monitor");
      expect(monitorRole?.builtinTools).toContain("notify");

      // Worker 即使误配 post_message / no_reply_needed 也被 RoleCompiler 物理剔除
      await orch.agents.upsertRole({
        id: "writer",
        builtinTools: ["bb_read", "post_message", "no_reply_needed"],
      });
      const compiledWriter = await new RoleCompiler(orch).compile("writer", "personal-ops");
      expect(compiledWriter.builtinTools).not.toContain("post_message");
      expect(compiledWriter.builtinTools).not.toContain("no_reply_needed");

      // 2) 校验 post_message / no_reply_needed 参数边界
      const res1 = await rpc("concierge.send", { text: "参数校验", wait: true });
      expect(res1.ok).toBe(true);
      expect(toolReplies.find((r) => r.id === "bad-empty")?.isError).toBe(true);
      expect(toolReplies.find((r) => r.id === "bad-size")?.text).toContain("MESSAGE_TOO_LARGE");
      expect(toolReplies.find((r) => r.id === "bad-uri")?.text).toContain("ATTACHMENT_NOT_FOUND");
      expect(toolReplies.find((r) => r.id === "bad-extra")?.isError).toBe(true);
      expect(toolReplies.find((r) => r.id === "bad-extra")?.text).toMatch(
        /unknown field|INVALID_TOOL_ARGS/,
      );
      expect(toolReplies.find((r) => r.id === "bad-reason")?.isError).toBe(true);
      expect(toolReplies.find((r) => r.id === "ok-silent")?.isError).toBe(false);

      // 用户主动发话触发的 silent_ack 会进入结构化 concierge_messages
      const msgsAfterSilent = await rpc<{ messages: ConciergeMessageItem[] }>("concierge.messages");
      expect(
        msgsAfterSilent.result.messages.some(
          (m) => m.kind === "silent_ack" && m.silentReason === "nothing_to_add" && m.isUserInitiated,
        ),
      ).toBe(true);

      // 3) 迁移期兜底：用户主动发话未调终结工具 -> 透出文本并记审计告警
      phase = "implicit_user";
      await rpc("concierge.send", { text: "直接回我", wait: true });
      const msgsAfterImplicitUser = await rpc<{ messages: ConciergeMessageItem[] }>(
        "concierge.messages",
      );
      expect(
        msgsAfterImplicitUser.result.messages.some(
          (m) => m.role === "assistant" && m.text.includes("兜底透出给用户的文本"),
        ),
      ).toBe(true);
      const auditRow = await orch.db.first<{ payload: string }>(
        `SELECT payload FROM events WHERE type = 'focus.done' AND payload LIKE '%concierge.implicit_reply%'`,
      );
      expect(auditRow).toBeTruthy();

      // 4) 迁移期兜底：后台事件未调终结工具 -> 默认按 holding_updates 静默暂存，不强推也不污染聊天流
      phase = "implicit_bg";
      const pushesBefore = orch.pushedNotifications.length;
      const concierge = await orch.getConcierge();
      await concierge.runtime.enqueue({
        idempotencyKey: "bg-implicit-1",
        text: "后台巡检事件",
        triggerHeader: "schedule.fired id=bg1",
        userInitiated: false,
        wait: true,
      });
      expect(orch.pushedNotifications.length).toBe(pushesBefore);
      const heldBg = await orch.conciergeState.listUnflushedUpdates();
      expect(heldBg.some((h) => h.sourceRef === "bg-implicit-1")).toBe(true);
      const msgsFinal = await orch.conciergeState.listMessages(50);
      expect(msgsFinal.some((m) => m.text.includes("后台纯文本不应强推"))).toBe(false);
    } finally {
      await orch.close();
    }
  });
});
