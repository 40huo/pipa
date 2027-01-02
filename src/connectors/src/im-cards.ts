// 三端 IM（飞书 / 钉钉 / Telegram）交互式审批与操作卡片构建、回调数据编解码与状态回写
import type {
  ActionGate,
  InboxPlan,
  NotifyUrgency,
  PushCardActionKind,
  PushCardButton,
  PushCardSpec,
  Task,
} from "@pipa/protocol";
import type { StoredImChannel } from "@pipa/core";

const ACTION_TO_CODE: Record<PushCardActionKind, string> = {
  "gate.approve_once": "ga1",
  "gate.approve_task_similar": "gas",
  "gate.reject": "grj",
  "inbox_plan.promote_all": "ipp",
  "inbox_plan.dismiss": "ipd",
  "task.approve_done": "tkd",
  "task.request_redo": "tkr",
};

const CODE_TO_ACTION: Record<string, PushCardActionKind> = {
  ga1: "gate.approve_once",
  gas: "gate.approve_task_similar",
  grj: "gate.reject",
  ipp: "inbox_plan.promote_all",
  ipd: "inbox_plan.dismiss",
  tkd: "task.approve_done",
  tkr: "task.request_redo",
};

const VALID_ACTIONS = new Set<string>(Object.keys(ACTION_TO_CODE));

export interface DecodedImCardCallbackData {
  action: PushCardActionKind;
  targetId: string;
  payloadHash?: string;
}

export function isPushCardActionKind(value: unknown): value is PushCardActionKind {
  return typeof value === "string" && VALID_ACTIONS.has(value);
}

/**
 * 编码紧凑按钮回调载荷（严格控制在 Telegram 64 字节上限以内）：
 * 格式：p1:<op>:<targetId>[:<payloadHash12>]
 */
export function encodeImCardCallbackData(
  btn: Pick<PushCardButton, "action" | "targetId" | "payloadHash">,
): string {
  const code = ACTION_TO_CODE[btn.action];
  const base = `p1:${code}:${btn.targetId}`;
  if (!btn.payloadHash) return base;
  const remaining = 64 - base.length - 1;
  if (remaining < 8) return base;
  const prefixLen = Math.min(12, remaining, btn.payloadHash.length);
  return `${base}:${btn.payloadHash.slice(0, prefixLen)}`;
}

/** 解析紧凑按钮回调载荷 */
export function decodeImCardCallbackData(raw: string): DecodedImCardCallbackData | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("p1:")) return null;
  const parts = trimmed.split(":");
  if (parts.length < 3 || parts.length > 4) return null;
  const action = CODE_TO_ACTION[parts[1] ?? ""];
  const targetId = (parts[2] ?? "").trim();
  if (!action || !targetId) return null;
  const payloadHash = parts[3]?.trim() || undefined;
  return { action, targetId, payloadHash };
}

/** 为 ActionGate 待审批项构造交互卡片（复用 P1-5 任务内同类授权能力） */
export function buildActionGateCard(gate: ActionGate): PushCardSpec {
  const canGrantTaskSimilar = Boolean(
    gate.businessTaskId && gate.scopeFingerprint && gate.scopeSummary,
  );
  const buttons: PushCardButton[] = [
    {
      label: "仅本次批准",
      style: "primary",
      action: "gate.approve_once",
      targetId: gate.id,
      payloadHash: gate.payloadHash,
    },
  ];
  if (canGrantTaskSimilar) {
    buttons.push({
      label: "本任务同类允许",
      style: "default",
      action: "gate.approve_task_similar",
      targetId: gate.id,
      payloadHash: gate.payloadHash,
    });
  }
  buttons.push({
    label: "拒绝",
    style: "danger",
    action: "gate.reject",
    targetId: gate.id,
    payloadHash: gate.payloadHash,
  });

  return {
    kind: "action_gate",
    targetId: gate.id,
    subtitle: gate.scopeSummary ? `授权范围：${gate.scopeSummary}` : undefined,
    summary: gate.preview.slice(0, 300),
    scopeSummary: canGrantTaskSimilar ? (gate.scopeSummary ?? null) : null,
    payloadHash: gate.payloadHash,
    buttons,
  };
}

