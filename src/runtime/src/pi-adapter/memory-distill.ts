// 受控只读记忆提炼模型调用器（零写工具、零对话污染、费用可观测）
import type { TaskRunUsage } from "@pipa/protocol";
import {
  buildMemoryDistillPrompt,
  parseDistillModelOutput,
  type CandidateMemoryProposal,
  type ExistingMemoryDocForDistill,
  type MemoryDistillEvidenceBundle,
} from "@pipa/core";
import type { Model, ModelRef, Models } from "../host.ts";
import { UNCONFIGURED_MODEL_REF } from "./models.ts";

export interface MemoryDistillModelOutcome {
  executed: boolean;
  reason?: string;
  proposals: CandidateMemoryProposal[];
  invalidCount: number;
  usage: Required<TaskRunUsage> | null;
}

export async function runMemoryDistillAnalysis(input: {
  models: Models;
  modelRef: ModelRef;
  evidence: MemoryDistillEvidenceBundle;
  existingMemories: ExistingMemoryDocForDistill[];
  dismissedHints: Array<{ targetUri: string; title: string; sourceRefs: string[] }>;
  nowMs: number;
  signal?: AbortSignal;
}): Promise<MemoryDistillModelOutcome> {
  const model = input.models.getModel(input.modelRef.provider, input.modelRef.modelId) as
    | Model<never>
    | undefined;
  if (!model || input.modelRef.provider === UNCONFIGURED_MODEL_REF.provider) {
    return {
      executed: false,
      reason: "model_unconfigured",
      proposals: [],
      invalidCount: 0,
      usage: null,
    };
  }

  const prompt = buildMemoryDistillPrompt({
    evidence: input.evidence,
    existingMemories: input.existingMemories.map((m) => ({
      uri: m.uri,
      rev: m.rev,
      versionToken: m.versionToken,
      layer: m.memoryLayer ?? null,
      body: m.body,
    })),
    dismissedHints: input.dismissedHints,
    nowIso: new Date(input.nowMs).toISOString(),
  });

  const response = await input.models.completeSimple(
    model,
    {
      messages: [
        { role: "system", content: prompt.system, timestamp: input.nowMs },
        { role: "user", content: [{ type: "text", text: prompt.user }], timestamp: input.nowMs },
      ],
    },
    {
      cacheRetention: "none",
      signal: input.signal,
    },
  );

  const usage: Required<TaskRunUsage> = {
    inputTokens: response.usage.input ?? 0,
    outputTokens: response.usage.output ?? 0,
    cacheReadTokens: response.usage.cacheRead ?? 0,
    cacheWriteTokens: response.usage.cacheWrite ?? 0,
    costUsd: response.usage.cost?.total ?? 0,
  };

  if (response.stopReason !== "stop") {
    throw new Error(`记忆提炼模型未正常完成（stopReason=${response.stopReason}）`);
  }

  const rawText = response.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .trim();

  const { proposals, invalidCount } = parseDistillModelOutput(rawText);
  return {
    executed: true,
    proposals,
    invalidCount,
    usage,
  };
}
