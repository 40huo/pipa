import type { AgentRole, FocusStreamChunk, ProjectPermissionMode, TaskRunUsage } from "@pipa/protocol";

export interface RuntimeCapabilities {
  durablePause: boolean;
  streaming: boolean;
  supportsMcpAttach: boolean;
  supportsSteer: boolean;
  supportsCancel: boolean;
}

export interface McpToolBinding {
  serverId: string;
  serverSlug?: string;
  serverName?: string;
  revision: string;
  tool: string;
  name: string;
  description?: string;
  requireGate: boolean;
}

// 适配器只能拿到本轮可用的工具与引用，凭证、MCP 启动参数、按需技能正文均留在控制面。
export interface CompiledRoleProfile extends Omit<AgentRole, "skillIds" | "mcpServerIds"> {
  skills: Array<{ id: string; slug: string; injectMode: "always" | "on_demand" }>;
  mcpTools: McpToolBinding[];
  /** 当外部 MCP 工具总数超过阈值时开启按需 tool_search，避免首轮全量 Schema 爆 Prompt 与破坏前缀缓存 */
  mcpToolSearchEnabled?: boolean;
  mcpToolSearchThreshold?: number;
  readonlyPrefixes: string[];
  permissionMode?: ProjectPermissionMode;
}

export interface CompiledRunSpec {
  collectorId?: string;
  runId: string;
  taskId?: string;
  projectId: string;
  originMessageId?: string;
  role: CompiledRoleProfile;
  inputText: string;
  triggerHeader?: string;
  idempotencyKey: string;
  resumeSessionId?: string;
  recovering?: boolean;
  /** 项目目录匹配后清空。独立沙箱和外部运行时只接收显式授权的目录或别名。 */
  workspaceDir?: string;
  /** 仅本机核验用。项目权限或仓库绑定改变后，排队与待审批工具不能沿用旧授权。 */
  workspaceRevision?: string;
  repoRef?: string;
  /** 本机只读仓库根。存在工作树时，所有代码和命令操作统一落在 worktreePath。 */
  repoRoot?: string;
  worktreePath?: string;
  branch?: string;
  baseSha?: string;
  maxDurationMs: number;
  maxCostUsd: number;
}

// usage 是本轮累计值，避免流式重放重复计费。流必须以唯一的终态事件结束。
export type RuntimeEvent =
  | FocusStreamChunk
  | { kind: "usage"; usage: TaskRunUsage }
  | { kind: "artifact"; uri: string }
  | { kind: "finished"; status: "done" | "failed" | "cancelled"; text: string };

export interface GateDecisionPayload {
  decision: "approved" | "rejected";
  verifiedPayload: unknown;
  resolution?: string;
}

export interface AgentRunHandle {
  readonly runId: string;
  readonly sessionId: string;
  events(): AsyncIterable<RuntimeEvent>;
  steer?(text: string): Promise<void>;
  resumeGate?(gateId: string, decision: GateDecisionPayload): Promise<void>;
  cancel(reason: string): Promise<void>;
}

export interface RunBridge {
  readonly token: string;
  request(token: string, rpc: unknown): Promise<unknown>;
}

export interface RunContext {
  signal: AbortSignal;
  bridge: RunBridge;
}

export interface AgentRuntimeAdapter {
  readonly id: string;
  readonly kind: "pi-durable" | "acp" | "remote-node";
  readonly capabilities: RuntimeCapabilities;
  healthCheck(): Promise<{ ok: boolean; version?: string; detail?: string }>;
  startRun(spec: CompiledRunSpec, context?: RunContext): Promise<AgentRunHandle>;
  close(): Promise<void>;
}