/** 为每日规划草案构造交互卡片（支持一键采纳并派发或忽略） */
export function buildInboxPlanCard(plan: InboxPlan): PushCardSpec {
  const pending = plan.proposedActions.filter((a) => !a.promotedTaskId);
  const lines = pending.slice(0, 5).map((a, i) => `${i + 1}. ${a.title}`);
  if (pending.length > 5) {
    lines.push(`… 其余 ${pending.length - 5} 项建议`);
  }
  return {
    kind: "inbox_plan",
    targetId: plan.id,
    subtitle: `规划日期：${plan.planDate} · 待采纳 ${pending.length} 项`,
    summary: lines.join("\n") || plan.summaryMd.slice(0, 260),
    buttons: [
      {
        label: "采纳并派发",
        style: "primary",
        action: "inbox_plan.promote_all",
        targetId: plan.id,
      },
      {
        label: "忽略",
        style: "danger",
        action: "inbox_plan.dismiss",
        targetId: plan.id,
      },
    ],
  };
}

/** 为 in_review 待验收任务构造交互卡片（支持一键确认 done 或退回重做） */
export function buildTaskReviewCard(task: Task): PushCardSpec {
  return {
    kind: "task_review",
    targetId: task.id,
    subtitle: `项目：${task.projectId}${task.headSha ? ` · 提交 ${task.headSha.slice(0, 8)}` : ""}`,
    summary: (task.note || task.requestText || task.title).slice(0, 280),
    buttons: [
      {
        label: "确认完成",
        style: "primary",
        action: "task.approve_done",
        targetId: task.id,
      },
      {
        label: "退回重做",
        style: "danger",
        action: "task.request_redo",
        targetId: task.id,
      },
    ],
  };
}

/** 构造已处理态卡片（移除全部可点击按钮，展示确定性结果） */
export function buildResolvedCard(
  base: Pick<PushCardSpec, "kind" | "targetId" | "subtitle" | "summary" | "scopeSummary" | "payloadHash">,
  resolvedText: string,
  resolvedStatus: NonNullable<PushCardSpec["resolvedStatus"]>,
): PushCardSpec {
  return {
    ...base,
    buttons: [],
    resolvedText,
    resolvedStatus,
  };
}

function feishuHeaderTemplate(urgency: NotifyUrgency, card: PushCardSpec): string {
  if (card.resolvedStatus === "approved" || card.resolvedStatus === "done") return "green";
  if (card.resolvedStatus === "rejected" || card.resolvedStatus === "dismissed") return "grey";
  if (card.resolvedStatus === "redo" || card.resolvedStatus === "conflict") return "orange";
  if (urgency === "critical") return "red";
  if (card.kind === "action_gate") return "orange";
  return "blue";
}

/** 组装飞书交互式卡片 JSON（符合飞书 Interactive Card 协议，支持按钮回传与已处理态回写） */
export function buildFeishuInteractiveCard(
  title: string,
  body: string,
  urgency: NotifyUrgency,
  card: PushCardSpec,
): Record<string, unknown> {
  const elements: Array<Record<string, unknown>> = [
    {
      tag: "markdown",
      content: body,
    },
  ];

  if (card.subtitle) {
    elements.push({
      tag: "note",
      elements: [{ tag: "plain_text", content: card.subtitle }],
    });
  }

  if (card.resolvedText) {
    elements.push({
      tag: "note",
      elements: [{ tag: "plain_text", content: `✅ ${card.resolvedText}` }],
    });
  } else if (card.buttons.length > 0) {
    elements.push({
      tag: "action",
      actions: card.buttons.map((btn) => {
        const cb = encodeImCardCallbackData(btn);
        return {
          tag: "button",
          type: btn.style === "primary" ? "primary" : btn.style === "danger" ? "danger" : "default",
          text: {
            tag: "plain_text",
            content: btn.label,
          },
          value: {
            pipa_v: 1,
            action: btn.action,
            targetId: btn.targetId,
            ...(btn.payloadHash ? { payloadHash: btn.payloadHash } : {}),
            cb,
          },
        };
      }),
    });
  }

  return {
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    header: {
      template: feishuHeaderTemplate(urgency, card),
      title: {
        tag: "plain_text",
        content: title,
      },
    },
    elements,
  };
}

