import { expect, test } from "bun:test";
import { BunSqliteDB, MemoryBlobStore } from "@pipa/platform/bun";
import {
  ActionGateService,
  AgentConfigService,
  applyCoreMigrations,
  ExecutionReceiptService,
  UnifiedBlackboard,
} from "@pipa/core";
import { McpClientManager, mcpPayload, type McpCall } from "../src/index.ts";

function services(db: BunSqliteDB) {
  return {
    agents: new AgentConfigService(db, "fake-master"),
    receipts: new ExecutionReceiptService(db),
    blobs: new MemoryBlobStore(),
    bb: new UnifiedBlackboard(db),
  };
}

test("MCP stdio 懒连接，按 id 复用，空闲回收，撤权立即生效", async () => {
  const db = new BunSqliteDB();
  await applyCoreMigrations(db);
  const deps = services(db);
  const manager = new McpClientManager({ ...deps, idleMs: 25, timeoutMs: 1500 });
  try {
    const script = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      let count = 0;
      rl.on("line", line => {
        const { id, method, params } = JSON.parse(line);
        if (!id) return;
        const result = method === "initialize" ? { protocolVersion: params.protocolVersion } :
          { content: [{ type: "text", text: [++count, params.arguments.q, process.env.MOCK].join(":") }] };
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });
    `;
    const server = await deps.agents.upsertMcpServer({
      slug: "local",
      name: "测试",
      transport: "stdio",
      command: process.execPath,
      args: ["-e", script],
      env: { MOCK: "mock-secret" },
      toolAllowlist: ["echo"],
    });
    const call: McpCall = {
      binding: {
        serverId: server.id,
        tool: "echo",
        name: "mcp__local__echo",
        revision: server.revision,
        requireGate: false,
      },
      runId: "run",
      args: { q: "代号" },
    };
    await expect(
      manager.callTool({ ...call, binding: { ...call.binding, tool: "unbound" } }),
    ).rejects.toThrow("授权");
    expect(manager.connectionCount).toBe(0);
    const results = await Promise.all([
      manager.callTool(call),
      manager.callTool({ ...call, args: { q: "乙" } }),
    ]);
    expect(results.map((r) => r.text.split(":")[0]).sort()).toEqual(["1", "2"]);
    expect(results[0]?.text).toMatch(/^[12]:代号:mock-secret$/);
    expect(results[1]?.text).toMatch(/^[12]:乙:mock-secret$/);
    expect(manager.connectionCount).toBe(1);
    await Bun.sleep(60);
    expect(manager.connectionCount).toBe(0);
    await deps.agents.upsertMcpServer({ id: server.id, toolAllowlist: [] });
    await expect(manager.callTool(call)).rejects.toThrow("授权");
    expect(manager.connectionCount).toBe(0);
  } finally {
    manager.close();
    db.close();
  }
});

test("MCP 审批绑定参数，超时回执 unknown_halt，重放零重发", async () => {
  const db = new BunSqliteDB();
  await applyCoreMigrations(db);
  const deps = services(db);
  const gates = new ActionGateService(db);
  let count = 0;
  const mock = async (_url: unknown, init?: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    if (method === "initialize")
      return Response.json({ jsonrpc: "2.0", id, result: { protocolVersion: params.protocolVersion } });
    if (!id) return new Response(null, { status: 202 });
    count++;
    return new Promise<Response>((_, reject) =>
      init?.signal?.addEventListener("abort", () => reject(new Error("模拟断连"))),
    );
  };
  const manager = new McpClientManager({ ...deps, fetchImpl: mock as typeof fetch, timeoutMs: 35 });
  try {
    const server = await deps.agents.upsertMcpServer({
      slug: "mock",
      name: "测试",
      transport: "http",
      url: "https://mock.invalid",
      toolAllowlist: ["send"],
      requireGateTools: ["send"],
    });
    const call: McpCall = {
      binding: {
        serverId: server.id,
        revision: server.revision,
        name: "mcp__mock__send",
        tool: "send",
        requireGate: true,
      },
      runId: "run",
      args: { msg: "已确认" },
    };
    await expect(manager.callTool(call)).rejects.toThrow("Action Gate");
    await expect(
      manager.callTool({ ...call, binding: { ...call.binding, requireGate: false } }),
    ).rejects.toThrow("授权");
    const gate = await gates.create({
      projectId: "p",
      focusId: "run:run",
      title: "发送",
      kind: "approve",
      preview: "模拟",
      payload: mcpPayload(call),
    });
    call.gateId = gate.id;
    await expect(manager.callTool(call)).rejects.toThrow("RECEIPT_GATE_NOT_APPROVED");
    await gates.resolve({ gateId: gate.id, payloadHash: gate.payloadHash, decision: "approved" });
    await expect(manager.callTool({ ...call, args: { msg: "换参" } })).rejects.toThrow(
      "RECEIPT_HASH_MISMATCH",
    );
    expect(count).toBe(0);
    expect((await manager.callTool(call)).text).toContain("unknown_halt");
    expect((await manager.callTool(call)).text).toContain("未重发");
    expect(await deps.receipts.getByGateId(gate.id)).toMatchObject({
      attempts: 1,
      deliveryStatus: "unknown_halt",
    });
    expect(manager.connectionCount).toBe(0);
    expect(count).toBe(1);
  } finally {
    manager.close();
    db.close();
  }
});
