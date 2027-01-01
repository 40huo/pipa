import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseAcpConfig, RoleCompiler, type RuntimeEvent } from "@pipa/runtime";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

const projectId = "personal-ops";
const request = {
  roleId: "writer",
  projectId,
  inputText: "红线",
  idempotencyKey: "acp",
  maxDurationMs: 3500,
};
const policy = { allowShell: true, allowedWorkdirs: ["work"], allowExternalActions: true };
const env = { ONLY_FAKE: "yes", UNLISTED: "no", PIPA_MASTER_SECRET: "fake-secret" };
const runtime = {
  command: process.execPath,
  args: [join(import.meta.dir, "fixtures/fake-acp.ts")],
  env: ["ONLY_FAKE"],
};
const config = (dir: string) => ({ workdirs: { work: dir }, runtimes: { "acp:fake": runtime } });

async function setup(dir: string, gateWaitMs?: number, dbPath?: string) {
  const orch = await PipaLocalOrchestrator.open({
    dbPath,
    gateWaitMs,
    acp: await parseAcpConfig(config(dir), env),
  });
  await orch.agents.upsertRole({
    id: "writer",
    runtimeId: "acp:fake",
    policy,
    builtinTools: ["bb_read", "bb_search", "bb_write", "manage_task", "external_action"],
  });
  return orch;
}

async function waitUntil<T>(fn: () => T | Promise<T>) {
  const end = performance.now() + 3000;
  do {
    const value = await fn();
    if (value) return value;
    await Bun.sleep(10);
  } while (performance.now() < end);
  throw new Error("测试等待超时");
}

