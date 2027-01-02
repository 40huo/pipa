import type { LlmApiProtocol } from "@pipa/protocol";
import { lazyApi, type ProviderStreams } from "@earendil-works/pi-ai";

// 工具和会话只通过这里接触 pi 的注册、类型与运行时 API。
export {
  CompactionEntry,
  CompactionTask,
  ConversationIdle,
  defineTool,
  hook,
  LiveDoc,
  ResetEntry,
  SubmissionSettled,
  type CompactionHooks,
  type CompactionPolicy,
  type CompactionReason,
  type CompactionResult,
  type ContextView,
  type ConversationId,
  type EntryId,
  type EntryRecord,
  Harness,
  type HarnessSettings,
  type HookApi,
  type ModelRef,
  type ToolExecutionApi,
  type ToolRegistration,
  configure,
  createRegistry,
  defineExtension,
  section,
  type Conversation,
  type LiveState,
  type SignalResult,
  type Storage,
  type TaskId,
  type UserInput,
  type Wake,
  type UsageState,
  MemoryStorage,
  type JsonObject,
  defineDoc,
  defineSignal,
} from "@earendil-works/pi-durable";
export {
  arr,
  bool,
  lit,
  nullable,
  num,
  obj,
  opt,
  str,
  union,
  unknown,
} from "@earendil-works/pi-schema";
export { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
export {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  type AssistantMessage,
  type CacheRetention,
  type ImageContent,
  type Message,
  type Model,
  type Models,
  type MutableModels,
  type Provider,
  type TextContent,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
export {
  calculateContextTokens,
  estimateMessageTokens,
  estimateTextTokens,
} from "@earendil-works/pi-ai/utils/estimate";
export { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
export { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
export { cloudflareAIGatewayProvider } from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway";
export { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
export { googleProvider } from "@earendil-works/pi-ai/providers/google";
export { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
export { SqliteStorage, type SqliteStorageOptions } from "@earendil-works/pi-durable/storage/sqlite";

export function apiForProtocol(protocol: LlmApiProtocol): ProviderStreams {
  switch (protocol) {
    case "anthropic-messages":
      return lazyApi(() => import("@earendil-works/pi-ai/api/anthropic-messages"));
    case "openai-completions":
      return lazyApi(() => import("@earendil-works/pi-ai/api/openai-completions"));
    case "openai-responses":
      return lazyApi(() => import("@earendil-works/pi-ai/api/openai-responses"));
    case "google-generative-ai":
      return lazyApi(() => import("@earendil-works/pi-ai/api/google-generative-ai"));
  }
}
