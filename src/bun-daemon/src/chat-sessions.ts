import type { AgentRole, ChatThread } from "@pipa/protocol";
import {
  allowedBuiltins,
  projectLeadRepoRoot,
  projectLeadTools,
  DynamicModelsRegistry,
  FAKE_MODEL_REF,
  parseModelRef,
  type ConciergeSession,
} from "@pipa/runtime";
import type { LocalOrchestratorOptions, PipaLocalOrchestrator } from "./orchestrator.ts";

interface ConciergeUnit {
  roleId: string;
  roleName: string;
  sessionId: string;
  runtime: ConciergeSession;
}

// 会话池只保存正在打开或已打开的运行时，关停、空闲等待与模型热更新共享同一集合。
export function createChatSessions(
  orch: Pick<PipaLocalOrchestrator, "workspace" | "agents" | "resolveRole" | "chat" | "llmConfig" | "worktrees">,
  opts: Pick<LocalOrchestratorOptions, "modelsForProject" | "defaultModel">,
  dynamicModels: DynamicModelsRegistry,
  openConciergeSession: (thread?: ChatThread, lead?: AgentRole) => Promise<ConciergeUnit>,
) {
  let concierge: ConciergeUnit | null = null;
  let conciergeOpening: Promise<ConciergeUnit> | null = null;
  const threads = new Map<string, Promise<ConciergeUnit>>();
  const appliedConfigSig = new WeakMap<ConciergeUnit, string>();

  function configFor(role: AgentRole, projectScope = false, repoReady = false) {
    return {
      systemPrompt: role.systemPrompt,
      allowedTools: projectScope ? projectLeadTools(role, repoReady) : allowedBuiltins(role),
      model: role.modelRef ? parseModelRef(role.modelRef) : opts.modelsForProject
        ? opts.defaultModel ?? FAKE_MODEL_REF : dynamicModels.getActiveModelRef(),
      thinkingLevel: role.thinkingLevel,
      maxCostUsd: role.policy.maxCostUsd,
    };
  }

  async function lead(ref?: string | null) {
    return ref && ref !== "concierge" ? orch.resolveRole(ref) :
      (await orch.agents.listRoles()).find(r => r.kind === "concierge") ?? null;
  }

  async function threadSession(thread: ChatThread): Promise<ConciergeUnit> {
    if (thread.id === "concierge") return getConcierge();
    const project = thread.projectId ? await orch.workspace.getProject(thread.projectId) : null;
    const role = await lead(project?.leadRoleId);
    if (!role?.enabled) throw new Error("对话主管已停用或不存在，请重新指定主管");
    const nextConfig = configFor(role, !!project, !!(project && await projectLeadRepoRoot(project, orch.worktrees)));
    const nextSig = JSON.stringify([role.id, nextConfig]);
    let opening = threads.get(thread.id);
    if (!opening) {
      opening = openConciergeSession(thread, role)
        .then((opened) => {
          appliedConfigSig.set(opened, nextSig);
          return opened;
        })
        .catch(err => {
          threads.delete(thread.id);
          throw err;
        });
      threads.set(thread.id, opening);
      return opening;
    }
    const unit = await opening;
    // 仅在角色、模型或权限配置发生实际变化时热更新，避免中途 Steer 时对活跃会话发起无意义的 configure 事务。
    if (appliedConfigSig.get(unit) !== nextSig) {
      await unit.runtime.updateConciergeConfig(nextConfig);
      appliedConfigSig.set(unit, nextSig);
    }
    unit.roleId = role.id;
    unit.roleName = role.name;
    return unit;
  }

  async function getOpenSession(threadId: string): Promise<ConciergeUnit | null> {
    if (threadId === "concierge") {
      if (concierge) return concierge;
      if (conciergeOpening) return conciergeOpening;
      return null;
    }
    const opening = threads.get(threadId);
    return opening ? opening : null;
  }

  async function abortChat(threadId: string) {
    await orch.chat.get(threadId);
    const session = threadId === "concierge" ? concierge : await threads.get(threadId);
    if (!session) return { aborted: false };
    await session.runtime.abort();
    return { aborted: true };
  }

  /** 获取全局默认总管家持久会话（懒初始化，并发安全） */
  async function getConcierge(): Promise<ConciergeUnit> {
    if (concierge) return concierge;
    if (!conciergeOpening) {
      conciergeOpening = openConciergeSession()
        .then((unit) => {
          concierge = unit;
          return unit;
        })
        .finally(() => {
          conciergeOpening = null;
        });
    }
    return conciergeOpening;
  }

  /** 当角色配置发生变更时热同步全局总管家会话（禁用或删除则关闭现有会话） */
  async function reloadConciergeConfig(): Promise<void> {
    if (!concierge) return;
    const role = (await orch.agents.listRoles()).find((r) => r.kind === "concierge");
    if (!role || !role.enabled) {
      const old = concierge;
      concierge = null;
      await old.runtime.close();
      return;
    }
    const config = configFor(role);
    concierge.roleId = role.id;
    concierge.roleName = role.name;
    await concierge.runtime.updateConciergeConfig(config);
  }

  async function reloadLlmProviders(): Promise<void> {
    const records = await orch.llmConfig.listStored();
    const activeRef = dynamicModels.syncProviders(records);
    if (opts.modelsForProject) return;
    // 项目线程可先于总管家独立打开。也要覆盖正在使用旧默认值初始化的会话。
    const sessions = [...threads.values()];
    if (conciergeOpening) sessions.push(conciergeOpening);
    else if (concierge) sessions.push(Promise.resolve(concierge));
    if (!sessions.length) return;
    const roles = new Map((await orch.agents.listRoles()).map(role => [role.id, role]));
    await Promise.all(sessions.map(async opening => {
      const unit = await opening;
      const role = roles.get(unit.roleId);
      if (role?.enabled && !role.modelRef) {
        await unit.runtime.setDefaultModel(activeRef);
        appliedConfigSig.delete(unit);
      }
    }));
  }

  async function waitForIdle() {
    for (const unit of await Promise.all(threads.values())) await unit.runtime.waitForIdle();
    if (concierge) {
      await concierge.runtime.waitForIdle();
    }
  }

  async function close() {
    for (const unit of await Promise.all(threads.values())) await unit.runtime.close();
    threads.clear();
    if (concierge) {
      await concierge.runtime.close();
      concierge = null;
    }
  }

  return { lead, threadSession, getOpenSession, abortChat, getConcierge, reloadConciergeConfig, reloadLlmProviders, waitForIdle, close };
}

export type ChatSessions = ReturnType<typeof createChatSessions>;
