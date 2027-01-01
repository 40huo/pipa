// 零网络、零真实密钥的确定性 Fake Model Provider（供测试验证 pi-durable 工具调用、派工、挂起与崩溃恢复）
import {
  type JsonObject,
  type ModelRef,
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  type AssistantMessage,
  type Model,
  type Models,
  type TranscriptContext,
} from "../host.ts";

interface ScriptedContext {
  messages: TranscriptContext["messages"];
  systemText: string;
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

export function createScriptedTestModels(
  handler: ScriptedModelStep,
  opts?: { input?: Array<"text" | "image"> },
): Models {
  let callIndex = 0;

  const modelDef: Model<"openai-completions"> = {
    id: FAKE_MODEL_REF.modelId,
    name: "Fake Test Model v2",
    api: "openai-completions",
    provider: FAKE_MODEL_REF.provider,
    baseUrl: "http://fake.local",
    reasoning: false,
    input: opts?.input ?? ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
  };

  const runStream = (_model: Model<"openai-completions">, context: TranscriptContext) => {
    const idx = callIndex++;
    const s = createAssistantMessageEventStream();
    void (async () => {
      await Promise.resolve();
      const plan = handler(
        { messages: context.messages, systemText: extractSystemText(context.messages) },
        idx,
      );
      const stopReason =
        plan.stopReason ?? ((plan.toolCalls?.length ?? 0) > 0 ? "toolUse" : "stop");

      const makeMsg = (content: AssistantMessage["content"]): AssistantMessage => ({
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
