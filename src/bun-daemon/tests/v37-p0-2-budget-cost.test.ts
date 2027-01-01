// PiPa v3.7 P0-2 (ALNI-63) 端到端集成单测：
// 1. 全局日/月预算 80% 软告警与 100% 硬熔断通知（去重、不刷屏）
// 2. 100% 硬熔断自动暂停非关键后台采集（inbox.collect）与非紧急自动提醒，放行关键告警
// 3. 用户手动发起在 allowManualWhenExceeded=true 放行带提示、=false 时返回 BUDGET_EXCEEDED (409)
// 4. Studio RPC（llm.catalog / budget.get / budget.update / usage.summary）全维度聚合校验
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BudgetGuardState,
  LlmCatalogEntry,
  PushNotification,
  UsageAnalyticsSnapshot,
} from "@pipa/protocol";
import { createScriptedTestModels } from "@pipa/runtime";
import { createBunDaemonApp } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

const SECRET = "p0-2-budget-test-secret";

async function rpc<T = unknown>(
  app: ReturnType<typeof createBunDaemonApp>,
  method: string,
  params: Record<string, unknown> = {},
  opts?: { mutate?: boolean },
): Promise<{ status: number; body: { ok: boolean; result?: T; error?: { code: string; message: string } } }> {
  const res = await app.request("/rpc", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${SECRET}`,
    },
    body: JSON.stringify({
      id: crypto.randomUUID(),
      method,
      params,
      ...(opts?.mutate ? { clientMutationId: crypto.randomUUID() } : {}),
    }),
  });
  return {
    status: res.status,
    body: (await res.json()) as { ok: boolean; result?: T; error?: { code: string; message: string } },
  };
}

describe("PiPa P0-2 全局日/月预算熔断与 Studio 费用视图（ALNI-63）", () => {
  test("80% 软告警、100% 硬熔断暂停后台采集与非紧急提醒、放行关键告警、手动策略切换与 Studio 聚合 RPC", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "pipa-p02-budget-"));
    let nowMs = Date.parse("2027-01-02T10:00:00+08:00");
    let modelCalls = 0;
    const pushes: PushNotification[] = [];

    // 真实 Claude Sonnet 4.5 单价：input=$3, output=$15, cacheRead=$0.3, cacheWrite=$3.75 (/1M tokens)
    const sonnetCost = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

    const orch = await PipaLocalOrchestrator.open({
      dbPath: join(tmp, "pipa.sqlite"),
      now: () => nowMs,
      masterSecret: SECRET,
      onPush: (msg) => {
        pushes.push(msg);
      },
      modelsForProject: () =>
        createScriptedTestModels(
          (ctx) => {
            modelCalls += 1;
            if (ctx.lastUserText.includes("首轮高消耗")) {
              // 100k input ($0.30) + 20k output ($0.30) + 400k cacheRead ($0.12) + 40k cacheWrite ($0.15) = $0.87 (87% 日预算)
              return {
                text: "已完成首轮分析",
                usage: { input: 100_000, output: 20_000, cacheRead: 400_000, cacheWrite: 40_000 },
              };
            }
            if (ctx.lastUserText.includes("触发硬熔断")) {
              // 20k input ($0.06) + 10k output ($0.15) + 100k cacheRead ($0.03) = $0.24 -> 累计 $1.11 >= $1.00 (111%)
              return {
                text: "已完成第二轮分析",
                usage: { input: 20_000, output: 10_000, cacheRead: 100_000, cacheWrite: 0 },
              };
            }
            return {
              text: "普通回复",
              usage: { input: 1_000, output: 500, cacheRead: 4_000, cacheWrite: 0 },
            };
          },
          { cost: sonnetCost, contextWindow: 200_000, maxTokens: 64_000 },
        ),
    });

    const app = createBunDaemonApp(orch, { masterSecret: SECRET });

    try {
      // 1. llm.catalog 返回完整主流模型目录
      const catRes = await rpc<LlmCatalogEntry[]>(app, "llm.catalog");
      expect(catRes.status).toBe(200);
      expect(catRes.body.ok).toBe(true);
      expect(catRes.body.result?.some((m) => m.id === "claude-sonnet-4-5")).toBe(true);
      expect(catRes.body.result?.some((m) => m.id === "gpt-4.1")).toBe(true);
      expect(catRes.body.result?.some((m) => m.id === "gemini-2.5-pro")).toBe(true);
      expect(catRes.body.result?.some((m) => m.id === "deepseek-chat")).toBe(true);
      expect(catRes.body.result?.some((m) => m.id === "qwen3-coder")).toBe(true);

      // 2. 配置全局日预算 $1.00、月预算 $10.00、软告警 80%
      const updRes = await rpc<BudgetGuardState>(
        app,
        "budget.update",
        {
          enabled: true,
          dailyLimitUsd: 1.0,
          monthlyLimitUsd: 10.0,
          softWarnRatio: 0.8,
          timezone: "Asia/Shanghai",
          allowManualWhenExceeded: true,
          allowCriticalAlertsWhenExceeded: true,
        },
        { mutate: true },
      );
      expect(updRes.status).toBe(200);
      expect(updRes.body.result?.level).toBe("ok");
      expect(updRes.body.result?.hardCircuitOpen).toBe(false);

      // 3. 用户发起首轮对话花费 $0.87 -> 触达 80% 软告警线
      await orch.sendChat({
        threadId: "concierge",
        turnId: "turn-soft-warn",
        text: "请执行首轮高消耗调研",
        wait: true,
      });

      const stateSoft = (await rpc<BudgetGuardState>(app, "budget.get")).body.result!;
      expect(stateSoft.level).toBe("soft_warn");
      expect(stateSoft.hardCircuitOpen).toBe(false);
      expect(stateSoft.daily.spentUsd).toBeCloseTo(0.87, 4);
      expect(pushes.some((p) => p.title.includes("软告警"))).toBe(true);

      // 4. 第二轮对话花费 $0.24 -> 累计 $1.11 >= $1.00 -> 触达 100% 硬熔断
      await orch.sendChat({
        threadId: "concierge",
        turnId: "turn-hard-limit",
        text: "请继续执行并触发硬熔断",
        wait: true,
      });

      const stateHard = (await rpc<BudgetGuardState>(app, "budget.get")).body.result!;
      expect(stateHard.level).toBe("hard_limit");
      expect(stateHard.hardCircuitOpen).toBe(true);
      expect(stateHard.daily.spentUsd).toBeCloseTo(1.11, 4);
      expect(pushes.some((p) => p.title.includes("硬熔断") && p.urgency === "critical")).toBe(true);

      // 5. 硬熔断后：定时后台采集器（scheduled_agent）到期时被暂停，绝不消耗模型调用
      const collector = await orch.inbox.upsert({
        name: "每日科技资讯采集",
        kind: "scheduled_agent",
        enabled: true,
        scheduleExpr: "*/5 * * * *",
        timezone: "Asia/Shanghai",
        collectorPrompt: "收集今日 AI 行业动态",
        roleId: "researcher",
      });
      const callsBeforeCollect = modelCalls;
      // 推进 6 分钟使定时采集到期
      nowMs += 6 * 60_000;
      await orch.tickAlarms(nowMs);
      await orch.waitAllIdle();
      expect(modelCalls).toBe(callsBeforeCollect);

      const refreshedCollector = orch.inbox.getCollector(collector.id);
      expect(refreshedCollector.lastError).toContain("全局预算硬熔断");

      // 6. 硬熔断后：非紧急自动提醒被抑制，而关键告警（ActionGate）按配置放行
      const pushCountBefore = pushes.length;
      // 通过 messaging 内部通道发送一条普通提醒 -> 应被硬熔断拦截
      await orch["messaging"].dispatchPush({
        title: "普通日常提醒",
        body: "这是一条非紧急提醒",
        urgency: "normal",
      });
      expect(pushes.length).toBe(pushCountBefore);

      // 发送一条关键审批告警 -> allowCriticalAlertsWhenExceeded=true 放行
      await orch["messaging"].dispatchPush(
        {
          title: "需审批外部动作",
          body: "请确认发送邮件",
          urgency: "critical",
          gateId: "gate-demo-1",
        },
        undefined,
        { bypassKind: "action_gate" },
      );
      expect(pushes.length).toBe(pushCountBefore + 1);
      expect(pushes.at(-1)?.title).toBe("需审批外部动作");

      // 7. 手动发起策略：allowManualWhenExceeded=true 时放行并携带 budgetWarning 提示
      const manualAllowed = await orch.sendChat({
        threadId: "concierge",
        turnId: "turn-manual-allowed",
        text: "紧急人工指令",
        wait: true,
      });
      expect(manualAllowed.status).toBe("done");
      expect(manualAllowed.budgetWarning).toContain("今日费用已达上限");

      // 关闭手动放行 -> 用户手动发起对话与 roles.run 均被 BUDGET_EXCEEDED (409) 明确拦截
      await rpc(
        app,
        "budget.update",
        { allowManualWhenExceeded: false },
        { mutate: true },
      );
      const blockedChat = await rpc(
        app,
        "chat.send",
        { threadId: "concierge", text: "应该被拦住" },
        { mutate: true },
      );
      expect(blockedChat.status).toBe(409);
      expect(blockedChat.body.ok).toBe(false);
      expect(blockedChat.body.error?.code).toBe("BUDGET_EXCEEDED");

      const blockedRoleRun = await rpc(
        app,
        "roles.run",
        { roleId: "researcher", projectId: "personal-ops", inputText: "应该被拦住" },
        { mutate: true },
      );
      expect(blockedRoleRun.status).toBe(409);
      expect(blockedRoleRun.body.error?.code).toBe("BUDGET_EXCEEDED");

      // 8. Studio 只读聚合 RPC usage.summary：校验日/月/项目/角色维度与缓存命中率
      const summaryRes = await rpc<UsageAnalyticsSnapshot>(app, "usage.summary", { days: 30 });
      expect(summaryRes.status).toBe(200);
      expect(summaryRes.body.ok).toBe(true);
      const summary = summaryRes.body.result!;
      expect(summary.today.costUsd).toBeGreaterThan(1.1);
      expect(summary.today.cacheReadTokens).toBe(504_000);
      expect(summary.today.cacheWriteTokens).toBe(40_000);
      expect(summary.today.cacheHitRate).toBeGreaterThan(0.7);
      expect(summary.byDay.length).toBeGreaterThanOrEqual(1);
      expect(summary.byMonth[0]?.key).toBe("2027-01");
      expect(summary.byProject.some((p) => p.key === "global")).toBe(true);
      expect(summary.byRole.some((r) => r.key === "concierge")).toBe(true);
    } finally {
      await orch.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
