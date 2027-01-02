// 宿主仅依赖统一执行契约。旧项目会话使用兼容入口，底层存储由适配器持有。
import { PiDurableAdapter, type PiDurableOptions } from "./adapters/pi-durable/index.ts";
import { RuntimeRegistry } from "./registry.ts";

export function createRuntimeHost(options: PiDurableOptions) {
  const builtin = new PiDurableAdapter(options);
  return {
    registry: new RuntimeRegistry(builtin),
    openConciergeSession: builtin.openConciergeSession.bind(builtin),
  };
}

export {
  createScriptedTestModels,
  FAKE_MODEL_REF,
  type ScriptedModelStep,
} from "./pi-adapter/fake-models.ts";
export {
  buildCustomLlmProvider,
  createRuntimeModels,
  DynamicModelsRegistry,
  hasConfiguredModelKey,
  parseModelRef,
  probeLlmProvider,
  UNCONFIGURED_MODEL_REF,
  type RuntimeModelEnv,
} from "./pi-adapter/models.ts";
export { PipaFocusRuntime, type PipaFocusRuntimeOptions } from "./pi-adapter/harness.ts";
export {
  runMemoryDistillAnalysis,
  type MemoryDistillModelOutcome,
} from "./pi-adapter/memory-distill.ts";
export {
  runSkillDistillAnalysis,
  runTeachDraftAnalysis,
  type SkillDistillModelOutcome,
  type TeachDraftModelOutcome,
} from "./pi-adapter/skill-distill.ts";
export {
  buildFallbackHandoff,
  buildHandoffSummarizationMessages,
  buildPiCompactionPolicy,
  classifyContextLevel,
  DEFAULT_HARD_THRESHOLD_RATIO,
  DEFAULT_KEEP_RECENT_RATIO,
  DEFAULT_SOFT_THRESHOLD_RATIO,
  ensureStructuredHandoff,
  extractReferencedBbUris,
  MAX_KEEP_RECENT_TOKENS,
  measureContextView,
  resolveCompactionConfig,
  selectSegmentCut,
  serializeMessagesForHandoff,
  summarizeForHandoff,
  wrapSegmentOpeningHandoff,
  type ActiveTaskBrief,
  type CompactionThresholds,
  type ContextViewMeasurement,
  type HandoffFacts,
  type ResolvedCompactionConfig,
  type SegmentCutPlan,
} from "./pi-adapter/compaction.ts";
export { diffUsage, normalizeUsageBase, usageTotals } from "./pi-adapter/focus-stream.ts";
export {
  formatTurnContextHeader,
  prependTurnContext,
  type TurnContextHeaderInput,
} from "./pi-adapter/turn-context.ts";
export { FocusMetaDoc, GateDecisionSignal, type GateDecisionValue } from "./pi-adapter/signals.ts";
export {
  DEFAULT_SPILL_THRESHOLD_BYTES,
  maybeSpillOutput,
  type SpillOutcome,
} from "./pi-adapter/spill.ts";
export { createPipaTools, defaultToolsForKind, type PipaToolsDeps } from "./pi-adapter/tools.ts";
export {
  MemoryStorage,
  type ImageContent,
  type ModelRef as RuntimeModelRef,
  type Storage as RuntimeStorage,
  type TextContent,
  type UserInput,
} from "./host.ts";
export type { Models as RuntimeModels } from "./host.ts";
export type * from "./spi.ts";
export { AcpRuntimeAdapter } from "./adapters/acp/index.ts";
export { RemoteNodeAdapter, NodeOffline } from "./adapters/remote-node/index.ts";
export {
  PiDurableAdapter,
  type ConciergeSession,
  type RuntimeContext,
  type ProjectSession,
} from "./adapters/pi-durable/index.ts";
export {
  RoleCompiler, allowedBuiltins, projectLeadTools, projectLeadRepoRoot, projectPermissionSummary,
} from "./role-compiler.ts";
export { RuntimeRegistry } from "./registry.ts";
export { RuntimeRunner, type RunRequest } from "./runner.ts";
export {
  DEFAULT_MCP_TOOL_SEARCH_LIMIT,
  DEFAULT_MCP_TOOL_SEARCH_THRESHOLD,
  formatMcpCatalogSummary,
  formatMcpSearchResults,
  MAX_MCP_TOOL_SEARCH_LIMIT,
  McpClientManager,
  mcpPayload,
  resolveMcpToolSearchThreshold,
  searchMcpTools,
  shouldEnableMcpToolSearch,
  tokenizeSearchText,
  type McpCall,
  type McpToolSearchMatch,
} from "./mcp-client.ts";
export { McpBridge } from "./mcp-bridge.ts";
export { parseAcpConfig, type AcpConfig } from "./adapters/acp/config.ts";
