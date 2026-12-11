// 零网络、零真实密钥的确定性 Fake Model Provider（供测试验证 pi-durable 工具调用、派工、挂起与崩溃恢复）
import type { JsonObject, ModelRef } from "@earendil-works/pi-durable";
import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  type AssistantMessage,
  type Model,
  type Models,
  type TranscriptContext,
} from "@earendil-works/pi-ai";

export interface ScriptedContext {
  messages: TranscriptContext["messages"];
  systemText: string;
}

export type ScriptedModelStep = (
  ctx: ScriptedContext,
  callIndex: number,
) => {
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  stopReason?: "stop" | "toolUse";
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

export const FAKE_MODEL_REF: ModelRef = {
  provider: "fake-test",
  modelId: "fake-v2",
};

export function createScriptedTestModels(handler: ScriptedModelStep): Models {
  let callIndex = 0;

  const modelDef: Model<"openai-completions"> = {
    id: FAKE_MODEL_REF.modelId,
    name: "Fake Test Model v2",
    api: "openai-completions",
    provider: FAKE_MODEL_REF.provider,
    baseUrl: "http://fake.local",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
  };

  const runStream = (_model: Model<"openai-completions">, context: TranscriptContext) => {
    const idx = callIndex++;
    const s = createAssistantMessageEventStream();
    queueMicrotask(() => {
      const plan = handler(
        { messages: context.messages, systemText: extractSystemText(context.messages) },
        idx,
      );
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
      const stopReason =
        plan.stopReason ?? ((plan.toolCalls?.length ?? 0) > 0 ? "toolUse" : "stop");

      const msg: AssistantMessage = {
        role: "assistant",
        content,
        api: "openai-completions",
        provider: FAKE_MODEL_REF.provider,
        model: FAKE_MODEL_REF.modelId,
        usage: {
          input: 100,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 150,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason,
        timestamp: Date.now(),
      };
      s.push({ type: "start", partial: msg });
      s.push({
        type: "done",
        reason: stopReason,
        message: msg,
      });
    });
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
