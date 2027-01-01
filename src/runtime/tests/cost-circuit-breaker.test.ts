// PiPa v3.7 P0-2 (ALNI-63) 运行时费用核算与 maxCostUsd 单轮熔断端到端单测
import { describe, expect, test } from "bun:test";
import { BunSqliteDB } from "@pipa/platform/bun";
import {
  ActionGateService,
  AgentConfigService,
  AlarmMultiplexer,
  applyCoreMigrations,
  ConciergeStateService,
  ExecutionReceiptService,
  ExecutionTraceService,
  OriginMessageService,
  ReviewRuleService,
  TaskRunService,
  UnifiedBlackboard,
  WorkspaceService,
} from "@pipa/core";
import { MemoryAlarmHost, MemoryBlobStore } from "@pipa/platform/bun";
import {
  buildCustomLlmProvider,
  createRuntimeHost,
  createScriptedTestModels,
  DynamicModelsRegistry,
  FAKE_MODEL_REF,
  McpClientManager,
  RuntimeRunner,
} from "../src/index.ts";

describe("真实模型元数据注入与 role.policy.maxCostUsd 单轮熔断（ALNI-63）", () => {
  test("buildCustomLlmProvider 注入内置目录与自定义覆盖的真实 cost / contextWindow / maxTokens", () => {
    const provider = buildCustomLlmProvider({
      id: "anthropic-main",
      name: "Anthropic",
      protocol: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      authMode: "api_key",
      hasApiKey: true,
      apiKeyHint: "sk-a...1234",
      apiKey: "sk-ant-test-1234",
      models: ["claude-sonnet-4-5", "claude-haiku-4-5"],
      defaultModel: "claude-sonnet-4-5",
      isDefault: true,
      modelOverrides: {
        "claude-haiku-4-5": {
          cost: { input: 0.9, output: 4.5, cacheRead: 0.09, cacheWrite: 1.1 },
          contextWindow: 300_000,
          maxTokens: 32_000,
        },
      },
      updatedAt: 1000,
    });

    const registry = new DynamicModelsRegistry();
    registry.models.setProvider(provider);

    const sonnet = registry.models.getModel("anthropic-main", "claude-sonnet-4-5");
    expect(sonnet).toBeDefined();
    expect(sonnet!.contextWindow).toBe(200_000);
    expect(sonnet!.maxTokens).toBe(64_000);
    expect(sonnet!.cost).toEqual({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });

    const haiku = registry.models.getModel("anthropic-main", "claude-haiku-4-5");
    expect(haiku).toBeDefined();
    expect(haiku!.contextWindow).toBe(300_000);
    expect(haiku!.maxTokens).toBe(32_000);
    expect(haiku!.cost).toEqual({ input: 0.9, output: 4.5, cacheRead: 0.09, cacheWrite: 1.1 });
  });

  test("PiDurableAdapter + RuntimeRunner 按真实单价（含 cacheRead/cacheWrite）计费并在超 maxCostUsd 时真实中止", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const now = () => Date.now();
    const bb = new UnifiedBlackboard(db, { now });
    const workspace = new WorkspaceService(db, bb, now);
    await workspace.ensureEvergreenProject();
    const agents = new AgentConfigService(db);
    const rules = new ReviewRuleService(db, now);
    const taskRuns = new TaskRunService(db, now);
    const traces = new ExecutionTraceService(db, now);
    const gates = new ActionGateService(db, { now });
    const receipts = new ExecutionReceiptService(db, now);
    const originMessages = new OriginMessageService(db, now);
    const conciergeState = new ConciergeStateService(db, { now });
    const blobs = new MemoryBlobStore();
    const mcp = new McpClientManager({ agents, receipts, blobs, bb });
    const schedules = new AlarmMultiplexer({
      target: "project:personal-ops",
      db,
      alarmHost: new MemoryAlarmHost(),
      now,
      onFire: async () => {},
    });

    // Claude Sonnet 4.5 真实单价：input=$3, output=$15, cacheRead=$0.3, cacheWrite=$3.75 (/1M tokens)
    const sonnetCost = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
    let modelCalls = 0;

    const models = createScriptedTestModels(
      (_ctx, idx) => {
        modelCalls += 1;
        if (idx === 0) {
          // 第 1 步调用工具，消耗：input=10,000 ($0.03) + output=2,000 ($0.03) + cacheWrite=10,000 ($0.0375) + cacheRead=20,000 ($0.006)
          // 合计 $0.1035 > role.policy.maxCostUsd ($0.05) -> 必须立刻中止，绝不能进入第 2 步！
          return {
            toolCalls: [{ id: "tc-1", name: "bb_list", arguments: {} }],
            usage: { input: 10_000, output: 2_000, cacheWrite: 10_000, cacheRead: 20_000 },
          };
        }
        return {
          text: "不应该执行到第二步",
          usage: { input: 500, output: 200, cacheRead: 10_000, cacheWrite: 0 },
        };
      },
      { cost: sonnetCost, contextWindow: 200_000, maxTokens: 64_000 },
    );

    const host = createRuntimeHost({
      agents,
      mcp,
      context: (projectId) => ({
        projectId,
        target: `project:${projectId}`,
        models,
        defaultModel: FAKE_MODEL_REF,
        bb,
        workspace,
        originMessages,
        conciergeState,
        traces,
        schedules,
        gates,
        taskRuns,
        reviewRules: rules,
        receipts,
        blobs,
        sandbox: {
          async runScript() {
            return { ok: true, output: {} };
          },
          async execContainer() {
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
        messaging: {
          dispatchToTarget: async () => {},
          pushNotify: async () => {},
        },
        now,
      }),
    });

    const runner = new RuntimeRunner({
      agents,
      workspace,
      rules,
      bb,
      taskRuns,
      registry: host.registry,
      traces,
      now,
    });

    try {
      const tightRole = await agents.upsertRole({
        slug: "tight-worker",
        name: "严格限额 Worker",
        kind: "worker",
        builtinTools: ["bb_list", "bb_read"],
        policy: { maxCostUsd: 0.05, maxRunMinutes: 5 },
      });

      const abortedRun = await runner.run({
        roleId: tightRole.id,
        projectId: "personal-ops",
        inputText: "执行超预算测试",
        idempotencyKey: "p02-over-budget-run",
      });

      expect(abortedRun.status).toBe("cancelled");
      expect(abortedRun.summary).toContain("超出执行费用上限");
      expect(abortedRun.usage.costUsd).toBeCloseTo(0.1035, 6);
      expect(abortedRun.usage.cacheReadTokens).toBe(20_000);
      expect(abortedRun.usage.cacheWriteTokens).toBe(10_000);
      // 核心断言：第 1 步超额后真实中止，绝不进入第 2 轮模型调用
      expect(modelCalls).toBe(1);

      // 放宽限额到 $0.50 -> 同类调用正常完成并精确落盘非零费用与缓存统计
      const normalRole = await agents.upsertRole({
        slug: "normal-worker",
        name: "正常限额 Worker",
        kind: "worker",
        builtinTools: ["bb_list", "bb_read"],
        policy: { maxCostUsd: 0.5, maxRunMinutes: 5 },
      });

      const okRun = await runner.run({
        roleId: normalRole.id,
        projectId: "personal-ops",
        inputText: "执行预算内测试",
        idempotencyKey: "p02-within-budget-run",
      });
      expect(okRun.status).toBe("done");
      expect(okRun.usage.costUsd).toBeGreaterThan(0);
      expect(okRun.usage.cacheReadTokens).toBe(10_000);
    } finally {
      await runner.close();
      await host.registry.close();
      db.close();
    }
  });
});
