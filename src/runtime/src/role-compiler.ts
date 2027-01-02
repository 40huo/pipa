import {
  formatActiveRulesForPrompt, hashPayload, normalizeRolePolicy, repoReadTools, resolveEffectiveRolePermissions, workflowTools,
  type AgentConfigService,
  type GitWorktreeManager,
  type ReviewRuleService,
  type UnifiedBlackboard,
  type WorkspaceService,
} from "@pipa/core";
import type { AgentRole, EffectiveRolePermission, Project, ProjectPermissionSummary } from "@pipa/protocol";
import {
  formatMcpCatalogSummary,
  resolveMcpToolSearchThreshold,
  shouldEnableMcpToolSearch,
} from "./mcp-tool-search.ts";
import type { CompiledRoleProfile, McpToolBinding } from "./spi.ts";

export function allowedBuiltins(role: AgentRole): string[] {
  return resolveEffectiveRolePermissions(role, {}).allowedTools;
}

// 项目统筹是本轮身份。绝不把主管工具写回 Worker 配置，也不沿用角色的命令和外部操作权限。
export function projectLeadTools(role: AgentRole, repoReady = false): string[] {
  const coordination = [
    ...workflowTools,
    "conversation_search",
    "bb_read", "bb_list", "bb_search", "bb_write", "bb_append", "bb_patch",
    "dispatch_task", "manage_task", "watch_url", "unwatch_url", "read_origin_intent",
    "post_message", "no_reply_needed",
  ];
  if (allowedBuiltins(role).includes("schedule")) coordination.push("schedule");
  if (repoReady) coordination.push(...repoReadTools);
  return coordination;
}

/** 目录丢失、别名仅在远端或本机不受信时，仍允许打开项目对话和详情修复配置。 */
export async function projectLeadRepoRoot(project: Project, worktrees?: GitWorktreeManager, signal?: AbortSignal) {
  const repo = project.repoConfig;
  if (!worktrees || !repo || (repo.trustedRunners?.length && !repo.trustedRunners.includes("server"))) return null;
  try {
    return await worktrees.resolveLocalRepoRoot(repo, signal);
  } catch {
    signal?.throwIfAborted();
    // 探测失败按未就绪收窄，不能让模型看到底层 Git 报错或本机路径。
    return null;
  }
}

export function workerPermissions(role: AgentRole, project: Project, repoReady: boolean) {
  const local = role.runtimeId === "pi-durable" && role.executionTarget === "server";
  return resolveEffectiveRolePermissions(role, local ? { ...project, localRepoReady: repoReady } : project);
}

export function workspaceRevision(project: Project) {
  return hashPayload([project.permissionMode, project.repoConfig]);
}

export function projectPermissionSummary(
  project: Project, lead: AgentRole | null, roles: AgentRole[], repoReady: boolean,
): ProjectPermissionSummary {
  return {
    permissionMode: project.permissionMode,
    repoConfigured: !!project.repoConfig,
    lead: lead?.enabled ? {
      roleId: lead.id, slug: lead.slug, name: lead.name,
      workspaceAccess: repoReady ? "read_only" : "none", shellAccess: "none",
      blackboardAccess: "write", externalAccess: "readonly_http",
      allowedTools: projectLeadTools(lead, repoReady),
      requiresManualDispatch: project.permissionMode === "strict", requiresShellApproval: false,
      summary: repoReady ? "代码只读 · 统筹派工" : "统筹派工",
      reasons: repoReady ? [] : ["项目未绑定可在本机读取的仓库"],
    } : null,
    workers: roles.filter(r => r.enabled && r.kind === "worker").map(r => workerPermissions(r, project, repoReady)),
  };
}

export function workerLabel(permission: EffectiveRolePermission) {
  const labels = [
    { none: "无代码访问", read_only: "代码只读", worktree_write: "代码可写·隔离Worktree" }[permission.workspaceAccess],
    { none: "", readonly_checks: "只读检查", worktree_dev: "本地构建测试" }[permission.shellAccess],
    permission.requiresShellApproval ? "写命令需审批" : "",
  ];
  return `${permission.slug} (${permission.name}) [${labels.filter(Boolean).join(" / ")}]`;
}

export interface RoleCompilerDeps {
  agents: AgentConfigService;
  workspace: WorkspaceService;
  rules: ReviewRuleService;
  bb: UnifiedBlackboard;
  worktrees?: GitWorktreeManager;
  /** 外部 MCP 工具启用按需 tool_search 的数量阈值（默认 10；<= 阈值保持全量直出） */
  mcpToolSearchThreshold?: number;
}

export class RoleCompiler {
  private readonly deps: RoleCompilerDeps;
  constructor(deps: RoleCompilerDeps) {
    this.deps = deps;
  }

