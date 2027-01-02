// PiPa Outcome-Based Agent Evals 核心评测用例注册表（首期 23 个高价值场景，覆盖 10 大 Harness 能力）
import type { EvalCase } from "../types.ts";
import { toolSchemaCases } from "./tool-schema.ts";
import { bbOccCases } from "./bb-occ.ts";
import { prefixCacheCases } from "./prefix-cache.ts";
import { securitySandboxCases } from "./security-sandbox.ts";
import { inboxStagesCases } from "./inbox-stages.ts";
import { wakeupCases } from "./wakeups.ts";
import { silencePresenceCases } from "./silence-presence.ts";
import { devWorktreeGateCases } from "./dev-worktree-gate.ts";
import { budgetBreakerCases } from "./budget-breaker.ts";
import { compactionCases } from "./compaction.ts";

export const ALL_EVAL_CASES: readonly EvalCase[] = [
  ...toolSchemaCases,
  ...bbOccCases,
  ...prefixCacheCases,
  ...securitySandboxCases,
  ...inboxStagesCases,
  ...wakeupCases,
  ...silencePresenceCases,
  ...devWorktreeGateCases,
  ...budgetBreakerCases,
  ...compactionCases,
];