test("stdio ACP → stdio MCP → Bridge 真实路径拦截越权、保护人工段落、记录产物和用量", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acp-"));
  const orch = await setup(dir);
  try {
    await orch.workspace.updateProjectCharter({
      projectId,
      body: "## 目标\n人工决定\n## 讨论\n旧",
      actor: "human",
    });
    const events: RuntimeEvent[] = [];
    const run = await orch.runner.run({ ...request, onEvent: (e) => events.push(e) });
    expect(run).toMatchObject({
      status: "done",
      sessionId: "acp-test-session",
      summary: "部分文本拒拒拒拒拒拒拒允允允允允",
      artifactUris: ["bb://projects/personal-ops/test.md"],
      usage: { costUsd: 0.2, inputTokens: 9, outputTokens: 5 },
    });
    expect(events.map((e) => e.kind)).toEqual([
      "state",
      "thinking_delta",
      "tool_start",
      "tool_end",
      "usage",
      "text_delta",
      "text_delta",
      "usage",
      "finished",
    ]);
    const traces = await orch.traces.byRun(run.id);
    expect(traces.some(t => t.kind === "thinking" && t.text === "思考")).toBeTrue();
    expect(traces.find(t => t.kind === "tool_start" && t.callId === "x")).toMatchObject({
      argsJson: JSON.stringify({ path: "demo.md", headers: { authorization: "Bearer fake-acp-value" } }),
    });
    expect(traces.find(t => t.kind === "tool_end" && t.callId === "x")).toMatchObject({
      durationMs: 42, resultPreview: JSON.stringify({ body: "模拟工具结果", secret: "fake-acp-value" }),
    });
    expect(traces.some(t => t.kind === "tool_start" && t.toolName === "bb_write")).toBeTrue();
    expect(traces.some(t => t.kind === "tool_end" && !t.ok && t.errorText)).toBeTrue();
    expect((await orch.workspace.getTask(run.taskId))?.status).toBe("in_review");
    const body = (await orch.bb.read("bb://projects/personal-ops/charter.md"))?.entry.body;
    expect(body).toContain("人工决定");
    expect(body).toContain("新进度");
    expect(body).not.toContain("擅改");
    const next = await orch.runner.run({
      ...request,
      inputText: "继续",
      taskId: run.taskId,
      resumeSessionId: run.sessionId!,
      idempotencyKey: "resume",
    });
    expect(next.status).toBe("done");
    expect(await readFile(join(dir, "trace"), "utf8")).toContain("initialize\nsession/load\nsession/prompt");
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("ACP 异常断流、超时和人工中止保留部分文本，取消走 session/cancel", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acp-"));
  const orch = await setup(dir);
  try {
    const failed = await orch.runner.run({ ...request, inputText: "断流" });
    expect(failed.status).toBe("failed");
    expect(failed.summary).toContain("部分文本");
    for (const key of ["timeout", "abort"]) {
      const abort = new AbortController();
      const run = await orch.runner.run({
        ...request,
        inputText: "挂起",
        idempotencyKey: key,
        maxDurationMs: 600,
        signal: abort.signal,
        onEvent: (e) => {
          if (key === "abort" && e.kind === "text_delta") abort.abort();
        },
      });
      expect(run.status).toBe("cancelled");
      expect(run.summary).toContain("部分文本");
      expect(run.endedAt).not.toBeNull();
    }
    expect((await readFile(join(dir, "trace"), "utf8")).match(/session\/cancel/g)).toHaveLength(2);
    expect(await orch.taskRuns.listRuns({ status: "running" })).toHaveLength(0);
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("短审批原会话恢复，错哈希不释放，超长审批重启后从 Outbox 只续跑一次", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acp-"));
  const dbPath = join(dir, "test.sqlite");
  let orch = await setup(dir, 1000, dbPath);
  try {
    const short = orch.runner.run({ ...request, inputText: "审批" });
    const gate = await waitUntil(async () => (await orch.gates.listPending())[0]);
    await expect(
      orch.gates.resolve({ gateId: gate.id, decision: "approved", payloadHash: "fake" }),
    ).rejects.toThrow("GATE_HASH");
    await orch.gates.resolve({ gateId: gate.id, decision: "approved", payloadHash: gate.payloadHash });
    const completed = await short;
    expect(completed.summary).toContain("verifiedPayload");
    expect(completed.status).toBe("done");
    await orch.close();
    orch = await setup(dir, 35, dbPath);
    const paused = await orch.runner.run({ ...request, inputText: "审批", idempotencyKey: "long" });
    expect(paused.status).toBe("retried");
    expect((await orch.workspace.getTask(paused.taskId))?.status).toBe("waiting");
    const [pending] = await orch.gates.listPending();
    expect(pending!.focusId).toBe(`run:${paused.id}`);
    await orch.close();
    orch = await setup(dir, 35, dbPath);
    expect(
      (await orch.outbox.listAll("pending")).filter((x) => x.eventType === "runtime.retry"),
    ).toHaveLength(1);
    await orch.gates.resolve({
      gateId: pending!.id,
      decision: "approved",
      payloadHash: pending!.payloadHash,
    });
    await orch.waitAllIdle();
    await orch.drainOutbox();
    const runs = await orch.taskRuns.listRuns({ taskId: paused.taskId });
    expect(runs).toHaveLength(2);
    expect(runs[1]!.summary).toContain("已验证续跑");
    expect(runs[1]!.status).toBe("done");
    expect(await orch.outbox.listAll("pending")).toHaveLength(0);
    const rejected = await orch.runner.run({ ...request, inputText: "审批", idempotencyKey: "reject" });
    const [other] = await orch.gates.listPending();
    await orch.gates.resolve({ gateId: other!.id, decision: "rejected", payloadHash: other!.payloadHash });
    await orch.waitAllIdle();
    expect(await orch.taskRuns.listRuns({ taskId: rejected.taskId })).toHaveLength(1);
    const cancelled = await orch.runner.run({ ...request, inputText: "审批", idempotencyKey: "cancel" });
    const [abandoned] = await orch.gates.listPending();
    await orch.workspace.updateTask(cancelled.taskId, { status: "cancelled" });
    expect((await orch.gates.get(abandoned!.id))?.status).toBe("expired");
    await orch.workspace.updateTask(cancelled.taskId, { status: "waiting" });
    expect(await orch.outbox.listAll("pending")).toHaveLength(0);
    expect(await orch.taskRuns.listRuns({ taskId: cancelled.taskId })).toHaveLength(1);
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("本机 WebSocket ACP 正常流式结束，忽略其他会话并拒绝原生权限", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acp-"));
  let denied = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, server) {
      if (!server.upgrade(req)) return new Response(null, { status: 400 });
    },
    websocket: {
      message(ws, body) {
        const { method, id, result } = JSON.parse(String(body));
        const send = (data: object) => ws.send(JSON.stringify({ jsonrpc: "2.0", ...data }));
        if (method === "initialize") send({ id, result: { protocolVersion: 1 } });
        if (method === "session/new") send({ id, result: { sessionId: "ws" } });
        if (method === "session/prompt") {
          for (const sessionId of ["other", "ws"])
            send({
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: sessionId },
                },
              },
            });
          send({ id: "permission", method: "session/request_permission", params: {} });
        }
        if (id === "permission") {
          denied = result.outcome.outcome === "cancelled";
          send({ id: 3, result: { stopReason: "end_turn" } });
        }
      },
    },
  });
  const acp = await parseAcpConfig(
    { workdirs: { work: dir }, runtimes: { "acp:ws": { url: `ws://127.0.0.1:${server.port}` } } },
    {},
  );
  const orch = await PipaLocalOrchestrator.open({ acp });
  try {
    await orch.agents.upsertRole({ id: "writer", runtimeId: "acp:ws", policy });
    expect(await orch.runner.run(request)).toMatchObject({ status: "done", summary: "ws" });
    expect(denied).toBeTrue();
  } finally {
    await server.stop(true);
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Run 短令牌不能跨轮使用或出现在工具参数里，重放不重复写入，结束后撤权", async () => {
  const orch = await PipaLocalOrchestrator.open();
  try {
    const taskA = await orch.workspace.createTask({ title: "令牌 A", projectId });
    const taskB = await orch.workspace.createTask({ title: "令牌 B", projectId });
    const role = await new RoleCompiler(orch).compile("writer", projectId, ["bb_write"]);
    const open = async (taskId: string) => {
      const run = await orch.taskRuns.startRun({ projectId, taskId, requestText: "令牌" });
      const lease = orch.bridge.open(
        {
          runId: run.id,
          role,
          projectId,
          inputText: "",
          idempotencyKey: run.id,
          maxDurationMs: 5000,
          maxCostUsd: 1,
        },
        new AbortController().signal,
        () => {},
      );
      return { run, lease };
    };
    const a = await open(taskA.id),
      b = await open(taskB.id);
    const rpc = (body: string) => ({
      jsonrpc: "2.0",
      method: "tools/call",
      id: 5,
      params: { name: "bb_write", arguments: { uri: "bb://once", body, if_version: "new" } },
    });
    await expect(b.lease.request(a.lease.token, rpc("越权"))).rejects.toThrow("令牌");
    await expect(a.lease.request(a.lease.token, rpc(a.lease.token))).rejects.toThrow("令牌");
    const list = await a.lease.request(a.lease.token, { jsonrpc: "2.0", method: "tools/list", id: 4 });
    expect(JSON.stringify(list)).not.toContain("bb_read");
    await Promise.all([1, 2].map(() => a.lease.request(a.lease.token, rpc("只写一次"))));
    await expect(a.lease.request(a.lease.token, rpc("换参"))).rejects.toThrow("编号冲突");
    expect((await orch.bb.read("bb://once"))?.entry.rev).toBe(1);
    a.lease.close();
    await expect(a.lease.request(a.lease.token, rpc("越权"))).rejects.toThrow("令牌");
    await orch.taskRuns.finishRun(b.run.id, { status: "failed" });
    await expect(b.lease.request(b.lease.token, rpc("越权"))).rejects.toThrow("令牌");
    b.lease.close();
    await orch.taskRuns.finishRun(a.run.id, { status: "cancelled" });
  } finally {
    await orch.close();
  }
});

