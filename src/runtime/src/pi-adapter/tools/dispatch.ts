import {
  defineTool,
  SubmissionSettled,
  type ConversationId,
  type ToolRegistration,
  arr,
  num,
  obj,
  opt,
  str,
} from "../../host.ts";
import { FocusMetaDoc } from "../signals.ts";
import { formatTurnContextHeader, prependTurnContext } from "../turn-context.ts";
import { type ToolContext, textResult, readFocusMeta, DEFAULT_WORKER_TOOLS } from "./context.ts";
import { extractAssistantText } from "../focus-stream.ts";

export function dispatchTools(context: ToolContext, registryToolsMap: ReadonlyMap<string, ToolRegistration>) {
  const { deps, run, outside, outsideTask } = context;

  // spawn_focus（并行派工 + 强制落盘 task & task_runs 不可变留档）
  const spawnFocus = defineTool({
    name: "spawn_focus",
    description:
      "派生隔离上下文的轻量 Worker 执行子任务，每次执行强制记入 task_runs 留档账本。",
    parameters: obj({
      objective: str({ description: "子 Worker 的明确任务目标、验收要求与建议写入的文档 URI" }),
      task_id: opt(str({ description: "可选关联的已有 task_id；省略时自动建 task" })),
      mount_uris: opt(arr(str(), { description: "初始挂载给子 Worker 的文档 URI" })),
      tools: opt(arr(str(), { description: "授予子 Worker 的最小工具集（默认 bb_read/bb_write/bb_search）" })),
      max_cost_usd: opt(num({ description: "子 Worker 硬预算上限（美元）" })),
    }),
    async execute(args, api, ctx) {
      const parentMeta = await readFocusMeta(api, ctx);
      if (parentMeta?.kind === "worker") {
        return textResult("Worker 不可再次派生子 Focus，请将拆分建议写回文档交由项目主管决策。", true);
      }

      if (deps.dispatch && !api.checkpoint) {
        const result = await deps.dispatch({
          roleId: "researcher", projectId: deps.projectId, taskId: args.task_id,
          inputText: args.objective, maxCostUsd: args.max_cost_usd, signal: ctx.abortSignal,
          toolLimit: args.tools ?? DEFAULT_WORKER_TOOLS,
          idempotencyKey: `spawn:${deps.projectId}:${api.taskId}:${api.callId}`,
        });
        return textResult(JSON.stringify({ task_id: result.taskId, run_id: result.id, result: result.summary,
          status: result.status }), result.status !== "done");
      }
      const checkpoint = api.checkpoint as
        | { childConvId: ConversationId; signalKey: string; taskId: string | null; runId: string | null }
        | undefined;

      if (checkpoint) {
        const sig = await api.readSignal(SubmissionSettled, checkpoint.signalKey, ctx);
        if (sig?.kind === "value") {
          const harness = deps.getHarness();
          const childConv = await harness.conversation(checkpoint.childConvId, ctx);
          let finalText = "";
          if (childConv && sig.value.status === "done" && sig.value.answer) {
            const page = await childConv.entries({}, 5, undefined, ctx);
            const ans = page.items.find((e) => e.id === sig.value.answer) ?? page.items[0];
            if (ans) {
              finalText = extractAssistantText(ans.model);
            }
          }

          // 强制落盘 TaskRun 终态（done / failed / cancelled）
          if (deps.taskRuns && checkpoint.runId) {
            const finalStatus =
              sig.value.status === "done"
                ? "done"
                : sig.value.reason === "aborted"
                  ? "cancelled"
                  : "failed";
            await deps.taskRuns.finishRun(checkpoint.runId, {
              status: finalStatus,
              summary: finalText.slice(0, 500) || `Worker ${finalStatus}`,
            });
          }

          return textResult(
            JSON.stringify({
              focus_id: String(checkpoint.childConvId),
              task_id: checkpoint.taskId,
              run_id: checkpoint.runId,
              status: sig.value.status,
              reason: sig.value.status === "unanswered" ? sig.value.reason : undefined,
              result: finalText,
            }),
            sig.value.status !== "done",
          );
        }
      }

      const requestedTools = (args.tools ?? DEFAULT_WORKER_TOOLS).filter(
        (t) => DEFAULT_WORKER_TOOLS.includes(t) || t === "http_request",
      );
      const selectedTools = requestedTools
        .map((name) => registryToolsMap.get(name))
        .filter((t): t is ToolRegistration => Boolean(t));

      const harness = deps.getHarness();
      const childConv = await harness.createConversation(
        {
          ownership: { kind: "task", taskId: api.taskId },
          agent: {
            model: deps.getDefaultModel ? deps.getDefaultModel() : deps.defaultModel,
            tools: selectedTools,
          },
          init: async (tx, convId) => {
            const doc = await tx.doc(FocusMetaDoc, convId);
            doc.focusId = String(convId);
            doc.kind = "worker";
            doc.projectId = deps.projectId;
            doc.parentFocusId = String(api.conversationId);
            doc.objective = args.objective;
            doc.mountUris = [...(args.mount_uris ?? [])];
            doc.allowedTools = [...requestedTools];
            doc.readonlyPrefixes = ["bb://profile/policies.yaml", "bb://plans/"];
            doc.maxCostUsd = args.max_cost_usd ?? 1;
            doc.timezone = parentMeta?.timezone ?? deps.defaultTimezone;
            doc.lastTrigger = `spawned_by=${String(api.conversationId)}`;
          },
        },
        ctx,
      );

      // L1 强制留档：派工即确保 task 存在并写入 running 态 task_run
      let taskId = args.task_id;
      let runId: string | undefined;
      if (deps.taskRuns) {
        if (!taskId) {
          const createdTask = await deps.workspace.createTask({
            projectId: deps.projectId,
            title: args.objective.slice(0, 80),
            requestText: args.objective,
            status: "doing",
            updatedBy: `focus:${parentMeta?.focusId || api.conversationId}`,
            actor: "agent",
          });
          taskId = createdTask.id;
        }
        const run = await deps.taskRuns.startRun({
          taskId,
          projectId: deps.projectId,
          focusId: String(childConv.id),
          requestText: args.objective,
        });
        runId = run.id;
      }

      const signalKey = `child:${String(childConv.id)}`;
      const childTurnHeader = formatTurnContextHeader({
        nowMs: Date.now(),
        timezone: parentMeta?.timezone ?? deps.defaultTimezone,
        triggerHeader: `spawned_by=${String(api.conversationId)}`,
      });
      await childConv.submit(
        {
          type: "input",
          content: prependTurnContext(args.objective, childTurnHeader),
          requestId: `spawn:${api.callId}`,
          notify: { taskId: api.taskId, key: signalKey },
        },
        ctx,
      );

      return {
        kind: "sleep" as const,
        checkpoint: {
          childConvId: childConv.id,
          signalKey,
          taskId: taskId ?? null,
          runId: runId ?? null,
        },
        signals: [SubmissionSettled.key(signalKey)],
      };
    },
  });

  const cancelFocus = defineTool({
    name: "cancel_focus",
    description: "中止一个正在运行的子 Focus。",
    parameters: obj({
      focus_id: str({ description: "目标 Focus ID" }),
    }),
    async execute(args, _api, ctx) {
      const harness = deps.getHarness();
      const convId = Number(args.focus_id) as ConversationId;
      const conv = await harness.conversation(convId, ctx);
      if (!conv) return textResult(`未找到 Focus：${args.focus_id}`, true);
      await conv.abort(ctx);
      return textResult(JSON.stringify({ ok: true, aborted: args.focus_id }));
    },
  });

  // 供总管家按需派发自定义 Worker（支持 run 模式与全局常驻 concierge 会话，物理强制 Worker 派生深度 = 1）
  const dispatchTaskTool = deps.dispatch
    ? defineTool({
        name: "dispatch_task",
        description: "按能力标签选用 Worker，返回执行留档和摘要。项目已绑定仓库时省略 workspace_dir，自动使用项目工作区，写代码请选隔离工作树可写的角色。",
        parameters: obj({
          role_id: str({ description: "目标启用的 Worker 角色 ID 或 slug" }),
          objective: str({ description: "明确任务目标、验收要求与交付说明" }),
          project_id: opt(str({ description: "归属项目 ID（省略默认当前上下文或 personal-ops）" })),
          task_id: opt(str({ description: "可选复用已有 task_id" })),
          workspace_dir: opt(str({ description: "已绑定仓库时无需填写。跨项目、ACP 或远端 Runner 才需指定角色已授权的目录别名。" })),
          origin_message_id: opt(
            str({ description: "可选绑定触发本任务的原始消息 ID；省略时自动绑定当前轮次原话" }),
          ),
        }),
        async execute(args, api, ctx) {
          const meta = await readFocusMeta(api, ctx);
          if (meta?.kind !== "concierge") {
            return textResult("仅总管家可调用 dispatch_task 派发 Worker 角色。", true);
          }
          if (deps.projectScope && ((args.project_id && args.project_id !== deps.projectId) ||
              await outsideTask(args.task_id))) return textResult(outside, true);
          const resolver = deps.resolveRole ?? (run ? (id: string) => run.agents.getRole(id) : undefined);
          const role = resolver ? await resolver(args.role_id) : null;
          if (!role?.enabled || role.kind !== "worker") {
            return textResult("只能派发给启用的 Worker 角色", true);
          }
          const taskId = args.task_id || meta.activeTaskId || undefined;
          const activeOriginId = meta?.activeOriginMessageId || undefined;
          const existingTaskOriginId = taskId
            ? (await deps.workspace.getTask(taskId))?.originMessageId ?? null
            : null;
          let originMessageId = existingTaskOriginId ?? activeOriginId;
          if (args.origin_message_id !== undefined) {
            const requestedOriginId = args.origin_message_id.trim();
            if (!requestedOriginId) {
              return textResult("FORBIDDEN_ORIGIN_REF：origin_message_id 不能为空", true);
            }
            const allowed =
              requestedOriginId === activeOriginId ||
              (existingTaskOriginId !== null && requestedOriginId === existingTaskOriginId);
            if (!allowed) {
              return textResult(
                "FORBIDDEN_ORIGIN_REF：无权绑定非本轮次或非本任务的原始消息",
                true,
              );
            }
            if (deps.originMessages && !(await deps.originMessages.get(requestedOriginId))) {
              return textResult(
                `FORBIDDEN_ORIGIN_REF：未找到指定的原始消息 ${requestedOriginId}`,
                true,
              );
            }
            originMessageId = requestedOriginId;
          }
          const targetProjectId = args.project_id || meta.activeTaskProjectId || deps.projectId;
          const idemPrefix = run ? `dispatch:${run.spec.runId}` : `dispatch:${deps.conciergeState?.threadId ?? "concierge"}`;
          const result = await deps.dispatch!({
            projectId: targetProjectId,
            roleId: role.id,
            workerOnly: true,
            taskId,
            originMessageId,
            workspaceDir: args.workspace_dir?.trim() || undefined,
            inputText: args.objective,
            idempotencyKey: `${idemPrefix}:${api.taskId}:${api.callId}`,
            signal: ctx.abortSignal,
          });
          return textResult(JSON.stringify(result), result.status !== "done");
        },
      })
    : null;

  return { spawnFocus, cancelFocus, dispatchTaskTool };
}
