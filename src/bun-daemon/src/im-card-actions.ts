// 三端 IM 交互卡片回调受控执行器：
// - 强制校验通道绑定（enabled + chatId + allowedSenderIds），映射为受控 actor="human"
// - 复用 MutationIdempotencyService（clientMutationId）与 ActionGate 单事务并发互斥
// - 即时组装平台原生卡片回写状态（飞书 card JSON / 钉钉 actionCard / Telegram answerCallbackQuery + editMessageText）
import type { PushCardSpec } from "@pipa/protocol";
import type { StoredImChannel } from "@pipa/core";
import {
  answerTelegramCallbackQuery,
  buildActionGateCard,
  buildDingtalkActionCard,
  buildFeishuInteractiveCard,
  buildInboxPlanCard,
  buildResolvedCard,
  buildTaskReviewCard,
  editTelegramCardMessage,
  type ImCardCallbackEvent,
} from "@pipa/connectors";
import type { PipaLocalOrchestrator } from "./orchestrator.ts";

export interface ImCardActionExecutionResult {
  ok: boolean;
  status: 200 | 403 | 404 | 409;
  code?: string;
  alreadyHandled: boolean;
  replayed?: boolean;
  action: ImCardCallbackEvent["action"];
  targetId: string;
  message: string;
  channelId?: string;
  updatedCard?: PushCardSpec;
  feishuResponse: Record<string, unknown>;
  dingtalkResponse: Record<string, unknown>;
  telegramWriteback?: {
    answered: boolean;
    edited: boolean;
  };
  data?: Record<string, unknown>;
}

function channelMatchesIdentity(channel: StoredImChannel, cb: ImCardCallbackEvent): boolean {
  if (!channel.enabled || channel.kind !== cb.channelKind) return false;
  if (!cb.senderId.trim()) return false;
  const boundChatId = channel.chatId.trim();
  if (boundChatId) {
    if (!cb.chatId?.trim() || cb.chatId.trim() !== boundChatId) return false;
  }
  const allowlist = channel.allowedSenderIds ?? [];
  if (allowlist.length > 0 && !allowlist.includes(cb.senderId.trim())) {
    return false;
  }
  return true;
}

async function resolveAuthorizedChannel(
  orch: PipaLocalOrchestrator,
  cb: ImCardCallbackEvent,
  explicitChannel?: StoredImChannel,
): Promise<StoredImChannel | null> {
  if (explicitChannel) {
    return channelMatchesIdentity(explicitChannel, cb) ? explicitChannel : null;
  }
  const enabled = (await orch.imChannels.listStored(true)).filter(
    (c) => c.kind === cb.channelKind,
  );
  if (enabled.length === 0) return null;
  // 优先匹配显式绑定了 chatId 的通道，其次匹配未限定 chatId 的同类型启用通道
  const exactChat = cb.chatId?.trim()
    ? enabled.find((c) => c.chatId.trim() === cb.chatId!.trim() && channelMatchesIdentity(c, cb))
    : undefined;
  if (exactChat) return exactChat;
  return enabled.find((c) => channelMatchesIdentity(c, cb)) ?? null;
}

function verifyGatePayloadHash(expectedFullHash: string, provided?: string): boolean {
  const clean = provided?.trim().toLowerCase() ?? "";
  if (clean.length < 8) return false;
  const full = expectedFullHash.trim().toLowerCase();
  if (clean.length >= full.length) {
    return clean === full;
  }
  return full.startsWith(clean);
}

function buildPlatformResponses(
  title: string,
  body: string,
  ok: boolean,
  alreadyHandled: boolean,
  message: string,
  updatedCard?: PushCardSpec,
): {
  feishuResponse: Record<string, unknown>;
  dingtalkResponse: Record<string, unknown>;
} {
  const feishuResponse: Record<string, unknown> = {
    toast: {
      type: ok ? "success" : "error",
      content: message,
    },
    ...(updatedCard
      ? { card: buildFeishuInteractiveCard(title, body, "normal", updatedCard) }
      : {}),
  };
  const dingtalkResponse: Record<string, unknown> = {
    ok,
    alreadyHandled,
    message,
    ...(updatedCard
      ? { card: buildDingtalkActionCard(title, body, "normal", updatedCard) }
      : {}),
  };
  return { feishuResponse, dingtalkResponse };
}

