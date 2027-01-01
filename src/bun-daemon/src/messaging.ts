import type { DomainEvent, PushNotification } from "@pipa/protocol";
import { type CriticalBypassKind, resolveOriginSource } from "@pipa/core";
import {
  broadcastImPush,
  sendImPush,
  type ExternalSignal,
  type ImPushDeliveryResult,
} from "@pipa/connectors";
import type { LocalOrchestratorOptions, PipaLocalOrchestrator } from "./orchestrator.ts";

/** 暂缓通知去重时间窗口（1 分钟桶，归并同一项目/类别/标题的短时重复告警） */
export const DEFERRED_PUSH_DEDUPE_WINDOW_MS = 60_000;

/** 构造稳定的暂缓通知去重键：按 projectId + bypassKind/urgency + title + 时间窗口桶归并 */
export function buildDeferredPushSourceRef(
  msg: PushNotification,
  nowMs: number,
  opts?: { bypassKind?: CriticalBypassKind; windowMs?: number },
): string {
  const windowMs = opts?.windowMs ?? DEFERRED_PUSH_DEDUPE_WINDOW_MS;
  const bucket = Math.floor(nowMs / windowMs);
  const projectKey = encodeURIComponent(msg.projectId?.trim() || "hub");
  const kindOrUrgency = encodeURIComponent(opts?.bypassKind ?? msg.urgency ?? "normal");
  const title = msg.title.trim();
  return `push:${projectKey}:${kindOrUrgency}:${bucket}:${title}`;
}

