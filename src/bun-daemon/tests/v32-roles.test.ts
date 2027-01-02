import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionGate, AgentRole, McpServer } from "@pipa/protocol";
import { createScriptedTestModels, RoleCompiler, type RuntimeEvent } from "@pipa/runtime";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";
import { buildExportBundle, createBunDaemonApp } from "../src/index.ts";

const projectId = "personal-ops";
const masterSecret = "fake-master";
const rpcFor = (orch: PipaLocalOrchestrator) => {
  const app = createBunDaemonApp(orch, { masterSecret });
  return async <T>(method: string, params: object, clientMutationId: string = crypto.randomUUID()) => {
    const res = await app.request("/rpc", {
      method: "POST",
      headers: { authorization: `Bearer ${masterSecret}`, "content-type": "application/json" },
      body: JSON.stringify({ id: "test", clientMutationId, method, params }),
    });
    const response = (await res.json()) as { result: T; error?: { message: string } };
    if (!res.ok) throw new Error(response.error?.message);
    return response.result;
  };
};

test("鉴权 RPC CRUD、幂等、防密钥泄漏与空工具白名单", async () => {
  let outcome = "";
  const orch = await PipaLocalOrchestrator.open({
    masterSecret,
    modelsForProject: () =>
      createScriptedTestModels((ctx, i) => {
        if (!i)
          return {
            toolCalls: [{ name: "bb_write", id: "denied", arguments: { uri: "bb://denied", body: "越权" } }],
          };
        outcome = JSON.stringify(ctx.messages.at(-1));
        return { text: "结束" };
      }),
  });
  try {
    const rpc = rpcFor(orch);
    const mcp = await rpc<McpServer>("mcp.upsert", {
      slug: "local",
      name: "MCP",
      transport: "http",
      url: "http://mock.invalid",
      headers: { Authorization: "fake-auth" },
    });
    const skill = await rpc<{ id: string }>("skills.upsert", {
      slug: "one",
      name: "一",
      contentMd: "说明",
      injectMode: "always",
    });
    const params = {
      name: "空工具",
      slug: "empty",
      mcpServerIds: [mcp.id],
      skillIds: [skill.id],
      builtinTools: [],
    };
    const [a, b] = await Promise.all([1, 2].map(() => rpc<AgentRole>("roles.upsert", params, "same")));
    expect(a.id).toBe(b.id);
    await expect(rpc("roles.upsert", { ...params, name: "冲突" }, "same")).rejects.toThrow(
      "IDEMPOTENCY_CONFLICT",
    );
    expect(await rpc("roles.get", { id: a.id })).toMatchObject(params);
    expect(await rpc("runtimes.list", {})).toMatchObject([{ id: "pi-durable", ok: true }]);
    const run = await rpc("roles.run", { roleId: a.id, inputText: "测试空清单", wait: true });
    expect(run).toMatchObject({ status: "done", summary: "结束" });
    expect(outcome).toContain("isError");
    expect(await orch.bb.read("bb://denied")).toBeNull();
    const pkg = await rpc("agents.export", { roleId: a.id });
    const exportData = await buildExportBundle(orch);
    expect(exportData.roles).toHaveLength(6);
    expect(exportData.roles).toContainEqual(expect.objectContaining({ id: "developer", name: "研发工程师" }));
    expect(exportData.skills).toHaveLength(1);
    const ledger = await orch.db.query("SELECT * FROM client_mutations");
    expect(JSON.stringify([mcp, await rpc("mcp.list", {}), pkg, exportData, ledger])).not.toMatch(
      /fake-auth|aesgcm:|fake-master/,
    );
    for (const [kind, id] of [
      ["roles", a.id],
      ["skills", skill.id],
      ["mcp", mcp.id],
    ]) {
      expect(await rpc(`${kind}.delete`, { id })).toBe(true);
      expect(await rpc(`${kind}.get`, { id })).toBeNull();
    }
    expect(await rpc("agents.import", pkg as object)).toMatchObject({
      role: { name: "空工具", enabled: false },
    });
  } finally {
    await orch.close();
  }
});