function formatGateStatusLabel(status: string): string {
  if (status === "approved") return "已批准";
  if (status === "rejected") return "已拒绝";
  if (status === "expired") return "已过期";
  return status;
}

function formatPlanStatusLabel(status: string): string {
  if (status === "approved") return "已采纳并派发";
  if (status === "archived") return "已忽略归档";
  if (status === "partially_promoted") return "部分采纳";
  return status;
}

export async function executeImCardCallback(
  orch: PipaLocalOrchestrator,
  cb: ImCardCallbackEvent,
  opts: {
    channel?: StoredImChannel;
    fetchImpl?: typeof fetch;
    now?: () => number;
  } = {},
): Promise<ImCardActionExecutionResult> {
  const now = opts.now ?? (() => Date.now());
  const fetchImpl = opts.fetchImpl ?? fetch;

  const authorizedChannel = await resolveAuthorizedChannel(orch, cb, opts.channel);
  if (!authorizedChannel) {
    const message = "当前 IM 会话或身份未绑定已启用的审批通道，拒绝执行";
    const { feishuResponse, dingtalkResponse } = buildPlatformResponses(
      "权限校验失败",
      message,
      false,
      false,
      message,
    );
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_IM_IDENTITY",
      alreadyHandled: false,
      action: cb.action,
      targetId: cb.targetId,
      message,
      feishuResponse,
      dingtalkResponse,
    };
  }

  await orch.recordUserActivity(now());

  const mutationId = `im_card:${cb.channelKind}:${cb.callbackId}`;
  const actorTag = `${cb.channelKind}:${cb.senderId}`;

  interface CoreOutcome {
    ok: boolean;
    status: 200 | 404 | 409;
    code?: string;
    alreadyHandled: boolean;
    title: string;
    body: string;
    message: string;
    updatedCard?: PushCardSpec;
    data?: Record<string, unknown>;
  }

  const { result: outcome, replayed } = await orch.idempotency.run<CoreOutcome>(
    mutationId,
    `im.card.${cb.action}`,
    {
      channelId: authorizedChannel.id,
      targetId: cb.targetId,
      payloadHash: cb.payloadHash ?? null,
      senderId: cb.senderId,
    },
    async () => {
      // ============================================================
      // 1. ActionGate 审批（仅本次批准 / 本任务同类允许 / 拒绝）
      // ============================================================
      if (
        cb.action === "gate.approve_once" ||
        cb.action === "gate.approve_task_similar" ||
        cb.action === "gate.reject"
      ) {
        const gate = await orch.gates.get(cb.targetId);
        if (!gate) {
          return {
            ok: false,
            status: 404,
            code: "NOT_FOUND",
            alreadyHandled: false,
            title: "审批项不存在",
            body: `未找到审批项 ${cb.targetId}`,
            message: `未找到对应审批项：${cb.targetId}`,
          };
        }

        if (!verifyGatePayloadHash(gate.payloadHash, cb.payloadHash)) {
          return {
            ok: false,
            status: 409,
            code: "GATE_HASH_MISMATCH",
            alreadyHandled: false,
            title: `需要确认：${gate.title}`,
            body: gate.preview,
            message: "GATE_HASH_MISMATCH：审批参数哈希不匹配，拒绝执行",
          };
        }

        const baseCard = buildActionGateCard(gate);
        if (gate.status !== "pending") {
          const statusLabel = formatGateStatusLabel(gate.status);
          const msg = `该审批已处理（${statusLabel}），未重复执行`;
          return {
            ok: true,
            status: 200,
            alreadyHandled: true,
            title: `需要确认：${gate.title}`,
            body: gate.preview,
            message: msg,
            updatedCard: buildResolvedCard(
              baseCard,
              msg,
              gate.status === "approved" ? "approved" : "rejected",
            ),
            data: { gateId: gate.id, gateStatus: gate.status, grantScope: gate.grantScope },
          };
        }

        const decision = cb.action === "gate.reject" ? "rejected" : "approved";
        const grantScope = cb.action === "gate.approve_task_similar" ? "task_similar" : "once";

        try {
          const resolved = await orch.gates.resolve({
            gateId: gate.id,
            payloadHash: gate.payloadHash,
            decision,
            grantScope,
            resolution: `IM 卡片确认（${actorTag}）`,
          });
          const label =
            decision === "rejected"
              ? `已拒绝（${actorTag}）`
              : grantScope === "task_similar"
                ? `已批准并授予本任务同类允许（${resolved.grant?.scopeSummary ?? gate.scopeSummary ?? "同类操作"}）`
                : `已批准本次操作（${actorTag}）`;
          return {
            ok: true,
            status: 200,
            alreadyHandled: false,
            title: `需要确认：${gate.title}`,
            body: gate.preview,
            message: label,
            updatedCard: buildResolvedCard(
              baseCard,
              label,
              decision === "approved" ? "approved" : "rejected",
            ),
            data: {
              gateId: resolved.gate.id,
              gateStatus: resolved.gate.status,
              grantScope: resolved.gate.grantScope,
              grantId: resolved.grant?.id ?? null,
            },
          };
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          // 并发重复点击落在单事务互斥败者：回读已落盘终态，返回幂等已处理卡片而不产生二次执行
          const latest = await orch.gates.get(gate.id);
          if (latest && latest.status !== "pending") {
            const msg = `该审批已处理（${formatGateStatusLabel(latest.status)}），未重复执行`;
            return {
              ok: true,
              status: 200,
              alreadyHandled: true,
              title: `需要确认：${gate.title}`,
              body: gate.preview,
              message: msg,
              updatedCard: buildResolvedCard(
                baseCard,
                msg,
                latest.status === "approved" ? "approved" : "rejected",
              ),
              data: { gateId: latest.id, gateStatus: latest.status, grantScope: latest.grantScope },
            };
          }
          const code = errMsg.includes("：") ? errMsg.split("：", 1)[0] : "GATE_RESOLVE_FAILED";
          return {
            ok: false,
            status: 409,
            code,
            alreadyHandled: false,
            title: `需要确认：${gate.title}`,
            body: gate.preview,
            message: errMsg,
          };
        }
      }

      // ============================================================
      // 2. inbox_plan 每日规划草案（一键采纳并派发 / 忽略）
      // ============================================================
      if (cb.action === "inbox_plan.promote_all" || cb.action === "inbox_plan.dismiss") {
        const plan = orch.inbox.getPlan(cb.targetId);
        if (!plan) {
          return {
            ok: false,
            status: 404,
            code: "NOT_FOUND",
            alreadyHandled: false,
            title: "规划草案不存在",
            body: `未找到规划草案 ${cb.targetId}`,
            message: `未找到对应规划草案：${cb.targetId}`,
          };
        }

        const baseCard = buildInboxPlanCard(plan);
        const title = `每日规划草案：${plan.title}`;
        const body = baseCard.summary || plan.summaryMd || plan.title;

        if (plan.status !== "draft" && plan.status !== "partially_promoted") {
          const msg = `该规划草案已处理（${formatPlanStatusLabel(plan.status)}），未重复执行`;
          return {
            ok: true,
            status: 200,
            alreadyHandled: true,
            title,
            body,
            message: msg,
            updatedCard: buildResolvedCard(
              baseCard,
              msg,
              plan.status === "approved" ? "approved" : "dismissed",
            ),
            data: { planId: plan.id, planStatus: plan.status },
          };
        }

        if (cb.action === "inbox_plan.promote_all") {
          const pendingActions = plan.proposedActions.filter((a) => !a.promotedTaskId);
          if (pendingActions.length === 0) {
            const msg = "该规划草案的建议已全部采纳，未重复派发";
            return {
              ok: true,
              status: 200,
              alreadyHandled: true,
              title,
              body,
              message: msg,
              updatedCard: buildResolvedCard(baseCard, msg, "approved"),
              data: { planId: plan.id, planStatus: plan.status },
            };
          }
          try {
            const promoted = orch.inbox.promote({
              planId: plan.id,
              actions: pendingActions.map((a) => ({
                actionId: a.id,
                projectId: a.projectId ?? null,
                stages: a.stages,
              })),
            });
            const msg = `已采纳并派发 ${promoted.tasks.length} 项任务（${actorTag}）`;
            return {
              ok: true,
              status: 200,
              alreadyHandled: false,
              title,
              body,
              message: msg,
              updatedCard: buildResolvedCard(baseCard, msg, "approved"),
              data: {
                planId: promoted.plan.id,
                planStatus: promoted.plan.status,
                taskIds: promoted.tasks.map((t) => t.id),
              },
            };
          } catch (err) {
            const latest = orch.inbox.getPlan(plan.id);
            if (latest && latest.status !== "draft" && latest.status !== "partially_promoted") {
              const msg = `该规划草案已处理（${formatPlanStatusLabel(latest.status)}），未重复执行`;
              return {
                ok: true,
                status: 200,
                alreadyHandled: true,
                title,
                body,
                message: msg,
                updatedCard: buildResolvedCard(
                  baseCard,
                  msg,
                  latest.status === "approved" ? "approved" : "dismissed",
                ),
                data: { planId: latest.id, planStatus: latest.status },
              };
            }
            const errMsg = err instanceof Error ? err.message : String(err);
            return {
              ok: false,
              status: 409,
              code: "INBOX_CONFLICT",
              alreadyHandled: false,
              title,
              body,
              message: errMsg,
            };
          }
        }

        // inbox_plan.dismiss
        try {
          const dismissed = orch.inbox.dismissPlan(plan.id);
          const msg = `已忽略规划草案（归档 ${dismissed.dismissedItemIds.length} 条线索 · ${actorTag}）`;
          return {
            ok: true,
            status: 200,
            alreadyHandled: false,
            title,
            body,
            message: msg,
            updatedCard: buildResolvedCard(baseCard, msg, "dismissed"),
            data: {
              planId: dismissed.plan.id,
              planStatus: dismissed.plan.status,
              dismissedItemIds: dismissed.dismissedItemIds,
            },
          };
        } catch (err) {
          const latest = orch.inbox.getPlan(plan.id);
          if (latest && latest.status !== "draft" && latest.status !== "partially_promoted") {
            const msg = `该规划草案已处理（${formatPlanStatusLabel(latest.status)}），未重复执行`;
            return {
              ok: true,
              status: 200,
              alreadyHandled: true,
              title,
              body,
              message: msg,
              updatedCard: buildResolvedCard(
                baseCard,
                msg,
                latest.status === "approved" ? "approved" : "dismissed",
              ),
              data: { planId: latest.id, planStatus: latest.status },
            };
          }
          const errMsg = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            status: 409,
            code: "INBOX_CONFLICT",
            alreadyHandled: false,
            title,
            body,
            message: errMsg,
          };
        }
      }

      // ============================================================
      // 3. in_review 任务验收（一键确认 done / 退回重做）
      // ============================================================
      const task = await orch.workspace.getTask(cb.targetId);
      if (!task) {
        return {
          ok: false,
          status: 404,
          code: "NOT_FOUND",
          alreadyHandled: false,
          title: "任务不存在",
          body: `未找到任务 ${cb.targetId}`,
          message: `未找到对应任务：${cb.targetId}`,
        };
      }

      const baseCard = buildTaskReviewCard(task);
      const title = `待验收任务：${task.title}`;
      const body = baseCard.summary || task.title;

      if (cb.action === "task.approve_done") {
        if (task.status === "done") {
          const msg = "该任务已确认完成，未重复操作";
          return {
            ok: true,
            status: 200,
            alreadyHandled: true,
            title,
            body,
            message: msg,
            updatedCard: buildResolvedCard(baseCard, msg, "done"),
            data: { taskId: task.id, taskStatus: task.status },
          };
        }
        if (task.status !== "in_review") {
          return {
            ok: false,
            status: 409,
            code: "TASK_NOT_IN_REVIEW",
            alreadyHandled: false,
            title,
            body,
            message: `任务当前状态为 ${task.status}，无法通过验收卡片直接确认完成`,
          };
        }
        try {
          const note = [task.note, `IM 卡片确认完成（${actorTag}）`].filter(Boolean).join("\n");
          const updated = await orch.workspace.updateTask(
            task.id,
            { status: "done", note },
            "human",
          );
          const msg = `已确认任务完成（done · ${actorTag}）`;
          return {
            ok: true,
            status: 200,
            alreadyHandled: false,
            title,
            body,
            message: msg,
            updatedCard: buildResolvedCard(baseCard, msg, "done"),
            data: { taskId: updated?.id ?? task.id, taskStatus: updated?.status ?? "done" },
          };
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          const code = errMsg.includes("：") ? errMsg.split("：", 1)[0] : "TASK_COMPLETE_FAILED";
          return {
            ok: false,
            status: 409,
            code,
            alreadyHandled: false,
            title,
            body,
            message: errMsg,
          };
        }
      }

      // task.request_redo
      if (task.status === "todo" || task.status === "doing") {
        const msg = "该任务已退回重做，未重复操作";
        return {
          ok: true,
          status: 200,
          alreadyHandled: true,
          title,
          body,
          message: msg,
          updatedCard: buildResolvedCard(baseCard, msg, "redo"),
          data: { taskId: task.id, taskStatus: task.status },
        };
      }
      if (task.status !== "in_review") {
        return {
          ok: false,
          status: 409,
          code: "TASK_NOT_IN_REVIEW",
          alreadyHandled: false,
          title,
          body,
          message: `任务当前状态为 ${task.status}，无法退回重做`,
        };
      }
      try {
        const note = [task.note, `IM 卡片退回重做（${actorTag}）`].filter(Boolean).join("\n");
        const updated = await orch.workspace.updateTask(
          task.id,
          { status: "todo", note },
          "human",
        );
        const msg = `已退回任务重做（${actorTag}）`;
        return {
          ok: true,
          status: 200,
          alreadyHandled: false,
          title,
          body,
          message: msg,
          updatedCard: buildResolvedCard(baseCard, msg, "redo"),
          data: { taskId: updated?.id ?? task.id, taskStatus: updated?.status ?? "todo" },
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const code = errMsg.includes("：") ? errMsg.split("：", 1)[0] : "TASK_REDO_FAILED";
        return {
          ok: false,
          status: 409,
          code,
          alreadyHandled: false,
          title,
          body,
          message: errMsg,
        };
      }
    },
  );

  const effectiveAlreadyHandled = outcome.alreadyHandled || replayed;
  const effectiveMessage =
    replayed && outcome.ok && !outcome.alreadyHandled
      ? `${outcome.message}（重复点击已幂等忽略）`
      : outcome.message;
  const updatedCard = outcome.updatedCard
    ? { ...outcome.updatedCard, resolvedText: effectiveMessage }
    : undefined;

  const { feishuResponse, dingtalkResponse } = buildPlatformResponses(
    outcome.title,
    outcome.body,
    outcome.ok,
    effectiveAlreadyHandled,
    effectiveMessage,
    updatedCard,
  );

  // Telegram 即时回写：先 answerCallbackQuery 消除转圈，再 editMessageText 清除按钮并写入结果
  let telegramWriteback: { answered: boolean; edited: boolean } | undefined;
  if (cb.channelKind === "telegram") {
    let answered = false;
    let edited = false;
    if (cb.callbackQueryId) {
      const ans = await answerTelegramCallbackQuery(
        authorizedChannel,
        cb.callbackQueryId,
        effectiveMessage,
        fetchImpl,
      );
      answered = ans.ok;
    }
    const targetChatId = cb.chatId || authorizedChannel.chatId;
    if (outcome.ok && targetChatId && cb.messageId) {
      const baseText = cb.originalMessageText?.trim() || `${outcome.title}\n\n${outcome.body}`;
      const newText = `${baseText}\n\n✅ ${effectiveMessage}`;
      const ed = await editTelegramCardMessage(
        authorizedChannel,
        targetChatId,
        cb.messageId,
        newText,
        fetchImpl,
      );
      edited = ed.ok;
    }
    telegramWriteback = { answered, edited };
  }

  // 写入不可变审计事件
  if (!replayed) {
    await orch.db.run(
      `INSERT INTO events (id, type, target, payload, created_at)
       VALUES (?, 'focus.done', 'hub', ?, ?)`,
      [
        `im-card-${now()}-${Math.random().toString(36).slice(2, 8)}`,
        JSON.stringify({
          kind: "im.card_action",
          channelId: authorizedChannel.id,
          channelKind: cb.channelKind,
          callbackId: cb.callbackId,
          action: cb.action,
          targetId: cb.targetId,
          senderId: cb.senderId,
          ok: outcome.ok,
          alreadyHandled: effectiveAlreadyHandled,
          code: outcome.code ?? null,
        }),
        now(),
      ],
    );
  }

  return {
    ok: outcome.ok,
    status: outcome.status,
    code: outcome.code,
    alreadyHandled: effectiveAlreadyHandled,
    replayed,
    action: cb.action,
    targetId: cb.targetId,
    message: effectiveMessage,
    channelId: authorizedChannel.id,
    updatedCard,
    feishuResponse,
    dingtalkResponse,
    telegramWriteback,
    data: outcome.data,
  };
}
