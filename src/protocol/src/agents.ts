export type WorkspaceAccess = "none" | "read_only" | "worktree_write";
export type ShellAccess = "none" | "readonly_checks" | "worktree_dev";
export type ExternalAccess = "none" | "readonly_http" | "gated_write";
export type BlackboardAccess = "read" | "write";

export interface RoleCapabilities {
  workspaceAccess: WorkspaceAccess;
  shellAccess: ShellAccess;
  externalAccess: ExternalAccess;
  blackboardAccess: BlackboardAccess;
}

// 旧库与旧客户端可只传布尔开关，规范化后的读模型同时提供四维档位。
export interface RolePolicy extends Partial<RoleCapabilities> {
  allowShell: boolean;
  allowedWorkdirs: string[];
  allowExternalActions: boolean;
  maxRunMinutes: number;
  maxCostUsd: number;
}

export interface AgentRole {
  id: string;
  slug: string;
  name: string;
  kind: "concierge" | "worker";
  description: string;
  enabled: boolean;
  isBuiltin: boolean;
  systemPrompt: string;
  runtimeId: "pi-durable" | `acp:${string}`;
  executionTarget: "server" | `node:${string}` | "any_online_node";
  modelRef: string | null;
  thinkingLevel: "off" | "low" | "medium" | "high";
  builtinTools: string[];
  skillIds: string[];
  mcpServerIds: string[];
  policy: RolePolicy;
}

export interface Skill {
  id: string;
  slug: string;
  name: string;
  description: string;
  contentMd: string;
  injectMode: "always" | "on_demand";
  sourceUri: string | null;
  enabled: boolean;
}

export interface McpServer {
  id: string;
  slug: string;
  name: string;
  transport: "stdio" | "http";
  command: string | null;
  args: string[];
  url: string | null;
  hasEnv: boolean;
  hasHeaders: boolean;
  toolAllowlist: string[];
  requireGateTools: string[];
  enabled: boolean;
  revision: string;
}

export type RoleInput = Partial<Omit<AgentRole, "isBuiltin" | "policy">> & { policy?: Partial<RolePolicy> };
export type SkillInput = Partial<Skill>;
export type McpServerInput = Partial<Omit<McpServer, "hasEnv" | "hasHeaders" | "revision">> & {
  env?: Record<string, string>;
  headers?: Record<string, string>;
};
export interface AgentPackage {
  roleYaml?: string;
  skills: string[];
}