  async compile(
    roleId: string,
    projectId: string,
    toolLimit?: readonly string[],
    scope?: { project: Project; repoReady: boolean },
  ): Promise<CompiledRoleProfile> {
    const { agents, bb, workspace, rules } = this.deps;
    const role = await agents.getRole(roleId);
    if (!role?.enabled) throw new Error("角色不存在或已停用");
    const project = scope?.project ?? await workspace.getProject(projectId);
    if (!project || project.id !== projectId) throw new Error("项目不存在");
    const charter = await bb.read(project.charterUri);
    const permitted = (name: string) => !toolLimit || toolLimit.includes(name);
    const repoReady = scope?.repoReady ?? (this.deps.worktrees
      ? !!await projectLeadRepoRoot(project, this.deps.worktrees) : !!project.repoConfig);
    const effective = workerPermissions(role, project, repoReady);
    const builtinTools = effective.allowedTools.filter(permitted);
    const policy = normalizeRolePolicy({
      ...role.policy,
      workspaceAccess: effective.workspaceAccess,
      shellAccess: effective.shellAccess,
      externalAccess: effective.externalAccess,
      blackboardAccess: effective.blackboardAccess,
    });
    const lines = [
      formatActiveRulesForPrompt(await rules.listEffectiveActive([projectId])),
      `## 项目活简报 · ${project.title}
${charter?.entry.body ?? ""}`,
      ...(project.instructionsMd.trim()
        ? [`## 项目指令\n${project.instructionsMd.trim()}`]
        : []),
      ...(project.repoConfig
        ? [
            `## 项目代码仓库\nrepoRef=${project.repoConfig.repoRef}` +
              (project.repoConfig.defaultBranch ? ` defaultBranch=${project.repoConfig.defaultBranch}` : "") +
              (project.repoConfig.defaultBaseSha ? ` defaultBaseSha=${project.repoConfig.defaultBaseSha}` : ""),
          ]
        : []),
      `## ${role.name}（${role.kind}）
${role.systemPrompt}`,
    ];
    const { skillIds, mcpServerIds, ...profile } = role;
    const skills: CompiledRoleProfile["skills"] = [];
    for (const id of skillIds) {
      const skill = await agents.getSkill(id);
      if (!skill?.enabled) continue;
      const { slug, injectMode } = skill;
      if (injectMode === "on_demand" && !permitted("skill_read")) continue;
      skills.push({ id, slug, injectMode });
      lines.push(`### ${slug} · ${skill.name}
${skill.description}`);
      if (injectMode === "always") lines.push(skill.contentMd);
    }
    if (skills.some((s) => s.injectMode === "on_demand")) {
      builtinTools.push("skill_read");
      lines.push("按需技能请用 skill_read({ slug }) 阅读全文。");
    }

    const mcpTools: McpToolBinding[] = [];
    for (const serverId of mcpServerIds) {
      const server = await agents.getMcpServer(serverId);
      if (!server?.enabled) continue;
      for (const tool of server.toolAllowlist) {
        const requireGate = server.requireGateTools.includes(tool);
        if (policy.externalAccess === "none" || (requireGate && !policy.allowExternalActions)) continue;
        const name = `mcp__${server.slug}__${tool}`;
        if (!permitted(name)) continue;
        if (mcpTools.some((t) => t.name === name)) throw new Error("MCP 工具名称冲突");
        mcpTools.push({
          serverId,
          serverSlug: server.slug,
          serverName: server.name,
          tool,
          name,
          description: `来自 ${server.name} (${server.slug}) 的外部 MCP 工具 ${tool}`,
          revision: server.revision,
          requireGate,
        });
      }
    }
    const mcpToolSearchThreshold = resolveMcpToolSearchThreshold(this.deps.mcpToolSearchThreshold);
    const mcpToolSearchEnabled =
      shouldEnableMcpToolSearch(mcpTools.length, mcpToolSearchThreshold) && permitted("tool_search");
    if (mcpToolSearchEnabled) {
      if (!builtinTools.includes("tool_search")) builtinTools.push("tool_search");
      lines.push(formatMcpCatalogSummary(mcpTools));
    } else if (mcpTools.length) {
      lines.push(`可用 MCP 工具（参数放入 args） ${mcpTools.map((t) => t.name).join(", ")}`);
    }
    if (builtinTools.includes("dispatch_task")) {
      const roles = (await agents.listRoles()).filter((r) => r.enabled && r.kind === "worker");
      lines.push("可派发的角色", ...roles.map(r =>
        `${workerLabel(workerPermissions(r, project, repoReady))} · ${r.id} · ${r.description}`));
    }
    return {
      ...profile,
      policy,
      permissionMode: project.permissionMode,
      builtinTools,
      skills,
      mcpTools,
      ...(mcpToolSearchEnabled ? { mcpToolSearchEnabled: true, mcpToolSearchThreshold } : {}),
      systemPrompt: lines.filter(Boolean).join("\n\n"),
      readonlyPrefixes: ["bb://profile/policies.yaml", "bb://scratch/uploads/", ...(role.kind === "worker" ? ["bb://plans/"] : [])],
    };
  }
}
