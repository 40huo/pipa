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
