import {
  type BudgetConfigInput,
  type ImChannelUpsertInput,
  type LlmApiProtocol,
  type LlmProviderUpsertInput,
  type NotificationPolicyInput,
  type AgentPackage,
  PIPA_DISPLAY_VERSION,
  PIPA_VERSION,
  type RunnerJobInput,
  type RunnerJobKind,
  type RunnerJobStatus,
  type TypingHeartbeatInput,
} from "@pipa/protocol";
import { BUILTIN_MODEL_CATALOG, sha256Hex, TeachRecorderService } from "@pipa/core";
import { sendImPush } from "@pipa/connectors";
import { probeLlmProvider } from "@pipa/runtime";
import type { RpcContext } from "./router.ts";

export async function settingsRpc({ c, orch, opts, req, p, ok, fail, mutate }: RpcContext) {
  switch (req.method) {
    // 角色与技能只接受声明式定义。配置命令或发起执行须来自已鉴权的控制面。
    case "runner.nodes.register":
      if (p.tokenHash === await sha256Hex(opts.masterSecret!)) return fail("FORBIDDEN", "节点必须使用独立令牌", 403);
      return ok(await mutate(() => orch.nodes.register(String(p.id ?? ""), String(p.name ?? p.id ?? ""), String(p.tokenHash ?? ""))));
    case "runner.nodes.list":
      return ok(await orch.nodes.list());
    case "runner.nodes.get":
      return ok((await orch.nodes.list(String(p.id ?? "")))[0] ?? null);
    case "runner.nodes.revoke":
      return ok(await mutate(() => orch.nodes.revoke(String(p.id ?? ""))));
    case "runner.jobs.run":
      if (p.actor !== undefined && p.actor !== "human") return fail("FORBIDDEN", "仅人可发起受限作业", 403);
      if (!opts.masterSecret) return fail("FORBIDDEN", "请先启用主密钥鉴权再发起受限作业", 403);
      return ok(
        await mutate(async () => {
          const started = await orch.jobExecutor.start(p as unknown as RunnerJobInput, {
            idempotencyKey: req.clientMutationId ?? req.id,
          });
          if (p.wait) {
            const job = await started.done;
            const run = (await orch.taskRuns.getRun(job.runId))!;
            return {
              runId: job.runId,
              taskId: job.taskId,
              status: job.status,
              job,
              run,
            };
          }
          return started.launch;
        }),
      );
    case "runner.jobs.list":
      return ok(
        await orch.jobs.list({
          taskId: typeof p.taskId === "string" ? p.taskId : undefined,
          projectId: typeof p.projectId === "string" ? p.projectId : undefined,
          kind: typeof p.kind === "string" ? (p.kind as RunnerJobKind) : undefined,
          status: typeof p.status === "string" ? (p.status as RunnerJobStatus) : undefined,
          limit: typeof p.limit === "number" ? p.limit : undefined,
        }),
      );
    case "runner.jobs.get":
      return ok(await orch.jobs.get(String(p.runId ?? p.id ?? "")));
    case "runner.jobs.logs":
      return ok(
        await orch.jobs.logs(String(p.runId ?? p.id ?? ""), {
          afterChunk: typeof p.afterChunk === "number" ? p.afterChunk : undefined,
          limit: typeof p.limit === "number" ? p.limit : undefined,
        }),
      );
    case "runner.jobs.cancel":
      if (!opts.masterSecret) return fail("FORBIDDEN", "请先启用主密钥鉴权再取消作业", 403);
      return ok(
        await mutate(() =>
          orch.cancelRun(
            String(p.runId ?? p.id ?? ""),
            typeof p.reason === "string" && p.reason.trim() ? p.reason.trim() : undefined,
          ),
        ),
      );
    case "runtimes.list":
      return ok(await orch.registry.healthCheck());
    case "roles.run":
      if (p.actor !== undefined && p.actor !== "human") return fail("FORBIDDEN", "仅人可手动运行角色", 403);
      if (!opts.masterSecret) return fail("FORBIDDEN", "请先启用主密钥鉴权再运行角色", 403);
      return ok(await mutate(async () => {
        const budgetState = await orch.budget.getGuardState();
        if (budgetState.hardCircuitOpen && !budgetState.config.allowManualWhenExceeded) {
          throw new Error(
            `BUDGET_EXCEEDED：${budgetState.warningMessage ?? "已达到全局预算上限，当前配置禁止继续运行角色"}`,
          );
        }
        // 关键：绝不将 HTTP 请求 AbortSignal 传入后台 Run，确保关闭页面或断连不中止执行
        const launched = await orch.runner.start({
          humanDispatch: true,
          roleId: String(p.roleId ?? ""), projectId: String(p.projectId ?? "personal-ops"),
          taskId: typeof p.taskId === "string" ? p.taskId : undefined,
          workspaceDir: typeof p.workspaceDir === "string" ? p.workspaceDir.trim() || undefined : undefined,
          resumeSessionId: typeof p.resumeSessionId === "string" ? p.resumeSessionId : undefined,
          inputText: String(p.inputText ?? ""), idempotencyKey: req.clientMutationId ?? req.id,
        });
        if (p.wait) {
          return await launched.done;
        }
        return {
          runId: launched.runId,
          taskId: launched.taskId,
          status: launched.status,
          queued: launched.queued,
          run: launched.run,
        };
      }));
    case "roles.list":
      return ok(await orch.agents.listRoles());
    case "roles.get":
      return ok(await orch.agents.getRole(String(p.id)));
    case "roles.upsert":
      return ok(
        await mutate(async () => {
          const saved = await orch.agents.upsertRole(p);
          if (saved.kind === "concierge") await orch.reloadConciergeConfig();
          return saved;
        }),
      );
    case "roles.delete":
      return ok(
        await mutate(async () => {
          const deleted = await orch.agents.deleteRole(String(p.id));
          if (deleted) await orch.reloadConciergeConfig();
          return deleted;
        }),
      );
    case "skills.list":
      return ok(await orch.agents.listSkills());
    case "skills.get":
      return ok(await orch.agents.getSkill(String(p.id)));
    case "skills.upsert":
      return ok(await mutate(() => orch.agents.upsertSkill(p)));
    case "skills.delete":
      return ok(await mutate(() => orch.agents.deleteSkill(String(p.id))));
    case "mcp.list":
      return ok(await orch.agents.listMcpServers());
    case "mcp.get":
      return ok(await orch.agents.getMcpServer(String(p.id)));
    case "mcp.upsert":
      if (!opts.masterSecret) return fail("FORBIDDEN", "请先启用主密钥鉴权再配置 MCP", 403);
      return ok(await mutate(() => orch.agents.upsertMcpServer(p)));
    case "mcp.delete":
      if (!opts.masterSecret) return fail("FORBIDDEN", "请先启用主密钥鉴权再删除 MCP", 403);
      return ok(await mutate(() => orch.agents.deleteMcpServer(String(p.id))));
    case "agents.export":
      return ok(await orch.packages.exportPackage(p));
    case "agents.import":
      return ok(await mutate(() => orch.packages.importPackage(p as unknown as AgentPackage)));

    case "im.list":
      return ok(await orch.listImChannelsWithStatus());
    case "im.ingressStatus":
      return ok(orch.imIngress.listStatuses());
    case "im.upsert":
      return ok(
        await mutate(async () => {
          const saved = await orch.imChannels.upsert(p as unknown as ImChannelUpsertInput);
          await orch.syncImIngress();
          return {
            ...saved,
            runtimeStatus: orch.imIngress.getStatus(saved),
          };
        }),
      );
    case "im.delete":
      return ok(
        await mutate(async () => {
          const deleted = await orch.imChannels.delete(String(p.id ?? ""));
          if (deleted) await orch.syncImIngress();
          return deleted;
        }),
      );
    case "im.test": {
      const ch = await orch.imChannels.getStored(String(p.id ?? ""));
      if (!ch) return fail("NOT_FOUND", `未找到 IM 推送通道：${String(p.id ?? "")}`);
      return ok(
        await sendImPush(
          ch,
          {
            title: `PiPa ${PIPA_DISPLAY_VERSION} 推送连通测试`,
            body: `通道「${ch.name}」配置正常，周期汇报与审批提醒将经此送达。`,
            urgency: "normal",
          },
          opts.fetchImpl,
        ),
      );
    }

    case "llm.catalog":
      return ok([...BUILTIN_MODEL_CATALOG]);
    case "llm.list":
      return ok(await orch.llmConfig.getSnapshot());
    case "budget.get":
      return ok(await orch.budget.getGuardState());
    case "budget.update":
      return ok(
        await mutate(async () => {
          const state = await orch.budget.updateConfig(p as unknown as BudgetConfigInput);
          await orch.checkBudgetAlerts();
          return state;
        }),
      );
    case "notifications.policy.get":
      return ok(await orch.notificationPolicy.getPolicy());
    case "notifications.policy.update":
      return ok(
        await mutate(async () => {
          const policy = await orch.notificationPolicy.updatePolicy(
            p as unknown as NotificationPolicyInput,
          );
          await orch.emitConciergeState();
          return policy;
        }),
      );
    case "notifications.typing":
      if (orch.isDraining()) {
        return ok({ typingActive: false, expiresAt: null });
      }
      return ok(await orch.setTypingState(p as unknown as TypingHeartbeatInput));
    case "usage.summary":
      return ok(
        await orch.budget.getAnalytics({
          days: typeof p.days === "number" ? p.days : undefined,
        }),
      );
    case "llm.upsert":
      return ok(
        await mutate(async () => {
          const snap = await orch.llmConfig.upsert(p as unknown as LlmProviderUpsertInput);
          await orch.reloadLlmProviders();
          return snap;
        }),
      );
    case "llm.delete":
      return ok(
        await mutate(async () => {
          const snap = await orch.llmConfig.delete(String(p.id ?? ""));
          await orch.reloadLlmProviders();
          return snap;
        }),
      );
    case "llm.setDefault":
      return ok(
        await mutate(async () => {
          const snap = await orch.llmConfig.setDefault(
            String(p.providerId ?? ""),
            p.model ? String(p.model) : undefined,
          );
          await orch.reloadLlmProviders();
          return snap;
        }),
      );
    case "llm.fetchModels":
    case "llm.test": {
      if (req.method === "llm.fetchModels" && typeof p.protocol !== "string") {
        return fail("RPC_ERROR", "请选择模型协议");
      }
      const input = {
        id: typeof p.id === "string" ? p.id : undefined,
        protocol: (p.protocol as LlmApiProtocol) ?? "openai-completions",
        baseUrl: String(p.baseUrl ?? ""),
        apiKey: typeof p.apiKey === "string" ? p.apiKey : undefined,
      };
      if (req.method === "llm.fetchModels") {
        return ok(await orch.llmConfig.fetchModels(input, opts.fetchImpl, c.req.raw.signal));
      }
      return ok(
        await probeLlmProvider(
          {
            ...input,
            apiKey: await orch.llmConfig.resolveProbeKey(input),
            model: p.model ? String(p.model) : undefined,
          },
          opts.fetchImpl,
        ),
      );
    }
    case "settings.info": {
      const modelStatus = orch.getModelStatus();
      return ok({
        runtime: "bun-daemon",
        version: PIPA_VERSION,
        defaultModel: opts.defaultModelLabel ?? modelStatus.defaultModel,
        hasRealModel: opts.hasRealModel ?? modelStatus.hasRealModel,
      });
    }

    case "teach.start": {
      const teach = new TeachRecorderService(orch.bb);
      return ok(
        await mutate(() =>
          teach.start({
            title: String(p.title ?? "新示教技能"),
            projectId: String(p.projectId ?? "personal-ops"),
          }),
        ),
      );
    }
    case "teach.list": {
      const teach = new TeachRecorderService(orch.bb);
      return ok(
        await teach.listTraces(typeof p.limit === "number" ? p.limit : 30),
      );
    }
    case "teach.step": {
      const teach = new TeachRecorderService(orch.bb);
      return ok(
        await mutate(() =>
          teach.appendStep(String(p.traceUri ?? ""), {
            kind: (p.kind as "navigate" | "click" | "type" | "api_call" | "note") ?? "note",
            target: p.target ? String(p.target) : undefined,
            value: p.value ? String(p.value) : undefined,
            detail: p.detail ? String(p.detail) : undefined,
          }),
        ),
      );
    }
    case "teach.draft": {
      return ok(
        await orch.generateTeachDraft({
          traceUri: String(p.traceUri ?? ""),
          title: typeof p.title === "string" ? p.title : undefined,
          skillSlug: typeof p.skillSlug === "string" ? p.skillSlug : undefined,
        }),
      );
    }
    case "teach.approve": {
      if (p.actor === "agent") return fail("FORBIDDEN", "仅人类可采纳并写入技能库", 403);
      const teach = new TeachRecorderService(orch.bb);
      return ok(
        await mutate(async () => {
          await orch.recordUserActivity();
          return teach.approveSkill(
            {
              traceUri: typeof p.traceUri === "string" ? p.traceUri : undefined,
              slug: String(p.slug ?? ""),
              name: String(p.name ?? ""),
              description: typeof p.description === "string" ? p.description : undefined,
              injectMode: p.injectMode === "always" ? "always" : "on_demand",
              contentMd: String(p.contentMd ?? ""),
              expectedVersion: typeof p.expectedVersion === "string" ? p.expectedVersion : undefined,
              bindRoleIds: Array.isArray(p.bindRoleIds)
                ? p.bindRoleIds.filter((x): x is string => typeof x === "string")
                : undefined,
              actor: "human",
            },
            orch.agents,
          );
        }),
      );
    }
    case "teach.finish": {
      const teach = new TeachRecorderService(orch.bb);
      const projectId = String(p.projectId ?? "personal-ops");
      const plan = teach.buildDistillPrompt({
        traceUri: String(p.traceUri ?? ""),
        title: String(p.title ?? "新示教技能"),
        skillSlug: p.skillSlug ? String(p.skillSlug) : undefined,
      });
      const unit = await orch.getOrOpenProject(projectId);
      await unit.runtime.enqueue({
        idempotencyKey: req.clientMutationId ?? req.id,
        text: plan.prompt,
        triggerHeader: "teach.finish",
        wait: Boolean(p.wait),
      });
      return ok(plan);
    }
  }
}
