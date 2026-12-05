import type { HostApi } from "../../src/kernel.ts";

export function makeFakeHost(opts: { onRouterPrompt?: (text: string, emit: (e: unknown) => void) => void | Promise<void> } = {}): HostApi {
  let modelRef = "fake/fake-model";

  function makeRouterSession(onEvent: (e: unknown) => void) {
    let routerEmit = onEvent;
    const messages: unknown[] = [];
    const routerSession = {
      sessionFile: undefined as string | undefined,
      isStreaming: false,
      messages,
      promptTemplates: [],
      resourceLoader: { getSkills: () => ({ skills: [] }) },
      model: { id: "fake-model", name: "Fake Model", provider: "fake" },
      getContextUsage: () => ({ tokens: 120, contextWindow: 8000, percent: 1.5 }),
      async prompt(text: string) {
        messages.push({ role: "user", content: text, timestamp: Date.now() });
        routerEmit({ type: "agent_start" });
        routerEmit({ type: "message_start", message: { role: "assistant" } });
        if (opts.onRouterPrompt) await opts.onRouterPrompt(text, routerEmit);
        routerEmit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "收到：" + text } });
        const reply = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "收到：" + text }], timestamp: Date.now() };
        messages.push(reply);
        routerEmit({ type: "message_end", message: reply });
        routerEmit({ type: "agent_end" });
      },
      async steer(text: string) {
        messages.push({ role: "user", content: text, timestamp: Date.now() });
      },
      async followUp(text: string) {
        messages.push({ role: "user", content: text, timestamp: Date.now() });
      },
      async abort() {},
      dispose() {},
      getLastAssistantText: () => "收到",
      async setModel(m: { id: string; provider: string; name?: string }) {
        modelRef = `${m.provider}/${m.id}`;
        routerSession.model = { id: m.id, name: m.name ?? m.id, provider: m.provider };
      },
      subscribe(fn: (e: unknown) => void) {
        routerEmit = fn;
        return () => {};
      },
    };

    return routerSession;
  }

  return {
    open: async (spec) => {
      if (spec.role.name === "router") {
        return makeRouterSession(spec.onEvent as (e: unknown) => void) as never;
      }
      return {
        sessionFile: undefined,
        isStreaming: false,
        messages: [],
        async prompt() {},
        async steer() {},
        async followUp() {},
        async abort() {},
        dispose() {},
        getLastAssistantText: () => "Worker 完成",
        async setModel() {},
        subscribe() {
          return () => {};
        },
      } as never;
    },
    resolveModel: async (ref) => {
      const [provider, id] = String(ref ?? "fake/fake-model").split("/");
      return { id: id || String(ref), name: id || String(ref), provider: provider || "fake", reasoning: false } as never;
    },
    modelLabel: async () => modelRef,
    modelRuntime: {
      getAvailable: async () => [
        { id: "fake-model", name: "Fake Model", provider: "fake", reasoning: false },
        { id: "deep-model", name: "Deep Model", provider: "fake", reasoning: true },
      ],
    } as never,
  };
}