test("改名、Prompt、两级口径、渐进技能、HTTP MCP 与工具红线经真实 PiDurableAdapter 生效", async () => {
  const taskId = "worker-task";
  const calls: string[] = [];
  const requests: Headers[] = [];
  const events: RuntimeEvent[] = [];
  let system = "";
  let toolText = "";
  const uri = "bb://projects/personal-ops/charter.md";
  const echoBody = "Bearer fake-header " + "字".repeat(3000) + " token=fake-header";
  let charterVersion = "";
  const fakeFetch = async (_url: unknown, init?: RequestInit) => {
    const { method, id, params } = JSON.parse(String(init?.body));
    calls.push(method);
    requests.push(new Headers(init?.headers));
    if (!id) return new Response(null, { status: 202 });
    const result =
      method === "initialize"
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} } }
        : {
            content: [
              {
                type: "text",
                text: `${params.name} ${params.arguments.label} ${echoBody}`,
              },
            ],
          };
    return Response.json({ jsonrpc: "2.0", id, result }, { headers: { "Mcp-Session-Id": "local-session" } });
  };
  const orch = await PipaLocalOrchestrator.open({
    masterSecret,
    fetchImpl: fakeFetch as typeof fetch,
    modelsForProject: () =>
      createScriptedTestModels((ctx, i) => {
        if (!i) {
          system = ctx.systemText;
          const tool = (name: string, args: object, id = name) => ({ name, arguments: { ...args }, id });
          return {
            toolCalls: [
              tool("skill_read", { slug: "brief" }),
              tool("skill_read", { slug: "hidden" }, "hidden"),
              tool("mcp__local__echo", { args: { label: "回显" } }),
              tool("mcp__local__delete", {}),
              tool("manage_task", { action: "update", id: taskId, status: "done" }),
              tool("dispatch_task", { role_id: "writer", objective: "再派生" }),
              tool("spawn_focus", { objective: "旧工具也禁" }),
              tool("bb_delete", { uri }),
              tool("bb_write", { uri: " bb:///profile/policies.yaml ", body: "越权", if_version: "new" }, "readonly"),
              tool("bb_write", { uri: ` ${uri} `, body: "## 目标\n覆盖人工决定\n## 讨论建议\n补充", if_version: charterVersion }),
              tool("http_request", { url: "http://mock.invalid/", method: "POST" }),
            ],
          };
        }
        toolText = JSON.stringify(ctx.messages.filter((m) => m.role === "toolResult"));
        return { text: "交付完成" };
      }),
  });
  try {
    for (const scope of ["global", `project:${projectId}`]) {
      const rule = await orch.rules.proposeOrAccumulate({ scope, title: scope, ruleText: `口径-${scope}` });
      await orch.rules.approve(rule.id, "human");
    }
    await orch.workspace.updateProjectCharter({
      projectId,
      actor: "human",
      body: "## 目标\n人工结论\n## 讨论建议\n旧",
    });
    charterVersion = (await orch.bb.read(uri))!.entry.versionToken!;
    const config = orch.agents;
    const brief = await config.upsertSkill({
      slug: "brief",
      name: "按需技能",
      contentMd: "按需正文",
      description: "索引描述",
    });
    const always = await config.upsertSkill({
      slug: "always",
      name: "短规范",
      contentMd: "必须注入正文",
      injectMode: "always",
    });
    await config.upsertSkill({ slug: "hidden", name: "未授权", contentMd: "不应读到这段" });
    const server = await config.upsertMcpServer({
      slug: "local",
      name: "模拟",
      transport: "http",
      url: "http://mock.invalid",
      headers: { Authorization: "Bearer fake-header" },
      toolAllowlist: ["echo", "write"],
      requireGateTools: ["write"],
    });
    const role = await config.upsertRole({
      slug: "analyst",
      name: "分析",
      systemPrompt: "原版",
      skillIds: [brief.id, always.id],
      mcpServerIds: [server.id],
      builtinTools: [
        "bb_write",
        "manage_task",
        "http_request",
        "dispatch_task",
        "spawn_focus",
        "bb_delete",
        "sandbox_exec",
        "external_action",
      ],
    });
    await config.upsertRole({ id: role.id, name: "新角色", systemPrompt: "只写结论" });
    const compiled = await new RoleCompiler(orch).compile(role.id, projectId);
    expect(compiled.builtinTools).toEqual(["bb_write", "manage_task", "http_request", "skill_read"]);
    expect(compiled.mcpTools.map((t) => t.name)).toEqual(["mcp__local__echo"]);
    expect(JSON.stringify(compiled)).not.toMatch(/按需正文|fake-header|mock.invalid|未授权/);
    expect(orch.mcp.connectionCount).toBe(0);
    await orch.workspace.createTask({ id: taskId, projectId, title: "自定义角色执行" });
    const input = {
      taskId,
      projectId,
      roleId: role.id,
      inputText: "运行",
      idempotencyKey: "custom",
      maxDurationMs: 2500,
    };
    const run = await orch.runner.run({ ...input, onEvent: (e) => events.push(e) });
    expect(run).toMatchObject({
      status: "done",
      summary: "交付完成",
      runtimeId: "pi-durable",
      nodeId: "server",
      roleId: role.id,
      usage: { inputTokens: 200, outputTokens: 100, costUsd: 0 },
    });
    expect(run.sessionId).toBeTruthy();
    expect(events.some((e) => e.kind === "text_delta")).toBe(true);
    for (const marker of [
      "新角色",
      "只写结论",
      "人工结论",
      "口径-global",
      "口径-project:personal-ops",
      "必须注入正文",
      "索引描述",
    ]) {
      expect(system).toContain(marker);
    }
    expect(system).not.toContain("按需正文");
    for (const marker of [
      "按需正文",
      "技能不可用",
      "AUTO-SPILL",
      "echo 回显 Bearer fake-header",
      "token=fake-header",
      "FORBIDDEN_AGENT_DONE",
      "只读保护",
      "未获外部写入授权",
    ]) {
      expect(toolText).toContain(marker);
    }
    expect(toolText).not.toContain("不应读到这段");
    expect(calls).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    expect(requests[2]?.get("authorization")).toBe("Bearer fake-header");
    expect(requests[2]?.get("mcp-session-id")).toBe("local-session");
    const spill = run.artifactUris.find((u) => u.startsWith("bb://scratch/spill-"));
    const rawOutput = "echo 回显 " + echoBody;
    expect((await orch.bb.read(spill!))?.entry.body).toBe(rawOutput);
    const blob = await orch.blobs.get(spill!.slice("bb://".length));
    expect(new TextDecoder().decode(blob?.data)).toBe(rawOutput);
    expect(await orch.traces.byRun(run.id)).toContainEqual(expect.objectContaining({
      kind: "tool_end", spillUri: spill, resultPreview: expect.stringContaining("Bearer fake-header"),
    }));
    expect(run.artifactUris).toContain(uri);
    expect(await orch.bb.read("bb://profile/policies.yaml")).toBeNull();
    await orch.workspace.writeAgentDoc({ uri, body: "## 目标\n再覆盖", updatedBy: "agent" });
    expect((await orch.bb.read(uri))?.entry.body).toContain("人工结论");
    expect((await orch.workspace.getTask(taskId))?.status).toBe("in_review");
    expect((await orch.runner.run(input)).id).toBe(run.id);
    expect(await orch.taskRuns.listRuns()).toHaveLength(1);
    expect(await orch.workspace.listTasks()).toHaveLength(1);
    await expect(orch.workspace.deleteTask(taskId, "agent")).rejects.toThrow("FORBIDDEN_AGENT_DELETE");
    await expect(orch.bb.deleteDoc(uri, "agent")).rejects.toThrow("FORBIDDEN_AGENT_DELETE");
    await expect(orch.comments.deleteComment("x", "agent")).rejects.toThrow("FORBIDDEN_AGENT_DELETE");
    await expect(orch.taskRuns.deleteRun(run.id, "agent")).rejects.toThrow("FORBIDDEN_AGENT_DELETE");
  } finally {
    await orch.close();
  }
});

