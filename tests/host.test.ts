import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Host, sessionContextUsage } from "../src/host.ts";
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
    const host = await Host.create(join(root, "pipa"), models);
    await host.modelRuntime.setRuntimeApiKey(model.provider, "isolated-test-fixture");
    const observed: unknown[] = [];
    session = await host.open({
      role: { name: "router", description: "fixture", instructions: "fixture", tools: ["edit"], model: `${model.provider}/${model.id}`, skills: [], mcp: [], maxMinutes: 1, prompt: "append", allowDone: false },
      cwd: vault, tools: [], files: { vault, validateWrite: (path, content) => {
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
    await session.prompt("跑测试脚本");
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
