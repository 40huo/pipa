import type {
  ImChannelUpsertInput,
  LlmApiProtocol,
  LlmProviderUpsertInput,
  AgentPackage,
} from "@pipa/protocol";
import { sha256Hex, TeachRecorderService } from "@pipa/core";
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
    case "runtimes.list":
      return ok(await orch.registry.healthCheck());
    case "roles.run":
      if (!opts.masterSecret) return fail("FORBIDDEN", "请先启用主密钥鉴权再运行角色", 403);
      return ok(await mutate(() => orch.runner.run({
        roleId: String(p.roleId ?? ""), projectId: String(p.projectId ?? "personal-ops"),
        taskId: typeof p.taskId === "string" ? p.taskId : undefined,
        workspaceDir: typeof p.workspaceDir === "string" ? p.workspaceDir : undefined,
        resumeSessionId: typeof p.resumeSessionId === "string" ? p.resumeSessionId : undefined,
        inputText: String(p.inputText ?? ""), idempotencyKey: req.clientMutationId ?? req.id,
        signal: c.req.raw.signal,
      })));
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
      return ok(await orch.imChannels.listProfiles());
    case "im.upsert":
      return ok(
        await mutate(() => orch.imChannels.upsert(p as unknown as ImChannelUpsertInput)),
      );
    case "im.delete":
      return ok(await mutate(() => orch.imChannels.delete(String(p.id ?? ""))));
    case "im.test": {
      const ch = await orch.imChannels.getStored(String(p.id ?? ""));
      if (!ch) return fail("NOT_FOUND", `未找到 IM 推送通道：${String(p.id ?? "")}`);
      return ok(
        await sendImPush(
          ch,
          {
            title: "PiPa v3 推送连通测试",
            body: `通道「${ch.name}」配置正常，周期汇报与审批提醒将经此送达。`,
            urgency: "normal",
          },
          opts.fetchImpl,
        ),
      );
    }

    case "llm.list":
      return ok(await orch.llmConfig.getSnapshot());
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
        version: "3.0.0-alpha.0",
        defaultModel: opts.defaultModelLabel ?? modelStatus.defaultModel,
        hasRealModel: opts.hasRealModel ?? modelStatus.hasRealModel,
      });
    }

    case "teach.start": {
      const teach = new TeachRecorderService(orch.bb);
      return ok(
        await teach.start({
          title: String(p.title ?? "新示教技能"),
          projectId: String(p.projectId ?? "personal-ops"),
        }),
      );
    }
    case "teach.step": {
      const teach = new TeachRecorderService(orch.bb);
      return ok(
        await teach.appendStep(String(p.traceUri ?? ""), {
          kind: (p.kind as "navigate" | "click" | "type" | "api_call" | "note") ?? "note",
          target: p.target ? String(p.target) : undefined,
          value: p.value ? String(p.value) : undefined,
          detail: p.detail ? String(p.detail) : undefined,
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
