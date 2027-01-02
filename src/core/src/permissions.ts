import type {
  AgentRole, EffectiveRolePermission, Project, ProjectPermissionMode, RoleCapabilities, RolePolicy,
} from "@pipa/protocol";

export type NormalizedRolePolicy = RolePolicy & RoleCapabilities;

export function projectPermissionMode(value: unknown = "standard"): ProjectPermissionMode {
  if (value === "standard" || value === "read_only" || value === "strict") return value;
  throw new Error("项目权限模式无效，请选择 standard、read_only 或 strict");
}

function tier<T extends string>(value: T | undefined, fallback: T, options: readonly T[], label: string): T {
  if (value === undefined) return fallback;
  if (!options.includes(value)) throw new Error(`${label}档位无效，可选值为 ${options.join("、")}`);
  return value;
}

/** 旧客户端回传未变的开关时保留细分档位，显式新字段始终优先。 */
export function normalizeRolePolicy(input: Partial<RolePolicy> = {}, previous?: RolePolicy): NormalizedRolePolicy {
  const p = { ...previous, ...input };
  const maxRunMinutes = p.maxRunMinutes ?? 30;
  const maxCostUsd = p.maxCostUsd ?? 5;
  // setTimeout 接收有符号 32 位毫秒数，溢出会被当作极短的超时。
  if (!Number.isFinite(maxRunMinutes) || maxRunMinutes <= 0 || maxRunMinutes * 60_000 > 2 ** 31 - 1 ||
      !Number.isFinite(maxCostUsd) || maxCostUsd <= 0)
    throw new Error("执行时限或费用上限无效");
  if ([p.allowShell, p.allowExternalActions].some(flag => flag !== undefined && typeof flag !== "boolean"))
    throw new Error("配置开关必须是布尔值");
  const dirs = p.allowedWorkdirs ?? [];
  if (!Array.isArray(dirs) || dirs.some(dir => typeof dir !== "string" || !dir.trim() || dir.includes("\0")))
    throw new Error("授权工作目录必须是非空字符串列表");

  const shellChanged = input.allowShell !== undefined && input.allowShell !== previous?.allowShell;
  const externalChanged = input.allowExternalActions !== undefined &&
    input.allowExternalActions !== previous?.allowExternalActions;
  const legacyShell = shellChanged && input.shellAccess === undefined;
  const legacyExternal = externalChanged && input.externalAccess === undefined;
  const shellAccess = tier(legacyShell ? undefined : p.shellAccess,
    p.allowShell ? "worktree_dev" : "none", ["none", "readonly_checks", "worktree_dev"], "命令行");
  // 旧开关同时代表工作树写权限。只改新命令档位时，不能顺带扩大代码访问范围。
  const workspaceAccess = tier(legacyShell ? input.workspaceAccess : p.workspaceAccess,
    legacyShell && p.allowShell ? "worktree_write" : "none", ["none", "read_only", "worktree_write"], "代码工作区");
  const externalAccess = tier(legacyExternal ? undefined : p.externalAccess,
    p.allowExternalActions ? "gated_write" : "readonly_http", ["none", "readonly_http", "gated_write"], "外部访问");
  const blackboardAccess = tier(p.blackboardAccess, "write", ["read", "write"], "黑板");
  return {
    workspaceAccess, shellAccess, externalAccess, blackboardAccess,
    allowShell: shellAccess !== "none",
    allowedWorkdirs: [...dirs],
    allowExternalActions: externalAccess === "gated_write",
    maxRunMinutes, maxCostUsd,
  };
}

export const workflowTools = ["inbox_add_item", "inbox_save_plan", "create_wakeup", "list_wakeups", "cancel_wakeup"];
export const repoReadTools = ["repo_list", "repo_read", "repo_search"] as const;
export const repoWriteTools = ["repo_write", "repo_edit"] as const;
const bbRead = ["bb_read", "bb_list", "bb_search"];
const bbWrite = ["bb_write", "bb_append", "bb_patch"];
const http = ["watch_url", "unwatch_url", "http_request"];
const coordination = [
  ...workflowTools, "conversation_search", "dispatch_task", "manage_project", "schedule", "watch_bb",
  "post_message", "no_reply_needed",
];

