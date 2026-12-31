import { describe, expect, test } from "bun:test";
import { BunSqliteDB } from "@pipa/platform/bun";
import { applyCoreMigrations, LlmConfigService, maskApiKey } from "../src/index.ts";

describe("LlmConfigService（产品内置 LLM API 配置 + 加密存储 + 脱敏保护）", () => {
  test("新增/更新/切换默认/删除供应商 + AES-GCM 静态加密 + 永不回传明文 Key", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const svc = new LlmConfigService(db, { encryptionSecret: "master-secret-xyz" });

    // 1. 初始为空
    const empty = await svc.getSnapshot();
    expect(empty.providers).toHaveLength(0);
    expect(empty.activeProviderId).toBeNull();

    // 2. 新增自定义 DeepSeek / OpenAI 兼容端点，首个自动成为默认
    const snap1 = await svc.upsert({
      id: "deepseek",
      name: "DeepSeek 官方",
      protocol: "openai-completions",
      baseUrl: "https://api.deepseek.com/v1/",
      apiKey: "sk-deepseek-secret-9876",
      models: ["deepseek-chat", "deepseek-reasoner"],
      defaultModel: "deepseek-chat",
    });
    expect(snap1.activeProviderId).toBe("deepseek");
    expect(snap1.activeModel).toBe("deepseek/deepseek-chat");
    expect(snap1.providers[0]?.baseUrl).toBe("https://api.deepseek.com/v1");
    expect(snap1.providers[0]?.hasApiKey).toBe(true);
    expect(snap1.providers[0]?.apiKeyHint).toBe(maskApiKey("sk-deepseek-secret-9876"));
    // 对外快照绝不包含明文 apiKey
    expect(JSON.stringify(snap1)).not.toContain("sk-deepseek-secret-9876");

    // 校验数据库中密文落盘（不是明文）
    const rawRow = await db.first<{ api_key_enc: string }>(
      `SELECT api_key_enc FROM llm_providers WHERE id = 'deepseek'`,
    );
    expect(rawRow?.api_key_enc.startsWith("aesgcm:v1:")).toBe(true);
    expect(rawRow?.api_key_enc).not.toContain("sk-deepseek-secret-9876");

    // 内部 Runtime 解密精确还原
    const stored = await svc.getStored("deepseek");
    expect(stored?.apiKey).toBe("sk-deepseek-secret-9876");

    // 3. 更新其他字段时 apiKey 留空 -> 保留原有加密密钥
    await svc.upsert({
      id: "deepseek",
      name: "DeepSeek 主力",
      protocol: "openai-completions",
      baseUrl: "https://api.deepseek.com/v1",
      models: ["deepseek-chat", "deepseek-reasoner"],
      defaultModel: "deepseek-reasoner",
    });
    const storedAfterUpdate = await svc.getStored("deepseek");
    expect(storedAfterUpdate?.apiKey).toBe("sk-deepseek-secret-9876");
    expect(storedAfterUpdate?.defaultModel).toBe("deepseek-reasoner");

    // 4. 新增第二个 Anthropic 端点并切换默认
    await svc.upsert({
      id: "anthropic-relay",
      name: "Claude 代理",
      protocol: "anthropic-messages",
      baseUrl: "https://relay.example.com",
      apiKey: "sk-ant-1234567890",
      models: ["claude-sonnet-4-5"],
      defaultModel: "claude-sonnet-4-5",
      setAsDefault: true,
    });
    const snap2 = await svc.getSnapshot();
    expect(snap2.activeProviderId).toBe("anthropic-relay");
    expect(snap2.activeModel).toBe("anthropic-relay/claude-sonnet-4-5");

    // 5. 手动切换默认回 deepseek 且指定模型
    const snap3 = await svc.setDefault("deepseek", "deepseek-chat");
    expect(snap3.activeProviderId).toBe("deepseek");
    expect(snap3.activeModel).toBe("deepseek/deepseek-chat");

    // 6. 删除默认供应商 -> 自动顺延剩余供应商为默认
    const snap4 = await svc.delete("deepseek");
    expect(snap4.providers).toHaveLength(1);
    expect(snap4.activeProviderId).toBe("anthropic-relay");

    // 7. 预留 OAuth 给出清晰提示；非法 URL 拦截
    await expect(
      svc.upsert({
        name: "OAuth Test",
        protocol: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        authMode: "oauth",
        models: ["gpt-4.1"],
        defaultModel: "gpt-4.1",
      }),
    ).rejects.toThrow("OAuth");

    await expect(
      svc.upsert({
        name: "Bad URL",
        protocol: "openai-completions",
        baseUrl: "ftp://bad.example.com",
        models: ["m"],
        defaultModel: "m",
      }),
    ).rejects.toThrow("http");

    db.close();
  });
});

