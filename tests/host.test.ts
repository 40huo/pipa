import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Host, saveProviderApiKey, sessionContextUsage } from "../src/host.ts";
import { runGuard, sameTaskMeta } from "../src/kernel.ts";
import { createNote } from "../src/vault.ts";

test("pi 1.6 的真实批量 edit 契约：只允许保留 frontmatter 的修改", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-sdk-"));
  const vault = join(root, "vault");
  const models = join(root, "models");
  const path = "50-Tasks/T-20261125-01.md";
  const model = getModel("openai", "gpt-4o-mini");
  let session;
  try {
    mkdirSync(models);
    createNote(join(vault, path), { id: "T-20261125-01", status: "ready" }, "## 摘要\n\n原来的正文\n");
    const prompts = join(vault, "90-Meta", "prompts");
    mkdirSync(prompts, { recursive: true });
    writeFileSync(join(prompts, "status.md"), "---\ndescription: 模板测试\n---\n执行模板 $ARGUMENTS");
    writeFileSync(join(prompts, "pipa:custom.md"), "自定义模板 $ARGUMENTS");
    const host = await Host.create(join(root, "pipa"), models);
    await host.modelRuntime.setRuntimeApiKey(model.provider, "isolated-test-fixture");
    const observed: unknown[] = [];
    session = await host.open({
      role: { name: "router", description: "fixture", instructions: "fixture", tools: ["edit"], model: `${model.provider}/${model.id}`, skills: [], mcp: [], maxMinutes: 1, prompt: "append", allowDone: false },
      cwd: vault, tools: [], promptTemplatePaths: [prompts], files: { vault, validateWrite: (path, content) => {
        if (!sameTaskMeta(readFileSync(path, "utf8"), content)) throw new Error("不允许修改任务属性");
      } }, sessionManager: SessionManager.inMemory(vault),
      guard: async (event) => { observed.push(event.input.edits); return runGuard("router", undefined, { vault, cwd: vault }, event); },
      onEvent: () => {},
    });
    let turn = 0;
    session.agent.streamFunction = () => {
      const stream = createAssistantMessageEventStream();
      const n = turn++;
      const edits = n === 0
        ? [{ oldText: "原来的正文", newText: "不应落盘" }, { oldText: "status: ready", newText: "status: blocked" }]
        : [{ oldText: "原来的正文", newText: "通过 SDK 写入的正文" }];
      const response: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        content: n < 2 ? [{ type: "toolCall", id: `fixture-${n}`, name: "edit", arguments: { path, edits } }] : [{ type: "text", text: "结束" }],
        stopReason: n < 2 ? "toolUse" : "stop",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      stream.push({ type: "done", reason: n < 2 ? "toolUse" : "stop", message: response });
      stream.end();
      return stream;
    };
    expect(session.promptTemplates.map((prompt) => prompt.name).sort()).toEqual(["pipa:custom", "pipa:status"]);
    await session.prompt("/pipa:status 跑测试脚本");
    expect(session.messages.some((message) => message.role === "user" && JSON.stringify(message).includes("执行模板 跑测试脚本"))).toBe(true);
    expect(observed).toHaveLength(2);
    const results = session.messages.filter((m) => m.role === "toolResult");
    expect(results.map((m) => m.isError)).toEqual([true, false]);
    const content = readFileSync(join(vault, path), "utf8");
    expect(content).toContain("status: ready");
    expect(content).toContain("通过 SDK 写入的正文");
    expect(content).not.toContain("不应落盘");
  } finally {
    session?.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});


test("上下文占用投影只读透传 pi 的 ContextUsage，并容忍旧会话缺少该方法", () => {
  const session = { getContextUsage: () => ({ tokens: 48_200, contextWindow: 128_000, percent: 37.65625 }) }
  expect(sessionContextUsage(session as never)).toEqual({ tokens: 48_200, contextWindow: 128_000, percent: 37.65625 })
  expect(sessionContextUsage({} as never)).toBeUndefined()
  expect(sessionContextUsage({ getContextUsage: () => undefined } as never)).toBeUndefined()
})

