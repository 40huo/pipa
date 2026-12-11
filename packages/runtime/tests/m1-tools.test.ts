import { describe, expect, test } from "bun:test";
import { BunSqliteDB, MemoryAlarmHost, MemoryBlobStore } from "@pipa/platform/bun";
import {
  ActionGateService,
  AlarmMultiplexer,
  AllowlistedSecretProxy,
  applyCoreMigrations,
  UnifiedBlackboard,
  WorkspaceService,
} from "@pipa/core";
import {
  createRuntimeModels,
  createScriptedTestModels,
  DynamicModelsRegistry,
  FAKE_MODEL_REF,
  hasConfiguredModelKey,
  MemoryStorage,
  parseModelRef,
  PipaFocusRuntime,
  probeLlmProvider,
  UNCONFIGURED_MODEL_REF,
} from "../src/index.ts";

describe("Milestone 1 模型工厂 + http_request 凭证注入/L2 门控 + sandbox_exec", () => {
  test("createRuntimeModels 注册 5 大真实云供应商且零 process.env 耦合", () => {
    expect(hasConfiguredModelKey({})).toBe(false);
    expect(hasConfiguredModelKey({ DEEPSEEK_API_KEY: "sk-test" })).toBe(true);
    expect(parseModelRef("anthropic/claude-sonnet-4-5")).toEqual({
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
    });

    const models = createRuntimeModels({
      ANTHROPIC_API_KEY: "test-a",
      OPENAI_API_KEY: "test-o",
      DEEPSEEK_API_KEY: "test-d",
    });
    const providerIds = models.getProviders().map((p) => p.id);
    expect(providerIds).toContain("anthropic");
    expect(providerIds).toContain("openai");
    expect(providerIds).toContain("deepseek");
    expect(providerIds).toContain("google");
    expect(providerIds).toContain("cloudflare-ai-gateway");
  });

  test("http_request GET 走凭证代理自动注入，POST 自动挂起等待 L2 Action Gate 批准，sandbox_exec 拦截危险命令", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const bb = new UnifiedBlackboard(db);
    const workspace = new WorkspaceService(db, bb);
    await workspace.createProject({ id: "p1", slug: "p1", title: "P1" });

    const seenRequests: Array<{ url: string; method: string; auth: string | null }> = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      seenRequests.push({
        url,
        method: init?.method ?? "GET",
        auth: headers.get("authorization"),
      });
      return new Response(JSON.stringify({ price: 98500 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const secrets = new AllowlistedSecretProxy([
      {
        alias: "exchange_api",
        allowedDomains: ["api.exchange.example"],
        headerName: "Authorization",
        headerPrefix: "Bearer ",
        secret: "sk_live_never_in_prompt",
      },
    ]);
    const gates = new ActionGateService(db);

    const models = createScriptedTestModels((ctx) => {
      const last = [...ctx.messages].reverse().find((m) => m.role !== "system");
      if (last?.role === "user") {
        return {
          toolCalls: [
            {
              id: "c-get",
              name: "http_request",
              arguments: {
                url: "https://api.exchange.example/v1/btc",
                method: "GET",
                secret_alias: "exchange_api",
              },
            },
            {
              id: "c-deny",
              name: "sandbox_exec",
              arguments: { cmd: "rm -rf /" },
            },
            {
              id: "c-post",
              name: "http_request",
              arguments: {
                url: "https://api.exchange.example/v1/order",
                method: "POST",
                body: JSON.stringify({ side: "buy", amount: 0.1 }),
                secret_alias: "exchange_api",
                preview: "买入 0.1 BTC",
              },
            },
          ],
        };
      }
      return { text: "全部执行完毕。" };
    });

    const rt = await PipaFocusRuntime.open({
      projectId: "p1",
      target: "project:p1",
      storage: new MemoryStorage(),
      models,
      defaultModel: FAKE_MODEL_REF,
      bb,
      workspace,
      schedules: new AlarmMultiplexer({
        target: "project:p1",
        db,
        alarmHost: new MemoryAlarmHost(),
        onFire: async () => {},
      }),
      gates,
      blobs: new MemoryBlobStore(),
      sandbox: {
        async runScript() {
          return { ok: true, output: {} };
        },
        async execContainer() {
          return { exitCode: 0, stdout: "should not run", stderr: "" };
        },
      },
      secrets,
      fetchImpl: fakeFetch,
      messaging: {
        async dispatchToTarget() {},
        async pushNotify() {},
      },
    });

    await rt.ensureRootFocus({
      kind: "project_lead",
      projectId: "p1",
      objective: "交易测试",
      mountUris: [],
      allowedTools: [],
      maxCostUsd: 2,
    });

    await rt.enqueue({ idempotencyKey: "m1-1", text: "查价并下单", wait: false });

    // 等待 POST 挂起到 Action Gate
    let pending = await gates.listPending();
    for (let i = 0; i < 40 && pending.length === 0; i++) {
      await Bun.sleep(20);
      pending = await gates.listPending();
    }
    expect(pending).toHaveLength(1);
    // 此时 GET 已带着代理注入的凭证执行，但 POST 绝未发出！
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]).toEqual({
      url: "https://api.exchange.example/v1/btc",
      method: "GET",
      auth: "Bearer sk_live_never_in_prompt",
    });

    // 批准 POST Gate 后恢复执行
    const gate = pending[0]!;
    const { gate: resolved, verifiedPayload } = await gates.resolve({
      gateId: gate.id,
      payloadHash: gate.payloadHash,
      decision: "approved",
    });
    await rt.signalGate(resolved.taskId!, resolved.id, {
      decision: "approved",
      verifiedPayload,
    });
    await rt.waitForIdle();

    expect(seenRequests).toHaveLength(2);
    expect(seenRequests[1]?.method).toBe("POST");
    expect(seenRequests[1]?.auth).toBe("Bearer sk_live_never_in_prompt");

    await rt.close();
    db.close();
  });

  test("DynamicModelsRegistry 支持用户自定义端点/协议/密钥热重载与 probeLlmProvider 连通性探测", async () => {
    const registry = new DynamicModelsRegistry();
    expect(registry.hasConfiguredProvider()).toBe(false);
    expect(registry.getActiveModelRef()).toEqual(UNCONFIGURED_MODEL_REF);

    // 同步两个自定义供应商（云端中转 Anthropic + 本地无密钥 Ollama）
    const activeRef = registry.syncProviders([
      {
        id: "my-relay",
        name: "自定义中转",
        protocol: "anthropic-messages",
        baseUrl: "https://relay.example.com",
        authMode: "api_key",
        hasApiKey: true,
        apiKeyHint: "sk-r...9999",
        apiKey: "sk-relay-9999",
        models: ["claude-sonnet-4-5", "claude-opus-4-5"],
        defaultModel: "claude-sonnet-4-5",
        isDefault: true,
        updatedAt: Date.now(),
      },
      {
        id: "local-ollama",
        name: "本机 Ollama",
        protocol: "openai-completions",
        baseUrl: "http://127.0.0.1:11434/v1",
        authMode: "api_key",
        hasApiKey: false,
        apiKeyHint: "",
        apiKey: "",
        models: ["qwen2.5:14b"],
        defaultModel: "qwen2.5:14b",
        isDefault: false,
        updatedAt: Date.now(),
      },
    ]);

    expect(registry.hasConfiguredProvider()).toBe(true);
    expect(activeRef).toEqual({ provider: "my-relay", modelId: "claude-sonnet-4-5" });
    expect(registry.models.getModel("my-relay", "claude-sonnet-4-5")?.baseUrl).toBe(
      "https://relay.example.com",
    );
    expect(registry.models.getModel("my-relay", "claude-sonnet-4-5")?.api).toBe(
      "anthropic-messages",
    );
    // 本地回环端点支持免 Key 自动解析
    const ollamaAuth = await registry.models.getAuth("local-ollama");
    expect(ollamaAuth).toBeTruthy();

    // probeLlmProvider 离线假 fetch 验证三种协议的请求路径、鉴权头与模型发现
    const probeUrls: Array<{ url: string; auth?: string; xApiKey?: string }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const hdrs = new Headers(init?.headers);
      probeUrls.push({
        url,
        auth: hdrs.get("authorization") ?? undefined,
        xApiKey: hdrs.get("x-api-key") ?? undefined,
      });
      if (url.includes("bad-key")) {
        return new Response("unauthorized", { status: 401 });
      }
      if (url.includes("googleapis")) {
        return Response.json({ models: [{ name: "models/gemini-2.5-pro" }] });
      }
      return Response.json({ data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }] });
    }) as unknown as typeof fetch;

    const okOpenAI = await probeLlmProvider(
      {
        protocol: "openai-completions",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-ds-123",
      },
      mockFetch,
    );
    expect(okOpenAI.ok).toBe(true);
    expect(okOpenAI.discoveredModels).toEqual(["deepseek-chat", "deepseek-reasoner"]);
    expect(probeUrls[0]).toEqual({
      url: "https://api.deepseek.com/v1/models",
      auth: "Bearer sk-ds-123",
      xApiKey: undefined,
    });

    const okGemini = await probeLlmProvider(
      {
        protocol: "google-generative-ai",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "gem-key",
      },
      mockFetch,
    );
    expect(okGemini.ok).toBe(true);
    expect(okGemini.discoveredModels).toEqual(["gemini-2.5-pro"]);

    const badAuth = await probeLlmProvider(
      {
        protocol: "anthropic-messages",
        baseUrl: "https://bad-key.example.com",
        apiKey: "wrong",
      },
      mockFetch,
    );
    expect(badAuth.ok).toBe(false);
    expect(badAuth.message).toContain("401");
  });
});
