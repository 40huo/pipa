// 配置读模型不包含凭证，密钥只能通过写入参数传入。
export interface RolePolicy {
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