test("受控 MCP 写工具长暂停后仅用原审批领权，未知回执不重复发送", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acp-"));
  let calls = 0;
  const fakeFetch = async (_: unknown, init?: RequestInit) => {
    const { method, id, params } = JSON.parse(String(init?.body));
    if (!id) return new Response(null, { status: 202 });
    if (method === "tools/call") {
      calls++;
      throw new Error("模拟响应丢失");
    }
    return Response.json({ jsonrpc: "2.0", id, result: { protocolVersion: params.protocolVersion } });
  };
  const orch = await PipaLocalOrchestrator.open({
    masterSecret: "fake",
    acp: await parseAcpConfig(config(dir), env),
    gateWaitMs: 40,
    fetchImpl: fakeFetch as typeof fetch,
  });
  try {
    const server = await orch.agents.upsertMcpServer({
      slug: "fake",
      name: "本地模拟",
      transport: "http",
      url: "http://mock.invalid",
      toolAllowlist: ["save"],
      requireGateTools: ["save"],
    });
    await orch.agents.upsertRole({
      id: "writer",
      runtimeId: "acp:fake",
      policy,
      builtinTools: [],
      mcpServerIds: [server.id],
    });
    const run = await orch.runner.run({ ...request, inputText: "调用上游写工具" });
    expect(run.status).toBe("retried");
    const [gate] = await orch.gates.listPending();
    expect(calls).toBe(0);
    const decide = () =>
      orch.gates.resolve({ gateId: gate!.id, decision: "approved", payloadHash: gate!.payloadHash });
    const approvals = await Promise.allSettled([decide(), decide()]);
    expect(approvals.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    await orch.waitAllIdle();
    await orch.drainOutbox();
    expect(await orch.receipts.getByGateId(gate!.id)).toMatchObject({
      deliveryStatus: "unknown_halt",
      attempts: 1,
    });
    expect(calls).toBe(1);
    const runs = await orch.taskRuns.listRuns({ taskId: run.taskId });
    expect(runs).toHaveLength(2);
    expect(runs[1]!.summary).toContain("unknown_halt");
    expect(await orch.gates.listPending()).toHaveLength(0);
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});
