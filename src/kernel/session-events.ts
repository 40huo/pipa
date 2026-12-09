import type { Audit } from "../audit.ts";
import type { Bus } from "../bus.ts";
import { READ_ONLY_TOOLS } from "../guard.ts";
import type { AgentSessionEvent } from "../host.ts";
import type { TokenUsage } from "../state.ts";
import { addUsage, finite, textOf, usageOf } from "../transcript.ts";

export interface SessionEventWorkerView {
  assignment: { id: string; taskId: string };
  lastEvent: number;
  usage: TokenUsage;
}

export interface SessionEventDeps {
  bus: Bus;
  audit: Audit;
  addRouterUsage: (usage: TokenUsage) => void;
  getWorker: (assignmentId: string) => SessionEventWorkerView | undefined;
  onRouterSettled: () => void;
}

/** 将 pi AgentSession 原始事件转发为 Bus 实时事件、用量累加与自写标记。 */
export function forwardSessionEvent(
  deps: SessionEventDeps,
  who: "router" | "worker",
  assignmentId: string | undefined,
  event: AgentSessionEvent,
): void {
  const e = event as {
    type: string;
    message?: { role?: string; durationMs?: unknown };
    assistantMessageEvent?: { type?: string; delta?: string };
    toolName?: string;
    toolCallId?: string;
    args?: unknown;
    result?: { content?: unknown };
    isError?: boolean;
    durationMs?: unknown;
  };

  // 模型调用失败（如限流）被 SDK 静默重试；不让它无声无息地结束一轮。
  if (e.type === "auto_retry_start") {
    const r = event as unknown as { attempt: number; maxAttempts: number; errorMessage?: string };
    deps.bus.emit("notification", {
      level: "info",
      title: `模型调用失败，自动重试 ${r.attempt}/${r.maxAttempts}`,
      text: String(r.errorMessage ?? "").slice(0, 200),
    });
    return;
  }
  if (e.type === "auto_retry_end") {
    const r = event as unknown as { success: boolean; attempt: number; finalError?: string };
    if (!r.success) {
      const message = String(r.finalError ?? "模型调用失败");
      if (who === "router") {
        deps.bus.emit("router_error", { message });
        deps.bus.emit("notification", { level: "urgent", title: "Router 这轮失败了", text: message.slice(0, 300) });
      } else {
        deps.bus.emit("notification", { level: "urgent", title: "Worker 模型调用失败", text: message.slice(0, 300) });
      }
      console.error(`[kernel] ${who === "router" ? "Router" : `Worker ${assignmentId ?? ""}`} 模型调用失败：`, message);
    }
    return;
  }

  // 用量挂在模型的每一条回复上：逐条累加，Worker 收尾时记进派工账本与任务笔记。
  if (e.type === "message_end") {
    const usage = usageOf(e.message);
    if (usage) {
      if (who === "router") deps.addRouterUsage(usage);
      else if (assignmentId) {
        const run = deps.getWorker(assignmentId);
        if (run) run.usage = addUsage(run.usage, usage);
      }
    }
    if (e.message?.role === "assistant") {
      const duration = finite(e.message.durationMs);
      if (who === "router") {
        deps.bus.emit("router_step", { phase: "end", ...(duration > 0 ? { durationMs: duration } : {}) });
      } else {
        const run = assignmentId ? deps.getWorker(assignmentId) : undefined;
        if (run) {
          run.lastEvent = Date.now();
          deps.bus.emit("worker_step", {
            taskId: run.assignment.taskId,
            assignmentId: run.assignment.id,
            phase: "end",
            ...(duration > 0 ? { durationMs: duration } : {}),
          });
        }
      }
    }
    return;
  }

  // 一条能写文件的工具调用跑完了（bash、write、edit、MCP）：此后文件监听看到的任务笔记变化不算人改的。
  // 记在「跑完」而不是「开始」：长命令要到结束才落盘。
  if (e.type === "tool_execution_end" && !READ_ONLY_TOOLS.has(String(e.toolName))) deps.audit.noteSelfWrite();
  const toolEndExtra = e.type === "tool_execution_end"
    ? (() => {
        const duration = finite(e.durationMs);
        const output = textOf(e.result?.content).slice(0, 6000);
        return { ...(duration > 0 ? { durationMs: duration } : {}), ...(output ? { output } : {}) };
      })()
    : undefined;

  if (who === "router") {
    if (e.type === "agent_start") deps.bus.emit("router", { busy: true });
    else if (e.type === "agent_settled") {
      deps.bus.emit("router", { busy: false });
      deps.onRouterSettled();
    } else if (e.type === "message_start" && e.message?.role === "assistant") deps.bus.emit("router_step", { phase: "start" });
    else if (e.type === "message_update" && e.assistantMessageEvent?.type === "thinking_delta") deps.bus.emit("router_thinking", { delta: e.assistantMessageEvent.delta });
    else if (e.type === "message_update" && e.assistantMessageEvent?.type === "text_delta") deps.bus.emit("router_delta", { delta: e.assistantMessageEvent.delta });
    else if (e.type === "tool_execution_start") deps.bus.emit("router_tool", { id: e.toolCallId, name: e.toolName, args: e.args });
    else if (e.type === "tool_execution_end") deps.bus.emit("router_tool", { id: e.toolCallId, name: e.toolName, end: true, isError: e.isError === true, ...toolEndExtra });
    return;
  }

  const run = assignmentId ? deps.getWorker(assignmentId) : undefined;
  if (!run) return;
  run.lastEvent = Date.now();
  const base = { taskId: run.assignment.taskId, assignmentId: run.assignment.id };
  if (e.type === "message_start" && e.message?.role === "assistant") deps.bus.emit("worker_step", { ...base, phase: "start" });
  else if (e.type === "message_update" && e.assistantMessageEvent?.type === "thinking_delta") deps.bus.emit("worker_thinking", { ...base, delta: e.assistantMessageEvent.delta });
  else if (e.type === "message_update" && e.assistantMessageEvent?.type === "text_delta") deps.bus.emit("worker_delta", { ...base, delta: e.assistantMessageEvent.delta });
  else if (e.type === "tool_execution_start") deps.bus.emit("worker_tool", { ...base, id: e.toolCallId, name: e.toolName, args: e.args });
  else if (e.type === "tool_execution_end") deps.bus.emit("worker_tool", { ...base, id: e.toolCallId, name: e.toolName, end: true, isError: e.isError === true, ...toolEndExtra });
}
