import type { ConciergeMessageCategory } from "@pipa/protocol";
import {
  MAX_POST_MESSAGE_BYTES,
  MESSAGE_CATEGORIES,
  normalizeBbUri,
  SILENT_REASONS,
  utf8ByteLength,
} from "@pipa/core";
import { defineTool, arr, lit, obj, opt, str, union, unknown } from "../../host.ts";
import { FocusMetaDoc } from "../signals.ts";
import { type ToolContext, textResult, readFocusMeta } from "./context.ts";

export function messageTools(context: ToolContext) {
  const { deps, run, outside, inProject } = context;

  const notifyTool = defineTool({
    name: "notify",
    description: "向人类发送分级通知：silent（仅更新脉冲不响铃）/ normal / critical（紧急强推）。",
    parameters: obj({
      title: str(),
      body: str(),
      urgency: union([lit("silent"), lit("normal"), lit("critical")]),
    }),
    async execute(args) {
      await deps.messaging.pushNotify({
        title: args.title,
        body: args.body,
        urgency: args.urgency,
        projectId: deps.projectId,
      });
      return textResult(JSON.stringify({ ok: true, urgency: args.urgency }));
    },
  });

  const postMessageTool =
    !run || run.spec.role.kind === "concierge"
      ? defineTool({
          name: "post_message",
          description:
            "总管家显式对外汇报工具（仅 Needs you / Finished / Failed / 回归汇总使用）。默认 notify=false，last_message=true 显式终结本轮。",
          parameters: obj({
            body: str({ description: "向用户汇报的正文（非空且 UTF-8 ≤8192 bytes）" }),
            notify: opt(unknown({ description: "是否主动触发推送提醒（默认 false）" })),
            attached_outputs: opt(arr(str(), { description: "交付物 bb:// URI 列表（须真实存在）" })),
            category: opt(
              union([lit("needs_you"), lit("finished"), lit("failed"), lit("general")]),
            ),
            last_message: opt(unknown({ description: "是否显式终结当前 Turn（默认 true）" })),
          }),
          async execute(args, api, ctx) {
            const allowedKeys = new Set([
              "body",
              "notify",
              "attached_outputs",
              "category",
              "last_message",
            ]);
            for (const key of Object.keys(args)) {
              if (!allowedKeys.has(key)) {
                return textResult(`INVALID_TOOL_ARGS：post_message 不允许参数 "${key}"`, true);
              }
            }
            const meta = await readFocusMeta(api, ctx);
            if (meta?.kind !== "concierge") {
              return textResult("FORBIDDEN_TOOL：仅总管家可调用 post_message", true);
            }
            const body = typeof args.body === "string" ? args.body.trim() : "";
            if (!body) {
              return textResult("INVALID_TOOL_ARGS：post_message 的 body 不能为空", true);
            }
            const bytes = utf8ByteLength(body);
            if (bytes > MAX_POST_MESSAGE_BYTES) {
              return textResult(
                `MESSAGE_TOO_LARGE：正文 ${bytes} bytes 超过 ${MAX_POST_MESSAGE_BYTES} bytes 上限，请先落盘 bb:// 后通过 attached_outputs 引用`,
                true,
              );
            }
            if (args.notify !== undefined && typeof args.notify !== "boolean") {
              return textResult("INVALID_TOOL_ARGS：notify 必须是布尔值", true);
            }
            if (args.last_message !== undefined && typeof args.last_message !== "boolean") {
              return textResult("INVALID_TOOL_ARGS：last_message 必须是布尔值", true);
            }
            const category = (args.category ?? "general");
            if (!MESSAGE_CATEGORIES.includes(category)) {
              return textResult(`INVALID_TOOL_ARGS：无效 category "${String(category)}"`, true);
            }
            const attachedOutputs: string[] = [];
            if (args.attached_outputs !== undefined) {
              for (const rawUri of args.attached_outputs) {
                let clean: string;
                try {
                  clean = normalizeBbUri(rawUri);
                } catch (err) {
                  return textResult(
                    `INVALID_ATTACHMENT_URI：${err instanceof Error ? err.message : String(err)}`,
                    true,
                  );
                }
                if (!await inProject(clean)) return textResult(outside, true);
                const exists = await deps.bb.read(clean);
                if (!exists) {
                  return textResult(`ATTACHMENT_NOT_FOUND：交付物不存在 ${clean}`, true);
                }
                attachedOutputs.push(clean);
              }
            }
            const notify = args.notify === true;
            const lastMessage = args.last_message !== false;
            const turnKind = (meta.activeTurnKind === "catch_up_digest"
              ? "catch_up_digest"
              : "message");

            let savedId: string | null = null;
            if (deps.conciergeState) {
              const saved = await deps.conciergeState.appendMessage({
                role: "assistant",
                kind: turnKind,
                category,
                body,
                attachedOutputs,
                notify,
                originMessageId: meta.activeOriginMessageId || null,
                isUserInitiated: Boolean(meta.activeTurnUserInitiated),
                turnId: meta.activeTurnId || null,
              });
              savedId = saved.id;
            }
            if (lastMessage) {
              const conv = await deps.getHarness().conversation(api.conversationId, ctx);
              if (conv) {
                await conv.commit(async (tx) => {
                  const doc = await tx.doc(FocusMetaDoc, conv.id);
                  doc.activeTurnExplicitEnd = true;
                }, ctx);
              }
            }
            if (notify) {
              const titleMap: Record<ConciergeMessageCategory, string> = {
                needs_you: "需要你介入",
                finished: "已完成交付",
                failed: "执行受阻",
                general: "总管家汇报",
              };
              await deps.messaging.pushNotify({
                title: titleMap[category],
                body: body.slice(0, 400),
                urgency: "normal",
                projectId: deps.projectId,
              });
            }
            deps.onConciergeStateChanged?.();
            return textResult(
              JSON.stringify({
                ok: true,
                id: savedId,
                kind: turnKind,
                category,
                notify,
                attached_outputs: attachedOutputs,
                last_message: lastMessage,
              }),
            );
          },
        })
      : null;

  const noReplyNeededTool =
    !run || run.spec.role.kind === "concierge"
      ? defineTool({
          name: "no_reply_needed",
          description:
            "总管家显式沉默终结工具。非 Needs you / Finished / Failed 场景必须调用本工具保持静默；holding_updates 会幂等暂存并武装防打扰唤醒。",
          parameters: obj({
            reason: union([
              lit("nothing_to_add"),
              lit("not_for_me"),
              lit("asked_to_be_quiet"),
              lit("holding_updates"),
            ]),
          }),
          async execute(args, api, ctx) {
            const allowedKeys = new Set(["reason"]);
            for (const key of Object.keys(args)) {
              if (!allowedKeys.has(key)) {
                return textResult(`INVALID_TOOL_ARGS：no_reply_needed 不允许参数 "${key}"`, true);
              }
            }
            const meta = await readFocusMeta(api, ctx);
            if (meta?.kind !== "concierge") {
              return textResult("FORBIDDEN_TOOL：仅总管家可调用 no_reply_needed", true);
            }
            const reason = args.reason;
            if (!SILENT_REASONS.includes(reason)) {
              return textResult(`INVALID_SILENT_REASON：不支持的 reason "${String(reason)}"`, true);
            }
            const conv = await deps.getHarness().conversation(api.conversationId, ctx);
            if (conv) {
              await conv.commit(async (tx) => {
                const doc = await tx.doc(FocusMetaDoc, conv.id);
                doc.activeTurnExplicitEnd = true;
              }, ctx);
            }
            if (deps.conciergeState) {
              await deps.conciergeState.recordSilentAck({
                reason,
                isUserInitiated: Boolean(meta.activeTurnUserInitiated),
                originMessageId: meta.activeOriginMessageId || null,
                turnId: meta.activeTurnId || null,
                ...(reason === "holding_updates"
                  ? {
                      heldUpdate: {
                        sourceKind: meta.activeTurnUserInitiated ? "user_turn" : "background",
                        sourceRef: meta.activeTurnId || `turn:${String(api.taskId)}:${String(api.callId)}`,
                        summary: meta.lastTrigger || "后台有新进展待合并汇报",
                      },
                    }
                  : {}),
              });
            }
            deps.onConciergeStateChanged?.();
            return textResult(JSON.stringify({ ok: true, silent: true, reason }));
          },
        })
      : null;

  return [
    notifyTool,
    ...(postMessageTool ? [postMessageTool] : []),
    ...(noReplyNeededTool ? [noReplyNeededTool] : []),
  ];
}