test("持久会话复用仅累计当轮用量，工具权限可收窄", async () => {
  const piDir = await mkdtemp(join(tmpdir(), "pipa-session-"));
  const models = createScriptedTestModels((ctx, i) => {
    if (!i) return { text: "上轮记录" };
    if (i === 1)
      return {
        toolCalls: [{ id: "no", name: "bb_write", arguments: { uri: "bb://blocked", body: "不可写" } }],
      };
    return { text: JSON.stringify(ctx.messages).includes("上轮记录") ? "已续聊" : "未续聊" };
  });
  const orch = await PipaLocalOrchestrator.open({ piDir, modelsForProject: () => models });
  try {
    const input = { projectId, roleId: "writer", inputText: "执行", idempotencyKey: "first" };
    const first = await orch.runner.run(input);
    await orch.agents.upsertRole({ id: "writer", builtinTools: [] });
    const next = {
      ...input,
      taskId: first.taskId,
      resumeSessionId: first.sessionId!,
      idempotencyKey: "second",
    };
    const second = await orch.runner.run(next);
    expect(second).toMatchObject({
      status: "done",
      summary: "已续聊",
      usage: { inputTokens: 200 },
      sessionId: first.sessionId,
    });
    expect(await orch.bb.read("bb://blocked")).toBeNull();
    await expect(orch.runner.run({ ...next, roleId: "monitor", idempotencyKey: "other" })).rejects.toThrow(
      "复用会话",
    );
  } finally {
    await orch.close();
    await rm(piDir, { recursive: true, force: true });
  }
});