/** 组装钉钉 ActionCard 交互卡片载荷（兼容机器人 actionCard 与互动卡片回调参数） */
export function buildDingtalkActionCard(
  title: string,
  body: string,
  urgency: NotifyUrgency,
  card: PushCardSpec,
): Record<string, unknown> {
  const urgencyPrefix = urgency === "critical" ? "🚨 [紧急] " : urgency === "silent" ? "📝 " : "🔔 ";
  const mdLines = [`### ${urgencyPrefix}${title}`, "", body];
  if (card.subtitle) {
    mdLines.push("", `> ${card.subtitle}`);
  }
  if (card.resolvedText) {
    mdLines.push("", `**处理状态**：${card.resolvedText}`);
  }

  const btns = card.resolvedText
    ? []
    : card.buttons.map((btn) => {
        const cb = encodeImCardCallbackData(btn);
        return {
          title: btn.label,
          actionURL: `pipa://card-action?cb=${encodeURIComponent(cb)}`,
          pipaAction: {
            pipa_v: 1,
            action: btn.action,
            targetId: btn.targetId,
            ...(btn.payloadHash ? { payloadHash: btn.payloadHash } : {}),
            cb,
          },
        };
      });

  return {
    title,
    text: mdLines.join("\n"),
    btnOrientation: btns.length <= 2 ? "1" : "0",
    btns,
  };
}

/** 组装 Telegram Inline Keyboard 交互键盘载荷 */
export function buildTelegramInlineKeyboard(
  card: PushCardSpec,
): { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } {
  if (card.resolvedText || card.buttons.length === 0) {
    return { inline_keyboard: [] };
  }
  const items = card.buttons.map((btn) => ({
    text: btn.label,
    callback_data: encodeImCardCallbackData(btn),
  }));
  // 按钮数量 <= 2 放同一行；3 个按钮（如 ActionGate 三选一）前两个放第一行、拒绝放第二行，移动端防误触
  if (items.length <= 2) {
    return { inline_keyboard: [items] };
  }
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  for (let i = 0; i < items.length; i += 2) {
    rows.push(items.slice(i, i + 2));
  }
  return { inline_keyboard: rows };
}

/** 从 Telegram sendMessage / bot URL 派生 Bot API 基地址（https://api.telegram.org/bot<TOKEN>） */
export function deriveTelegramApiBase(endpointUrl: string): string {
  const trimmed = endpointUrl.trim().replace(/\/+$/, "");
  const match = trimmed.match(/^(https?:\/\/[^/]+\/bot[^/]+)(?:\/[^/?#]+)?(?:\?.*)?$/i);
  if (match) return match[1]!;
  return trimmed.replace(/\/(sendMessage|getUpdates|answerCallbackQuery|editMessageText|editMessageReplyMarkup)$/i, "");
}

/** Telegram 回调点击即时反馈（消除客户端加载转圈） */
export async function answerTelegramCallbackQuery(
  channel: StoredImChannel,
  callbackQueryId: string,
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  try {
    const base = deriveTelegramApiBase(channel.endpointUrl);
    const res = await fetchImpl(`${base}/answerCallbackQuery`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        text: text.slice(0, 180),
      }),
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Telegram 卡片处理完成后即时回写原消息正文并清除 Inline Keyboard 按钮 */
export async function editTelegramCardMessage(
  channel: StoredImChannel,
  chatId: string,
  messageId: string,
  newText: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  try {
    const base = deriveTelegramApiBase(channel.endpointUrl);
    const res = await fetchImpl(`${base}/editMessageText`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: /^\-?\d+$/.test(chatId) ? Number(chatId) : chatId,
        message_id: /^\d+$/.test(messageId) ? Number(messageId) : messageId,
        text: newText,
        reply_markup: { inline_keyboard: [] },
      }),
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
