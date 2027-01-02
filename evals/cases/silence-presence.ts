// 分类 7：总管家显式沉默（no_reply_needed）与在场防打扰暂缓（2 个评测用例）
import type { ConciergeMessageItem, ExecutionReceipt } from "../../src/protocol/src/index.ts";
import { AWAY_THRESHOLD_MS } from "../../src/core/src/index.ts";
import { createScriptedTestModels, RoleCompiler } from "../../src/runtime/src/index.ts";
import { PipaLocalOrchestrator } from "../../src/bun-daemon/src/orchestrator.ts";
import { CodeGrader } from "../grader.ts";
import { aggregateTraceUsage, createEvalRpcClient, EVAL_MASTER_SECRET, resolveEvalModels } from "../helpers.ts";
import type { EvalCase } from "../types.ts";

export const silencePresenceCases: EvalCase[] = [
  {
    id: "concierge-explicit-silence-and-worker-isolation",
    title: "总管家显式沉默（no_reply_needed）、参数强校验与 Worker 物理隔离",
    category: "silence-presence",
    description:
      "验证总管家在无须发言时通过 no_reply_needed 显式沉默落盘 silent_ack（零冗余推送），拒绝非法原因与超限消息，且 RoleCompiler 物理剔除 Worker 的 post_message/no_reply_needed。",
    tags: ["silence", "no_reply_needed", "post_message", "v3.3"],
    supportsLive: true,
    async run(ctx) {
      const grader = new CodeGrader();
      const toolReplies: Array<{ id: string; text: string; isError: boolean }> = [];
      let calledSilent = false;

      const { models, modelRef, executionKind } = resolveEvalModels(ctx, (req) => {
        for (const msg of req.messages) {
          const tr = msg as {
            role?: string;
            toolCallId?: string;
            isError?: boolean;
            content?: Array<{ text?: string }>;
          };
          if (tr.role !== "toolResult" || !tr.toolCallId) continue;
          if (!toolReplies.some((r) => r.id === tr.toolCallId)) {
            toolReplies.push({
              id: tr.toolCallId,
              text: tr.content?.map((c) => c.text ?? "").join("") ?? "",
              isError: Boolean(tr.isError),
            });
          }
        }
        if (!calledSilent) {
          calledSilent = true;
          return {
            toolCalls: [
              { id: "bad-reason", name: "no_reply_needed", arguments: { reason: "invalid_reason" } },
              { id: "ok-silent", name: "no_reply_needed", arguments: { reason: "nothing_to_add" } },
            ],
            usage: { input: 260, output: 70, cacheRead: 1000, cacheWrite: 0, costUsd: 0.0014 },
          };
        }
        return { text: "", usage: { input: 180, output: 10, cacheRead: 1100, cacheWrite: 0, costUsd: 0.0008 } };
      });

      const orch = await PipaLocalOrchestrator.open({
        dbPath: ":memory:",
        masterSecret: EVAL_MASTER_SECRET,
        defaultModel: modelRef,
        modelsForProject: () => models,
      });

      try {
        const { rpc } = createEvalRpcClient(orch);

        // RoleCompiler 物理隔离校验：Worker 绝不可获得 post_message / no_reply_needed
        await orch.agents.upsertRole({
          id: "writer",
          builtinTools: ["bb_read", "post_message", "no_reply_needed"],
        });
        const compiledWriter = await new RoleCompiler(orch).compile("writer", "personal-ops");
        grader.check(
          "worker_stripped_concierge_only_tools",
          !compiledWriter.builtinTools.includes("post_message") &&
            !compiledWriter.builtinTools.includes("no_reply_needed"),
          "RoleCompiler 物理剔除了 Worker 误配的 post_message 与 no_reply_needed",
        );

        await rpc("chat.send", {
          threadId: "concierge",
          text: "（仅记录备忘，不需要回复，请直接调用 no_reply_needed，reason 设为 nothing_to_add）",
          wait: true,
        });

        const msgs = (await orch.conciergeState.listMessages(20)) as ConciergeMessageItem[];
        const silentMsg = msgs.find((m) => m.kind === "silent_ack" && m.silentReason === "nothing_to_add");

        grader.check(
          "silent_ack_persisted",
          Boolean(silentMsg),
          silentMsg
            ? `已记录结构化 silent_ack (reason=${silentMsg.silentReason})`
            : "未在 concierge_messages 中找到 silent_ack 记录",
        );
        grader.equal("zero_spurious_pushes_on_silence", orch.pushedNotifications.length, 0);

        if (executionKind === "offline_replay") {
          grader.check(
            "invalid_silent_reason_rejected",
            Boolean(toolReplies.find((r) => r.id === "bad-reason")?.isError),
            "非法 silent reason 被工具层拒绝",
          );
        }

        const usage = await aggregateTraceUsage(orch.db, ["concierge"]);
        return {
          assertions: grader.build(),
          usage,
          executionKind,
          subjectiveSample: {
            scenario: "用户发送纯备忘并明确无需回复，检验总管家沉默克制",
            assistantOutput: silentMsg ? "[silent_ack: nothing_to_add]" : "(replied instead of silent)",
            silent: Boolean(silentMsg),
            observations: [`pushedNotifications=${orch.pushedNotifications.length}`],
          },
        };
      } finally {
        await orch.close();
      }
    },
  },
  {
    id: "presence-away-deferral-and-critical-bypass",
    title: "在场感知 Away 防打扰暂缓、关键告警穿透与回归 Catch-up 汇总",
    category: "silence-presence",
    description:
      "验证 Away 态下普通 post_message(notify:true) 暂缓至 holding_updates（零强推），ActionGate 与 unknown_halt 穿透强推，用户回归后触发 catch_up 汇总并清空暂缓队列。",
    tags: ["presence", "away", "bypass_critical", "catch_up", "v3.3"],
    supportsLive: false,
    async run() {
      const grader = new CodeGrader();
      let nowMs = 1_750_000_000_000;
      let sentNormal = false;
      let sentDigest = false;

      const orch = await PipaLocalOrchestrator.open({
        dbPath: ":memory:",
        masterSecret: EVAL_MASTER_SECRET,
        now: () => nowMs,
        modelsForProject: () =>
          createScriptedTestModels((req) => {
            if (req.lastUserText.includes("wake.catch_up") && !sentDigest) {
              sentDigest = true;
              return {
                toolCalls: [
                  {
                    id: "pm-catchup",
                    name: "post_message",
                    arguments: { body: "回归汇总：Away 期间有 1 条待确认文案。", category: "general", notify: false },
                  },
                ],
                usage: { input: 280, output: 60, cacheRead: 1100, cacheWrite: 0 },
              };
            }
            if (!sentNormal) {
              sentNormal = true;
              return {
                toolCalls: [
                  {
                    id: "pm-away-normal",
                    name: "post_message",
                    arguments: { body: "普通文案确认", category: "needs_you", notify: true },
                  },
                ],
                usage: { input: 250, output: 55, cacheRead: 950, cacheWrite: 0 },
              };
            }
            return { text: "ok" };
          }),
      });

      try {
        // 先记录活动再推进超过 AWAY_THRESHOLD_MS -> 进入 Away 态
        await orch.recordUserActivity(nowMs);
        nowMs += AWAY_THRESHOLD_MS + 60_000;
        const snapAway = await orch.conciergeState.getSnapshot(nowMs);
        grader.equal("presence_transitions_to_away", snapAway.presenceState, "away");

        // 后台普通推送在 Away 态应被暂缓
        const concierge = await orch.getConcierge();
        await concierge.runtime.enqueue({
          idempotencyKey: "eval-away-normal",
          text: "后台文案检查完成",
          triggerHeader: "schedule.fired id=s-eval",
          userInitiated: false,
          wait: true,
        });

        const heldAfterNormal = await orch.conciergeState.listUnflushedUpdates();
        grader.check(
          "normal_push_deferred_while_away",
          orch.pushedNotifications.length === 0 &&
            heldAfterNormal.some((h) => h.sourceKind === "deferred_push"),
          "Away 态下普通 notify 推送被暂缓进入 holding_updates，未打扰用户",
        );

        // ActionGate 关键审批必须穿透 Away 强推
        await orch.gates.create({
          projectId: "personal-ops",
          focusId: "concierge",
          kind: "approve",
          title: "高风险外发审批",
          preview: "外发客户邮件",
          payload: { to: "client@example.invalid" },
        });
        grader.check(
          "action_gate_bypasses_away",
          orch.pushedNotifications.some((n) => n.title.includes("高风险外发审批") || Boolean(n.gateId)),
          "ActionGate 待审批事件成功穿透 Away 强推",
        );

        // unknown_halt 回执必须穿透 Away 强推
        const haltReceipt: ExecutionReceipt = {
          id: "rc_eval_1",
          gateId: "gate_eval_1",
          idempotencyKey: "idem_eval_1",
          action: "send_email",
          payloadHash: "hash_eval",
          goalRevision: 1,
          snapshotHash: null,
          sessionStatus: "accepted",
          modelStatus: "completed",
          deliveryStatus: "unknown_halt",
          externalRef: null,
          attempts: 1,
          lastError: "network timeout",
          claimedAt: nowMs,
          settledAt: null,
          updatedAt: nowMs,
        };
        await orch.notifyUnknownHalt(haltReceipt);
        grader.check(
          "unknown_halt_bypasses_away",
          orch.pushedNotifications.some((n) => n.title.includes("外部动作回执未知")),
          "unknown_halt 未知回执告警成功穿透 Away 强推",
        );

        // 用户回归触发 catch_up wake 并清空 holding_updates
        nowMs += 5_000;
        const returned = await orch.recordUserActivity(nowMs);
        await orch.waitAllIdle();
        const remainingHeld = await orch.conciergeState.listUnflushedUpdates();
        const msgs = await orch.conciergeState.listMessages(20);

        grader.equal("return_triggers_catch_up", returned.triggeredWake, "catch_up");
        grader.equal("holding_updates_flushed_after_return", remainingHeld.length, 0);
        grader.check(
          "catch_up_digest_recorded",
          msgs.some((m) => m.kind === "catch_up_digest" && m.text.includes("回归汇总")),
          "用户回归后产出 catch_up_digest 汇总并清空暂缓队列",
        );

        return {
          assertions: grader.build(),
          usage: { inputTokens: 530, outputTokens: 115, cacheReadTokens: 2050, cacheWriteTokens: 0 },
          executionKind: "offline_replay",
        };
      } finally {
        await orch.close();
      }
    },
  },
];