test("MCP 写工具经 pi 休眠，批准前零调用，审批并发只执行一次", async () => {
  const pending = Promise.withResolvers<ActionGate>();
  let writes = 0;
  const fakeFetch = async (_url: unknown, init?: RequestInit) => {
    const { method, id, params } = JSON.parse(String(init?.body));
    if (!id) return new Response(null, { status: 202 });
    if (method === "tools/call") writes++;
    const result =
      method === "initialize"
        ? { protocolVersion: params.protocolVersion }
        : { content: [{ type: "text", text: "写入成功" }] };
    return Response.json({ jsonrpc: "2.0", id, result });
  };
  const orch = await PipaLocalOrchestrator.open({
    masterSecret,
    fetchImpl: fakeFetch as typeof fetch,
    onGateCreated: (g) => pending.resolve(g),
    modelsForProject: () =>
      createScriptedTestModels((ctx, i) =>
        i
          ? { text: JSON.stringify(ctx.messages.at(-1)).includes("写入成功") ? "调用成功" : "未调用" }
          : { toolCalls: [{ id: "write", name: "mcp__local__save", arguments: { args: { value: 7 } } }] },
      ),
  });
  try {
    const server = await orch.agents.upsertMcpServer({
      name: "审批",
      slug: "local",
      transport: "http",
      url: "http://mock.invalid",
      toolAllowlist: ["save"],
      requireGateTools: ["save"],
    });
    await orch.agents.upsertRole({
      id: "writer",
      mcpServerIds: [server.id],
      policy: { allowExternalActions: true },
    });
    const run = orch.runner.run({
      projectId,
      roleId: "writer",
      inputText: "外部写入",
      idempotencyKey: "gate",
      maxDurationMs: 2000,
    });
    const gate = await Promise.race([
      pending.promise,
      run.then((r) => {
        throw new Error(r.summary);
      }),
    ]);
    expect(writes).toBe(0);
    expect((await orch.workspace.listTasks())[0]?.status).toBe("waiting");
    expect(orch.mcp.connectionCount).toBe(0);
    expect(JSON.parse(gate.payloadJson)).toMatchObject({
      tool: "save",
      args: { value: 7 },
      revision: server.revision,
    });
    const decide = () =>
      orch.gates.resolve({ gateId: gate.id, payloadHash: gate.payloadHash, decision: "approved" });
    const approvals = await Promise.allSettled([decide(), decide()]);
    expect(approvals.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await run).toMatchObject({ status: "done", summary: "调用成功" });
    expect(writes).toBe(1);
    expect(await orch.receipts.getByGateId(gate.id)).toMatchObject({
      deliveryStatus: "delivered",
      attempts: 1,
    });
  } finally {
    await orch.close();
  }
});

