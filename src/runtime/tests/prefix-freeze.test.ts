import { describe, expect, test } from "bun:test";
import { BunSqliteDB, MemoryAlarmHost, MemoryBlobStore } from "@pipa/platform/bun";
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
} from "@pipa/core";
import {
  createScriptedTestModels,
  diffUsage,
  FAKE_MODEL_REF,
  FocusMetaDoc,
  formatTurnContextHeader,
  McpClientManager,
  MemoryStorage,
  normalizeUsageBase,
  PiDurableAdapter,
  PipaFocusRuntime,
  prependTurnContext,
  RuntimeRegistry,
  RuntimeRunner,
  usageTotals,
  type UserInput,
} from "../src/index.ts";
import { BACKGROUND_CONTEXT, type UsageState } from "../src/host.ts";

describe("P0-1 Prefix Freeze 与 Prompt Cache 全链路可观测", () => {
  test("formatTurnContextHeader 与 prependTurnContext 兼容纯文本、图文混合与纯图片输入且不修改原对象", () => {
    const header = formatTurnContextHeader({
      nowMs: Date.parse("2026-12-12T09:30:05+08:00"),
      timezone: "Asia/Shanghai",
      triggerHeader: "human.msg project=demo",
      originMessageId: "orig-1",
      presenceHeader: "[PRESENCE] state=active idle=5s session_turns=1 holding=0",
    });

    expect(header).toContain("[NOW] 2026-12-12 09:30:05");
    expect(header).toContain("[TRIGGER] human.msg project=demo");
    expect(header).toContain("[ORIGIN] orig-1");
    expect(header).toContain("[PRESENCE] state=active");

    // 1. 纯文本
    expect(prependTurnContext("你好", header)).toBe(`${header}\n\n你好`);
    expect(prependTurnContext("", header)).toBe(header);

    // 2. 图文混合：前置到首个 TextContent，不修改入参
    const mixedInput: UserInput = [
      { type: "text", text: "请看截图" },
      { type: "image", data: "ZmFrZQ==", mimeType: "image/png" },
    ];
    const mixedOut = prependTurnContext(mixedInput, header);
    expect(Array.isArray(mixedOut)).toBe(true);
    expect(mixedOut).toEqual([
      { type: "text", text: `${header}\n\n请看截图` },
      { type: "image", data: "ZmFrZQ==", mimeType: "image/png" },
    ]);
    // 原数组元素未被就地篡改
    expect((mixedInput[0] as { type: "text"; text: string }).text).toBe("请看截图");

    // 3. 图片在前、文本在后：仍前置到首个 TextContent
    const imgFirst: UserInput = [
      { type: "image", data: "ZmFrZQ==", mimeType: "image/png" },
      { type: "text", text: "后置说明" },
    ];
    expect(prependTurnContext(imgFirst, header)).toEqual([
      { type: "image", data: "ZmFrZQ==", mimeType: "image/png" },
      { type: "text", text: `${header}\n\n后置说明` },
    ]);

    // 4. 纯图片无 TextContent：在最前插入携带动态头的 TextContent
    const imageOnly: UserInput = [{ type: "image", data: "ZmFrZQ==", mimeType: "image/png" }];
    expect(prependTurnContext(imageOnly, header)).toEqual([
      { type: "text", text: header },
      { type: "image", data: "ZmFrZQ==", mimeType: "image/png" },
    ]);
  });

  test("同一会话连续多轮在时钟推进、在场态/trigger/origin 变化及多模态图片输入下，systemPrompt 字节级完全相等且不污染用户消息", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    let nowMs = Date.parse("2026-12-12T08:00:00+08:00");
    const blobs = new MemoryBlobStore();
    const bb = new UnifiedBlackboard(db);
    const workspace = new WorkspaceService(db, bb);
    await workspace.createProject({ id: "demo", slug: "demo", title: "Demo 项目" });
    await bb.write({
      uri: "bb://projects/demo/charter.md",
      projectId: "demo",
      title: "Demo 章程",
      body: "# Demo 章程\n\n稳定项目说明。",
      updatedBy: "human",
    });

    const rules = new ReviewRuleService(db);
    const rule = await rules.proposeOrAccumulate({
      scope: "global",
      title: "口径规范",
      ruleText: "所有汇报必须给出事实来源",
    });
    await rules.approve(rule.id, "human");

    const conciergeState = new ConciergeStateService(db, { now: () => nowMs });
    const traces = new ExecutionTraceService(db, () => nowMs);
    const schedules = new AlarmMultiplexer({
      target: "project:demo",
      db,
      alarmHost: new MemoryAlarmHost(),
      onFire: async () => {},
    });
    const gates = new ActionGateService(db);

    const captured: Array<{
      systemText: string;
      systemMessageCount: number;
      lastUserContent: unknown;
      lastUserText: string;
      cacheRetention?: string;
    }> = [];

    const turnUsages = [
      { input: 200, output: 80, cacheRead: 0, cacheWrite: 3000, costUsd: 0.012 },
      { input: 150, output: 60, cacheRead: 3000, cacheWrite: 200, costUsd: 0.004 },
      { input: 120, output: 50, cacheRead: 3200, cacheWrite: 0, costUsd: 0.003 },
      { input: 90, output: 40, cacheRead: 3320, cacheWrite: 0, costUsd: 0.002 },
    ];

    const models = createScriptedTestModels((ctx, idx) => {
      const lastUser = [...ctx.messages].reverse().find((m) => m.role === "user");
      captured.push({
        systemText: ctx.systemText,
        systemMessageCount: ctx.messages.filter((m) => m.role === "system").length,
        lastUserContent: lastUser?.content,
        lastUserText: ctx.lastUserText,
        cacheRetention: ctx.cacheRetention,
      });
      return {
        text: `第 ${idx + 1} 轮回复`,
        usage: turnUsages[idx],
      };
    });

    const rt = await PipaFocusRuntime.open({
      projectId: "demo",
      target: "project:demo",
      conciergePrompt: "你是 PiPa 总管家。",
      storage: new MemoryStorage(),
      models,
      defaultModel: FAKE_MODEL_REF,
      now: () => nowMs,
      bb,
      workspace,
      conciergeState,
      traces,
      reviewRules: rules,
      schedules,
      gates,
      blobs,
      listWorkerRoles: async () => [
        { id: "researcher", slug: "researcher", name: "调研员", description: "资料收集与归纳" },
      ],
      sandbox: {
        async runScript() { return { ok: true, output: {} }; },
        async execContainer() { return { exitCode: 0, stdout: "", stderr: "" }; },
      },
      messaging: {
        async dispatchToTarget() {},
        async pushNotify() {},
      },
    });

    try {
      await rt.ensureRootFocus({
        kind: "concierge",
        projectId: "demo",
        objective: "总管家常驻对话",
        mountUris: ["bb://projects/demo/charter.md"],
        allowedTools: ["bb_read", "post_message", "no_reply_needed"],
        maxCostUsd: 5,
        timezone: "Asia/Shanghai",
      });

      // Turn 1: Active 在场 + 文本消息 + human.msg
      await conciergeState.recordUserActivity(nowMs);
      conciergeState.setViewContext({ anyVisible: true, conciergeOpen: true, activeView: "chat", activeUri: null, activeTaskId: null });
      await rt.enqueue({
        idempotencyKey: "turn-1",
        text: "第一轮普通文本问题",
        triggerHeader: "human.msg",
        originMessageId: "orig-1",
        userInitiated: true,
        wait: true,
      });

      // Turn 2: 时钟推进 45 分钟（在场态切为 Away），切换视图并存在 holding 更新 + wake.catch_up
      nowMs += 45 * 60_000;
      conciergeState.setViewContext({
        anyVisible: false,
        conciergeOpen: false,
        activeView: "docs",
        activeUri: "bb://projects/demo/charter.md",
        activeTaskId: null,
      });
      await conciergeState.enqueueHeldUpdate({
        sourceKind: "task_run",
        sourceRef: "run-bg-1",
        summary: "后台调研已完成",
        nowMs,
      });
      await rt.enqueue({
        idempotencyKey: "turn-2",
        text: "请汇总离线期间的更新",
        triggerHeader: "wake.catch_up",
        originMessageId: "orig-2",
        userInitiated: false,
        turnKind: "catch_up_digest",
        wait: true,
      });

      // Turn 3: 时钟推进 + 图文混合多模态消息
      nowMs += 10_000;
      await conciergeState.recordUserActivity(nowMs);
      await rt.enqueue({
        idempotencyKey: "turn-3",
        text: "请分析这张报错截图",
        content: [
          { type: "text", text: "请分析这张报错截图" },
          { type: "image", data: "aW1nLTE=", mimeType: "image/png" },
        ],
        triggerHeader: "human.msg project=demo",
        originMessageId: "orig-3",
        userInitiated: true,
        wait: true,
      });

      // Turn 4: 时钟推进 + 纯图片消息（无用户文字）
      nowMs += 15_000;
      await rt.enqueue({
        idempotencyKey: "turn-4",
        text: "",
        content: [{ type: "image", data: "aW1nLTI=", mimeType: "image/png" }],
        triggerHeader: "human.msg",
        originMessageId: "orig-4",
        userInitiated: true,
        wait: true,
      });

      expect(captured).toHaveLength(4);

      // 1. 连续 4 轮 System Prompt 字节级完全相等，且 pi-durable 仅写入初始 1 条 SystemEntry
      const frozenSystem = captured[0]!.systemText;
      for (const turn of captured) {
        expect(turn.systemText).toBe(frozenSystem);
        expect(turn.systemMessageCount).toBe(1);
        expect(turn.cacheRetention).toBe("short");
      }

      // 冻结前缀包含静态与相对稳定上下文，不含任何动态帧
      expect(frozenSystem).toContain("你是 PiPa 总管家。");
      expect(frozenSystem).toContain("[FOCUS] kind=concierge project=demo max_cost=$5");
      expect(frozenSystem).toContain("Demo 项目");
      expect(frozenSystem).toContain("调研员");
      expect(frozenSystem).toContain("所有汇报必须给出事实来源");
      expect(frozenSystem).toContain("稳定项目说明。");
      expect(frozenSystem).not.toContain("[NOW]");
      expect(frozenSystem).not.toContain("[TRIGGER]");
      expect(frozenSystem).not.toContain("[ORIGIN]");
      expect(frozenSystem).not.toContain("[PRESENCE]");

      // 2. 每轮动态头准确送达模型当轮 UserInput
      expect(captured[0]!.lastUserText).toContain("[NOW] 2026-12-12 08:00:00");
      expect(captured[0]!.lastUserText).toContain("[TRIGGER] human.msg");
      expect(captured[0]!.lastUserText).toContain("[ORIGIN] orig-1");
      expect(captured[0]!.lastUserText).toContain("[PRESENCE] state=active");
      expect(captured[0]!.lastUserText).toContain("第一轮普通文本问题");

      expect(captured[1]!.lastUserText).toContain("[NOW] 2026-12-12 08:45:00");
      expect(captured[1]!.lastUserText).toContain("[TRIGGER] wake.catch_up");
      expect(captured[1]!.lastUserText).toContain("[ORIGIN] orig-2");
      expect(captured[1]!.lastUserText).toContain("[PRESENCE] state=away");
      expect(captured[1]!.lastUserText).toContain("holding=1");

      // Turn 3：图文混合保留 ImageContent，动态头前置到首个 TextContent
      expect(Array.isArray(captured[2]!.lastUserContent)).toBe(true);
      const turn3Parts = captured[2]!.lastUserContent as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
      expect(turn3Parts[0]?.type).toBe("text");
      expect(turn3Parts[0]?.text).toContain("[NOW] 2026-12-12 08:45:10");
      expect(turn3Parts[0]?.text).toContain("[TRIGGER] human.msg project=demo");
      expect(turn3Parts[0]?.text).toContain("[ORIGIN] orig-3");
      expect(turn3Parts[0]?.text).toContain("[PRESENCE]");
      expect(turn3Parts[0]?.text).toContain("请分析这张报错截图");
      expect(turn3Parts[1]).toEqual({ type: "image", data: "aW1nLTE=", mimeType: "image/png" });

      // Turn 4：纯图片前置 TextContent 动态头，图片完整保留
      expect(Array.isArray(captured[3]!.lastUserContent)).toBe(true);
      const turn4Parts = captured[3]!.lastUserContent as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
      expect(turn4Parts[0]?.type).toBe("text");
      expect(turn4Parts[0]?.text).toContain("[NOW] 2026-12-12 08:45:25");
      expect(turn4Parts[0]?.text).toContain("[TRIGGER] human.msg");
      expect(turn4Parts[0]?.text).toContain("[ORIGIN] orig-4");
      expect(turn4Parts[1]).toEqual({ type: "image", data: "aW1nLTI=", mimeType: "image/png" });

      // 3. concierge_messages 给用户展示的原文干净无污染
      const persistedUserMsgs = (await conciergeState.listMessages(20)).filter((m) => m.role === "user");
      expect(persistedUserMsgs.map((m) => m.text)).toEqual([
        "第一轮普通文本问题",
        "请分析这张报错截图",
        "",
      ]);
      for (const m of persistedUserMsgs) {
        expect(m.text).not.toContain("[NOW]");
        expect(m.text).not.toContain("[TRIGGER]");
        expect(m.text).not.toContain("[ORIGIN]");
        expect(m.text).not.toContain("[PRESENCE]");
      }

      // 4. Trace 准确记录每轮增量（含 cacheReadTokens / cacheWriteTokens）
      const turn1Usage = (await traces.byTurn("concierge", "turn-1")).find((s) => s.kind === "usage");
      const turn2Usage = (await traces.byTurn("concierge", "turn-2")).find((s) => s.kind === "usage");
      const turn3Usage = (await traces.byTurn("concierge", "turn-3")).find((s) => s.kind === "usage");
      expect(turn1Usage?.kind === "usage" && turn1Usage.usage).toMatchObject({
        inputTokens: 200,
        outputTokens: 80,
        cacheReadTokens: 0,
        cacheWriteTokens: 3000,
      });
      expect(turn1Usage?.kind === "usage" ? turn1Usage.usage.costUsd : -1).toBeCloseTo(0.012, 10);
      expect(turn2Usage?.kind === "usage" && turn2Usage.usage).toMatchObject({
        inputTokens: 150,
        outputTokens: 60,
        cacheReadTokens: 3000,
        cacheWriteTokens: 200,
      });
      expect(turn2Usage?.kind === "usage" ? turn2Usage.usage.costUsd : -1).toBeCloseTo(0.004, 10);
      expect(turn3Usage?.kind === "usage" && turn3Usage.usage).toMatchObject({
        inputTokens: 120,
        outputTokens: 50,
        cacheReadTokens: 3200,
        cacheWriteTokens: 0,
      });
      expect(turn3Usage?.kind === "usage" ? turn3Usage.usage.costUsd : -1).toBeCloseTo(0.003, 10);
    } finally {
      await rt.close();
      db.close();
    }
  });

  test("usageTotals / diffUsage / usageBase 兼容历史无缓存字段快照，且 Runner 落盘 cacheReadTokens / cacheWriteTokens", async () => {
    const state: UsageState = {
      models: {
        "anthropic/claude-sonnet": {
          input: 120,
          output: 60,
          cacheRead: 4200,
          cacheWrite: 300,
          totalTokens: 4680,
          cost: { input: 0.001, output: 0.002, cacheRead: 0.0005, cacheWrite: 0.001, total: 0.0045 },
        },
      },
      tools: {
        web_search: {
          input: 30,
          output: 10,
          cacheRead: 100,
          cacheWrite: 50,
          totalTokens: 190,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0005 },
        },
      },
    };
    const totals = usageTotals(state);
    expect(totals).toMatchObject({
      inputTokens: 150,
      outputTokens: 70,
      cacheReadTokens: 4300,
      cacheWriteTokens: 350,
    });
    expect(totals.costUsd).toBeCloseTo(0.005, 10);

    // 兼容历史缺少 cache 字段的 usageBase（不产生 NaN）
    const legacyBase = { inputTokens: 50, outputTokens: 20, costUsd: 0.001 };
    expect(normalizeUsageBase(legacyBase)).toEqual({
      inputTokens: 50,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.001,
    });
    const delta = diffUsage(totals, legacyBase);
    expect(delta).toMatchObject({
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 4300,
      cacheWriteTokens: 350,
    });
    expect(delta.costUsd).toBeCloseTo(0.004, 10);

    // 验证运行态 FocusMetaDoc 存在老快照时，usageBase 正常回填 0
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const blobs = new MemoryBlobStore();
    const bb = new UnifiedBlackboard(db);
    const workspace = new WorkspaceService(db, bb);
    await workspace.createProject({ id: "p-cache", slug: "p-cache", title: "缓存验证" });
    const agents = new AgentConfigService(db);
    const taskRuns = new TaskRunService(db);
    const traces = new ExecutionTraceService(db, () => Date.now());
    const rules = new ReviewRuleService(db);
    const receipts = new ExecutionReceiptService(db);
    const gates = new ActionGateService(db);
    const schedules = new AlarmMultiplexer({
      target: "project:p-cache",
      db,
      alarmHost: new MemoryAlarmHost(),
      onFire: async () => {},
    });

    const rt = await PipaFocusRuntime.open({
      projectId: "p-cache",
      target: "project:p-cache",
      storage: new MemoryStorage(),
      models: createScriptedTestModels(() => ({ text: "ok" })),
      defaultModel: FAKE_MODEL_REF,
      bb,
      workspace,
      schedules,
      gates,
      blobs,
      sandbox: {
        async runScript() { return { ok: true, output: {} }; },
        async execContainer() { return { exitCode: 0, stdout: "", stderr: "" }; },
      },
      messaging: {
        async dispatchToTarget() {},
        async pushNotify() {},
      },
    });

    try {
      const conv = await rt.ensureRootFocus({
        kind: "project_lead",
        projectId: "p-cache",
        objective: "legacy usageBase",
        mountUris: [],
        allowedTools: [],
        maxCostUsd: 2,
      });
      // 模拟历史 SQLite 遗留的旧 usageBase 结构（无 cacheReadTokens/cacheWriteTokens）
      await conv.commit(async (tx) => {
        const meta = await tx.doc(FocusMetaDoc, conv.id);
        meta.accountingRun = "legacy-run";
        (meta as unknown as { usageBase: Record<string, number> }).usageBase = {
          inputTokens: 10,
          outputTokens: 5,
          costUsd: 0.001,
        };
      }, BACKGROUND_CONTEXT);
      expect(await rt.usageBase("legacy-run")).toEqual({
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0.001,
      });
    } finally {
      await rt.close();
    }

    // 验证 PiDurableAdapter + RuntimeRunner 将 cacheReadTokens / cacheWriteTokens 落盘至 task_runs.usage
    const models = createScriptedTestModels(() => ({
      text: "Worker 交付完毕",
      usage: { input: 240, output: 90, cacheRead: 4800, cacheWrite: 600, costUsd: 0.015 },
    }));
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
          async runScript() { return { ok: true, output: {} }; },
          async execContainer() { return { exitCode: 0, stdout: "", stderr: "" }; },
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
        projectId: "p-cache",
        title: "验证缓存用量落盘",
        status: "todo",
        updatedBy: "human",
      });
      const run = await runner.run({
        roleId: "researcher",
        taskId: task.id,
        projectId: "p-cache",
        inputText: "执行一次调研",
        idempotencyKey: "run-cache-1",
      });
      expect(run.status).toBe("done");
      expect(run.usage).toEqual({
        inputTokens: 240,
        outputTokens: 90,
        cacheReadTokens: 4800,
        cacheWriteTokens: 600,
        costUsd: 0.015,
      });
      const persisted = await taskRuns.getRun(run.id);
      expect(persisted?.usage).toEqual(run.usage);
    } finally {
      await adapter.close();
      db.close();
    }
  });
});
