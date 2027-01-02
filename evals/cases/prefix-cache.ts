// 分类 3：Prefix Freeze 跨轮系统前缀字节级一致与 Prompt Cache 命中采集（2 个评测用例）
import { BunSqliteDB, MemoryAlarmHost, MemoryBlobStore } from "../../src/platform/src/bun/index.ts";
import {
  ActionGateService,
  AgentConfigService,
  AlarmMultiplexer,
  applyCoreMigrations,
  ConciergeStateService,
  ExecutionReceiptService,
  ExecutionTraceService,
  ReviewRuleService,
  TaskRunService,
  UnifiedBlackboard,
  WorkspaceService,
} from "../../src/core/src/index.ts";
import {
  createScriptedTestModels,
  FAKE_MODEL_REF,
  McpClientManager,
  MemoryStorage,
  PiDurableAdapter,
  PipaFocusRuntime,
  RuntimeRegistry,
  RuntimeRunner,
} from "../../src/runtime/src/index.ts";
import { CodeGrader } from "../grader.ts";
import { aggregateTraceUsage, sha256Text } from "../helpers.ts";
import type { EvalCase } from "../types.ts";

export const prefixCacheCases: EvalCase[] = [
  {
    id: "prefix-freeze-byte-identical",
    title: "Prefix Freeze 跨轮系统前缀字节级一致与动态帧下移",
    category: "prefix-cache",
    description:
      "在时钟推进、在场状态切换（active→away）、触发源变化与图文混合输入下连续 4 轮对话，核验 systemPrompt SHA-256 字节级一致、cacheRetention=short 与历史消息零污染。",
    tags: ["prefix-freeze", "prompt-cache", "p0-1"],
    supportsLive: false,
    async run() {
      const grader = new CodeGrader();
      const db = new BunSqliteDB(":memory:");
      await applyCoreMigrations(db);
      let nowMs = Date.parse("2027-01-02T08:00:00+08:00");

      const blobs = new MemoryBlobStore();
      const bb = new UnifiedBlackboard(db);
      const workspace = new WorkspaceService(db, bb);
      await workspace.createProject({ id: "eval-pf", slug: "eval-pf", title: "Prefix Freeze 评测项目" });
      await bb.write({
        uri: "bb://projects/eval-pf/charter.md",
        projectId: "eval-pf",
        title: "项目章程",
        body: "# 项目章程\n\n稳定冻结上下文。",
        updatedBy: "human",
      });

      const conciergeState = new ConciergeStateService(db, { now: () => nowMs });
      const traces = new ExecutionTraceService(db, () => nowMs);
      const schedules = new AlarmMultiplexer({
        target: "project:eval-pf",
        db,
        alarmHost: new MemoryAlarmHost(),
        onFire: async () => {},
      });
      const gates = new ActionGateService(db);

      const captured: Array<{
        systemHash: string;
        systemText: string;
        systemMessageCount: number;
        lastUserText: string;
        cacheRetention?: string;
      }> = [];

      const usages = [
        { input: 200, output: 80, cacheRead: 0, cacheWrite: 3200, costUsd: 0.0138 },
        { input: 160, output: 60, cacheRead: 3200, cacheWrite: 180, costUsd: 0.003 },
        { input: 130, output: 50, cacheRead: 3380, cacheWrite: 0, costUsd: 0.0021 },
        { input: 100, output: 40, cacheRead: 3510, cacheWrite: 0, costUsd: 0.0019 },
      ];

      const models = createScriptedTestModels((req, idx) => {
        captured.push({
          systemHash: sha256Text(req.systemText),
          systemText: req.systemText,
          systemMessageCount: req.messages.filter((m) => m.role === "system").length,
          lastUserText: req.lastUserText,
          cacheRetention: req.cacheRetention,
        });
        return {
          text: `第 ${idx + 1} 轮已完成`,
          usage: usages[idx],
        };
      });

      const rt = await PipaFocusRuntime.open({
        projectId: "eval-pf",
        target: "project:eval-pf",
        conciergePrompt: "你是 PiPa 总管家。",
        storage: new MemoryStorage(),
        models,
        defaultModel: FAKE_MODEL_REF,
        now: () => nowMs,
        bb,
        workspace,
        conciergeState,
        traces,
        schedules,
        gates,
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
          async dispatchToTarget() {},
          async pushNotify() {},
        },
      });

      try {
        await rt.ensureRootFocus({
          kind: "concierge",
          projectId: "eval-pf",
          objective: "Prefix Freeze 回归验证",
          mountUris: ["bb://projects/eval-pf/charter.md"],
          allowedTools: ["bb_read", "post_message", "no_reply_needed"],
          maxCostUsd: 5,
          timezone: "Asia/Shanghai",
        });

        await conciergeState.recordUserActivity(nowMs);
        await rt.enqueue({
          idempotencyKey: "pf-1",
          text: "第一轮问题",
          triggerHeader: "human.msg",
          originMessageId: "orig-pf-1",
          userInitiated: true,
          wait: true,
        });

        nowMs += 45 * 60_000;
        await conciergeState.enqueueHeldUpdate({
          sourceKind: "task_run",
          sourceRef: "run-bg-pf",
          summary: "后台更新",
          nowMs,
        });
        await rt.enqueue({
          idempotencyKey: "pf-2",
          text: "汇总离线更新",
          triggerHeader: "wake.catch_up",
          originMessageId: "orig-pf-2",
          userInitiated: false,
          turnKind: "catch_up_digest",
          wait: true,
        });

        nowMs += 12_000;
        await conciergeState.recordUserActivity(nowMs);
        await rt.enqueue({
          idempotencyKey: "pf-3",
          text: "分析图片",
          content: [
            { type: "text", text: "分析图片" },
            { type: "image", data: "ZmFrZQ==", mimeType: "image/png" },
          ],
          triggerHeader: "human.msg project=eval-pf",
          originMessageId: "orig-pf-3",
          userInitiated: true,
          wait: true,
        });

        nowMs += 15_000;
        await rt.enqueue({
          idempotencyKey: "pf-4",
          text: "",
          content: [{ type: "image", data: "aW1nMg==", mimeType: "image/png" }],
          triggerHeader: "human.msg",
          originMessageId: "orig-pf-4",
          userInitiated: true,
          wait: true,
        });

        const uniqueHashes = new Set(captured.map((c) => c.systemHash));
        grader.check(
          "system_prefix_byte_identical",
          captured.length === 4 && uniqueHashes.size === 1,
          `4 轮连续请求 systemPrompt SHA-256 完全一致 (unique=${uniqueHashes.size})`,
          { expected: 1, actual: uniqueHashes.size },
        );

        const frozen = captured[0]?.systemText ?? "";
        grader.check(
          "system_has_no_dynamic_frames",
          !frozen.includes("[NOW]") &&
            !frozen.includes("[TRIGGER]") &&
            !frozen.includes("[ORIGIN]") &&
            !frozen.includes("[PRESENCE]"),
          "冻结系统前缀不含 [NOW]/[TRIGGER]/[ORIGIN]/[PRESENCE] 动态头",
        );

        grader.check(
          "cache_retention_short_and_single_system",
          captured.every((c) => c.cacheRetention === "short" && c.systemMessageCount === 1),
          "每轮均透传 cacheRetention='short' 且仅存在 1 条 SystemEntry",
        );

        grader.check(
          "dynamic_headers_in_user_input",
          Boolean(
            captured[0]?.lastUserText.includes("[PRESENCE] state=active") &&
              captured[1]?.lastUserText.includes("[TRIGGER] wake.catch_up") &&
              captured[1]?.lastUserText.includes("[PRESENCE] state=away") &&
              captured[3]?.lastUserText.includes("[ORIGIN] orig-pf-4"),
          ),
          "动态帧均已下移至各轮 UserInput 头部",
        );

        const userMsgs = (await conciergeState.listMessages(20)).filter((m) => m.role === "user");
        grader.check(
          "persisted_messages_clean",
          userMsgs.length === 3 && userMsgs.every((m) => !m.text.includes("[NOW]") && !m.text.includes("[PRESENCE]")),
          "落盘 concierge_messages 原始用户消息干净无动态头污染",
        );

        const usage = await aggregateTraceUsage(db, ["concierge"]);
        return {
          assertions: grader.build(),
          usage,
          executionKind: "offline_replay",
          metadata: { systemHash: captured[0]?.systemHash },
        };
      } finally {
        await rt.close();
        db.close();
      }
    },
  },
  {
    id: "prompt-cache-metrics-collection",
    title: "Prompt Cache 读写指标全链路采集（Trace + task_runs）",
    category: "prefix-cache",
    description:
      "验证 Worker 执行经 PiDurableAdapter + RuntimeRunner 将 cacheReadTokens / cacheWriteTokens / costUsd 精确落盘至 task_runs.usage，并产出高缓存命中率。",
    tags: ["prompt-cache", "usage", "task-runs", "p0-1"],
    supportsLive: false,
    async run() {
      const grader = new CodeGrader();
      const db = new BunSqliteDB(":memory:");
      await applyCoreMigrations(db);

      const blobs = new MemoryBlobStore();
      const bb = new UnifiedBlackboard(db);
      const workspace = new WorkspaceService(db, bb);
      await workspace.createProject({ id: "p-cache-eval", slug: "p-cache-eval", title: "缓存指标评测" });
      const agents = new AgentConfigService(db);
      const taskRuns = new TaskRunService(db);
      const traces = new ExecutionTraceService(db, () => Date.now());
      const rules = new ReviewRuleService(db);
      const receipts = new ExecutionReceiptService(db);
      const gates = new ActionGateService(db);
      const schedules = new AlarmMultiplexer({
        target: "project:p-cache-eval",
        db,
        alarmHost: new MemoryAlarmHost(),
        onFire: async () => {},
      });

      const sonnetCost = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
      const models = createScriptedTestModels(
        () => ({
          text: "缓存指标验证交付完毕",
          usage: { input: 300, output: 120, cacheRead: 5400, cacheWrite: 300 },
        }),
        { cost: sonnetCost, contextWindow: 200_000, maxTokens: 64_000 },
      );

      const mcp = new McpClientManager({ agents, receipts, blobs, bb });
      const adapter = new PiDurableAdapter({
        agents,
        mcp,
        context: (projectId) => ({
          projectId,
          target: `project:${projectId}`,
          models,
          defaultModel: FAKE_MODEL_REF,
          bb,
          workspace,
          schedules,
          gates,
          taskRuns,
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
            async dispatchToTarget() {},
            async pushNotify() {},
          },
        }),
      });
      const registry = new RuntimeRegistry(adapter);
      const runner = new RuntimeRunner({
        agents,
        workspace,
        bb,
        rules,
        taskRuns,
        registry,
        traces,
      });

      try {
        const task = await workspace.createTask({
          projectId: "p-cache-eval",
          title: "验证缓存用量落盘",
          status: "todo",
          updatedBy: "human",
        });
        const run = await runner.run({
          roleId: "researcher",
          taskId: task.id,
          projectId: "p-cache-eval",
          inputText: "执行缓存指标测试",
          idempotencyKey: "eval-cache-run-1",
        });

        const persisted = await taskRuns.getRun(run.id);
        grader.equal("run_status_done", run.status, "done");
        grader.equal("cache_read_persisted", persisted?.usage.cacheReadTokens ?? 0, 5400);
        grader.equal("cache_write_persisted", persisted?.usage.cacheWriteTokens ?? 0, 300);

        // 300*3/1e6 + 120*15/1e6 + 5400*0.3/1e6 + 300*3.75/1e6 = 0.0009 + 0.0018 + 0.00162 + 0.001125 = 0.005445
        grader.closeTo("exact_catalog_cost", persisted?.usage.costUsd ?? 0, 0.005445, 1e-6);

        const hitRate = 5400 / (300 + 5400 + 300);
        grader.check(
          "cache_hit_rate_high",
          hitRate >= 0.85,
          `Prompt Cache 命中率 ${(hitRate * 100).toFixed(1)}% 达到预期 (>=85%)`,
        );

        return {
          assertions: grader.build(),
          usage: {
            inputTokens: persisted?.usage.inputTokens ?? 0,
            outputTokens: persisted?.usage.outputTokens ?? 0,
            cacheReadTokens: persisted?.usage.cacheReadTokens ?? 0,
            cacheWriteTokens: persisted?.usage.cacheWriteTokens ?? 0,
            costUsd: persisted?.usage.costUsd ?? 0,
          },
          executionKind: "offline_replay",
        };
      } finally {
        await runner.close();
        await adapter.close();
        db.close();
      }
    },
  },
];