test("Router 的安全 grep / find 只查 vault 内普通文件，跳过隐藏目录与符号链接", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-sdk-search-"));
  const vault = join(root, "vault");
  const models = join(root, "models");
  const outside = join(root, "outside.md");
  const model = getModel("openai", "gpt-4o-mini");
  let session;
  try {
    mkdirSync(models);
    mkdirSync(join(vault, ".obsidian"), { recursive: true });
    mkdirSync(join(vault, "50-Tasks"), { recursive: true });
    writeFileSync(outside, "NEEDLE_OUTSIDE_SYMLINK\n");
    writeFileSync(join(vault, ".obsidian", "secret.md"), "NEEDLE_HIDDEN_DIR\n");
    writeFileSync(join(vault, ".env"), "NEEDLE_DOTFILE\n");
    createNote(join(vault, "50-Tasks", "T-20261125-01.md"), { id: "T-20261125-01", status: "ready" }, "## 摘要\n\nNEEDLE_VISIBLE_NOTE\n");
    symlinkSync(outside, join(vault, "50-Tasks", "link.md"));

    const host = await Host.create(join(root, "pipa"), models);
    await host.modelRuntime.setRuntimeApiKey(model.provider, "isolated-test-fixture");
    session = await host.open({
      role: { name: "router", description: "fixture", instructions: "fixture", tools: ["grep", "find"], model: `${model.provider}/${model.id}`, skills: [], mcp: [], maxMinutes: 1, prompt: "append", allowDone: false },
      cwd: vault,
      tools: [],
      files: { vault, validateWrite: () => {} },
      sessionManager: SessionManager.inMemory(vault),
      guard: async (event) => runGuard("router", undefined, { vault, cwd: vault }, event),
      onEvent: () => {},
    });

    let turn = 0;
    session.agent.streamFunction = () => {
      const stream = createAssistantMessageEventStream();
      const n = turn++;
      const calls = [
        [{ type: "toolCall" as const, id: "c-find", name: "find", arguments: { pattern: "*.md" } }],
        [{ type: "toolCall" as const, id: "c-grep", name: "grep", arguments: { pattern: "NEEDLE_" } }],
      ];
      const response: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        content: n < calls.length ? calls[n] : [{ type: "text", text: "完成" }],
        stopReason: n < calls.length ? "toolUse" : "stop",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      stream.push({ type: "done", reason: n < calls.length ? "toolUse" : "stop", message: response });
      stream.end();
      return stream;
    };

    await session.prompt("检索测试");
    const results = session.messages.filter((m) => m.role === "toolResult");
    expect(results).toHaveLength(2);
    const findText = (results[0].content[0] as { text: string }).text;
    const grepText = (results[1].content[0] as { text: string }).text;
    expect(findText).toContain("50-Tasks/T-20261125-01.md");
    expect(findText).not.toContain(".obsidian");
    expect(findText).not.toContain("link.md");
    expect(grepText).toContain("NEEDLE_VISIBLE_NOTE");
    expect(grepText).not.toContain("NEEDLE_HIDDEN_DIR");
    expect(grepText).not.toContain("NEEDLE_DOTFILE");
    expect(grepText).not.toContain("NEEDLE_OUTSIDE_SYMLINK");
  } finally {
    session?.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("零污染隔离：Host.create 与写入凭证绝不创建或修改用户的 ~/.pi/agent 目录", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-zero-pollute-"));
  const runtimeDir = join(root, "vault", ".pipa");
  const fakePiDir = join(root, "user-pi-agent");
  try {
    mkdirSync(fakePiDir, { recursive: true });
    // 1. 用户目录为空时：创建 Host 并写入凭证（运行期 key + 本地 auth.json），用户目录仍为空。
    const host1 = await Host.create(runtimeDir, fakePiDir);
    await host1.modelRuntime.setRuntimeApiKey("openai", "pipa-only-key");
    saveProviderApiKey(runtimeDir, "anthropic", "sk-ant-pipa-only");
    expect(readdirSync(fakePiDir)).toEqual([]);
    const localAuth = join(runtimeDir, "pi-agent", "auth.json");
    expect(statSync(localAuth).mode & 0o777).toBe(0o600);
    expect(readFileSync(localAuth, "utf8")).toContain("sk-ant-pipa-only");
    expect((await host1.modelRuntime.getAuth("openai"))?.auth.apiKey).toBe("pipa-only-key");
    // 通过 CredentialStore.modify（如 OAuth refresh）只会写 runtimeDir 的 auth.json，不碰 fakePiDir。
    const host1Refresh = await Host.create(runtimeDir, fakePiDir);
    expect((await host1Refresh.modelRuntime.getAuth("anthropic"))?.auth.apiKey).toBe("sk-ant-pipa-only");
    expect(readdirSync(fakePiDir)).toEqual([]);

    // 2. 用户目录已有 auth.json 时：可只读回退，而本地修改仍只写 runtimeDir。
    const userAuthPath = join(fakePiDir, "auth.json");
    const originalUserAuth = JSON.stringify({ google: { type: "api_key", key: "user-google-key" } });
    writeFileSync(userAuthPath, originalUserAuth);
    const host2 = await Host.create(join(root, "vault2", ".pipa"), fakePiDir);
    const resolved = await host2.modelRuntime.getAuth("google");
    expect(resolved?.auth.apiKey).toBe("user-google-key");
    await host2.modelRuntime.setRuntimeApiKey("openai", "isolated-key-2");
    expect(readFileSync(userAuthPath, "utf8")).toBe(originalUserAuth);
    expect(readdirSync(fakePiDir)).toEqual(["auth.json"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("AGENTS.md 硬约束 #2：src/ 下除 host.ts 外没有任何文件直接导入 @earendil-works/pi-*", () => {
  const srcRoot = join(import.meta.dir, "..", "src");
  const violations: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts") && full !== join(srcRoot, "host.ts")) {
        const text = readFileSync(full, "utf8");
        if (/@earendil-works\/pi-/.test(text)) violations.push(full);
      }
    }
  };
  walk(srcRoot);
  expect(violations).toEqual([]);
});
