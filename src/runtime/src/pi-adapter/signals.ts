// pi-durable 持久化信号与文档定义：承载可崩溃续跑的 Action Gate 挂起与 FocusSpec 持久化
import { defineDoc, defineSignal, lit, obj, opt, str, union, unknown } from "../host.ts";

/** Action Gate 人类审批结果信号：工具 park 休眠在此信号上，DO/进程崩溃重启后仍可精确唤醒 */
export const GateDecisionSignal = defineSignal({
  name: "pipa.gate.decision",
  version: 1,
  schema: obj({
    decision: union([lit("approved"), lit("rejected")]),
    verifiedPayload: unknown(),
    resolution: opt(str()),
  }),
});

export type GateDecisionValue = {
  readonly decision: "approved" | "rejected";
  readonly verifiedPayload: unknown;
  readonly resolution?: string;
};

/** 绑定到每个 pi-durable Conversation 的 Focus 元信息文档（与会话同事务持久化） */
export const FocusMetaDoc = defineDoc({
  kind: "pipa.focus.meta",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({
    focusId: "",
    kind: "project_lead",
    projectId: "",
    parentFocusId: "",
    objective: "",
    mountUris: [] as string[],
    allowedTools: [] as string[],
    readonlyPrefixes: ["bb://profile/policies.yaml", "bb://scratch/uploads/"] as string[],
    maxCostUsd: 5,
    timezone: "Asia/Shanghai",
    lastTrigger: "",
    activeOriginMessageId: "",
    activeTaskId: "",
    activeTaskProjectId: "",
    activeTurnId: "",
    activeTurnUserInitiated: false as boolean,
    activeTurnExplicitEnd: false as boolean,
    activeTurnKind: "message" as "message" | "catch_up_digest",
    accountingRun: "",
    usageBase: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
    },
  }),
  checkpointWhen: () => true,
});
