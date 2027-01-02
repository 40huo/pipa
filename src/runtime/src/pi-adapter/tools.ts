// PiPa v3 正交工具原语（全部通过 pi-durable defineTool 定义）
// 硬边界：
// - 仅主管可验收交付待审且无人工卡点的子任务、禁止删除任何文档或任务记录
// - 写项目活简报时自动保留人类锁定段落
// - spawn_focus 派生子 Worker 时强制落盘 task + task_runs 不可变留档
// - external_action 走 Action Gate + ExecutionReceipt 三段式外部回执（未知结果自动重发 0 次）
import type { FocusKind } from "@pipa/protocol";
import { workflowTools } from "@pipa/core";
import { defineTool, type ToolRegistration, obj, opt, str, unknown } from "../host.ts";
import { GateDecisionSignal } from "./signals.ts";
import { mcpPayload } from "../mcp-client.ts";
import {
  createToolContext,
  DEFAULT_WORKER_TOOLS,
  type PipaToolsDeps,
  textResult,
} from "./tools/context.ts";
import { documentTools } from "./tools/documents.ts";
import { dispatchTools } from "./tools/dispatch.ts";
import { workflowRegistrations } from "./tools/workflows.ts";
import { messageTools } from "./tools/messages.ts";
import { actionTools } from "./tools/actions.ts";

export type { PipaToolsDeps } from "./tools/context.ts";

export function createPipaTools(deps: PipaToolsDeps) {
  const context = createToolContext(deps);
  const { run, gateFocus } = context;
  // spawn_focus 必须从最终收窄后的注册表选取工具，不能从完整列表继承。
  const registryToolsMap = new Map<string, ToolRegistration>();
  const { spawnFocus, cancelFocus, dispatchTaskTool } = dispatchTools(context, registryToolsMap);
  const { planning, management } = workflowRegistrations(context);
  const all: ToolRegistration[] = [
    ...planning,
    ...documentTools(context),
    spawnFocus,
    cancelFocus,
    ...management,
    ...messageTools(context),
    ...actionTools(context),
  ];
  if (dispatchTaskTool && !run) {
    all.push(dispatchTaskTool);
  }

  if (run) {
    const { spec, agents, mcp } = run;
    const skillRead = defineTool({
      name: "skill_read",
      description: "按目录中的 slug 读取当前角色绑定的按需技能。",
      replay: "safe",
      parameters: obj({ slug: str() }),
      async execute(args) {
        const ref = spec.role.skills.find(s => s.slug === args.slug && s.injectMode === "on_demand");
        const skill = ref && await agents.getSkill(ref.id);
        if (!skill?.enabled || skill.slug !== args.slug) return textResult("技能不可用或未绑定", true);
        return textResult(skill.contentMd);
      },
    });
    all.push(skillRead);
    if (spec.role.kind === "concierge" && dispatchTaskTool) {
      all.push(dispatchTaskTool);
    }
    for (const binding of spec.role.mcpTools) {
      all.push(defineTool({
        name: binding.name,
        description: `MCP 工具 ${binding.tool}，把参数对象放入 args。${binding.requireGate ? "调用需要人工审批。" : ""}`,
        parameters: obj({ args: opt(unknown()) }),
        async execute(args, api, ctx) {
          if (args.args != null && (typeof args.args !== "object" || Array.isArray(args.args))) {
            return textResult("MCP 参数需为对象", true);
          }
          const call = { binding, runId: spec.runId, args: (args.args ?? {}) as Record<string, unknown> };
          const checkpoint = api.checkpoint as { gateId: string } | undefined;
          if (binding.requireGate) {
            if (!spec.role.policy.allowExternalActions) return textResult("角色未获外部写入授权", true);
            if (!checkpoint) {
              const gate = await deps.gates.create({
                projectId: deps.projectId, focusId: gateFocus(String(api.conversationId)),
                taskId: String(api.taskId), kind: "approve", title: binding.name,
                preview: JSON.stringify(call.args), payload: mcpPayload(call),
              });
              return { kind: "sleep" as const, checkpoint: { gateId: gate.id }, signals: [GateDecisionSignal.key(gate.id)] };
            }
            const sig = await api.readSignal(GateDecisionSignal, checkpoint.gateId, ctx);
            if (sig?.kind !== "value" || sig.value.decision !== "approved") return textResult("MCP 请求未通过审批", true);
          }
          try {
            const result = await mcp.callTool({ ...call, gateId: checkpoint?.gateId, signal: ctx.abortSignal });
            if (result.spillUri) run.onArtifact(result.spillUri);
            return textResult(result.text, result.isError);
          } catch (err) {
            return textResult(err instanceof Error ? err.message : "MCP 调用失败", true);
          }
        },
      }));
    }
  }
  const enabled = run ? new Set([...run.spec.role.builtinTools, ...run.spec.role.mcpTools.map(t => t.name)]) : null;
  const selected = enabled ? all.filter(t => enabled.has(t.name)) : all;
  for (const tool of selected) registryToolsMap.set(tool.name, tool);
  return { all: selected, byName: registryToolsMap };
}

export function defaultToolsForKind(kind: FocusKind): string[] {
  if (kind === "worker") return [...DEFAULT_WORKER_TOOLS, "read_origin_intent", "watch_url", "unwatch_url", "http_request", "sandbox_exec"];
  if (kind === "concierge") {
    return [
      ...DEFAULT_WORKER_TOOLS, ...workflowTools,
      "conversation_search",
      "dispatch_task",
      "manage_project",
      "manage_task",
      "schedule",
      "watch_bb",
      "watch_url",
      "unwatch_url",
      "post_message",
      "no_reply_needed",
    ];
  }
  return [
    ...DEFAULT_WORKER_TOOLS,
    "conversation_search",
    "spawn_focus",
    "cancel_focus",
    "manage_project",
    "manage_task",
    "schedule",
    "watch_bb",
    "notify",
    "external_action",
    "http_request",
    "sandbox_exec",
  ];
}