describe("拉取模型", () => {
  const input = { protocol: "openai-completions", baseUrl: "https://gateway.invalid/v1/" } as const;

  test("加密凭证只复用于已存端点，手填密钥优先，兼容数组、去重且不截断", async () => {
    const db = new BunSqliteDB(":memory:");
    try {
      await applyCoreMigrations(db);
      const requests: { url: string; auth: string | null; redirect?: string }[] = [];
      const many = Array.from({ length: 85 }, (_, i) => ({ id: "org/model-" + i }));
      const svc = new LlmConfigService(db, {
        encryptionSecret: "test-only-master",
        fetchImpl: (async (url, init) => {
          requests.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), redirect: init?.redirect });
          return Response.json(requests.length === 1
            ? { data: [...many, { id: " org/model-1 " }, null, { id: 1 }, { id: "fake-stored-key" }] }
            : [" alpha ", { id: "beta" }, "alpha", ""]);
        }) as typeof fetch,
      });
      await svc.upsert({ ...input, name: "网关", id: "gw", apiKey: "fake-stored-key", models: [], defaultModel: "m" });
      const result = await svc.fetchModels({ ...input, id: "gw" });
      expect(result).toEqual({ models: many.map(m => m.id) });
      expect(requests[0]).toEqual({
        url: "https://gateway.invalid/v1/models", auth: "Bearer fake-stored-key", redirect: "error",
      });
      const edited = { ...input, id: "gw", baseUrl: "https://other.invalid" };
      await expect(svc.fetchModels(edited)).rejects.toThrow("Base URL 已改变");
      expect(requests).toHaveLength(1);
      expect(await svc.fetchModels({ ...edited, apiKey: "fake-new-key" })).toEqual({ models: ["alpha", "beta"] });
      expect(requests[1]?.auth).toBe("Bearer fake-new-key");
      expect((await svc.getStored("gw"))?.apiKey).toBe("fake-stored-key");
    } finally { db.close(); }
  });

  test("网络与正文超时会中止，鉴权、坏响应和网络失败均给出安全中文错误", async () => {
    const db = new BunSqliteDB(":memory:");
    try {
      const svc = new LlmConfigService(db, { fetchTimeoutMs: 20 });
      let signal: AbortSignal | null | undefined;
      const hanging = (async (_url, init) => {
        signal = init?.signal;
        return new Promise<Response>(() => {});
      }) as typeof fetch;
      await expect(svc.fetchModels(input, hanging)).rejects.toThrow("超时");
      expect(signal?.aborted).toBe(true);
      const cancel = new AbortController();
      const pending = svc.fetchModels(input, hanging, cancel.signal);
      cancel.abort();
      await expect(pending).rejects.toThrow("已取消");
      const stalledBody = (async () => new Response(new ReadableStream())) as unknown as typeof fetch;
      await expect(svc.fetchModels(input, stalledBody)).rejects.toThrow("超时");
      for (const [code, message] of [[401, "鉴权失败（HTTP 401）"], [500, "HTTP 500"], [200, "未返回可用"]] as const) {
        const fake = (async () => new Response("fake-secret", { status: code })) as unknown as typeof fetch;
        await expect(svc.fetchModels(input, fake)).rejects.toThrow(message);
      }
      const offline = (async () => { throw new Error("fake-secret"); }) as unknown as typeof fetch;
      await expect(svc.fetchModels(input, offline)).rejects.toThrow(/^无法连接模型端点，请检查 Base URL 和网络连接$/);
    } finally { db.close(); }
  });
});