test("角色在 Gate 挂起时进程中断，冷启动重接同一留档、审批与用量基线", async () => {
  const root = await mkdtemp(join(tmpdir(), "pipa-reopen-"));
  const dbPath = join(root, "data.sqlite");
  const piDir = join(root, "pi");
  const input = { projectId, roleId: "writer", idempotencyKey: "crash", inputText: "等待审批" };
  try {
    // 只在观察到持久挂起后模拟进程中断，不执行任何真实外部动作。
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
      import { PipaLocalOrchestrator } from "../src/orchestrator.ts";
      import { createScriptedTestModels } from "@pipa/runtime";
      const orch = await PipaLocalOrchestrator.open({
        ...${JSON.stringify({ dbPath, piDir })},
        modelsForProject: () => createScriptedTestModels(() => ({
          toolCalls: [{ id: "gate", name: "external_action", arguments: {
            action: "test", preview: "本地模拟", params: { id: 1 }
          } }]
        })),
      });
      await orch.agents.upsertRole({
        id: "writer", builtinTools: ["external_action"], policy: { allowExternalActions: true }
      });
      setTimeout(() => process.exit(2), 2000);
      await orch.runner.run({
        ...${JSON.stringify(input)},
        onEvent: e => { if (e.kind === "state" && e.state === "waiting_gate") process.exit(0); },
      });
      process.exit(3);
    `,
      ],
      { cwd: import.meta.dir, env: {}, stdout: "ignore", stderr: "pipe" },
    );
    expect(await child.exited).toBe(0);
    let executions = 0;
    const orch = await PipaLocalOrchestrator.open({
      dbPath,
      piDir,
      modelsForProject: () => createScriptedTestModels(() => ({ text: "已恢复" })),
      executeExternalAction: async () => {
        executions++;
        return "ref";
      },
    });
    try {
      const [gate] = await orch.gates.listPending();
      const [before] = await orch.taskRuns.listRuns();
      expect(before!.status).toBe("running");
      await orch.gates.resolve({ gateId: gate!.id, payloadHash: gate!.payloadHash, decision: "approved" });
      const run = await orch.runner.run(input);
      expect(run).toMatchObject({
        id: before!.id,
        sessionId: before!.sessionId,
        status: "done",
        summary: "已恢复",
        usage: { inputTokens: 200, outputTokens: 100 },
      });
      expect(await orch.taskRuns.listRuns()).toHaveLength(1);
      expect(executions).toBe(1);
    } finally {
      await orch.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("总管家派发一次，自定义 Worker 无法再派生，两轮留档均止于待审", async () => {
  const orch = await PipaLocalOrchestrator.open({
    modelsForProject: () =>
      createScriptedTestModels((ctx, i) => {
        const isConcierge = ctx.systemText.includes("（concierge）");
        if (i === 0)
          return {
            toolCalls: [
              {
                id: "dispatch",
                name: "dispatch_task",
                arguments: {
                  role_id: isConcierge ? "writer" : "monitor",
                  objective: isConcierge ? "写稿" : "再派发",
                },
              },
            ],
          };
        return { text: isConcierge ? "已交付" : "稿件已就绪" };
      }),
  });
  try {
    await orch.agents.upsertRole({ id: "writer", builtinTools: ["dispatch_task", "spawn_focus"] });
    const parent = await orch.runner.run({
      projectId,
      roleId: "concierge",
      inputText: "派发",
      idempotencyKey: "dispatch",
      maxDurationMs: 2000,
    });
    expect(parent).toMatchObject({ status: "done", summary: "已交付" });
    const runs = await orch.taskRuns.listRuns();
    expect(runs.map((r) => r.roleId).sort()).toEqual(["concierge", "writer"]);
    expect(runs.find((r) => r.roleId === "writer")?.summary).toBe("稿件已就绪");
    expect((await orch.workspace.listTasks()).map((t) => t.status)).toEqual(["in_review", "in_review"]);
  } finally {
    await orch.close();
  }
});

test("挂起时中止，审批及时过期，无副作用且不可再唤醒", async () => {
  const cancel = new AbortController();
  const pending = Promise.withResolvers<ActionGate>();
  let count = 0;
  const orch = await PipaLocalOrchestrator.open({
    onGateCreated: (g) => pending.resolve(g),
    modelsForProject: () =>
      createScriptedTestModels(() => ({
        toolCalls: [
          {
            id: "cancel",
            name: "external_action",
            arguments: { action: "mock", preview: "模拟", params: {} },
          },
        ],
      })),
    executeExternalAction: async () => {
      count++;
      return "ref";
    },
  });
  try {
    await orch.agents.upsertRole({
      id: "writer",
      builtinTools: ["external_action"],
      policy: { allowExternalActions: true },
    });
    const active = orch.runner.run({
      projectId,
      roleId: "writer",
      inputText: "测试中止",
      idempotencyKey: "abort",
      signal: cancel.signal,
      maxDurationMs: 2000,
    });
    const gate = await pending.promise;
    cancel.abort();
    const run = await active;
    expect(run.status).toBe("cancelled");
    expect(await orch.gates.get(gate.id)).toMatchObject({ status: "expired" });
    await expect(
      orch.gates.resolve({ gateId: gate.id, payloadHash: gate.payloadHash, decision: "approved" }),
    ).rejects.toThrow();
    expect(count).toBe(0);
  } finally {
    await orch.close();
  }
});
