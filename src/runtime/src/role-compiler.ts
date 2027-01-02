import {
  formatActiveRulesForPrompt, workflowTools,
  type AgentConfigService,
  type ReviewRuleService,
  type UnifiedBlackboard,
  type WorkspaceService,
} from "@pipa/core";
import type { AgentRole } from "@pipa/protocol";
import {
  formatMcpCatalogSummary,
  resolveMcpToolSearchThreshold,
  shouldEnableMcpToolSearch,
} from "./mcp-tool-search.ts";
import type { CompiledRoleProfile, McpToolBinding } from "./spi.ts";

const worker = new Set([
  "bb_read",
  "bb_list",
  "bb_search",
  "bb_write",
  "bb_append",
  "bb_patch",
  "read_origin_intent",
  "watch_url",
  "unwatch_url",
  "http_request",
  "notify",
  "manage_task",
]);
const concierge = new Set([...workflowTools, "conversation_search", "dispatch_task", "manage_project", "schedule", "watch_bb", "post_message", "no_reply_needed"]);

export function allowedBuiltins(role: AgentRole): string[] {
  return role.builtinTools.filter(
    (t) =>
      worker.has(t) ||
      (role.kind === "concierge" && concierge.has(t)) ||
      (role.policy.allowShell && t === "sandbox_exec") ||
      (role.policy.allowExternalActions && t === "external_action"),
  );
}

// 项目统筹是本轮身份。绝不把主管工具写回 Worker 配置，也不沿用角色的命令和外部操作权限。
export function projectLeadTools(role: AgentRole): string[] {
  const coordination = [
    ...workflowTools,
    "conversation_search",
    "bb_read", "bb_list", "bb_search", "bb_write", "bb_append", "bb_patch",
    "dispatch_task", "manage_task", "watch_url", "unwatch_url", "read_origin_intent",
    "post_message", "no_reply_needed",
  ];
  if (allowedBuiltins(role).includes("schedule")) coordination.push("schedule");
  return coordination;
}

export interface RoleCompilerDeps {
  agents: AgentConfigService;
  workspace: WorkspaceService;
  rules: ReviewRuleService;
  bb: UnifiedBlackboard;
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
  ): Promise<CompiledRoleProfile> {
    const { agents, bb, workspace, rules } = this.deps;
    const role = await agents.getRole(roleId);
    if (!role?.enabled) throw new Error("角色不存在或已停用");
    const project = await workspace.getProject(projectId);
    if (!project) throw new Error("项目不存在");
    const charter = await bb.read(project.charterUri);
    const permitted = (name: string) => !toolLimit || toolLimit.includes(name);
    const builtinTools = allowedBuiltins(role).filter(permitted);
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
        if (requireGate && !role.policy.allowExternalActions) continue;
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
      lines.push("可派发的角色", ...roles.map((r) => `${r.id} · ${r.name} · ${r.description}`));
    }
    return {
      ...profile,
      builtinTools,
      skills,
      mcpTools,
      ...(mcpToolSearchEnabled ? { mcpToolSearchEnabled: true, mcpToolSearchThreshold } : {}),
      systemPrompt: lines.filter(Boolean).join("\n\n"),
      readonlyPrefixes: ["bb://profile/policies.yaml", "bb://scratch/uploads/", ...(role.kind === "worker" ? ["bb://plans/"] : [])],
    };
  }
}
