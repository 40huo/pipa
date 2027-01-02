import type { AgentRole, ConversationSearchHit, TaskRun } from "@pipa/protocol";
import type { BlobStore, MessagingHost, SandboxHost, SecretProxy } from "@pipa/platform";
import {
  normalizeBbUri,
  type ActionGateService,
  type AgentConfigService,
  type AlarmMultiplexer,
  type ConciergeStateService,
  type ConversationSearchOptions,
  type ExecutionReceiptService,
  type GitWorktreeManager,
  type OriginMessageService,
  type InboxService,
  type WakeupService,
  type TaskRunService,
  type UnifiedBlackboard,
  type UrlSafetyOptions,
  type UrlWatchService,
  type WorkspaceService,
} from "@pipa/core";
import {
  type Harness,
  type ModelRef,
  type ToolExecutionApi,
  type ToolRegistration,
  lit,
  union,
} from "../../host.ts";
import { FocusMetaDoc } from "../signals.ts";
import { workspaceRevision } from "../../role-compiler.ts";
import type { CompiledRunSpec } from "../../spi.ts";
import type { McpClientManager } from "../../mcp-client.ts";
import type { RunRequest } from "../../runner.ts";

interface RoleRunContext {
  spec: CompiledRunSpec;
  agents: AgentConfigService;
  mcp: McpClientManager;
  onArtifact: (uri: string) => void;
}

export interface PipaToolsDeps {
  run?: RoleRunContext;
  controlDataDir?: string;
  inbox?: InboxService;
  wakeups?: WakeupService;
  projectScope?: boolean;
  worktrees?: GitWorktreeManager;
  dispatch?: (request: RunRequest) => Promise<TaskRun>;
  resolveRole?: (roleIdOrSlug: string) => Promise<AgentRole | null>;
  getSchedulesForProject?: (projectId: string) => AlarmMultiplexer;
  projectId: string;
  target: string; // 'hub' | 'project:<id>'
  bb: UnifiedBlackboard;
  workspace: WorkspaceService;
  originMessages?: OriginMessageService;
  conciergeState?: ConciergeStateService;
  searchConversations?: (opts: ConversationSearchOptions) => Promise<ConversationSearchHit[]>;
  urlWatches?: UrlWatchService;
  onConciergeStateChanged?: () => void;
  schedules: AlarmMultiplexer;
  gates: ActionGateService;
  taskRuns?: TaskRunService;
  receipts?: ExecutionReceiptService;
  blobs: BlobStore;
  sandbox: SandboxHost;
  secrets?: SecretProxy;
  fetchImpl?: typeof fetch;
  /** 可选覆盖 http_request 的 URL 安全策略（默认复用 urlWatches 配置的 allowedHosts / dnsLookup） */
  httpUrlSafety?: UrlSafetyOptions;
  messaging: MessagingHost;
  defaultModel: ModelRef;
  getDefaultModel?: () => ModelRef;
  defaultTimezone: string;
  getHarness: () => Harness;
  executeExternalAction?: (payload: {
    action: string;
    params: Record<string, unknown>;
  }) => Promise<string>;
}

export const DEFAULT_WORKER_TOOLS = ["bb_read", "bb_list", "bb_write", "bb_append", "bb_patch", "bb_search"];

export async function workspaceChanged({ workspace, run }: PipaToolsDeps) {
  if (!run?.spec.workspaceRevision) return false;
  const project = await workspace.getProject(run.spec.projectId);
  return !project || await workspaceRevision(project) !== run.spec.workspaceRevision;
}

export function textResult(text: string, isError = false) {
  return {
    output: [{ type: "text" as const, text }],
    isError,
  };
}

export async function readFocusMeta(api: ToolExecutionApi, ctx: Parameters<ToolRegistration["execute"]>[2]) {
  return api.snapshot(FocusMetaDoc, api.conversationId, ctx);
}

export function createToolContext(deps: PipaToolsDeps) {
  const originTarget = deps.target;
  const outside = "FORBIDDEN_PROJECT_SCOPE：项目主管只能操作本项目";
  const inProject = async (uri: string) => {
    if (!deps.projectScope) return true;
    const project = await deps.workspace.getProject(deps.projectId);
    if (!project) return false;
    const normalized = normalizeBbUri(uri);
    const entry = (await deps.bb.read(normalized))?.entry;
    if (entry?.projectId && entry.projectId !== project.id) return false;
    // 关联的项目文档也可能由人另行指定 URI。新建、跨项目路径及策略等全局文档仍按命名空间限制。
    if (normalized.startsWith("bb://projects/")) return normalized.startsWith(`bb://projects/${project.slug}/`);
    return entry?.projectId === project.id && entry.docKind === "project_doc";
  };
  const outsideTask = async (taskId?: string) =>
    deps.projectScope && taskId && (await deps.workspace.getTask(taskId))?.projectId !== deps.projectId;
  const run = deps.run;
  const threadId = !run ? deps.conciergeState?.threadId : undefined;
  const gateFocus = (id: string) => run ? `run:${run.spec.runId}` :
    threadId && threadId !== "concierge" ? `thread:${threadId}` : id;

  const scope = deps.projectScope ? deps.projectId : undefined;
  const mode = union([lit("auto_lead"), lit("direct_worker"), lit("backlog_only")]);
  return { deps, originTarget, outside, inProject, outsideTask, run, threadId, gateFocus, scope, mode };
}

export type ToolContext = ReturnType<typeof createToolContext>;
