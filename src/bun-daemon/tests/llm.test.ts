import { expect, spyOn, test } from "bun:test";
import type { ExecutionChunk } from "@pipa/protocol";
import { createScriptedTestModels } from "@pipa/runtime";
import { createBunDaemonApp } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

test("llm RPC 只读拉取模型，编辑保留密钥，热切换覆盖已打开的独立线程并尊重角色模型", async () => {
  const masterSecret = "test-only-master";
  const orch = await PipaLocalOrchestrator.open({ masterSecret });
  const auth: (string | null)[] = [];
  const app = createBunDaemonApp(orch, {
    masterSecret,
    fetchImpl: (async (_url, init) => {
      auth.push(new Headers(init?.headers).get("authorization"));
      return Response.json({ data: [{ id: "org/a" }, { id: "org/b" }] });
    }) as typeof fetch,
  });
  const rpc = async (method: string, params: unknown) => {
    const res = await app.request("/rpc", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + masterSecret },
      body: JSON.stringify({ id: crypto.randomUUID(), method, params,
        clientMutationId: method === "llm.fetchModels" ? undefined : crypto.randomUUID() }),
    });
    const body = await res.json() as { ok: boolean; result: unknown; error?: { message: string } };
    if (!body.ok) throw new Error(body.error?.message);
    expect(JSON.stringify(body.result)).not.toContain("fake-stored-key");
    return body.result;
  };
  try {
    const provider = { id: "gw", baseUrl: "https://test.invalid/v1", protocol: "openai-responses" };
    const config = { ...provider, name: "聚合网关", models: ["org/a", "org/b"], defaultModel: "org/a" };
    await rpc("llm.upsert", { ...config, apiKey: "fake-stored-key" });
    const lead = await orch.agents.upsertRole({ name: "专属主管", slug: "pinned", modelRef: "gw/org/a" });
    await orch.workspace.createProject({ id: "fixed", slug: "fixed", title: "独立模型", leadRoleId: lead.id });
    const open = async (id: string) => {
      const [thread] = await orch.chat.list(`project:${id}`);
      // 只打开真实会话，绝不向配置的模型提交请求。
      const unit = await orch["threadSession"](thread!);
      return spyOn(unit.runtime, "setDefaultModel");
    };
    const project = await open("personal-ops");
    const pinned = await open("fixed");
    await rpc("llm.upsert", { ...config, name: "改名", apiKey: "" });
    expect(project).toHaveBeenCalledWith({ provider: "gw", modelId: "org/a" });
    expect(await rpc("llm.fetchModels", provider)).toEqual({ models: ["org/a", "org/b"] });
    expect(auth).toEqual(["Bearer fake-stored-key"]);
    const concierge = spyOn((await orch.getConcierge()).runtime, "setDefaultModel");
    await rpc("llm.setDefault", { providerId: "gw", model: "org/b" });
    expect(concierge).toHaveBeenCalledWith({ provider: "gw", modelId: "org/b" });
    expect(project).toHaveBeenCalledWith({ provider: "gw", modelId: "org/b" });
    expect(pinned).not.toHaveBeenCalled();

    // 总管家固定模型也不能阻断其他主管的默认模型更新。
    const custom = await orch.agents.upsertRole({ name: "跟随默认", slug: "follow-default" });
    await orch.workspace.createProject({ id: "follow", slug: "follow", title: "跟随默认", leadRoleId: custom.id });
    const following = await open("follow");
    await orch.agents.upsertRole({ id: (await orch.getConcierge()).roleId, modelRef: "gw/org/b" });
    await orch.reloadConciergeConfig();
    await rpc("llm.setDefault", { providerId: "gw", model: "org/a" });
    expect(following).toHaveBeenCalledWith({ provider: "gw", modelId: "org/a" });
    expect(concierge).toHaveBeenCalledTimes(1);
    expect(pinned).not.toHaveBeenCalled();
  } finally { await orch.close(); }
});

test("真实 pi 重试进入实时流和历史，退避期间仍可中止且日志不含原文", async () => {
  const error = "504 upstream timeout\nBearer fake-private-value";
  const orch = await PipaLocalOrchestrator.open({
    modelsForProject: () => createScriptedTestModels(() => ({ errorMessage: error })),
  });
  const log = spyOn(console, "warn").mockImplementation(() => {});
  const ready = Promise.withResolvers<void>();
  const events: ExecutionChunk[] = [];
  const unsub = orch.traces.subscribe((_target, event) => {
    events.push(event);
    if (event.kind === "retry") ready.resolve();
  });
  try {
    const threadId = "concierge";
    const turnId = "retry-test";
    const turn = orch.sendChat({ threadId, turnId, text: "离线重试", wait: true });
    await Promise.race([ready.promise, turn.then(() => { throw new Error("未收到实时重试帧"); })]);
    expect(await orch.abortChat(threadId)).toEqual({ aborted: true });
    expect((await turn).status).toBe("unanswered");
    const retries = events.filter(e => e.kind === "retry");
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({ attempt: 1, error });
    expect(retries[0]!.retryAt).toBeGreaterThan(retries[0]!.retryFrom);
    const history = await orch.traces.byTurn(threadId, turnId);
    expect(history.filter(s => s.kind === "retry")).toMatchObject(retries);
    expect(events.at(-1)).toMatchObject({ kind: "finished", status: "cancelled" });
    expect(log.mock.calls.filter(line => String(line).includes("第 1 次重试"))).toHaveLength(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain("fake-private-value");
  } finally {
    unsub();
    log.mockRestore();
    await orch.close();
  }
});
