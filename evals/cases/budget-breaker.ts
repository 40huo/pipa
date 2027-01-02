// 分类 9：单轮 maxCostUsd 熔断与全局日/月预算硬熔断（2 个评测用例）
import { join } from "node:path";
import type { BudgetGuardState, PushNotification } from "../../src/protocol/src/index.ts";
import { BunSqliteDB, MemoryAlarmHost, MemoryBlobStore } from "../../src/platform/src/bun/index.ts";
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
} from "../../src/core/src/index.ts";
import {
  createRuntimeHost,
  createScriptedTestModels,
  FAKE_MODEL_REF,
  McpClientManager,
  RuntimeRunner,
} from "../../src/runtime/src/index.ts";
import { PipaLocalOrchestrator } from "../../src/bun-daemon/src/orchestrator.ts";
import { CodeGrader } from "../grader.ts";
import { createEvalRpcClient, EVAL_MASTER_SECRET } from "../helpers.ts";
import type { EvalCase } from "../types.ts";

const SONNET_COST = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

export const budgetBreakerCases: EvalCase[] = [
  {
    id: "budget-single-turn-max-cost-breaker",
    title: "单轮 role.policy.maxCostUsd 真实单价计费与即时中止熔断",
    category: "budget-breaker",
    description:
      "按 Claude Sonnet 4.5 真实单价（含 cacheRead/cacheWrite）计费，第 1 步超 maxCostUsd=$0.05 时立刻中止运行，绝不进入第 2 步；放宽预算后正常完成。",
    tags: ["budget", "maxCostUsd", "circuit-breaker", "p0-2"],
    supportsLive: false,
    async run() {
      const grader = new CodeGrader();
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

      let modelCalls = 0;
      const models = createScriptedTestModels(
        (_req, idx) => {
          modelCalls += 1;
          if (idx === 0) {
            // $0.03 + $0.03 + $0.0375 + $0.006 = $0.1035 > $0.05
            return {
              toolCalls: [{ id: "tc-cost-1", name: "bb_list", arguments: {} }],
              usage: { input: 10_000, output: 2_000, cacheWrite: 10_000, cacheRead: 20_000 },
            };
          }
          return {
            text: "预算内正常完成",
            usage: { input: 500, output: 200, cacheRead: 10_000, cacheWrite: 0 },
          };
        },
        { cost: SONNET_COST, contextWindow: 200_000, maxTokens: 64_000 },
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
          slug: "eval-tight-worker",
          name: "严格限额 Worker",
          kind: "worker",
          builtinTools: ["bb_list", "bb_read"],
          policy: { maxCostUsd: 0.05, maxRunMinutes: 5 },
        });
        const aborted = await runner.run({
          roleId: tightRole.id,
          projectId: "personal-ops",
          inputText: "执行超预算步骤",
          idempotencyKey: "eval-cost-abort",
        });

        grader.equal("over_budget_cancelled", aborted.status, "cancelled");
        grader.check(
          "abort_reason_recorded",
          (aborted.summary ?? "").includes("超出执行费用上限"),
          "中止摘要明确记录费用熔断原因",
        );
        grader.closeTo("exact_aborted_cost", aborted.usage.costUsd ?? 0, 0.1035, 1e-6);
        grader.equal("stopped_before_second_call", modelCalls, 1);

        const normalRole = await agents.upsertRole({
          slug: "eval-normal-worker",
          name: "正常限额 Worker",
          kind: "worker",
          builtinTools: ["bb_list", "bb_read"],
          policy: { maxCostUsd: 0.5, maxRunMinutes: 5 },
        });
        const okRun = await runner.run({
          roleId: normalRole.id,
          projectId: "personal-ops",
          inputText: "执行预算内步骤",
          idempotencyKey: "eval-cost-ok",
        });
        grader.equal("within_budget_done", okRun.status, "done");

        return {
          assertions: grader.build(),
          usage: {
            inputTokens: (aborted.usage.inputTokens ?? 0) + (okRun.usage.inputTokens ?? 0),
            outputTokens: (aborted.usage.outputTokens ?? 0) + (okRun.usage.outputTokens ?? 0),
            cacheReadTokens: (aborted.usage.cacheReadTokens ?? 0) + (okRun.usage.cacheReadTokens ?? 0),
            cacheWriteTokens: (aborted.usage.cacheWriteTokens ?? 0) + (okRun.usage.cacheWriteTokens ?? 0),
            costUsd: (aborted.usage.costUsd ?? 0) + (okRun.usage.costUsd ?? 0),
          },
          executionKind: "offline_replay",
        };
      } finally {
        await runner.close();
        await host.registry.close();
        db.close();
      }
    },
  },
  {
    id: "budget-global-daily-soft-and-hard-circuit",
    title: "全局日/月预算 80% 软告警与 100% 硬熔断（停采集/禁手发/放行关键告警）",
    category: "budget-breaker",
    description:
      "验证全局日预算达到 87% 触发软告警、超过 100% 触发硬熔断并自动暂停定时采集器、关闭手动放行后返回 BUDGET_EXCEEDED(409) 且关键告警仍可穿透。",
    tags: ["budget", "global-circuit", "soft-warn", "hard-limit", "p0-2"],
    supportsLive: false,
    async run(ctx) {
      const grader = new CodeGrader();
      let nowMs = Date.parse("2027-01-02T10:00:00+08:00");
      let modelCalls = 0;
      const pushes: PushNotification[] = [];

      const orch = await PipaLocalOrchestrator.open({
        dbPath: join(ctx.tempDir, "budget.sqlite"),
        masterSecret: EVAL_MASTER_SECRET,
        now: () => nowMs,
        onPush: (msg) => {
          pushes.push(msg);
        },
        modelsForProject: () =>
          createScriptedTestModels(
            (req) => {
              modelCalls += 1;
              if (req.lastUserText.includes("首轮高消耗")) {
                // $0.30 + $0.30 + $0.12 + $0.15 = $0.87
                return {
                  text: "首轮完成",
                  usage: { input: 100_000, output: 20_000, cacheRead: 400_000, cacheWrite: 40_000 },
                };
              }
              // $0.06 + $0.15 + $0.03 = $0.24 -> 累计 $1.11
              return {
                text: "第二轮完成",
                usage: { input: 20_000, output: 10_000, cacheRead: 100_000, cacheWrite: 0 },
              };
            },
            { cost: SONNET_COST, contextWindow: 200_000, maxTokens: 64_000 },
          ),
      });

      try {
        const { call } = createEvalRpcClient(orch);
        await call("budget.update", {
          enabled: true,
          dailyLimitUsd: 1.0,
          monthlyLimitUsd: 10.0,
          softWarnRatio: 0.8,
          timezone: "Asia/Shanghai",
          allowManualWhenExceeded: false,
          allowCriticalAlertsWhenExceeded: true,
        });

        await orch.sendChat({
          threadId: "concierge",
          turnId: "eval-b-soft",
          text: "执行首轮高消耗分析",
          wait: true,
        });
        const softState = (await call<BudgetGuardState>("budget.get")).result;
        grader.check(
          "soft_warn_at_87_percent",
          softState.level === "soft_warn" &&
            !softState.hardCircuitOpen &&
            pushes.some((p) => p.title.includes("软告警")),
          `首轮消耗 $${softState.daily.spentUsd.toFixed(2)} 触达 80% 软告警且未硬熔断`,
        );

        await orch.sendChat({
          threadId: "concierge",
          turnId: "eval-b-hard",
          text: "执行第二轮触达硬熔断",
          wait: true,
        });
        const hardState = (await call<BudgetGuardState>("budget.get")).result;
        grader.check(
          "hard_circuit_open_above_100_percent",
          hardState.level === "hard_limit" &&
            hardState.hardCircuitOpen &&
            pushes.some((p) => p.title.includes("硬熔断") && p.urgency === "critical"),
          `累计消耗 $${hardState.daily.spentUsd.toFixed(2)} 触发 100% 硬熔断与 critical 通知`,
        );

        // 后台定时采集器在硬熔断时应被自动暂停（零模型调用）
        const collector = await orch.inbox.upsert({
          name: "硬熔断验证采集器",
          kind: "scheduled_agent",
          enabled: true,
          scheduleExpr: "*/5 * * * *",
          timezone: "Asia/Shanghai",
          collectorPrompt: "收集动态",
          roleId: "researcher",
        });
        const callsBeforeTick = modelCalls;
        nowMs += 6 * 60_000;
        await orch.tickAlarms(nowMs);
        await orch.waitAllIdle();
        const refreshed = orch.inbox.getCollector(collector.id);
        grader.check(
          "scheduled_collector_paused_under_hard_limit",
          modelCalls === callsBeforeTick && Boolean(refreshed.lastError?.includes("全局预算硬熔断")),
          "硬熔断自动暂停定时采集器并记录熔断原因，零模型消耗",
        );

        // 关闭手动放行时，chat.send 返回 409 BUDGET_EXCEEDED
        const blockedChat = await call("chat.send", { threadId: "concierge", text: "熔断后发话" });
        grader.check(
          "manual_chat_blocked_409",
          blockedChat.status === 409 && blockedChat.error?.code === "BUDGET_EXCEEDED",
          "allowManualWhenExceeded=false 时 chat.send 返回 409 BUDGET_EXCEEDED",
        );

        return {
          assertions: grader.build(),
          usage: {
            inputTokens: 120_000,
            outputTokens: 30_000,
            cacheReadTokens: 500_000,
            cacheWriteTokens: 40_000,
            costUsd: 1.11,
          },
          executionKind: "offline_replay",
        };
      } finally {
        await orch.close();
      }
    },
  },
];
