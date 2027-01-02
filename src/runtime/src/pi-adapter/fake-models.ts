// 零网络、零真实密钥的确定性 Fake Model Provider（供测试验证 pi-durable 工具调用、派工、挂起、费用熔断与崩溃恢复）
import type { LlmModelCost } from "@pipa/protocol";
import { calculateModelUsageCost } from "@pipa/core";
import {
  type JsonObject,
  type ModelRef,
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  getCurrentTools,
  type AssistantMessage,
  type Model,
  type Models,
  type TranscriptContext,
} from "../host.ts";

interface ScriptedContext {
  messages: TranscriptContext["messages"];
  systemText: string;
  lastUserText: string;
  cacheRetention?: string;
  /** 当前模型可见的工具声明（按 pi-ai transcript 增量状态重放） */
  tools: ReturnType<typeof getCurrentTools>;
  toolNames: string[];
}

export type ScriptedModelStep = (
  ctx: ScriptedContext,
  callIndex: number,
) => {
  text?: string;
  errorMessage?: string;
  /** 可选多段流式文本分片，用于确定性测试 text_delta 增量推送 */
  textChunks?: string[];
  /** 可选思考过程分片，用于确定性测试 thinking_delta */
  thinkingChunks?: string[];
  /** 每片之间的微延迟（ms），用于触发 pi-durable 节流进度提交 */
  chunkDelayMs?: number;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  stopReason?: "stop" | "toolUse";
  /** 可选用量覆盖（供测试 Prompt Cache 读写统计与差值归账） */
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    costUsd?: number;
  };
};

function extractSystemText(messages: TranscriptContext["messages"]): string {
  const mergedSections = new Map<string, string>();
  const rawContents: string[] = [];

  for (const m of messages) {
    if (m.role !== "system") continue;
    const msg = m as { content?: unknown; sections?: Record<string, string | null> };
    if (typeof msg.content === "string" && msg.content.length > 0) {
      rawContents.push(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const c of msg.content) {
        if (c && typeof c === "object" && "text" in c && typeof (c as { text: unknown }).text === "string") {
          rawContents.push((c as { text: string }).text);
        }
      }
    }
    if (msg.sections && typeof msg.sections === "object") {
      for (const [k, v] of Object.entries(msg.sections)) {
        if (typeof v === "string") mergedSections.set(k, v);
        else if (v === null) mergedSections.delete(k);
      }
    }
  }
  return [...rawContents, ...mergedSections.values()].join("\n");
}

function extractLastUserText(messages: TranscriptContext["messages"]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      return m.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text)
        .join("\n");
    }
    return "";
  }
  return "";
}

export const FAKE_MODEL_REF: ModelRef = {
  provider: "fake-test",
  modelId: "fake-v2",
};

