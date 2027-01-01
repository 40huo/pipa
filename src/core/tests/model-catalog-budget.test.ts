// PiPa v3.7 P0-2 (ALNI-63) 核心单测：
// 1. 内置模型元数据目录匹配（Anthropic / OpenAI / Gemini / DeepSeek / Qwen）与本地端点默认零费
// 2. 用户自定义单价/窗口覆盖、校验拦截与持久化留存
// 3. 含 cacheRead / cacheWrite 的精确费用核算
// 4. 全局日/月预算状态机与 80% 软告警 / 100% 硬熔断去重触发
import { describe, expect, test } from "bun:test";
import { BunSqliteDB } from "@pipa/platform/bun";
import {
  applyCoreMigrations,
  BudgetService,
  BUILTIN_MODEL_CATALOG,
  calculateModelUsageCost,
  LlmConfigService,
  matchBuiltinModelCatalog,
  resolveModelMetadata,
  sanitizeModelOverrides,
} from "../src/index.ts";

describe("模型元数据内置目录、自定义覆盖与费用核算（ALNI-63）", () => {
  test("内置目录覆盖五大厂商主流模型，兼容厂商前缀、版本号变体、日期后缀与标签", () => {
    expect(BUILTIN_MODEL_CATALOG.length).toBeGreaterThanOrEqual(25);

    // Anthropic Claude
    const sonnet = matchBuiltinModelCatalog("anthropic/claude-sonnet-4.5");
    expect(sonnet?.id).toBe("claude-sonnet-4-5");
    expect(sonnet?.contextWindow).toBe(200_000);
    expect(sonnet?.maxTokens).toBe(64_000);
    expect(sonnet?.cost).toEqual({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });

    expect(matchBuiltinModelCatalog("claude-opus-4-6-20260205")?.id).toBe("claude-opus-4-6");
    expect(matchBuiltinModelCatalog("claude-4-5-haiku")?.id).toBe("claude-haiku-4-5");
    expect(matchBuiltinModelCatalog("claude-3.5-haiku-20241022")?.id).toBe("claude-3-5-haiku");

    // OpenAI GPT & o 系列（确保 mini/nano 不会被基础前缀吞掉）
    const gpt41 = matchBuiltinModelCatalog("gpt-4.1");
    const gpt41Mini = matchBuiltinModelCatalog("openai/gpt-4.1-mini-2025-04-14");
    expect(gpt41?.contextWindow).toBe(1_047_576);
    expect(gpt41?.cost.input).toBe(2);
    expect(gpt41Mini?.id).toBe("gpt-4.1-mini");
    expect(gpt41Mini?.cost.input).toBe(0.4);
    expect(matchBuiltinModelCatalog("o4-mini")?.contextWindow).toBe(200_000);
    expect(matchBuiltinModelCatalog("gpt-5")?.contextWindow).toBe(400_000);

    // Google Gemini
    const geminiPro = matchBuiltinModelCatalog("models/gemini-2.5-pro-preview");
    expect(geminiPro?.id).toBe("gemini-2.5-pro");
    expect(geminiPro?.contextWindow).toBe(1_048_576);
    expect(matchBuiltinModelCatalog("google/gemini-2.5-flash-lite")?.id).toBe("gemini-2.5-flash-lite");

    // DeepSeek
    const dsChat = matchBuiltinModelCatalog("deepseek/deepseek-chat-v3-0324");
    expect(dsChat?.id).toBe("deepseek-chat");
    expect(dsChat?.cost.cacheRead).toBe(0.07);
    expect(matchBuiltinModelCatalog("deepseek-reasoner")?.maxTokens).toBe(64_000);

    // Qwen
    expect(matchBuiltinModelCatalog("qwen/qwen3-coder-480b")?.id).toBe("qwen3-coder");
    expect(matchBuiltinModelCatalog("qwen-plus-latest")?.id).toBe("qwen-plus");
    expect(matchBuiltinModelCatalog("qwen2.5:14b")?.id).toBe("qwen2.5");
  });

  test("本地回环端点默认零费但保留真实窗口，且仍允许用户显式自定义单价覆盖", () => {
    const localDefault = resolveModelMetadata("qwen2.5:14b", { localEndpoint: true });
    expect(localDefault.source).toBe("catalog");
    expect(localDefault.contextWindow).toBe(131_072);
    expect(localDefault.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

    const localCustom = resolveModelMetadata("qwen2.5:14b", {
      localEndpoint: true,
      override: { cost: { input: 0.1, output: 0.2 }, contextWindow: 65_536 },
    });
    expect(localCustom.source).toBe("custom");
    expect(localCustom.contextWindow).toBe(65_536);
    expect(localCustom.cost).toEqual({ input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 });

    const unknownFallback = resolveModelMetadata("acme/custom-private-v1");
    expect(unknownFallback.source).toBe("fallback");
    expect(unknownFallback.contextWindow).toBe(128_000);
    expect(unknownFallback.cost.input).toBe(0);
  });

  test("calculateModelUsageCost 精确核算含 cacheRead / cacheWrite 的费用", () => {
    // Claude Sonnet 4.5: input=$3, output=$15, cacheRead=$0.3, cacheWrite=$3.75 (USD / 1M tokens)
    const sonnet = resolveModelMetadata("claude-sonnet-4-5");
    const cost = calculateModelUsageCost(sonnet.cost, {
      inputTokens: 100_000, // $0.30
      outputTokens: 20_000, // $0.30
      cacheReadTokens: 500_000, // $0.15
      cacheWriteTokens: 200_000, // $0.75
    });
    expect(cost.input).toBeCloseTo(0.3, 8);
    expect(cost.output).toBeCloseTo(0.3, 8);
    expect(cost.cacheRead).toBeCloseTo(0.15, 8);
    expect(cost.cacheWrite).toBeCloseTo(0.75, 8);
    expect(cost.total).toBeCloseTo(1.5, 8);
  });

  test("LlmConfigService 持久化自定义单价/窗口覆盖、拒绝非法值并在未传覆盖时保留原值", async () => {
    const db = new BunSqliteDB(":memory:");
    try {
      await applyCoreMigrations(db);
      const svc = new LlmConfigService(db, { encryptionSecret: "test-secret" });

      const snap1 = await svc.upsert({
        id: "relay",
        name: "内部网关",
        protocol: "anthropic-messages",
        baseUrl: "https://relay.example.com",
        apiKey: "sk-test-123456",
        models: ["claude-sonnet-4-5", "private-model-x"],
        defaultModel: "claude-sonnet-4-5",
        modelOverrides: {
          "claude-sonnet-4-5": {
            cost: { input: 2.5, cacheRead: 0.25 },
            contextWindow: 1_000_000,
          },
          "private-model-x": {
            contextWindow: 64_000,
            maxTokens: 8_192,
            cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1.25 },
          },
        },
      });

      const prof = snap1.providers[0]!;
      expect(prof.modelOverrides?.["claude-sonnet-4-5"]?.contextWindow).toBe(1_000_000);
      expect(prof.resolvedModels?.["claude-sonnet-4-5"]).toMatchObject({
        source: "custom",
        catalogMatch: "claude-sonnet-4-5",
        contextWindow: 1_000_000,
        maxTokens: 64_000,
        cost: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 3.75 },
      });
      expect(prof.resolvedModels?.["private-model-x"]).toMatchObject({
        source: "custom",
        catalogMatch: null,
        contextWindow: 64_000,
        maxTokens: 8_192,
        cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1.25 },
      });

      // 仅改名时不传 modelOverrides -> 保留既有覆盖，不静默清空
      const snap2 = await svc.upsert({
        id: "relay",
        name: "内部网关（重命名）",
        protocol: "anthropic-messages",
        baseUrl: "https://relay.example.com",
        models: ["claude-sonnet-4-5", "private-model-x"],
        defaultModel: "claude-sonnet-4-5",
      });
      expect(snap2.providers[0]?.modelOverrides?.["claude-sonnet-4-5"]?.cost?.input).toBe(2.5);

      // 非法负数单价 / 非正数窗口被明确拒绝
      expect(() =>
        sanitizeModelOverrides({ m: { cost: { input: -1 } } }),
      ).toThrow("非负数字");
      expect(() =>
        sanitizeModelOverrides({ m: { contextWindow: 0 } }),
      ).toThrow("正整数");
    } finally {
      db.close();
    }
  });

  test("BudgetService 精确统计日/月/项目/角色费用与缓存命中率，并去重触发 80% 软告警与 100% 硬熔断", async () => {
    const db = new BunSqliteDB(":memory:");
    try {
      await applyCoreMigrations(db);
      const tToday = Date.parse("2027-01-02T14:00:00+08:00");
      const tYesterday = Date.parse("2027-01-01T10:00:00+08:00");
      let nowMs = tToday;

      // 准备项目、任务与角色
      await db.run(
        `INSERT INTO projects (id, slug, title, status, charter_uri, updated_at)
         VALUES ('p-alpha', 'alpha', 'Alpha 研发', 'active', 'bb://projects/p-alpha/charter.md', ?)`,
        [tToday],
      );
      await db.run(
        `INSERT INTO tasks (id, project_id, title, doc_uri, created_at, updated_at)
         VALUES ('t-1', 'p-alpha', '任务一', 'bb://projects/p-alpha/tasks/t-1.md', ?, ?)`,
        [tYesterday, tToday],
      );

      const budget = new BudgetService(db, { now: () => nowMs });
      await budget.updateConfig({
        enabled: true,
        dailyLimitUsd: 1.0,
        monthlyLimitUsd: 2.0,
        softWarnRatio: 0.8,
        timezone: "Asia/Shanghai",
      });

      // 昨天跑过一条 $0.60（不计入今日，计入本月）
      await db.run(
        `INSERT INTO task_runs (id, task_id, project_id, role_id, status, outcome_at, started_at, ended_at, usage_json)
         VALUES ('r-yest', 't-1', 'p-alpha', 'researcher', 'done', ?, ?, ?, ?)`,
        [
          tYesterday,
          tYesterday,
          tYesterday + 1000,
          JSON.stringify({
            inputTokens: 1000,
            outputTokens: 500,
            cacheReadTokens: 3000,
            cacheWriteTokens: 0,
            costUsd: 0.6,
          }),
        ],
      );

      // 今天跑一条 Worker $0.85 -> 触发今日 85% 软告警，未触发硬熔断
      await db.run(
        `INSERT INTO task_runs (id, task_id, project_id, role_id, status, outcome_at, started_at, ended_at, usage_json)
         VALUES ('r-today-1', 't-1', 'p-alpha', 'researcher', 'done', ?, ?, ?, ?)`,
        [
          tToday,
          tToday,
          tToday + 2000,
          JSON.stringify({
            inputTokens: 2000,
            outputTokens: 1000,
            cacheReadTokens: 8000,
            cacheWriteTokens: 0,
            costUsd: 0.85,
          }),
        ],
      );

      const ev1 = await budget.evaluateAndRecordAlerts(tToday);
      expect(ev1.state.level).toBe("soft_warn");
      expect(ev1.state.hardCircuitOpen).toBe(false);
      expect(ev1.state.daily.spentUsd).toBeCloseTo(0.85, 6);
      expect(ev1.state.monthly.spentUsd).toBeCloseTo(1.45, 6);
      expect(ev1.triggered).toHaveLength(1);
      expect(ev1.triggered[0]?.level).toBe("soft_warn");
      expect(ev1.triggered[0]?.periodKind).toBe("daily");

      // 同一周期内再次评估不重复触发软告警
      const ev1Repeat = await budget.evaluateAndRecordAlerts(tToday + 5000);
      expect(ev1Repeat.triggered).toHaveLength(0);

      // 今天总管家对话又消耗 $0.25（经 execution_traces）-> 今日 $1.10 (>=100%) 触发硬熔断，本月 $1.70 (85% 月软告警)
      await db.run(
        `INSERT INTO execution_traces (thread_id, turn_id, kind, data_json, created_at)
         VALUES ('concierge', 'turn-1', 'usage', ?, ?)`,
        [
          JSON.stringify({
            kind: "usage",
            usage: {
              inputTokens: 1000,
              outputTokens: 200,
              cacheReadTokens: 9000,
              cacheWriteTokens: 0,
              costUsd: 0.25,
            },
          }),
          tToday + 10_000,
        ],
      );

      const ev2 = await budget.evaluateAndRecordAlerts(tToday + 10_000);
      expect(ev2.state.level).toBe("hard_limit");
      expect(ev2.state.hardCircuitOpen).toBe(true);
      expect(ev2.state.daily.level).toBe("hard_limit");
      expect(ev2.state.monthly.level).toBe("soft_warn");
      expect(ev2.triggered.map((a) => `${a.periodKind}:${a.level}`).sort()).toEqual([
        "daily:hard_limit",
        "monthly:soft_warn",
      ]);

      // 聚合分析视图校验：日 / 月 / 项目 / 角色 与 Prompt Cache 命中率
      const analytics = await budget.getAnalytics({ days: 7, nowMs: tToday + 10_000 });
      expect(analytics.today.costUsd).toBeCloseTo(1.1, 6);
      expect(analytics.thisMonth.costUsd).toBeCloseTo(1.7, 6);
      // 总输入 = (1000+3000) + (2000+8000) + (1000+9000) = 24000, cacheRead = 20000 -> 20000/24000 = 0.8333...
      expect(analytics.rangeTotal.cacheHitRate).toBeCloseTo(20000 / 24000, 4);
      expect(analytics.byDay.map((d) => d.key)).toEqual(["2027-01-02", "2027-01-01"]);
      expect(analytics.byMonth.map((m) => m.key)).toEqual(["2027-01"]);
      expect(analytics.byProject.map((p) => p.key)).toEqual(["p-alpha", "global"]);
      expect(analytics.byRole.map((r) => r.key)).toEqual(["researcher", "concierge"]);
    } finally {
      db.close();
    }
  });
});
