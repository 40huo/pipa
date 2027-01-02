import type {
  BudgetPeriodStatus,
  DomainEvent,
  NotificationPolicy,
  PushNotification,
} from "@pipa/protocol";
import {
  classifyPushDelivery,
  type CriticalBypassKind,
  DEFAULT_NOTIFICATION_POLICY,
  isInQuietHours,
  parseImQuickCommand,
  resolveOriginSource,
} from "@pipa/core";
import {
  broadcastImPush,
  buildActionGateCard,
  buildInboxPlanCard,
  buildTaskReviewCard,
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

function isImChannelSource(source: string): boolean {
  return source === "feishu" || source === "dingtalk" || source === "telegram";
}

function formatBudgetUsd(n: number): string {
  if (n >= 10) return `$${n.toFixed(2)}`;
  if (n >= 0.01) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(4)}`;
}

function formatDailyBudgetLine(daily: BudgetPeriodStatus | null): string {
  if (!daily) return "未配置";
  if (daily.limitUsd === null) {
    return `${formatBudgetUsd(daily.spentUsd)}（未设上限）`;
  }
  const pct = Math.round((daily.ratio ?? 0) * 100);
  return `${formatBudgetUsd(daily.spentUsd)} / ${formatBudgetUsd(daily.limitUsd)}（${pct}%）`;
}

function formatPresenceLabel(state: "active" | "present" | "away"): string {
  if (state === "active") return "活跃";
  if (state === "present") return "在场";
  return "离开";
}

export function createMessaging(
  orch: Pick<
    PipaLocalOrchestrator,
    | "imChannels"
    | "db"
    | "originMessages"
    | "pushedNotifications"
    | "conciergeState"
    | "emitConciergeState"
    | "getConcierge"
    | "recordUserActivity"
    | "replyToIm"
  > & {
    budget?: PipaLocalOrchestrator["budget"];
    notificationPolicy?: PipaLocalOrchestrator["notificationPolicy"];
    workspace?: PipaLocalOrchestrator["workspace"];
    gates?: PipaLocalOrchestrator["gates"];
    inbox?: PipaLocalOrchestrator["inbox"];
    ensureProjectThread?: PipaLocalOrchestrator["ensureProjectThread"];
    getThreadSession?: PipaLocalOrchestrator["getThreadSession"];
    abortChat?: PipaLocalOrchestrator["abortChat"];
    compactChat?: PipaLocalOrchestrator["compactChat"];
    isThreadRunning?: PipaLocalOrchestrator["isThreadRunning"];
  },
  config: Pick<LocalOrchestratorOptions, "onPush" | "fetchImpl" | "onImPushResults">,
  now: () => number,
  pendingReplies: Set<Promise<void>>,
  pushListeners: Set<(msg: PushNotification) => Promise<void> | void>,
) {
  const notifiedPlanIds = new Set<string>();
  const notifiedReviewTasks = new Set<string>();

  async function getPolicySafe(): Promise<NotificationPolicy> {
    if (!orch.notificationPolicy) return DEFAULT_NOTIFICATION_POLICY;
    return orch.notificationPolicy.getPolicy();
  }

  async function dispatchPush(
    msg: PushNotification,
    channelIds?: readonly string[],
    opts?: { bypassKind?: CriticalBypassKind; isBudgetAlert?: boolean },
  ): Promise<void> {
    // 若为 ActionGate 通知且尚未附带交互卡片，自动补全三端交互审批卡片载荷（含 P1-5 同类授权按钮判定）
    let effectiveMsg = msg;
    if (msg.gateId && !msg.card && orch.gates) {
      const gate = await orch.gates.get(msg.gateId);
      if (gate) {
        effectiveMsg = { ...msg, card: buildActionGateCard(gate) };
      }
    }

    const nowMs = now();
    const policy = await getPolicySafe();
    const quietHoursActive = isInQuietHours(policy, nowMs);
    const typingActive = orch.conciergeState.isTypingActive(nowMs);
    const snap = await orch.conciergeState.getSnapshot(nowMs);

    const decision = classifyPushDelivery({
      msg: effectiveMsg,
      presenceState: snap.presenceState,
      policy,
      quietHoursActive,
      typingActive,
      bypassKind: opts?.bypassKind,
    });

    // L0 静默：仅落账本/后台脉冲，不进主对话/Web 弹窗也不推外部 IM
    if (decision.level === "L0") {
      return;
    }

    // 全局预算硬熔断：暂停非紧急自动提醒，关键告警（action_gate / unknown_halt / budget_limit / critical）按配置放行
    if (!opts?.isBudgetAlert && orch.budget) {
      const budgetState = await orch.budget.getGuardState(nowMs);
      if (budgetState.hardCircuitOpen) {
        const isCritical =
          effectiveMsg.urgency === "critical" ||
          effectiveMsg.level === "L2" ||
          Boolean(effectiveMsg.gateId) ||
          opts?.bypassKind === "action_gate" ||
          opts?.bypassKind === "unknown_halt" ||
          opts?.bypassKind === "budget_limit";
        if (!isCritical || !budgetState.config.allowCriticalAlertsWhenExceeded) {
          return;
        }
      }
    }

    // Quiet Hours / 打字礼让 / Away 暂缓：进入 held_updates（沿用 P0-5 窗口去重）
    if (decision.deferToHeld) {
      const { inserted } = await orch.conciergeState.enqueueHeldUpdate({
        sourceKind: "deferred_push",
        sourceRef: buildDeferredPushSourceRef(effectiveMsg, nowMs, opts),
        summary: `${effectiveMsg.title}：${effectiveMsg.body}`.slice(0, 500),
        severity: "info",
        nowMs,
      });
      if (inserted) {
        await orch.emitConciergeState();
      }
      return;
    }

    if (decision.deliverWeb) {
      orch.pushedNotifications.push(effectiveMsg);
      await config.onPush?.(effectiveMsg);
      for (const listener of pushListeners) {
        await listener(effectiveMsg);
      }
    }

    // L1（如 Web active 抑制重复 IM）：仅保留站内展示，不发外部 IM 强打扰
    if (!decision.deliverIm) {
      return;
    }

    const channels = await orch.imChannels.listStored(true);
    if (channels.length === 0) return;
    const results = await broadcastImPush(channels, effectiveMsg, {
      channelIds,
      fetchImpl: config.fetchImpl,
      nowMs: now(),
    });
    if (results.length > 0) {
      await config.onImPushResults?.(results);
    }
  }

  /** 当生成新的每日规划草案且存在已启用的 IM 通道时，发送一键采纳/忽略交互卡片 */
  async function notifyInboxPlanDraft(planId: string): Promise<void> {
    if (!orch.inbox || notifiedPlanIds.has(planId)) return;
    const plan = orch.inbox.getPlan(planId);
    if (!plan || plan.status !== "draft") return;
    const channels = await orch.imChannels.listStored(true);
    if (channels.length === 0) return;
    notifiedPlanIds.add(planId);
    const card = buildInboxPlanCard(plan);
    await dispatchPush({
      title: `每日规划草案待确认：${plan.title}`,
      body: card.summary || plan.summaryMd || `共 ${plan.proposedActions.length} 项建议待采纳`,
      urgency: "normal",
      planId: plan.id,
      card,
    });
  }

  /** 当需人工验收的任务进入 in_review 且存在已启用的 IM 通道时，发送一键确认 done/退回重做卡片 */
  async function notifyTaskInReview(taskId: string): Promise<void> {
    if (!orch.workspace) return;
    const task = await orch.workspace.getTask(taskId);
    if (!task) return;
    if (task.status !== "in_review") {
      // 任务退回或完成后清除去重标记，若未来重新交付进入 in_review 可再次提醒
      notifiedReviewTasks.delete(taskId);
      return;
    }
    // 仅顶层任务或显式标记需人工终审的子任务发送人工验收卡片
    if (task.parentTaskId && !task.requiresHumanReview) return;
    if (notifiedReviewTasks.has(taskId)) return;
    const channels = await orch.imChannels.listStored(true);
    if (channels.length === 0) return;
    notifiedReviewTasks.add(taskId);
    const card = buildTaskReviewCard(task);
    await dispatchPush({
      title: `任务待验收：${task.title}`,
      body: card.summary || task.title,
      urgency: "normal",
      projectId: task.projectId,
      taskId: task.id,
      card,
    });
  }

  /** 解析 IM 入站消息路由目标：#slug 命中真实项目则直达项目独立线程，未命中回退全局总管家并友好提示 */
  async function resolveImTarget(
    projectId: string,
    signal: ExternalSignal,
  ): Promise<{
    threadId: string;
    projectId: string | null;
    label: string;
    fallbackHint: string | null;
  }> {
    const unresolvedSlug =
      typeof signal.rawMeta?.unresolvedProjectSlug === "string" &&
      signal.rawMeta.unresolvedProjectSlug.trim()
        ? signal.rawMeta.unresolvedProjectSlug.trim()
        : null;

    if (unresolvedSlug) {
      return {
        threadId: "concierge",
        projectId: null,
        label: "全局总管家",
        fallbackHint: `未找到项目 #${unresolvedSlug}，已回退至全局总管家。`,
      };
    }

    if (isImChannelSource(signal.source) && signal.projectSlug && projectId) {
      const proj = orch.workspace ? await orch.workspace.getProject(projectId) : null;
      if (proj) {
        if (orch.ensureProjectThread) {
          await orch.ensureProjectThread(proj.id);
        }
        return {
          threadId: `project:${proj.id}`,
          projectId: proj.id,
          label: `项目「${proj.title}」（#${proj.slug}）`,
          fallbackHint: null,
        };
      }
    }

    return {
      threadId: "concierge",
      projectId: null,
      label: "全局总管家",
      fallbackHint: null,
    };
  }

  /** 构建 0-Token `/status` 确定性状态回复 */
  async function buildQuickStatusReply(target: {
    threadId: string;
    projectId: string | null;
    label: string;
    fallbackHint: string | null;
  }): Promise<string> {
    const nowMs = now();
    const [wake, policy, taskRows, gateRow, budgetState] = await Promise.all([
      orch.conciergeState.getSnapshot(nowMs),
      getPolicySafe(),
      target.projectId
        ? orch.db.query<{ status: string; cnt: number }>(
            `SELECT status, COUNT(*) AS cnt FROM tasks
             WHERE project_id = ? AND collector_id IS NULL
               AND status IN ('todo','doing','waiting','in_review')
             GROUP BY status`,
            [target.projectId],
          )
        : orch.db.query<{ status: string; cnt: number }>(
            `SELECT status, COUNT(*) AS cnt FROM tasks
             WHERE collector_id IS NULL
               AND status IN ('todo','doing','waiting','in_review')
             GROUP BY status`,
          ),
      target.projectId
        ? orch.db.first<{ cnt: number }>(
            `SELECT COUNT(*) AS cnt FROM action_gates WHERE status = 'pending' AND project_id = ?`,
            [target.projectId],
          )
        : orch.db.first<{ cnt: number }>(
            `SELECT COUNT(*) AS cnt FROM action_gates WHERE status = 'pending'`,
          ),
      orch.budget ? orch.budget.getGuardState(nowMs) : Promise.resolve(null),
    ]);

    const counts = { todo: 0, doing: 0, waiting: 0, in_review: 0 };
    let activeTotal = 0;
    for (const r of taskRows) {
      const n = Number(r.cnt ?? 0);
      if (r.status in counts) {
        counts[r.status as keyof typeof counts] = n;
        activeTotal += n;
      }
    }
    const pendingGates = Number(gateRow?.cnt ?? 0);
    const running = orch.isThreadRunning ? orch.isThreadRunning(target.threadId) : false;
    const quietActive = isInQuietHours(policy, nowMs);

    const lines: string[] = [];
    if (target.fallbackHint) lines.push(target.fallbackHint);
    lines.push(`【状态】${target.label}`);
    lines.push(
      `对话：${running ? "运行中" : "空闲"} · 在场：${formatPresenceLabel(wake.presenceState)}${quietActive ? " · 免打扰中" : ""}${wake.holdingUpdatesCount > 0 ? ` · 暂存 ${wake.holdingUpdatesCount} 项` : ""}`,
    );
    lines.push(
      `活跃任务：${activeTotal} 个（待处理 ${counts.todo} / 进行中 ${counts.doing} / 等待 ${counts.waiting} / 待审 ${counts.in_review}）`,
    );
    lines.push(`待审批门控：${pendingGates} 个`);
    lines.push(`今日预算：${formatDailyBudgetLine(budgetState?.daily ?? null)}`);
    return lines.join("\n");
  }

  /** 将入站 IM / Webhook 消息路由至目标线程（支持 #slug 项目线程路由、引用关联与快捷命令） */
  async function handleImInbound(
    projectId: string,
    event: DomainEvent,
    inboxUri: string,
    signal: ExternalSignal,
  ): Promise<void> {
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

    const target = await resolveImTarget(projectId, signal);

    // 仅受信人类 IM 入站可执行确定性快捷命令（/status、/abort、/compact [focus]）
    const quickCmd = actorKind === "human" && isImChannelSource(signal.source)
      ? parseImQuickCommand(signal.body)
      : null;

    if (quickCmd) {
      let replyText = "";
      if (quickCmd.kind === "status") {
        replyText = await buildQuickStatusReply(target);
      } else if (quickCmd.kind === "abort") {
        if (!orch.abortChat) {
          replyText = `${target.fallbackHint ? `${target.fallbackHint}\n` : ""}当前运行时不支持中止操作。`;
        } else {
          const res = await orch.abortChat(target.threadId);
          replyText = [
            target.fallbackHint,
            res.aborted
              ? `已中止${target.label}当前正在运行的对话。`
              : `${target.label}当前没有正在运行的对话。`,
          ]
            .filter(Boolean)
            .join("\n");
        }
      } else {
        if (!orch.compactChat) {
          replyText = `${target.fallbackHint ? `${target.fallbackHint}\n` : ""}当前运行时不支持上下文压缩。`;
        } else {
          try {
            const res = await orch.compactChat({
              threadId: target.threadId,
              focus: quickCmd.focus || undefined,
            });
            const cmp = res.compaction;
            const summary = res.compacted && cmp
              ? `已压缩${target.label}上下文${quickCmd.focus ? `（焦点：${quickCmd.focus}）` : ""}：${cmp.preTokens} → ${cmp.postTokens} tokens（压缩 ${cmp.compactedMessages} 条，保留 ${cmp.keptMessages} 条）。`
              : `${target.label}未执行压缩：${res.reason ?? "当前分段尚无可供压缩的对话上下文"}`;
            replyText = [target.fallbackHint, summary].filter(Boolean).join("\n");
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            replyText = [target.fallbackHint, `压缩失败：${msg}`].filter(Boolean).join("\n");
          }
        }
      }

      if (signal.replyTarget) {
        await orch.replyToIm(signal, replyText);
      } else {
        await orch.db.run(
          `INSERT INTO events (id, type, target, payload, created_at)
           VALUES (?, 'focus.done', ?, ?, ?)`,
          [
            `im-cmd-${now()}-${Math.random().toString(36).slice(2, 8)}`,
            target.projectId ? `project:${target.projectId}` : "hub",
            JSON.stringify({
              kind: "im.command",
              command: quickCmd.kind,
              threadId: target.threadId,
              replyText,
            }),
            now(),
          ],
        );
      }
      return;
    }

    const session =
      target.threadId !== "concierge" && orch.getThreadSession
        ? await orch.getThreadSession(target.threadId)
        : await orch.getConcierge();

    const metaParts = [
      `来源：${signal.source}`,
      `发送者：${signal.sender}`,
      `归类提示：project=${projectId}`,
      `线程：${target.threadId}`,
      `文档：${inboxUri}`,
    ];
    if (signal.replyTarget?.replyToMessageId) {
      metaParts.push(`消息ID：${signal.replyTarget.replyToMessageId}`);
    }
    if (typeof signal.rawMeta?.quotedMessageId === "string" && signal.rawMeta.quotedMessageId) {
      metaParts.push(`引用消息：${signal.rawMeta.quotedMessageId}`);
    }

    const textLines = [`[外部输入] ${metaParts.join(" · ")}`];
    if (target.fallbackHint) {
      textLines.push(`[提示] ${target.fallbackHint}`);
    }
    textLines.push("", signal.body);
    const text = textLines.join("\n");

    const triggerHeader = `${event.type} source=${signal.source} project=${projectId} thread=${target.threadId} uri=${inboxUri}`;
    const input = {
      idempotencyKey,
      text,
      triggerHeader,
      originMessageId: origin.id,
      userInitiated: actorKind === "human",
    };

    if (!signal.replyTarget) {
      await session.runtime.enqueue({ ...input, wait: false });
      return;
    }

    const replyTask = (async () => {
      try {
        const settled = await session.runtime.enqueue({ ...input, wait: true });
        if (settled.status === "done" && settled.answerText?.trim()) {
          const finalReply = target.fallbackHint
            ? `${target.fallbackHint}\n\n${settled.answerText.trim()}`
            : settled.answerText.trim();
          await orch.replyToIm(signal, finalReply);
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

  /** 仅通过本机已配置的 im_channels 双向回推回复（携带原生 reply_to_message_id 关联原消息） */
  async function replyToIm(
    signal: ExternalSignal,
    text: string,
  ): Promise<ImPushDeliveryResult | null> {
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
      { replyToMessageId: target.replyToMessageId },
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
          ...(target.replyToMessageId ? { replyToMessageId: target.replyToMessageId } : {}),
          ok: result.ok,
        }),
        now(),
      ],
    );
    return result;
  }

  return { dispatchPush, handleImInbound, replyToIm, notifyInboxPlanDraft, notifyTaskInReview };
}