export function createMessaging(
  orch: Pick<PipaLocalOrchestrator,
    "imChannels" | "db" | "originMessages" | "pushedNotifications" | "conciergeState" |
    "emitConciergeState" | "getConcierge" | "recordUserActivity" | "replyToIm"> & {
      budget?: PipaLocalOrchestrator["budget"];
    },
  config: Pick<LocalOrchestratorOptions, "onPush" | "fetchImpl" | "onImPushResults">,
  now: () => number,
  pendingReplies: Set<Promise<void>>,
  pushListeners: Set<(msg: PushNotification) => Promise<void> | void>,
) {
  async function dispatchPush(
    msg: PushNotification,
    channelIds?: readonly string[],
    opts?: { bypassKind?: CriticalBypassKind; isBudgetAlert?: boolean },
  ): Promise<void> {
    const silent = msg.urgency === "silent";
    if (!silent) {
      const nowMs = now();
      // 全局预算硬熔断：暂停非紧急自动提醒，关键告警（action_gate / unknown_halt / critical）按配置放行
      if (!opts?.isBudgetAlert && orch.budget) {
        const budgetState = await orch.budget.getGuardState(nowMs);
        if (budgetState.hardCircuitOpen) {
          const isCritical =
            msg.urgency === "critical" ||
            Boolean(msg.gateId) ||
            opts?.bypassKind === "action_gate" ||
            opts?.bypassKind === "unknown_halt" ||
            opts?.bypassKind === "budget_limit";
          if (!isCritical || !budgetState.config.allowCriticalAlertsWhenExceeded) {
            return;
          }
        }
      }
      const snap = await orch.conciergeState.getSnapshot(nowMs);
      if (!orch.conciergeState.shouldDeliverPushNow(snap.presenceState, msg, opts?.bypassKind)) {
        const { inserted } = await orch.conciergeState.enqueueHeldUpdate({
          sourceKind: "deferred_push",
          sourceRef: buildDeferredPushSourceRef(msg, nowMs, opts),
          summary: `${msg.title}：${msg.body}`.slice(0, 500),
          severity: "info",
          nowMs,
        });
        if (inserted) {
          await orch.emitConciergeState();
        }
        return;
      }
    }
    orch.pushedNotifications.push(msg);
    await config.onPush?.(msg);
    for (const listener of pushListeners) {
      await listener(msg);
    }
    if (silent) return;
    const channels = await orch.imChannels.listStored(true);
    if (channels.length === 0) return;
    const results = await broadcastImPush(channels, msg, {
      channelIds,
      fetchImpl: config.fetchImpl,
      nowMs: now(),
    });
    if (results.length > 0) {
      await config.onImPushResults?.(results);
    }
  }

  /** 将入站 IM / Webhook 消息统一路由至全局总管家，并在 IM 通道有配置时异步双向回推回复 */
  async function handleImInbound(
    projectId: string,
    event: DomainEvent,
    inboxUri: string,
    signal: ExternalSignal,
  ): Promise<void> {
    const concierge = await orch.getConcierge();
    const text = [
      `[外部输入] 来源：${signal.source} · 发送者：${signal.sender} · 归类提示：project=${projectId} · 文档：${inboxUri}`,
      "",
      signal.body,
    ].join("\n");
    const triggerHeader = `${event.type} source=${signal.source} project=${projectId} uri=${inboxUri}`;
    const idempotencyKey = event.idempotencyKey ?? event.id;
    const { channel, actorKind } = resolveOriginSource(signal.source);
    const origin = await orch.originMessages.record({
      channel,
      actorKind,
      senderRef: signal.sender,
      projectId,
      body: signal.body,
      attachmentRefs: [{ kind: "bb", ref: inboxUri, name: signal.title }],
      sourceEventId: event.id,
      idempotencyKey: `origin:${idempotencyKey}`,
      createdAt: event.createdAt,
    });
    if (actorKind === "human") {
      await orch.recordUserActivity(now());
    }

    const input = {
      idempotencyKey, text, triggerHeader, originMessageId: origin.id, userInitiated: actorKind === "human",
    };
    if (!signal.replyTarget) {
      await concierge.runtime.enqueue({ ...input, wait: false });
      return;
    }

    const replyTask = (async () => {
      try {
        const settled = await concierge.runtime.enqueue({ ...input, wait: true });
        if (settled.status === "done" && settled.answerText?.trim()) {
          await orch.replyToIm(signal, settled.answerText.trim());
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await config.onPush?.({
          title: `IM 双向回复失败（${signal.source}）`,
          body: msg,
          urgency: "normal",
          projectId,
        });
      }
    })();
    pendingReplies.add(replyTask);
    void replyTask.finally(() => {
      pendingReplies.delete(replyTask);
    });
  }

  /** 仅通过本机已配置的 im_channels 双向回推总管家回复，绝不盲调入站载荷中的未受信 URL */
  async function replyToIm(signal: ExternalSignal, text: string): Promise<ImPushDeliveryResult | null> {
    const target = signal.replyTarget;
    if (!target) return null;
    const channels = await orch.imChannels.listStored(true);
    const sameKind = channels.filter((c) => c.kind === target.channelKind);
    if (sameKind.length === 0) return null;
    const matched =
      (target.chatId ? sameKind.find((c) => c.chatId && c.chatId === target.chatId) : undefined) ??
      sameKind[0]!;
    const channelToSend =
      !matched.chatId && target.chatId ? { ...matched, chatId: target.chatId } : matched;
    const result = await sendImPush(
      channelToSend,
      {
        title: "PiPa 总管家回复",
        body: text,
        urgency: "normal",
      },
      config.fetchImpl,
      now(),
    );
    await config.onImPushResults?.([result]);
    await orch.db.run(
      `INSERT INTO events (id, type, target, payload, created_at)
       VALUES (?, 'focus.done', 'hub', ?, ?)`,
      [
        `im-reply-${now()}-${Math.random().toString(36).slice(2, 8)}`,
        JSON.stringify({
          kind: "im.reply",
          source: signal.source,
          channelId: matched.id,
          ok: result.ok,
        }),
        now(),
      ],
    );
    return result;
  }

  return { dispatchPush, handleImInbound, replyToIm };
}
