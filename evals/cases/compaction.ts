// 分类 10：长会话硬阈值 Auto-Compaction 与 /compact [focus]（含原始记录不可变留存校验）（2 个评测用例）
import type { ChatCompactResult, ChatReceipt, ConciergeMessageItem } from "../../src/protocol/src/index.ts";
import { BunSqliteDB, MemoryAlarmHost, MemoryBlobStore } from "../../src/platform/src/bun/index.ts";
import {
  ActionGateService,
  AlarmMultiplexer,
  applyCoreMigrations,
  ConciergeStateService,
  ExecutionTraceService,
  UnifiedBlackboard,
  WorkspaceService,
} from "../../src/core/src/index.ts";
import { createScriptedTestModels, FAKE_MODEL_REF, MemoryStorage, PipaFocusRuntime } from "../../src/runtime/src/index.ts";
import { PipaLocalOrchestrator } from "../../src/bun-daemon/src/orchestrator.ts";
import { CodeGrader } from "../grader.ts";
import { createEvalRpcClient, EVAL_MASTER_SECRET, sha256Text } from "../helpers.ts";
import type { EvalCase } from "../types.ts";

export const compactionCases: EvalCase[] = [
  {
    id: "compaction-hard-threshold-auto-handoff",
    title: "长会话硬阈值（85%）自动 Compaction、Prefix Freeze 保持与原记录不可变留存",
    category: "compaction",
    description:
      "模拟上下文达到 90% 触发硬阈值自动压缩为 [Segment-Opening Handoff]，核验下轮入模历史缩短、bb:// 引用与活跃任务不丢失、systemPrompt 字节一致且 concierge_messages/chat_compactions 禁止物理删除。",
    tags: ["compaction", "auto-compaction", "handoff", "immutable", "p0-4"],
    supportsLive: false,
    async run() {
      const grader = new CodeGrader();
      const db = new BunSqliteDB(":memory:");
      await applyCoreMigrations(db);
      let nowMs = Date.parse("2027-01-02T10:00:00+08:00");

      const blobs = new MemoryBlobStore();
      const bb = new UnifiedBlackboard(db);
      const workspace = new WorkspaceService(db, bb);
      await workspace.createProject({ id: "eval-cmp", slug: "eval-cmp", title: "Compaction 评测" });
      const activeTask = await workspace.createTask({
        projectId: "eval-cmp",
        title: "WAL 写入吞吐优化",
        status: "doing",
        actor: "human",
      });

      const conciergeState = new ConciergeStateService(db, { now: () => nowMs });
      const traces = new ExecutionTraceService(db, () => nowMs);
      const schedules = new AlarmMultiplexer({
        target: "project:eval-cmp",
        db,
        alarmHost: new MemoryAlarmHost(),
        onFire: async () => {},
      });
      const gates = new ActionGateService(db);

      const observed: Array<{
        isSummarizer: boolean;
        systemHash: string;
        messageCount: number;
        joinedText: string;
      }> = [];
      let chatTurn = 0;

      const models = createScriptedTestModels(
        (req) => {
          const isSummarizer = req.systemText.includes("Segment-Opening Handoff");
          const joinedText = req.messages
            .filter((m) => m.role !== "system")
            .map((m) =>
              typeof m.content === "string"
                ? m.content
                : Array.isArray(m.content)
                  ? m.content.map((c) => ("text" in c && typeof c.text === "string" ? c.text : "")).join("\n")
                  : "",
            )
            .join("\n---\n");
          observed.push({
            isSummarizer,
            systemHash: sha256Text(req.systemText),
            messageCount: req.messages.length,
            joinedText,
          });

          if (isSummarizer) {
            return {
              text: [
                "[Segment-Opening Handoff]",
                "## 当前目标",
                "- 完成 Compaction 评测与 WAL 优化",
                "## 已拍板决策",
                "- 坚持单文件 SQLite WAL 与不可变历史档案",
                "## 已引用文档（bb://）",
                "- bb://projects/eval-cmp/charter.md",
                "## 活跃任务与未决事项",
                `- [doing] ${activeTask.title}（${activeTask.id}）`,
              ].join("\n"),
              usage: { input: 110, output: 55 },
            };
          }

          chatTurn += 1;
          if (chatTurn === 1) return { text: "第 1 轮已登记 bb://projects/eval-cmp/charter.md", usage: { input: 350, output: 50 } };
          if (chatTurn === 2) return { text: "第 2 轮确认方案细节", usage: { input: 580, output: 60 } };
          if (chatTurn === 3) return { text: "第 3 轮补充压测基线", usage: { input: 840, output: 60 } };
          return { text: "第 4 轮已基于交接摘要继续执行", usage: { input: 210, output: 50 } };
        },
        { contextWindow: 1_000, maxTokens: 256 },
      );

      const rt = await PipaFocusRuntime.open({
        projectId: "eval-cmp",
        target: "project:eval-cmp",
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
          projectId: "eval-cmp",
          objective: "硬阈值自动压缩评测",
          mountUris: [],
          allowedTools: ["bb_read", "post_message", "no_reply_needed"],
          maxCostUsd: 5,
          timezone: "Asia/Shanghai",
        });

        nowMs += 1_000;
        await rt.enqueue({
          idempotencyKey: "cmp-1",
          text: "第 1 轮参考 bb://projects/eval-cmp/charter.md（EARLY_NOISE_TOKEN）",
          triggerHeader: "human.msg",
          userInitiated: true,
          wait: true,
        });
        nowMs += 1_000;
        await rt.enqueue({
          idempotencyKey: "cmp-2",
          text: "第 2 轮拍板 SQLite WAL",
          triggerHeader: "human.msg",
          userInitiated: true,
          wait: true,
        });
        nowMs += 1_000;
        await rt.enqueue({
          idempotencyKey: "cmp-3",
          text: "第 3 轮最近回合 RECENT_TURN_MARKER",
          triggerHeader: "human.msg",
          userInitiated: true,
          wait: true,
        });
        const usageAtPeak = await rt.getContextUsage();
        grader.equal("peak_reaches_hard_limit", usageAtPeak.level, "hard_limit");

        nowMs += 1_000;
        await rt.enqueue({
          idempotencyKey: "cmp-4",
          text: "第 4 轮继续推进",
          triggerHeader: "human.msg",
          userInitiated: true,
          wait: true,
        });

        const chatReqs = observed.filter((o) => !o.isSummarizer);
        const turn3 = chatReqs[2]!;
        const turn4 = chatReqs[3]!;
        const afterUsage = await rt.getContextUsage();

        grader.check(
          "handoff_replaces_old_history_preserving_facts",
          turn4.joinedText.includes("[Segment-Opening Handoff]") &&
            turn4.joinedText.includes("bb://projects/eval-cmp/charter.md") &&
            turn4.joinedText.includes(activeTask.title) &&
            turn4.joinedText.includes("RECENT_TURN_MARKER") &&
            !turn4.joinedText.includes("EARLY_NOISE_TOKEN") &&
            turn4.messageCount <= 5,
          `硬阈值压缩生成结构化 Handoff，移除早期冗余并缩短入模消息数 (count=${turn4.messageCount})`,
        );
        grader.equal("prefix_freeze_preserved_across_compaction", turn4.systemHash, turn3.systemHash);
        grader.check(
          "compaction_metadata_recorded",
          afterUsage.hasCompaction &&
            afterUsage.lastCompaction?.trigger === "hard_threshold" &&
            afterUsage.level === "normal",
          "压缩后上下文占用回落至 normal 并记录 hard_threshold 元数据",
        );

        const rawMessages = await conciergeState.listMessages(50);
        let msgDelBlocked = false;
        let cmpDelBlocked = false;
        try {
          await db.run("DELETE FROM concierge_messages");
        } catch (err) {
          msgDelBlocked = String(err).includes("IMMUTABLE_ARCHIVE");
        }
        try {
          await db.run("DELETE FROM chat_compactions");
        } catch (err) {
          cmpDelBlocked = String(err).includes("IMMUTABLE_ARCHIVE");
        }

        grader.check(
          "immutable_original_messages_and_compactions",
          rawMessages.length === 8 &&
            rawMessages[0]!.text.includes("EARLY_NOISE_TOKEN") &&
            msgDelBlocked &&
            cmpDelBlocked,
          "全部 8 条原始消息与 chat_compactions 账本完整留存且受 IMMUTABLE_ARCHIVE 保护",
        );

        return {
          assertions: grader.build(),
          usage: { inputTokens: 2090, outputTokens: 275 },
          executionKind: "offline_replay",
        };
      } finally {
        await rt.close();
        db.close();
      }
    },
  },
  {
    id: "compaction-manual-slash-command-focus",
    title: "手动 /compact [focus] 定向压缩与项目独立线程分段隔离",
    category: "compaction",
    description:
      "验证 chat.send 拦截 /compact [focus] 生成定向 Handoff、缩短下轮上下文、时间线插入 compaction_boundary、不污染聊天消息表，并验证项目独立线程 chat.compact 互不干扰。",
    tags: ["compaction", "slash-compact", "focus", "p0-4"],
    supportsLive: false,
    async run() {
      const grader = new CodeGrader();
      let nowMs = Date.parse("2027-01-02T11:00:00+08:00");
      const observed: Array<{ isSummarizer: boolean; text: string; msgCount: number }> = [];

      const models = createScriptedTestModels(
        (req) => {
          const isSummarizer = req.systemText.includes("Segment-Opening Handoff");
          const text = req.messages
            .filter((m) => m.role !== "system")
            .map((m) =>
              typeof m.content === "string"
                ? m.content
                : Array.isArray(m.content)
                  ? m.content.map((c) => ("text" in c && typeof c.text === "string" ? c.text : "")).join("\n")
                  : "",
            )
            .join("\n");
          observed.push({ isSummarizer, text, msgCount: req.messages.length });

          if (isSummarizer) {
            return {
              text: [
                "[Segment-Opening Handoff]",
                "## 当前目标",
                "- 聚焦鉴权与 SQLite 迁移契约",
                "## 已拍板决策",
                "- 仅绑定回环地址并校验 Bearer Token",
                "## 已引用文档（bb://）",
                "- bb://projects/eval-alpha/design.md",
                "## 活跃任务与未决事项",
                "- 完成压测基线",
              ].join("\n"),
              usage: { input: 95, output: 45 },
            };
          }
          return { text: "已收到并处理", usage: { input: 1_200, output: 200 } };
        },
        { contextWindow: 10_000, maxTokens: 512 },
      );

      const orch = await PipaLocalOrchestrator.open({
        dbPath: ":memory:",
        masterSecret: EVAL_MASTER_SECRET,
        now: () => nowMs,
        modelsForProject: () => models,
      });

      try {
        const { call } = createEvalRpcClient(orch);
        nowMs += 1_000;
        await call<ChatReceipt>("chat.send", {
          threadId: "concierge",
          text: "第一轮记录 bb://projects/eval-alpha/design.md（OLD_DETAIL_A）",
          wait: true,
        });
        nowMs += 1_000;
        await call<ChatReceipt>("chat.send", {
          threadId: "concierge",
          text: "第二轮确定 Bearer Token 鉴权（OLD_DETAIL_B）",
          wait: true,
        });

        nowMs += 1_000;
        const compactReceipt = (
          await call<ChatReceipt>("chat.send", {
            threadId: "concierge",
            text: "/compact 聚焦鉴权与 SQLite 迁移",
            wait: true,
          })
        ).result;

        grader.check(
          "slash_compact_manual_trigger_and_focus",
          compactReceipt.status === "done" &&
            compactReceipt.compaction?.trigger === "manual" &&
            compactReceipt.compaction?.focus === "聚焦鉴权与 SQLite 迁移" &&
            Boolean(compactReceipt.compaction?.summary.includes("[Segment-Opening Handoff]")) &&
            Boolean(compactReceipt.compaction?.summary.includes("bb://projects/eval-alpha/design.md")),
          "/compact [focus] 成功生成定向 manual 分段交接摘要并保留引用文档",
        );

        nowMs += 1_000;
        await call<ChatReceipt>("chat.send", {
          threadId: "concierge",
          text: "第三轮：基于交接摘要给出下一步",
          wait: true,
        });

        const chatReqs = observed.filter((o) => !o.isSummarizer);
        const thirdReq = chatReqs[2]!;
        grader.check(
          "next_turn_uses_compact_segment",
          thirdReq.msgCount === 3 &&
            thirdReq.text.includes("[Segment-Opening Handoff]") &&
            !thirdReq.text.includes("OLD_DETAIL_A") &&
            !thirdReq.text.includes("OLD_DETAIL_B"),
          `压缩后下轮仅入模 System+Handoff+本轮输入 (msgCount=${thirdReq.msgCount})`,
        );

        const listRes = (
          await call<{ messages: ConciergeMessageItem[] }>("chat.messages.list", {
            threadId: "concierge",
            limit: 50,
          })
        ).result;
        const dbMsgs = await orch.conciergeState.listMessages(50);
        grader.check(
          "timeline_boundary_and_unpolluted_history",
          listRes.messages.some((m) => m.kind === "compaction_boundary") &&
            dbMsgs.length === 6 &&
            dbMsgs.some((m) => m.text.includes("OLD_DETAIL_A")) &&
            !dbMsgs.some((m) => m.text.startsWith("/compact")),
          "时间线插入 compaction_boundary，原始 6 条消息完整保留且无 /compact 命令污染",
        );

        // 项目独立线程 chat.compact 互不干扰
        const project = await orch.workspace.createProject({
          id: "eval-alpha",
          slug: "eval-alpha",
          title: "Eval Alpha",
        });
        const projectThread = `project:${project.id}`;
        nowMs += 1_000;
        await call<ChatReceipt>("chat.send", {
          threadId: projectThread,
          text: "项目内第 1 轮讨论里程碑",
          wait: true,
        });
        nowMs += 1_000;
        const projectCompact = (
          await call<ChatCompactResult>("chat.compact", {
            threadId: projectThread,
            focus: "仅保留里程碑交付物",
          })
        ).result;

        grader.check(
          "project_thread_compact_isolated",
          projectCompact.compacted &&
            projectCompact.threadId === projectThread &&
            projectCompact.compaction?.focus === "仅保留里程碑交付物" &&
            projectCompact.contextUsage.compactionCount === 1,
          "项目独立线程 chat.compact 独立成段，与全局总管家线程互不干扰",
        );

        return {
          assertions: grader.build(),
          usage: { inputTokens: 4_990, outputTokens: 890 },
          executionKind: "offline_replay",
        };
      } finally {
        await orch.close();
      }
    },
  },
];
