import type { RpcRequest, RpcResponse } from "@pipa/protocol";
import { IdempotencyConflictError, type MutationReceipt, verifyBearerAuth } from "@pipa/core";
import type { PipaLocalOrchestrator } from "../orchestrator.ts";
import type { Context } from "hono";
import type { BunDaemonAppOptions } from "../index.ts";
import { workspaceRpc } from "./workspace.ts";
import { workflowsRpc } from "./workflows.ts";
import { documentsRpc } from "./documents.ts";
import { settingsRpc } from "./settings.ts";

export interface RpcContext {
  c: Context;
  orch: PipaLocalOrchestrator;
  opts: BunDaemonAppOptions;
  req: RpcRequest;
  p: Record<string, unknown>;
  ok: (result: unknown) => Response;
  fail: (code: string, message: string, status?: 400 | 403 | 409 | 503) => Response;
  mutate: <T>(fn: (receipt?: MutationReceipt) => Promise<T>) => Promise<T>;
}

// 旧客户端仍依赖 projects.* / concierge.* 的会话默认值，和 chat.* 共用同一个处理器。
function handlerFor(method: string) {
  switch (method.split(".", 1)[0]) {
    case "now":
    case "projects":
    case "concierge":
    case "presence":
    case "chat":
    case "traces":
      return workspaceRpc;
    case "inbox":
    case "memory":
    case "wakeups":
    case "tasks":
    case "leases":
    case "watches":
    case "task_runs":
    case "schedules":
    case "outbox":
    case "gates":
    case "receipts":
      return workflowsRpc;
    case "bb":
    case "docs":
    case "cadences":
    case "reports":
    case "rules":
      return documentsRpc;
    case "runner":
    case "runtimes":
    case "roles":
    case "skills":
    case "mcp":
    case "agents":
    case "im":
    case "llm":
    case "budget":
    case "notifications":
    case "usage":
    case "settings":
    case "teach":
      return settingsRpc;
  }
}

function acceptsRequestId(method: string): boolean {
  return method === "tasks.create" || method === "tasks.update" || method === "tasks.complete" ||
    method === "tasks.reconcile" || method === "tasks.deliver" || method === "task_runs.cancel" ||
    method === "task_runs.steer" ||
    method === "runner.jobs.run" || method === "runner.jobs.cancel" ||
    method === "cadences.presets.install" ||
    method.startsWith("tasks.dependencies.") || method.startsWith("chat.") ||
    method.startsWith("inbox.") || method.startsWith("memory.") || method.startsWith("wakeups.") ||
    method === "teach.approve";
}

export function createRpcHandler(orch: PipaLocalOrchestrator, opts: BunDaemonAppOptions) {
  return async (c: Context) => {
    if (!verifyBearerAuth(c.req.header("authorization"), opts.masterSecret)) {
      return c.json(
        { id: "", ok: false, error: { code: "UNAUTHORIZED", message: "无效鉴权令牌" } },
        401,
      );
    }
    const req = (await c.req.json()) as RpcRequest;
    const ok = (result: unknown) => c.json({ id: req.id, ok: true, result } satisfies RpcResponse);
    const fail = (code: string, message: string, status: 400 | 403 | 409 | 503 = 400) =>
      c.json({ id: req.id, ok: false, error: { code, message } } satisfies RpcResponse, status);
    const p = req.params ?? {};

    // 所有写 RPC 统一经过持久化 clientMutationId 幂等去重层；优雅停机期间停接新写单
    const mutate: RpcContext["mutate"] = async (fn) => {
      if (orch.isDraining()) {
        throw new Error("SERVICE_DRAINING：服务正在优雅停机，已停止接收新操作");
      }
      const key = req.clientMutationId?.trim() || (acceptsRequestId(req.method) ? req.id : undefined);
      const { result } = await orch.idempotency.run(key, req.method, p, fn);
      return result;
    };

    try {
      if (req.method.startsWith("runner.nodes.") && !opts.masterSecret)
        return fail("FORBIDDEN", "节点管理需要启用主密钥鉴权", 403);
      const handler = handlerFor(req.method);
      // 领域处理器的异步失败也必须走下方统一的 RPC 状态码映射。
      const response = await handler?.({ c, orch, opts, req, p, ok, fail, mutate });
      return response ?? fail("UNKNOWN_METHOD", `未知 RPC 方法：${req.method}`);
    } catch (err) {
      if (err instanceof IdempotencyConflictError) {
        return fail(err.code, err.message, 409);
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("SERVICE_DRAINING")) {
        return fail("SERVICE_DRAINING", msg, 503);
      }
      if (msg.startsWith("FORBIDDEN_")) {
        return fail("FORBIDDEN", msg, 403);
      }
      const code = msg.split("：", 1)[0]!;
      if (
        code === "DEPENDENCY_CYCLE" ||
        code === "TASK_BLOCKED" ||
        code === "ATTACHMENT_LIMIT" ||
        code === "ATTACHMENT_NOT_FOUND" ||
        code === "MODEL_IMAGE_UNSUPPORTED" ||
        code === "IMAGE_TOO_LARGE_FOR_MODEL" ||
        code === "INVALID_ATTACHMENT" ||
        code === "INVALID_STEER" ||
        code === "RUN_NOT_FOUND" ||
        code === "INVALID_GRANT_SCOPE" ||
        code === "GATE_SCOPE_UNAVAILABLE" ||
        code === "MEMORY_FRONTMATTER_INVALID" ||
        code === "MEMORY_SIZE_EXCEEDED" ||
        code === "MEMORY_PROPOSAL_INVALID" ||
        code === "SKILL_PROPOSAL_INVALID" ||
        code === "INVALID_VERSION_TOKEN" ||
        code === "INVALID_INGRESS_MODE"
      ) {
        return fail(code, msg);
      }
      if (code === "UNTRUSTED_RUNNER") return fail(code, msg, 403);
      if (
        code === "INBOX_CONFLICT" ||
        code === "WAKEUP_INACTIVE" ||
        code === "LEASE_BUSY" ||
        code === "UNRECONCILED_DISCONNECT" ||
        code === "CHECK_REQUIRED" ||
        code === "CHECK_PAUSED" ||
        code === "ROLLBACK_UNSAFE" ||
        code === "ATTACHMENT_BOUND" ||
        code === "BUDGET_EXCEEDED" ||
        code === "CONVERSATION_BUSY" ||
        code === "RUN_NOT_RUNNING" ||
        code === "RUN_QUEUED" ||
        code === "RUN_NOT_READY" ||
        code === "STEER_UNSUPPORTED"
      ) {
        return fail(code, msg, 409);
      }
      return fail("RPC_ERROR", msg);
    }
  };
}