// 省略精细白名单时按显式档位配工具。旧配置和显式空清单都不会因此扩权。
export function capabilityTools(caps: Partial<RoleCapabilities>): string[] {
  const tools: string[] = [];
  if (caps.blackboardAccess) tools.push(...bbRead);
  if (caps.blackboardAccess === "write") tools.push(...bbWrite);
  if (caps.workspaceAccess === "read_only" || caps.workspaceAccess === "worktree_write") tools.push(...repoReadTools);
  if (caps.workspaceAccess === "worktree_write") tools.push(...repoWriteTools);
  if (caps.shellAccess && caps.shellAccess !== "none") tools.push("sandbox_exec");
  if (caps.externalAccess && caps.externalAccess !== "none") tools.push(...http);
  if (caps.externalAccess === "gated_write") tools.push("external_action");
  return tools;
}

type Role = Pick<AgentRole, "id" | "slug" | "name" | "kind" | "policy" | "builtinTools">;
type Scope = Partial<Pick<Project, "repoConfig" | "permissionMode">> & { localRepoReady?: boolean };

export function resolveEffectiveRolePermissions(role: Role, project: Scope): EffectiveRolePermission {
  const mode = projectPermissionMode(project.permissionMode);
  const policy = normalizeRolePolicy(role.policy);
  const { externalAccess, blackboardAccess } = policy;
  let { workspaceAccess, shellAccess } = policy;
  const reasons: string[] = [];
  if (!project.repoConfig || project.localRepoReady === false) {
    workspaceAccess = "none";
    reasons.push(project.repoConfig ? "本机仓库未就绪或本机不在受信 Runner 列表内" : "项目未绑定代码仓库");
    // 单独授权的旧沙箱及 ACP 目录别名不依赖项目仓库，不能据此挂载 repo_*。
    const standalone = policy.allowedWorkdirs.length > 0 ||
      (role.builtinTools.includes("sandbox_exec") && !role.builtinTools.some(t => t.startsWith("repo_")));
    if (!standalone) shellAccess = "none";
    else if (shellAccess !== "none") reasons.push("仅可使用独立沙箱或已授权的目录别名");
  }
  if (mode === "read_only" || workspaceAccess === "read_only") {
    if (workspaceAccess === "worktree_write") workspaceAccess = "read_only";
    if (shellAccess === "worktree_dev") shellAccess = "readonly_checks";
    if (mode === "read_only") reasons.push("项目只读保护，禁止写代码与写命令");
  }
  if (mode === "strict") reasons.push("严格审批，须人工确认派工和本地写命令");
  if (role.kind === "concierge") workspaceAccess = "none";
  const caps = { workspaceAccess, shellAccess, externalAccess, blackboardAccess };
  const permitted = new Set(["read_origin_intent", "notify", "manage_task", ...capabilityTools(caps)]);
  if (role.kind === "concierge") for (const name of coordination) permitted.add(name);
  const allowedTools = role.builtinTools.filter(t => permitted.has(t));
  const summary = [
    { none: "无代码访问", read_only: "代码只读", worktree_write: "隔离工作树可写" }[workspaceAccess],
    { none: "禁用命令", readonly_checks: "仅只读检查", worktree_dev: "研发命令" }[shellAccess],
    { none: "禁用外部访问", readonly_http: "只读 HTTP", gated_write: "外部写入需审批" }[externalAccess],
    blackboardAccess === "read" ? "黑板只读" : "黑板读写",
  ].join(" · ");
  return {
    roleId: role.id, slug: role.slug, name: role.name, ...caps, allowedTools, summary, reasons,
    requiresManualDispatch: mode === "strict",
    requiresShellApproval: mode === "strict" && shellAccess === "worktree_dev",
  };
}
