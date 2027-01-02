import { describe, expect, test } from "bun:test";
import { BunSqliteDB, MemoryAlarmHost, MemoryBlobStore } from "@pipa/platform/bun";
import {
  ActionGateService,
  AlarmMultiplexer,
  applyCoreMigrations,
  ConciergeStateService,
  ExecutionTraceService,
  parseCompactCommand,
  UnifiedBlackboard,
  WorkspaceService,
} from "@pipa/core";
import {
  buildPiCompactionPolicy,
  classifyContextLevel,
  createScriptedTestModels,
  ensureStructuredHandoff,
  extractReferencedBbUris,
  FAKE_MODEL_REF,
  MemoryStorage,
  PipaFocusRuntime,
} from "../src/index.ts";

describe("P0-4 长会话上下文占用率、双阈值 Auto-Compaction 与 Segment-Opening Handoff", () => {
  test("纯函数：阈值映射、水位分级、bb:// URI 提取、结构化 Handoff 补齐与 /compact 命令解析", () => {
    const policy200k = buildPiCompactionPolicy(200_000, {
      softThresholdRatio: 0.7,
      hardThresholdRatio: 0.85,
    });
    expect(policy200k.enabled).toBe(true);
    expect(policy200k.reserveTokens).toBe(30_000); // 200k - 170k (85%)
    expect(policy200k.backgroundTokens).toBe(30_000); // 170k - 140k (70%)
    expect(policy200k.keepRecentTokens).toBe(20_000);

    const policySmall = buildPiCompactionPolicy(1_000, {
      softThresholdRatio: 0.7,
      hardThresholdRatio: 0.85,
    });
    expect(policySmall.reserveTokens).toBe(150);
    expect(policySmall.backgroundTokens).toBe(150);
    expect(policySmall.keepRecentTokens).toBe(150);

    expect(classifyContextLevel(0.45, 0.7, 0.85)).toBe("normal");
    expect(classifyContextLevel(0.7, 0.7, 0.85)).toBe("soft_warn");
    expect(classifyContextLevel(0.84, 0.7, 0.85)).toBe("soft_warn");
    expect(classifyContextLevel(0.85, 0.7, 0.85)).toBe("hard_limit");
    expect(classifyContextLevel(1.02, 0.7, 0.85)).toBe("hard_limit");

    const uris = extractReferencedBbUris([
      {
        role: "user",
        content: "请参考 bb://projects/demo/charter.md，以及 bb://memory/decisions.md。",
        timestamp: 1,
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "已查阅 bb://projects/demo/charter.md" },
          {
            type: "toolCall",
            id: "tc-1",
            name: "bb_read",
            arguments: { uri: "bb://projects/demo/tasks/t1.md" },
          },
        ],
        api: "openai-completions",
        provider: "fake-test",
        model: "fake-v2",
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: 2,
      },
    ]);
    expect(uris).toEqual([
      "bb://projects/demo/charter.md",
      "bb://memory/decisions.md",
      "bb://projects/demo/tasks/t1.md",
    ]);

    // 即使模型只回了简要文本，ensureStructuredHandoff 仍保证结构化标题、bb:// URI 与活跃任务不丢失
    const repaired = ensureStructuredHandoff("已完成阶段梳理，下一步上线鉴权改造。", {
      referencedUris: ["bb://projects/demo/charter.md"],
      activeTasks: [{ id: "task_1", title: "鉴权改造", status: "doing" }],
      focus: "鉴权与数据库迁移",
    });
    expect(repaired).toContain("[Segment-Opening Handoff]");
    expect(repaired).toContain("鉴权与数据库迁移");
    expect(repaired).toContain("## 当前目标");
    expect(repaired).toContain("## 已拍板决策");
    expect(repaired).toContain("bb://projects/demo/charter.md");
    expect(repaired).toContain("鉴权改造");

    // /compact 命令严格边界匹配
    expect(parseCompactCommand("/compact")).toEqual({ focus: "" });
    expect(parseCompactCommand("  /compact   聚焦数据库迁移  ")).toEqual({ focus: "聚焦数据库迁移" });
    expect(parseCompactCommand("/compact\n保留 API 契约")).toEqual({ focus: "保留 API 契约" });
    expect(parseCompactCommand("/compaction 忽略")).toBeNull();
    expect(parseCompactCommand("请帮我 /compact 一下")).toBeNull();
  });

  test("实时上下文占用率追踪、触达硬阈值自动生成 Segment-Opening Handoff 并缩短下轮入模历史，且 concierge_messages 不可变完整保留", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    let nowMs = Date.parse("2027-01-02T10:00:00+08:00");
    const blobs = new MemoryBlobStore();
    const bb = new UnifiedBlackboard(db);
    const workspace = new WorkspaceService(db, bb);
    await workspace.createProject({ id: "demo", slug: "demo", title: "Demo 研发项目" });
    const activeTask = await workspace.createTask({
      projectId: "demo",
      title: "实现 SQLite WAL 迁移脚本",
      status: "doing",
      actor: "human",
    });

    const conciergeState = new ConciergeStateService(db, { now: () => nowMs });
    const traces = new ExecutionTraceService(db, () => nowMs);
    const schedules = new AlarmMultiplexer({
      target: "project:demo",
      db,
      alarmHost: new MemoryAlarmHost(),
      onFire: async () => {},
    });
    const gates = new ActionGateService(db);

    const observedRequests: Array<{
      isSummarizer: boolean;
      systemText: string;
      messageCount: number;
      roles: string[];
      joinedUserAndAssistant: string;
    }> = [];
    let chatTurnIdx = 0;

    // 真实窗口设为 1000 tokens：软阈值 70% = 700，硬阈值 85% = 850
    const models = createScriptedTestModels(
      (ctx) => {
        const isSummarizer = ctx.systemText.includes("Segment-Opening Handoff");
        const joinedUserAndAssistant = ctx.messages
          .filter((m) => m.role !== "system")
          .map((m) =>
            typeof m.content === "string"
              ? m.content
              : Array.isArray(m.content)
                ? m.content
                    .map((c) => ("text" in c && typeof c.text === "string" ? c.text : ""))
                    .join("\n")
                : "",
          )
          .join("\n---\n");

        observedRequests.push({
          isSummarizer,
          systemText: ctx.systemText,
          messageCount: ctx.messages.length,
          roles: ctx.messages.map((m) => m.role),
          joinedUserAndAssistant,
        });

        if (isSummarizer) {
          return {
            text: [
              "[Segment-Opening Handoff]",
              "## 当前目标",
              "- 完成 Demo 研发项目的认证与 WAL 迁移方案",
              "",
              "## 已拍板决策",
              "- 拍板采用单文件 SQLite WAL 与 Bearer Token 鉴权",
              "",
              "## 已引用文档（bb://）",
              "- bb://projects/demo/charter.md",
              "",
              "## 活跃任务与未决事项",
              `- [doing] ${activeTask.title}（${activeTask.id}）`,
              "",
              "## 关键上下文与约束",
              "- 保持零新增重依赖",
            ].join("\n"),
            usage: { input: 120, output: 60 },
          };
        }

        chatTurnIdx += 1;
        if (chatTurnIdx === 1) {
          // Turn 1 后：实测 400 / 1000 = 40% (normal)
          return {
            text: "第 1 轮已确认目标并记录 bb://projects/demo/charter.md。",
            usage: { input: 350, output: 50 },
          };
        }
        if (chatTurnIdx === 2) {
          // Turn 2 后：实测 640 / 1000 = 64% (仍在软阈值 70% 以下，准备累积第 3 轮直接跃过硬阈值)
          return {
            text: "第 2 轮已拍板采用 SQLite WAL + Bearer Token。",
            usage: { input: 580, output: 60 },
          };
        }
        if (chatTurnIdx === 3) {
          // Turn 3 后：实测 900 / 1000 = 90% (>= 85% hard_limit!)
          return {
            text: "第 3 轮补充了压测基线与回滚方案。",
            usage: { input: 840, output: 60 },
          };
        }
        // Turn 4（硬阈值自动压缩后）：新分段显著缩短，回落至 260 / 1000 = 26%
        return {
          text: "第 4 轮已基于阶段交接摘要继续推进。",
          usage: { input: 210, output: 50 },
        };
      },
      { contextWindow: 1_000, maxTokens: 256 },
    );

    const emittedUsages: Array<{ ratio: number; level: string; hasCompaction: boolean }> = [];
    const rt = await PipaFocusRuntime.open({
      projectId: "demo",
      target: "project:demo",
      conciergePrompt: "你是 PiPa 总管家。",
      storage: new MemoryStorage(),
      models,
      defaultModel: FAKE_MODEL_REF,
      compaction: {
        enabled: true,
        softThresholdRatio: 0.7,
        hardThresholdRatio: 0.85,
      },
      now: () => nowMs,
      bb,
      workspace,
      conciergeState,
      traces,
      schedules,
      gates,
      blobs,
      onContextUsageChanged: (u) => {
        emittedUsages.push({
          ratio: u.ratio,
          level: u.level,
          hasCompaction: u.hasCompaction,
        });
      },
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
        projectId: "demo",
        objective: "总管家常驻对话",
        mountUris: [],
        allowedTools: ["bb_read", "post_message", "no_reply_needed"],
        maxCostUsd: 5,
        timezone: "Asia/Shanghai",
      });

      // Turn 1
      nowMs += 1_000;
      await rt.enqueue({
        idempotencyKey: "t1",
        text: "第 1 轮：请结合 bb://projects/demo/charter.md 规划核心目标（早期冗余细节 ALPHA_EARLY_MARKER）",
        triggerHeader: "human.msg",
        userInitiated: true,
        wait: true,
      });
      const u1 = await rt.getContextUsage();
      expect(u1.contextWindow).toBe(1_000);
      expect(u1.source).toBe("measured");
      expect(u1.contextTokens).toBe(400);
      expect(u1.ratio).toBeCloseTo(0.4, 3);
      expect(u1.level).toBe("normal");
      expect(u1.hasCompaction).toBe(false);

      // Turn 2 -> 64% (normal)
      nowMs += 1_000;
      await rt.enqueue({
        idempotencyKey: "t2",
        text: "第 2 轮：我们拍板采用 SQLite WAL + Bearer Token，并参考 bb://memory/auth.md",
        triggerHeader: "human.msg",
        userInitiated: true,
        wait: true,
      });
      const u2 = await rt.getContextUsage();
      expect(u2.contextTokens).toBe(640);
      expect(u2.ratio).toBeCloseTo(0.64, 3);
      expect(u2.level).toBe("normal");

      // Turn 3 -> 超过硬阈值 (90%)
      nowMs += 1_000;
      await rt.enqueue({
        idempotencyKey: "t3",
        text: "第 3 轮：最近完整回合内容 RECENT_TURN_3_MARKER",
        triggerHeader: "human.msg",
        userInitiated: true,
        wait: true,
      });
      const u3 = await rt.getContextUsage();
      expect(u3.contextTokens).toBe(900);
      expect(u3.ratio).toBeCloseTo(0.9, 3);
      expect(u3.level).toBe("hard_limit");

      // Turn 4 -> 在送入模型前触发硬阈值自动压缩，产出 Segment-Opening Handoff 并保留 Recent Complete Turns (Turn 3)
      nowMs += 1_000;
      await rt.enqueue({
        idempotencyKey: "t4",
        text: "第 4 轮：继续执行下一步",
        triggerHeader: "human.msg",
        userInitiated: true,
        wait: true,
      });

      const summarizerCalls = observedRequests.filter((r) => r.isSummarizer);
      expect(summarizerCalls.length).toBeGreaterThanOrEqual(1);

      const chatCalls = observedRequests.filter((r) => !r.isSummarizer);
      expect(chatCalls.length).toBe(4);
      const turn3Req = chatCalls[2]!;
      const turn4Req = chatCalls[3]!;

      // 验证分段布局：System Prompt & Tools -> Segment-Opening Handoff -> Recent Complete Turns -> Current-Turn Input
      expect(turn4Req.roles[0]).toBe("system");
      expect(turn4Req.roles[1]).toBe("user"); // Segment-Opening Handoff
      expect(turn4Req.systemText).toBe(turn3Req.systemText); // Prefix Freeze 字节级保持一致！
      expect(turn4Req.joinedUserAndAssistant).toContain("[Segment-Opening Handoff]");
      expect(turn4Req.joinedUserAndAssistant).toContain("bb://projects/demo/charter.md");
      expect(turn4Req.joinedUserAndAssistant).toContain("bb://memory/auth.md");
      expect(turn4Req.joinedUserAndAssistant).toContain(activeTask.title);
      expect(turn4Req.joinedUserAndAssistant).toContain("RECENT_TURN_3_MARKER");
      expect(turn4Req.joinedUserAndAssistant).toContain("第 4 轮：继续执行下一步");
      // 早期原始冗余内容已从入模历史中移除，下轮入模消息条数较未压缩场景缩短
      expect(turn4Req.joinedUserAndAssistant).not.toContain("ALPHA_EARLY_MARKER");
      expect(turn4Req.messageCount).toBeLessThanOrEqual(5); // system + handoff + turn3(u+a) + turn4(u) = 5 (未压缩应为 8)

      // 压缩后实时占用率回落至 normal，且记录了硬阈值压缩元数据
      const u4 = await rt.getContextUsage();
      expect(u4.hasCompaction).toBe(true);
      expect(u4.compactionCount).toBe(1);
      expect(u4.lastCompaction?.trigger).toBe("hard_threshold");
      expect(u4.lastCompaction?.preTokens).toBe(900);
      expect(u4.lastCompaction?.postTokens).toBeLessThan(900);
      expect(u4.level).toBe("normal");
      expect(emittedUsages.some((e) => e.hasCompaction)).toBe(true);

      // 原始 concierge_messages 与 execution_traces 完整不可变保留（4 轮 × 2 条 = 8 条消息一条未少）
      const rawMessages = await conciergeState.listMessages(100);
      expect(rawMessages.length).toBe(8);
      expect(rawMessages[0]!.text).toContain("ALPHA_EARLY_MARKER");
      expect(rawMessages[7]!.text).toContain("第 4 轮已基于阶段交接摘要继续推进");

      const timeline = await conciergeState.listMessagesWithCompactions(100);
      const divider = timeline.find((m) => m.kind === "compaction_boundary");
      expect(divider).toBeDefined();
      expect(divider?.compaction?.trigger).toBe("hard_threshold");

      // 数据库层物理删除护栏生效
      await expect(db.run(`DELETE FROM concierge_messages`)).rejects.toThrow("IMMUTABLE_ARCHIVE");
      await expect(db.run(`DELETE FROM chat_compactions`)).rejects.toThrow("IMMUTABLE_ARCHIVE");
      const traceCount = await db.first<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM execution_traces WHERE thread_id = 'concierge'`,
      );
      expect(Number(traceCount?.cnt ?? 0)).toBeGreaterThan(0);
    } finally {
      await rt.close();
      db.close();
    }
  });

  test("触达软阈值（70%）显示 soft_warn 并允许后台非阻塞 Auto-Compaction 落盘分段边界", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    let nowMs = Date.parse("2027-01-02T10:30:00+08:00");
    const blobs = new MemoryBlobStore();
    const bb = new UnifiedBlackboard(db);
    const workspace = new WorkspaceService(db, bb);
    await workspace.createProject({ id: "demo-soft", slug: "demo-soft", title: "Soft 测试项目" });
    const conciergeState = new ConciergeStateService(db, { now: () => nowMs });
    const traces = new ExecutionTraceService(db, () => nowMs);
    const schedules = new AlarmMultiplexer({
      target: "project:demo-soft",
      db,
      alarmHost: new MemoryAlarmHost(),
      onFire: async () => {},
    });
    const gates = new ActionGateService(db);

    let turn = 0;
    const models = createScriptedTestModels(
      (ctx) => {
        if (ctx.systemText.includes("Segment-Opening Handoff")) {
          return {
            text: "[Segment-Opening Handoff]\n## 当前目标\n- 软阈值后台压缩验证\n## 已拍板决策\n- 保留最近回合\n## 已引用文档（bb://）\n- bb://projects/demo-soft/charter.md\n## 活跃任务与未决事项\n- 无",
            usage: { input: 80, output: 40 },
          };
        }
        turn += 1;
        if (turn === 1) return { text: "软阈值第 1 轮完成（" + "背景说明 ".repeat(40) + "）", usage: { input: 350, output: 50 } };
        if (turn === 2) return { text: "软阈值第 2 轮完成（" + "方案讨论 ".repeat(40) + "）", usage: { input: 680, output: 60 } }; // 74% -> soft_warn
        return { text: "软阈值第 3 轮完成", usage: { input: 720, output: 60 } };
      },
      { contextWindow: 1_000, maxTokens: 256 },
    );

    const rt = await PipaFocusRuntime.open({
      projectId: "demo-soft",
      target: "project:demo-soft",
      conciergePrompt: "你是 PiPa 总管家。",
      storage: new MemoryStorage(),
      models,
      defaultModel: FAKE_MODEL_REF,
      compaction: { enabled: true, softThresholdRatio: 0.7, hardThresholdRatio: 0.85 },
      now: () => nowMs,
      bb,
      workspace,
      conciergeState,
      traces,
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
      await rt.ensureRootFocus({
        kind: "concierge",
        projectId: "demo-soft",
        objective: "软阈值测试",
        mountUris: [],
        allowedTools: ["bb_read"],
        maxCostUsd: 5,
        timezone: "Asia/Shanghai",
      });

      nowMs += 1_000;
      await rt.enqueue({ idempotencyKey: "s1", text: "第一轮：" + "需求细节 ".repeat(40), triggerHeader: "human.msg", userInitiated: true, wait: true });
      nowMs += 1_000;
      await rt.enqueue({ idempotencyKey: "s2", text: "第二轮：" + "技术论证 ".repeat(40), triggerHeader: "human.msg", userInitiated: true, wait: true });

      const softUsage = await rt.getContextUsage();
      expect(softUsage.ratio).toBeCloseTo(0.74, 2);
      expect(softUsage.level).toBe("soft_warn");

      // 第 3 轮在 74% (soft_warn < 85%) 发起，触发 pi-durable 后台非阻塞压缩并在边界落盘
      nowMs += 1_000;
      await rt.enqueue({ idempotencyKey: "s3", text: "第三轮继续", triggerHeader: "human.msg", userInitiated: true, wait: true });
      await rt.waitForIdle();

      const afterSoft = await rt.getContextUsage();
      expect(afterSoft.hasCompaction).toBe(true);
      expect(afterSoft.lastCompaction?.trigger).toBe("soft_threshold");
      expect(afterSoft.contextTokens).toBeLessThan(740);
      expect((await conciergeState.listMessages(50)).length).toBe(6);
    } finally {
      await rt.close();
      db.close();
    }
  });
});
