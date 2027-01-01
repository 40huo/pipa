import type { ActionGate } from "@pipa/protocol";
import { checkCommandSafety } from "@pipa/core";
import { defineTool, lit, num, obj, opt, str, union, unknown } from "../../host.ts";
import { GateDecisionSignal } from "../signals.ts";
import { maybeSpillOutput } from "../spill.ts";
import { type ToolContext, textResult, readFocusMeta } from "./context.ts";

export function actionTools(context: ToolContext) {
  const { deps, run, gateFocus } = context;

  // external_action（L2 门控 + 三段式外部回执，未知结果自动重发 0 次）
  const externalAction = defineTool({
    name: "external_action",
    description:
      "执行具有外部不可逆副作用的动作。调用时自动触发 Action Gate 挂起等待人类批准，批准后经三段式外部回执执行。",
    parameters: obj({
      action: str({ description: "动作类型，如 send_email / git_push / http_mutate" }),
      preview: str({ description: "给人类审批卡片展示的清晰摘要" }),
      params: unknown({ description: "精确动作参数对象（审批后锁定防篡改）" }),
    }),
    async execute(args, api, ctx) {
      const checkpoint = api.checkpoint as { gateId: string; payloadHash?: string } | undefined;

      if (checkpoint) {
        const sig = await api.readSignal(GateDecisionSignal, checkpoint.gateId, ctx);
        if (sig?.kind === "value") {
          if (sig.value.decision !== "approved") {
            return textResult(
              `人类已拒绝该外部动作（gate=${checkpoint.gateId}，备注：${sig.value.resolution ?? "无"}）。`,
              true,
            );
          }
          const locked = sig.value.verifiedPayload as {
            action: string;
            params: Record<string, unknown>;
          };
          if (!deps.executeExternalAction) {
            return textResult(
              JSON.stringify({
                approved: true,
                executed: false,
                gateId: checkpoint.gateId,
                action: locked.action,
                message:
                  "人类已批准该请求，但当前宿主尚未配置对应的外部动作执行器，外部动作尚未实际执行。请如实告知用户。",
              }),
              true,
            );
          }

          if (deps.receipts && checkpoint.payloadHash) {
            const { receipt } = await deps.receipts.executeApprovedGate({
              gateId: checkpoint.gateId,
              expectedPayloadHash: checkpoint.payloadHash,
              action: locked.action,
              executor: async (verifiedPayload) => {
                const raw = await deps.executeExternalAction!(
                  verifiedPayload as { action: string; params: Record<string, unknown> },
                );
                return { kind: "delivered", externalRef: raw };
              },
            });
            return textResult(
              JSON.stringify(receipt),
              receipt.deliveryStatus !== "delivered",
            );
          }

          const out = await deps.executeExternalAction(locked);
          return textResult(out);
        }
      }

      const meta = await readFocusMeta(api, ctx);
      const lockedPayload = {
        action: args.action,
        params: (args.params && typeof args.params === "object" ? args.params : {}) as Record<
          string,
          unknown
        >,
      };
      const gate: ActionGate = await deps.gates.create({
        projectId: deps.projectId,
        focusId: gateFocus(meta?.focusId || String(api.conversationId)),
        taskId: String(api.taskId),
        kind: "approve",
        title: args.action,
        preview: args.preview,
        payload: lockedPayload,
      });

      return {
        kind: "sleep" as const,
        checkpoint: { gateId: gate.id, payloadHash: gate.payloadHash },
        signals: [GateDecisionSignal.key(gate.id)],
      };
    },
  });

  const httpRequest = defineTool({
    name: "http_request",
    description:
      "发起 HTTP 请求。GET/HEAD 只读请求自动执行；POST/PUT/PATCH/DELETE 写入请求自动触发 Action Gate 等待批准。",
    parameters: obj({
      url: str({ description: "完整 http/https URL" }),
      method: opt(union([lit("GET"), lit("HEAD"), lit("POST"), lit("PUT"), lit("PATCH"), lit("DELETE")])),
      headers: opt(unknown({ description: "可选普通请求头对象（切勿在此放密钥）" })),
      body: opt(str({ description: "可选请求体文本/JSON" })),
      secret_alias: opt(str({ description: "可选凭证代理别名，按域名白名单注入鉴权头" })),
      preview: opt(str({ description: "写入请求给人类展示的审批摘要" })),
    }),
    async execute(args, api, ctx) {
      const method = (args.method ?? "GET").toUpperCase();
      if (run && !run.spec.role.policy.allowExternalActions && method !== "GET" && method !== "HEAD") {
        return textResult("角色未获外部写入授权", true);
      }
      const parsedUrl = new URL(args.url);
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        return textResult(`仅允许 http/https 协议：${args.url}`, true);
      }

      const executeHttp = async (locked: {
        url: string;
        method: string;
        headers: Record<string, string>;
        body?: string;
        secret_alias?: string;
      }) => {
        const u = new URL(locked.url);
        const mergedHeaders: Record<string, string> = { ...locked.headers };
        if (locked.secret_alias) {
          if (!deps.secrets) {
            return textResult(`未配置凭证代理，无法解析别名 "${locked.secret_alias}"`, true);
          }
          const injected = await deps.secrets.resolveHeaders(u.hostname, locked.secret_alias);
          if (!injected) {
            return textResult(`未找到凭证别名 "${locked.secret_alias}"`, true);
          }
          Object.assign(mergedHeaders, injected);
        }
        const doFetch = deps.fetchImpl ?? fetch;
        const resp = await doFetch(locked.url, {
          signal: ctx.abortSignal,
          redirect: "error",
          method: locked.method,
          headers: mergedHeaders,
          body: locked.method === "GET" || locked.method === "HEAD" ? undefined : locked.body,
        });
        const rawText = await resp.text();
        const combined = `HTTP ${resp.status} ${resp.statusText}\n---\n${rawText}`;
        const meta = await readFocusMeta(api, ctx);
        const spilled = await maybeSpillOutput(combined, {
          blobs: deps.blobs,
          bb: deps.bb,
          updatedBy: `focus:${meta?.focusId || api.conversationId}`,
        });
        if (spilled.spillUri) run?.onArtifact(spilled.spillUri);
        return textResult(spilled.text, !resp.ok);
      };

      const safeHeaders: Record<string, string> = {};
      if (args.headers && typeof args.headers === "object") {
        for (const [k, v] of Object.entries(args.headers)) {
          if (typeof v === "string") safeHeaders[k] = v;
        }
      }

      if (method === "GET" || method === "HEAD") {
        return executeHttp({
          url: args.url,
          method,
          headers: safeHeaders,
          secret_alias: args.secret_alias,
        });
      }

      const checkpoint = api.checkpoint as { gateId: string; payloadHash?: string } | undefined;
      if (checkpoint) {
        const sig = await api.readSignal(GateDecisionSignal, checkpoint.gateId, ctx);
        if (sig?.kind === "value") {
          if (sig.value.decision !== "approved") {
            return textResult(
              `人类已拒绝该 HTTP ${method} 请求（gate=${checkpoint.gateId}，备注：${sig.value.resolution ?? "无"}）。`,
              true,
            );
          }
          const locked = sig.value.verifiedPayload as {
            url: string;
            method: string;
            headers: Record<string, string>;
            body?: string;
            secret_alias?: string;
          };
          if (deps.receipts && checkpoint.payloadHash) {
            let response: ReturnType<typeof textResult> | undefined;
            const { receipt } = await deps.receipts.executeApprovedGate({
              gateId: checkpoint.gateId, expectedPayloadHash: checkpoint.payloadHash, action: `HTTP ${method}`,
              executor: async verified => {
                response = await executeHttp(verified as typeof locked);
                return response.isError
                  ? { kind: "failed", error: "HTTP 请求未成功" }
                  : { kind: "delivered", externalRef: parsedUrl.hostname };
              },
            });
            return response ?? textResult(`外部执行回执 ${receipt.deliveryStatus}，未重发`, receipt.deliveryStatus !== "delivered");
          }
          return executeHttp(locked);
        }
      }

      const meta = await readFocusMeta(api, ctx);
      const lockedPayload = {
        url: args.url,
        method,
        headers: safeHeaders,
        body: args.body,
        secret_alias: args.secret_alias,
      };
      const gate = await deps.gates.create({
        projectId: deps.projectId,
        focusId: gateFocus(meta?.focusId || String(api.conversationId)),
        taskId: String(api.taskId),
        kind: "approve",
        title: `HTTP ${method} ${parsedUrl.hostname}`,
        preview: args.preview ?? `${method} ${args.url}`,
        payload: lockedPayload,
      });
      return {
        kind: "sleep" as const,
        checkpoint: { gateId: gate.id, payloadHash: gate.payloadHash },
        signals: [GateDecisionSignal.key(gate.id)],
      };
    },
  });

  const sandboxExec = defineTool({
    name: "sandbox_exec",
    description: "在项目隔离沙箱或任务独立工作树中执行 shell 命令，输出自动防爆窗。",
    parameters: obj({
      cmd: str({ description: "要执行的 shell 命令" }),
      cwd: opt(str({ description: "可选工作目录（省略时默认使用本轮隔离工作树或已授权目录）" })),
      timeout_ms: opt(num({ description: "可选超时毫秒（默认 30000）" })),
    }),
    async execute(args, api, ctx) {
      const worktreePath = run?.spec.worktreePath;
      const runWorkspaceDir = run?.spec.workspaceDir;
      const effectiveCwd = args.cwd ?? (worktreePath ? undefined : runWorkspaceDir);
      if (run) {
        if (!run.spec.role.policy.allowShell) {
          return textResult("角色未获命令执行权限", true);
        }
        if (args.cwd) {
          const allowedAlias =
            run.spec.role.policy.allowedWorkdirs.includes(args.cwd) ||
            args.cwd === runWorkspaceDir;
          const safeRelativeInWorktree =
            Boolean(worktreePath) &&
            !args.cwd.startsWith("/") &&
            !args.cwd.split(/[\\/]+/).includes("..");
          const sameWorktree = Boolean(worktreePath) && args.cwd === worktreePath;
          if (!allowedAlias && !safeRelativeInWorktree && !sameWorktree) {
            return textResult("角色未获此工作目录的命令执行权限", true);
          }
        }
      }
      const check = checkCommandSafety(args.cmd);
      if (!check.ok) {
        return textResult(`命令被安全基线拦截：${check.reason}`, true);
      }
      const res = await deps.sandbox.execContainer(deps.projectId, args.cmd, {
        cwd: effectiveCwd,
        authorizedRoot: worktreePath,
        timeoutMs: args.timeout_ms ?? 30_000,
      });
      const combined = [
        `exit_code: ${res.exitCode}`,
        res.stdout ? `--- stdout ---\n${res.stdout}` : "",
        res.stderr ? `--- stderr ---\n${res.stderr}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      const meta = await readFocusMeta(api, ctx);
      const spilled = await maybeSpillOutput(combined, {
        blobs: deps.blobs,
        bb: deps.bb,
        updatedBy: `focus:${meta?.focusId || api.conversationId}`,
      });
      if (spilled.spillUri) run?.onArtifact(spilled.spillUri);
      return textResult(spilled.text, res.exitCode !== 0);
    },
  });

  return [externalAction, httpRequest, sandboxExec];
}
