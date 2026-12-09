import { resolve } from "node:path";
import { snippet, type Audit } from "../audit.ts";
import { auditPath, KERNEL_TOOLS, READ_ONLY_TOOLS, runGuard } from "../guard.ts";
import type { GuardEvent } from "../host.ts";
import { containsPath, scopedPath } from "../paths.ts";

export interface GuardAuditDeps {
  vault: string;
  audit: Audit;
  workerReadRoots?: readonly string[];
}

/** 构造文件写入工具的同步守卫回调，确保写盘前经过同一套 runGuard 校验。 */
export function createFilePolicy(
  vault: string,
  kind: "router" | "worker",
  taskId: string | undefined,
  cwd: string,
  trusted = false,
) {
  return {
    vault,
    validateWrite: (path: string, content: string) => {
      const verdict = runGuard(kind, taskId, { vault, cwd, trusted }, { toolName: "write", input: { path, content } });
      if (verdict?.block) throw new Error(verdict.reason);
    },
  };
}

/**
 * 守卫的每一次裁决都进审计：拦下的记规则，放行的 bash 记命令、write / edit 记目标文件。
 * 只记事实——写了什么内容、改了什么，从不进日志。
 */
export function auditToolCall(
  deps: Pick<GuardAuditDeps, "vault" | "audit">,
  kind: "router" | "worker",
  taskId: string | undefined,
  cwd: string,
  event: GuardEvent,
  verdict: { block?: boolean; rule?: string } | undefined,
): void {
  const { audit, vault } = deps;
  const tool = event.toolName;
  // 只读工具不必记；自定义内核工具做的事由内核方法自己记账。
  if (KERNEL_TOOLS.has(tool) || (READ_ONLY_TOOLS.has(tool) && !verdict?.block)) return;
  if (verdict?.block) {
    audit.add(kind, "guard.block", {
      taskId,
      tool,
      rule: verdict.rule ?? "unknown",
      ...(tool === "bash" ? { command: snippet(event.input.command, 200) } : { path: auditPath(vault, cwd, event.input.path as string | undefined) }),
    });
    return;
  }
  if (tool === "bash") {
    audit.add(kind, "bash", { taskId, command: snippet(event.input.command, 200) });
  } else if (tool === "write" || tool === "edit") {
    audit.add(kind, tool, { taskId, path: auditPath(vault, cwd, event.input.path as string | undefined) });
    audit.noteSelfWrite(resolve(cwd, String(event.input.path ?? "")));
  } else {
    // MCP 等工具：只记名字，参数里什么都有可能。
    audit.add(kind, "tool.call", { taskId, tool });
  }
}

export function createAuditedGuard(
  deps: GuardAuditDeps,
  kind: "router" | "worker",
  taskId: string | undefined,
  cwd: string,
  trusted = false,
) {
  const { vault } = deps;
  const readRoots = (deps.workerReadRoots ?? []).flatMap((input) => {
    const root = resolve(vault, input);
    if (root === vault || !containsPath(vault, root)) return [];
    try {
      return [scopedPath(vault, root)];
    } catch {
      return [];
    }
  });
  return async (event: GuardEvent) => {
    const verdict = runGuard(kind, taskId, { vault, cwd, trusted, readRoots }, event);
    auditToolCall(deps, kind, taskId, cwd, event, verdict);
    return verdict;
  };
}
