// 受控只读技能沉淀与示教草稿提炼模型调用器（零写工具、零对话污染、费用可观测）
import type { TaskRunUsage } from "@pipa/protocol";
import {
  buildMechanicalTeachStarterMarkdown,
  buildSkillDistillPrompt,
  buildTeachDraftPrompt,
  parseSkillDistillModelOutput,
  parseTeachDraftModelOutput,
  type CandidateSkillProposal,
  type SkillDistillEvidenceBundle,
} from "@pipa/core";
import type { Model, ModelRef, Models } from "../host.ts";
import { UNCONFIGURED_MODEL_REF } from "./models.ts";

export interface SkillDistillModelOutcome {
  executed: boolean;
  reason?: string;
  proposals: CandidateSkillProposal[];
  invalidCount: number;
  usage: Required<TaskRunUsage> | null;
}

export interface TeachDraftModelOutcome {
  executed: boolean;
  reason?: string;
  slug: string;
  name: string;
  description: string;
  injectMode: "on_demand" | "always";
  triggerScenarios: string[];
  contentMd: string;
  usage: Required<TaskRunUsage> | null;
}

function toUsage(usage: {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: { total?: number };
}): Required<TaskRunUsage> {
  return {
    inputTokens: usage.input ?? 0,
    outputTokens: usage.output ?? 0,
    cacheReadTokens: usage.cacheRead ?? 0,
    cacheWriteTokens: usage.cacheWrite ?? 0,
    costUsd: usage.cost?.total ?? 0,
  };
}

export async function runSkillDistillAnalysis(input: {
  models: Models;
  modelRef: ModelRef;
  evidence: SkillDistillEvidenceBundle;
  existingSkills: Array<{
    uri: string;
    slug: string;
    rev: number;
    versionToken?: string;
    body: string;
  }>;
  dismissedHints: Array<{
    slug: string;
    targetUri: string;
    title: string;
    sourceRefs: string[];
    fingerprint: string;
  }>;
  nowMs: number;
  signal?: AbortSignal;
}): Promise<SkillDistillModelOutcome> {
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

  const prompt = buildSkillDistillPrompt({
    evidence: input.evidence,
    existingSkills: input.existingSkills,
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

  const usage = toUsage(response.usage);
  if (response.stopReason !== "stop") {
    throw new Error(`技能沉淀模型未正常完成（stopReason=${response.stopReason}）`);
  }

  const rawText = response.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .trim();

  const { proposals, invalidCount } = parseSkillDistillModelOutput(rawText);
  return {
    executed: true,
    proposals,
    invalidCount,
    usage,
  };
}

export async function runTeachDraftAnalysis(input: {
  models: Models;
  modelRef: ModelRef;
  traceUri: string;
  title: string;
  skillSlug: string;
  traceBody: string;
  existingSkillBody?: string | null;
  nowMs: number;
  signal?: AbortSignal;
}): Promise<TeachDraftModelOutcome> {
  const model = input.models.getModel(input.modelRef.provider, input.modelRef.modelId) as
    | Model<never>
    | undefined;
  if (!model || input.modelRef.provider === UNCONFIGURED_MODEL_REF.provider) {
    return {
      executed: false,
      reason: "model_unconfigured",
      slug: input.skillSlug,
      name: input.title,
      description: `由示教录制生成的技能草稿：${input.title}`,
      injectMode: "on_demand",
      triggerScenarios: [`需要执行「${input.title}」时`],
      contentMd: buildMechanicalTeachStarterMarkdown({
        slug: input.skillSlug,
        title: input.title,
        traceUri: input.traceUri,
        traceBody: input.traceBody,
      }),
      usage: null,
    };
  }

  const prompt = buildTeachDraftPrompt({
    traceUri: input.traceUri,
    title: input.title,
    skillSlug: input.skillSlug,
    traceBody: input.traceBody,
    existingSkillBody: input.existingSkillBody,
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

  const usage = toUsage(response.usage);
  if (response.stopReason !== "stop") {
    throw new Error(`示教技能草稿模型未正常完成（stopReason=${response.stopReason}）`);
  }

  const rawText = response.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .trim();

  const parsed = parseTeachDraftModelOutput(rawText, {
    slug: input.skillSlug,
    title: input.title,
  });
  if (!parsed) {
    return {
      executed: true,
      reason: "invalid_model_output",
      slug: input.skillSlug,
      name: input.title,
      description: `由示教录制生成的技能草稿：${input.title}`,
      injectMode: "on_demand",
      triggerScenarios: [`需要执行「${input.title}」时`],
      contentMd: buildMechanicalTeachStarterMarkdown({
        slug: input.skillSlug,
        title: input.title,
        traceUri: input.traceUri,
        traceBody: input.traceBody,
      }),
      usage,
    };
  }

  return {
    executed: true,
    ...parsed,
    usage,
  };
}
