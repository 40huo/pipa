// @pipa/runtime 唯一公开出口（100% 运行时无关，Cloudflare Workers 与 Bun 通用）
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
export { FocusMetaDoc, GateDecisionSignal, type GateDecisionValue } from "./pi-adapter/signals.ts";
export {
  DEFAULT_SPILL_THRESHOLD_BYTES,
  maybeSpillOutput,
  type SpillOutcome,
} from "./pi-adapter/spill.ts";
export { createPipaTools, defaultToolsForKind, type PipaToolsDeps } from "./pi-adapter/tools.ts";
export {
  MemoryStorage,
  type ModelRef as RuntimeModelRef,
  type Storage as RuntimeStorage,
} from "@earendil-works/pi-durable";
export type { Models as RuntimeModels } from "@earendil-works/pi-ai";