export function createScriptedTestModels(
  handler: ScriptedModelStep,
  opts?: {
    input?: Array<"text" | "image">;
    cost?: LlmModelCost;
    contextWindow?: number;
    maxTokens?: number;
  },
): Models {
  let callIndex = 0;

  const modelCost: LlmModelCost = opts?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const modelDef: Model<"openai-completions"> = {
    id: FAKE_MODEL_REF.modelId,
    name: "Fake Test Model v2",
    api: "openai-completions",
    provider: FAKE_MODEL_REF.provider,
    baseUrl: "http://fake.local",
    reasoning: false,
    input: opts?.input ?? ["text", "image"],
    cost: modelCost,
    contextWindow: opts?.contextWindow ?? 128_000,
    maxTokens: opts?.maxTokens ?? 4096,
  };

  const runStream = (
    _model: Model<"openai-completions">,
    context: TranscriptContext,
    options?: { cacheRetention?: string },
  ) => {
    const idx = callIndex++;
    const s = createAssistantMessageEventStream();
    void (async () => {
      await Promise.resolve();
      const offeredTools = getCurrentTools(context.messages);
      const plan = handler(
        {
          messages: context.messages,
          systemText: extractSystemText(context.messages),
          lastUserText: extractLastUserText(context.messages),
          cacheRetention: options?.cacheRetention,
          tools: offeredTools,
          toolNames: offeredTools.map((t) => t.name),
        },
        idx,
      );
      const stopReason =
        plan.stopReason ?? ((plan.toolCalls?.length ?? 0) > 0 ? "toolUse" : "stop");

      const usageInput = plan.usage?.input ?? 100;
      const usageOutput = plan.usage?.output ?? 50;
      const usageCacheRead = plan.usage?.cacheRead ?? 0;
      const usageCacheWrite = plan.usage?.cacheWrite ?? 0;
      const computedCost =
        plan.usage?.costUsd !== undefined
          ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: plan.usage.costUsd }
          : calculateModelUsageCost(modelCost, {
              inputTokens: usageInput,
              outputTokens: usageOutput,
              cacheReadTokens: usageCacheRead,
              cacheWriteTokens: usageCacheWrite,
            });

      const makeMsg = (content: AssistantMessage["content"]): AssistantMessage => ({
        role: "assistant",
        content,
        api: "openai-completions",
        provider: FAKE_MODEL_REF.provider,
        model: FAKE_MODEL_REF.modelId,
        usage: {
          input: usageInput,
          output: usageOutput,
          cacheRead: usageCacheRead,
          cacheWrite: usageCacheWrite,
          totalTokens: usageInput + usageOutput + usageCacheRead + usageCacheWrite,
          cost: computedCost,
        },
        stopReason,
        timestamp: Date.now(),
      });

      if (plan.errorMessage) {
        s.push({ type: "error", reason: "error",
          error: { ...makeMsg([]), stopReason: "error", errorMessage: plan.errorMessage } });
        return;
      }
      const hasStreaming = (plan.textChunks?.length ?? 0) > 0 || (plan.thinkingChunks?.length ?? 0) > 0;
      const delayMs = plan.chunkDelayMs ?? 0;

      if (hasStreaming) {
        const liveContent: AssistantMessage["content"] = [];
        s.push({ type: "start", partial: makeMsg([]) });

        if (plan.thinkingChunks && plan.thinkingChunks.length > 0) {
          const thinkIdx = liveContent.length;
          let accThink = "";
          liveContent.push({ type: "thinking", thinking: "" });
          s.push({ type: "thinking_start", contentIndex: thinkIdx, partial: makeMsg([...liveContent]) });
          for (const chunk of plan.thinkingChunks) {
            if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
            accThink += chunk;
            liveContent[thinkIdx] = { type: "thinking", thinking: accThink };
            s.push({
              type: "thinking_delta",
              contentIndex: thinkIdx,
              delta: chunk,
              partial: makeMsg([...liveContent]),
            });
          }
          s.push({
            type: "thinking_end",
            contentIndex: thinkIdx,
            content: accThink,
            partial: makeMsg([...liveContent]),
          });
        }

        const textChunks = plan.textChunks ?? (plan.text ? [plan.text] : []);
        if (textChunks.length > 0) {
          const textIdx = liveContent.length;
          let accText = "";
          liveContent.push({ type: "text", text: "" });
          s.push({ type: "text_start", contentIndex: textIdx, partial: makeMsg([...liveContent]) });
          for (const chunk of textChunks) {
            if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
            accText += chunk;
            liveContent[textIdx] = { type: "text", text: accText };
            s.push({
              type: "text_delta",
              contentIndex: textIdx,
              delta: chunk,
              partial: makeMsg([...liveContent]),
            });
          }
          s.push({
            type: "text_end",
            contentIndex: textIdx,
            content: accText,
            partial: makeMsg([...liveContent]),
          });
        }

        for (const tc of plan.toolCalls ?? []) {
          liveContent.push({
            type: "toolCall",
            id: tc.id,
            name: tc.name,
            arguments: tc.arguments as JsonObject,
          });
        }

        s.push({
          type: "done",
          reason: stopReason,
          message: makeMsg(liveContent),
        });
        return;
      }

      const content: AssistantMessage["content"] = [];
      if (plan.text) {
        content.push({ type: "text", text: plan.text });
      }
      for (const tc of plan.toolCalls ?? []) {
        content.push({
          type: "toolCall",
          id: tc.id,
          name: tc.name,
          arguments: tc.arguments as JsonObject,
        });
      }
      const msg = makeMsg(content);
      s.push({ type: "start", partial: msg });
      s.push({
        type: "done",
        reason: stopReason,
        message: msg,
      });
    })();
    return s;
  };

  const provider = createProvider({
    id: FAKE_MODEL_REF.provider,
    name: "Fake Test Provider",
    auth: {
      apiKey: {
        name: "Fake key",
        resolve: async () => ({ auth: { apiKey: "fake-key" } }),
      },
    },
    models: [modelDef],
    api: {
      stream: runStream,
      streamSimple: runStream,
    },
  });

  const models = createModels();
  models.setProvider(provider);
  return models;
}
