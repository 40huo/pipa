import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunSandboxHost, BunSqliteDB, MemoryAlarmHost, MemoryBlobStore } from "@pipa/platform/bun";
import {
  ActionGateService,
  AgentConfigService,
  AlarmMultiplexer,
  applyCoreMigrations,
  ExecutionReceiptService,
  ReviewRuleService,
  TaskRunService,
  UnifiedBlackboard,
  UrlWatchService,
  WorkspaceService,
} from "@pipa/core";
import {
  createScriptedTestModels,
  DEFAULT_MCP_TOOL_SEARCH_THRESHOLD,
  FAKE_MODEL_REF,
  formatMcpCatalogSummary,
  McpBridge,
  McpClientManager,
  MemoryStorage,
  PiDurableAdapter,
  PipaFocusRuntime,
  RoleCompiler,
  RuntimeRegistry,
  RuntimeRunner,
  searchMcpTools,
  type McpToolBinding,
} from "../src/index.ts";

function makeBindings(count: number, serverSlug = "srv", serverName = "测试服务"): McpToolBinding[] {
  return Array.from({ length: count }, (_, idx) => ({
    serverId: `id-${serverSlug}`,
    serverSlug,
    serverName,
    revision: "rev-1",
    tool: `action_${idx + 1}`,
    name: `mcp__${serverSlug}__action_${idx + 1}`,
    description: `来自 ${serverName} 的工具 ${idx + 1}`,
    requireGate: false,
  }));
}

async function waitForPendingGates(gates: ActionGateService, expected: number) {
  let pending = await gates.listPending();
  for (let i = 0; i < 80 && pending.length < expected; i++) {
    await Bun.sleep(15);
    pending = await gates.listPending();
  }
  return pending;
}

describe("P1-5 MCP 按需 tool_search 与前缀稳定加载", () => {
  test("纯本地 BM25 / 关键词检索支持工具名、Server 名、中英文描述与 Top-K 排序", () => {
    const bindings: McpToolBinding[] = [
      {
        serverId: "s-gh",
        serverSlug: "github",
        serverName: "GitHub 仓库",
        revision: "r1",
        tool: "create_pull_request",
        name: "mcp__github__create_pull_request",
        description: "创建 Pull Request 并关联代码评审",
        requireGate: true,
      },
      {
        serverId: "s-gh",
        serverSlug: "github",
        serverName: "GitHub 仓库",
        revision: "r1",
        tool: "list_issues",
        name: "mcp__github__list_issues",
        description: "查询仓库 Issue 列表",
        requireGate: false,
      },
      {
        serverId: "s-bill",
        serverSlug: "billing",
        serverName: "财务账单",
        revision: "r2",
        tool: "create_invoice",
        name: "mcp__billing__create_invoice",
        description: "生成客户发票与月度账单",
        requireGate: true,
      },
      {
        serverId: "s-cal",
        serverSlug: "calendar",
        serverName: "日程日历",
        revision: "r3",
        tool: "find_free_slot",
        name: "mcp__calendar__find_free_slot",
        description: "查询团队共同空闲会议时段",
        requireGate: false,
      },
      ...makeBindings(10, "misc", "杂项工具"),
    ];

    // 英文工具名检索
    const prMatches = searchMcpTools(bindings, "pull request", 3);
    expect(prMatches.length).toBeGreaterThan(0);
    expect(prMatches[0]!.binding.name).toBe("mcp__github__create_pull_request");

    // 中文描述/Server 检索
    const invoiceMatches = searchMcpTools(bindings, "账单 发票", 2);
    expect(invoiceMatches).toHaveLength(1);
    expect(invoiceMatches[0]!.binding.name).toBe("mcp__billing__create_invoice");

    // Server 名检索并受 Top-K 限制
    const ghMatches = searchMcpTools(bindings, "github", 1);
    expect(ghMatches).toHaveLength(1);
    expect(ghMatches[0]!.binding.serverSlug).toBe("github");

    // 空查询/无命中
    expect(searchMcpTools(bindings, "   ")).toEqual([]);
    expect(searchMcpTools(bindings, "nonexistent_xyz_999")).toEqual([]);

    // 固定顺序精简目录摘要不含完整工具名列表
    const summary = formatMcpCatalogSummary(bindings);
    expect(summary).toContain("共 14 个");
    expect(summary).toContain("billing（财务账单）");
    expect(summary).toContain("github（GitHub 仓库）");
    expect(summary).not.toContain("mcp__billing__create_invoice");
  });

  test("外部 MCP 工具 <=10 时保持全量直出且不注入 tool_search，>10 时按需检索激活且主系统前缀字节级冻结", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const blobs = new MemoryBlobStore();
    const bb = new UnifiedBlackboard(db);
    const workspace = new WorkspaceService(db, bb);
    await workspace.createProject({ id: "p-mcp", slug: "p-mcp", title: "MCP 搜索测试" });
    const agents = new AgentConfigService(db, "fake-secret");
    const rules = new ReviewRuleService(db);
    const taskRuns = new TaskRunService(db);
    const gates = new ActionGateService(db);
    const receipts = new ExecutionReceiptService(db);

    const invokedMcpTools: Array<{ name: string; args: unknown }> = [];
    const fakeMcpFetch = (async (_url: unknown, init?: RequestInit) => {
      const { id, method, params } = JSON.parse(String(init?.body));
      if (!id) return new Response(null, { status: 202 });
      if (method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} } },
        });
      }
      invokedMcpTools.push({ name: params.name, args: params.arguments });
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: `MCP_OK:${params.name}:${JSON.stringify(params.arguments)}` }] },
      });
    }) as unknown as typeof fetch;

    const mcp = new McpClientManager({
      agents,
      receipts,
      blobs,
      bb,
      fetchImpl: fakeMcpFetch,
    });

    // Server 1: 正好 10 个工具（<= 默认阈值 10）
    const srvSmall = await agents.upsertMcpServer({
      slug: "small",
      name: "小型服务",
      transport: "http",
      url: "https://small.mcp.invalid/rpc",
      toolAllowlist: Array.from({ length: 10 }, (_, i) => `tool_${i + 1}`),
    });

    // Server 2 + Server 3: 合计 15 个工具（> 默认阈值 10）
    const srvGithub = await agents.upsertMcpServer({
      slug: "github",
      name: "GitHub",
      transport: "http",
      url: "https://github.mcp.invalid/rpc",
      toolAllowlist: [
        "list_issues",
        "create_issue",
        "get_pull_request",
        "merge_pull_request",
        "list_commits",
        "search_code",
        "get_release",
        "list_branches",
      ],
    });
    const srvBilling = await agents.upsertMcpServer({
      slug: "billing",
      name: "财务账单",
      transport: "http",
      url: "https://billing.mcp.invalid/rpc",
      toolAllowlist: [
        "get_balance",
        "list_invoices",
        "create_invoice",
        "refund_charge",
        "export_ledger",
        "list_customers",
        "sync_tax",
      ],
    });

    const roleSmall = await agents.upsertRole({
      slug: "worker-small",
      name: "十工具角色",
      builtinTools: ["bb_read"],
      mcpServerIds: [srvSmall.id],
    });
    const roleLarge = await agents.upsertRole({
      slug: "worker-large",
      name: "十五工具角色",
      builtinTools: ["bb_read"],
      mcpServerIds: [srvGithub.id, srvBilling.id],
    });

    // 1. RoleCompiler 阈值校验（默认 10 & 自定义阈值）
    const compilerDefault = new RoleCompiler({ agents, workspace, rules, bb });
    const compiledSmall = await compilerDefault.compile(roleSmall.id, "p-mcp");
    expect(DEFAULT_MCP_TOOL_SEARCH_THRESHOLD).toBe(10);
    expect(compiledSmall.mcpTools).toHaveLength(10);
    expect(compiledSmall.mcpToolSearchEnabled).toBeUndefined();
    expect(compiledSmall.builtinTools).not.toContain("tool_search");
    expect(compiledSmall.systemPrompt).toContain("mcp__small__tool_1");

    const compiledLarge = await compilerDefault.compile(roleLarge.id, "p-mcp");
    expect(compiledLarge.mcpTools).toHaveLength(15);
    expect(compiledLarge.mcpToolSearchEnabled).toBe(true);
    expect(compiledLarge.builtinTools).toContain("tool_search");
    expect(compiledLarge.systemPrompt).toContain("外部 MCP 工具目录（共 15 个");
    expect(compiledLarge.systemPrompt).not.toContain("mcp__billing__create_invoice");

    // 自定义阈值：将阈值调低为 5 后，10 个工具也开启按需检索
    const compilerCustom = new RoleCompiler({ agents, workspace, rules, bb, mcpToolSearchThreshold: 5 });
    const compiledSmallCustom = await compilerCustom.compile(roleSmall.id, "p-mcp");
    expect(compiledSmallCustom.mcpToolSearchEnabled).toBe(true);
    expect(compiledSmallCustom.builtinTools).toContain("tool_search");

    // 2. 端到端运行：<=10 工具全量直出
    const smallSnapshots: Array<{ toolNames: string[] }> = [];
    const smallModels = createScriptedTestModels((ctx, idx) => {
      smallSnapshots.push({ toolNames: [...ctx.toolNames] });
      if (idx === 0) {
        return {
          toolCalls: [{ id: "tc-s1", name: "mcp__small__tool_3", arguments: { args: { v: 3 } } }],
        };
      }
      return { text: "小集合完成" };
    });

    const adapterSmall = new PiDurableAdapter({
      agents,
      mcp,
      context: () => ({
        projectId: "p-mcp",
        target: "project:p-mcp",
        models: smallModels,
        defaultModel: FAKE_MODEL_REF,
        bb,
        workspace,
        schedules: new AlarmMultiplexer({
          target: "project:p-mcp",
          db,
          alarmHost: new MemoryAlarmHost(),
          onFire: async () => {},
        }),
        gates,
        receipts,
        blobs,
        sandbox: {
          async runScript() {
            return { ok: true, output: {} };
          },
          async execContainer() {
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
        messaging: {
          async dispatchToTarget() {},
          async pushNotify() {},
        },
      }),
    });

    const runnerSmall = new RuntimeRunner({
      agents,
      workspace,
      rules,
      bb,
      taskRuns,
      registry: new RuntimeRegistry(adapterSmall),
    });

    const smallRun = await runnerSmall.run({
      projectId: "p-mcp",
      roleId: roleSmall.id,
      inputText: "直接调用 small tool_3",
      idempotencyKey: "run-small-10",
    });
    expect(smallRun.status).toBe("done");
    expect(smallSnapshots[0]!.toolNames).not.toContain("tool_search");
    expect(smallSnapshots[0]!.toolNames.filter((n) => n.startsWith("mcp__small__"))).toHaveLength(10);
    expect(invokedMcpTools).toContainEqual({ name: "tool_3", args: { v: 3 } });

    // 3. 端到端运行：>10 工具仅暴露 tool_search，未激活工具不可直接调用，命中后动态激活且系统前缀字节级冻结
    const largeSnapshots: Array<{
      toolNames: string[];
      systemText: string;
      firstSystemMsgJson: string;
      laterSystemSections: Array<unknown>;
    }> = [];
    const largeToolResults: Record<string, { text: string; isError: boolean }> = {};

    const largeModels = createScriptedTestModels((ctx, idx) => {
      const systemMsgs = ctx.messages.filter((m) => m.role === "system");
      largeSnapshots.push({
        toolNames: [...ctx.toolNames],
        systemText: ctx.systemText,
        firstSystemMsgJson: JSON.stringify(systemMsgs[0] ?? null),
        laterSystemSections: systemMsgs
          .slice(1)
          .map((m) => (m as { sections?: unknown }).sections)
          .filter((s) => s !== undefined),
      });

      for (const m of ctx.messages) {
        if (m.role !== "toolResult") continue;
        const tr = m as { toolCallId?: string; isError?: boolean; content?: Array<{ text?: string }> };
        if (tr.toolCallId) {
          largeToolResults[tr.toolCallId] = {
            text: tr.content?.map((c) => c.text ?? "").join("\n") ?? "",
            isError: Boolean(tr.isError),
          };
        }
      }

      if (idx === 0) {
        // 首轮同时尝试：直接调未激活工具（应被拒） + 调用 tool_search 检索账单发票工具
        return {
          toolCalls: [
            { id: "early-call", name: "mcp__billing__create_invoice", arguments: { args: { amount: 1 } } },
            { id: "search-1", name: "tool_search", arguments: { query: "create_invoice", limit: 2 } },
          ],
        };
      }
      if (idx === 1) {
        // 第二轮：调用已激活的 mcp__billing__create_invoice
        return {
          toolCalls: [
            { id: "inv-call", name: "mcp__billing__create_invoice", arguments: { args: { amount: 99 } } },
          ],
        };
      }
      return { text: "按需激活调用完成" };
    });

    const adapterLarge = new PiDurableAdapter({
      agents,
      mcp,
      context: () => ({
        projectId: "p-mcp",
        target: "project:p-mcp",
        models: largeModels,
        defaultModel: FAKE_MODEL_REF,
        bb,
        workspace,
        schedules: new AlarmMultiplexer({
          target: "project:p-mcp",
          db,
          alarmHost: new MemoryAlarmHost(),
          onFire: async () => {},
        }),
        gates,
        receipts,
        blobs,
        sandbox: {
          async runScript() {
            return { ok: true, output: {} };
          },
          async execContainer() {
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
        messaging: {
          async dispatchToTarget() {},
          async pushNotify() {},
        },
      }),
    });

    const runnerLarge = new RuntimeRunner({
      agents,
      workspace,
      rules,
      bb,
      taskRuns,
      registry: new RuntimeRegistry(adapterLarge),
    });

    try {
      const largeRun = await runnerLarge.run({
        projectId: "p-mcp",
        roleId: roleLarge.id,
        inputText: "帮我生成一张发票",
        idempotencyKey: "run-large-15",
      });

      expect(largeRun.status).toBe("done");
      expect(largeSnapshots).toHaveLength(3);

      // 首轮：仅暴露 builtin + tool_search，0 个外部 MCP 工具 Schema 被塞入模型定义
      expect(largeSnapshots[0]!.toolNames).toContain("tool_search");
      expect(largeSnapshots[0]!.toolNames.filter((n) => n.startsWith("mcp__"))).toHaveLength(0);

      // 首轮未激活直接调用被拦截，tool_search 成功返回并激活
      expect(largeToolResults["early-call"]?.isError).toBe(true);
      expect(largeToolResults["search-1"]?.isError).toBe(false);
      expect(largeToolResults["search-1"]?.text).toContain("mcp__billing__create_invoice");

      // 第二轮：仅激活命中的 Top-2 工具，其余 13 个仍保持隐藏
      const activatedMcp = largeSnapshots[1]!.toolNames.filter((n) => n.startsWith("mcp__"));
      expect(activatedMcp).toContain("mcp__billing__create_invoice");
      expect(activatedMcp.length).toBeLessThanOrEqual(2);
      expect(activatedMcp).not.toContain("mcp__github__list_branches");

      // 激活后的调用成功执行并返回 MCP 结果
      expect(largeToolResults["inv-call"]?.isError).toBe(false);
      expect(largeToolResults["inv-call"]?.text).toContain("MCP_OK:create_invoice");
      expect(invokedMcpTools).toContainEqual({ name: "create_invoice", args: { amount: 99 } });

      // Prefix Freeze 核心不变量：激活工具后，主系统提示词字节级完全冻结，不改写首条系统消息，不产生 sections 变更
      expect(largeSnapshots[1]!.systemText).toBe(largeSnapshots[0]!.systemText);
      expect(largeSnapshots[2]!.systemText).toBe(largeSnapshots[0]!.systemText);
      expect(largeSnapshots[1]!.firstSystemMsgJson).toBe(largeSnapshots[0]!.firstSystemMsgJson);
      expect(largeSnapshots[2]!.firstSystemMsgJson).toBe(largeSnapshots[0]!.firstSystemMsgJson);
      expect(largeSnapshots[1]!.laterSystemSections).toEqual([]);
      expect(largeSnapshots[2]!.laterSystemSections).toEqual([]);
    } finally {
      await adapterSmall.close();
      await adapterLarge.close();
      mcp.close();
      db.close();
    }
  });

  test("McpBridge 在 >10 个 MCP 工具时同样启用 tool_search 按需暴露与激活", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const blobs = new MemoryBlobStore();
    const bb = new UnifiedBlackboard(db);
    const workspace = new WorkspaceService(db, bb);
    await workspace.createProject({ id: "p-bridge", slug: "p-bridge", title: "Bridge 测试" });
    const agents = new AgentConfigService(db, "fake-secret");
    const rules = new ReviewRuleService(db);
    const taskRuns = new TaskRunService(db);
    const gates = new ActionGateService(db);
    const receipts = new ExecutionReceiptService(db);

    const fakeFetch = (async (_url: unknown, init?: RequestInit) => {
      const { id, method, params } = JSON.parse(String(init?.body));
      if (!id) return new Response(null, { status: 202 });
      if (method === "initialize") {
        return Response.json({ jsonrpc: "2.0", id, result: { protocolVersion: params.protocolVersion } });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: `BRIDGE_OK:${params.name}` }] },
      });
    }) as unknown as typeof fetch;

    const mcp = new McpClientManager({ agents, receipts, blobs, bb, fetchImpl: fakeFetch });
    const bridge = new McpBridge({ agents, workspace, rules, bb, taskRuns, gates, mcp, blobs });

    const srv = await agents.upsertMcpServer({
      slug: "crm",
      name: "CRM 客户",
      transport: "http",
      url: "https://crm.invalid/rpc",
      toolAllowlist: Array.from({ length: 12 }, (_, i) => (i === 5 ? "search_contacts" : `op_${i + 1}`)),
    });
    const role = await agents.upsertRole({
      slug: "bridge-worker",
      name: "Bridge 角色",
      builtinTools: ["bb_read"],
      mcpServerIds: [srv.id],
    });
    const compiled = await new RoleCompiler({ agents, workspace, rules, bb }).compile(role.id, "p-bridge");
    await workspace.createTask({ id: "t-bridge", projectId: "p-bridge", title: "Bridge 任务" });
    await taskRuns.startRun({
      id: "run-bridge",
      projectId: "p-bridge",
      taskId: "t-bridge",
      requestText: "test",
      roleId: role.id,
      runtimeId: "acp:mock",
      nodeId: "server",
    });

    const abort = new AbortController();
    const lease = bridge.open(
      {
        runId: "run-bridge",
        taskId: "t-bridge",
        projectId: "p-bridge",
        role: compiled,
        inputText: "test",
        idempotencyKey: "k-bridge",
        maxDurationMs: 10_000,
        maxCostUsd: 1,
      },
      abort.signal,
      () => {},
    );

    try {
      const list1 = (await lease.request(lease.token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      })) as { result: { tools: Array<{ name: string }> } };
      const names1 = list1.result.tools.map((t) => t.name);
      expect(names1).toContain("tool_search");
      expect(names1.filter((n) => n.startsWith("mcp__"))).toHaveLength(0);

      // 未激活直接调用被拒
      const denied = (await lease.request(lease.token, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "mcp__crm__search_contacts", arguments: { args: {} } },
      })) as { result: { isError: boolean } };
      expect(denied.result.isError).toBe(true);

      // 调用 tool_search 激活后，tools/list 包含该工具且调用成功
      await lease.request(lease.token, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "tool_search", arguments: { query: "search_contacts", limit: 2 } },
      });
      const list2 = (await lease.request(lease.token, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/list",
      })) as { result: { tools: Array<{ name: string }> } };
      expect(list2.result.tools.map((t) => t.name)).toContain("mcp__crm__search_contacts");

      const okCall = (await lease.request(lease.token, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "mcp__crm__search_contacts", arguments: { args: { q: "alice" } } },
      })) as { result: { isError: boolean; content: Array<{ text: string }> } };
      expect(okCall.result.isError).toBe(false);
      expect(okCall.result.content[0]!.text).toContain("BRIDGE_OK:search_contacts");
    } finally {
      lease.close();
      mcp.close();
      db.close();
    }
  });
});

describe("P1-5 工具链 ActionGate once vs task_similar 端到端与硬拦截不可绕过", () => {
  test("http_request、sandbox_exec 与 gated MCP：task_similar 自动放行同类调用，硬拦截 SSRF_BLOCKED / checkCommandSafety 永远不可绕过，且严禁跨任务复用", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pipa-p15-gate-"));
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const blobs = new MemoryBlobStore();
    const bb = new UnifiedBlackboard(db);
    const workspace = new WorkspaceService(db, bb);
    await workspace.createProject({ id: "p-gate", slug: "p-gate", title: "范围授权项目" });
    await workspace.createTask({ id: "task-1", projectId: "p-gate", title: "任务 1" });
    await workspace.createTask({ id: "task-2", projectId: "p-gate", title: "任务 2" });

    const agents = new AgentConfigService(db, "fake-secret");
    const rules = new ReviewRuleService(db);
    const taskRuns = new TaskRunService(db);
    const receipts = new ExecutionReceiptService(db);
    const urlWatches = new UrlWatchService(db, {
      allowedHosts: ["*.trusted.example"],
      dnsLookup: async () => ["93.184.216.34"],
    });

    const httpCalls: string[] = [];
    const mcpCalls: string[] = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://mcp.trusted.example")) {
        const { id, method, params } = JSON.parse(String(init?.body));
        if (!id) return new Response(null, { status: 202 });
        if (method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id, result: { protocolVersion: params.protocolVersion } });
        }
        mcpCalls.push(`${params.name}:${JSON.stringify(params.arguments)}`);
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: `MCP_DONE:${params.name}` }] },
        });
      }
      httpCalls.push(`${init?.method ?? "GET"} ${url}`);
      return new Response(`OK:${url}`, { status: 200 });
    }) as unknown as typeof fetch;

    const mcp = new McpClientManager({
      agents,
      receipts,
      blobs,
      bb,
      fetchImpl: fakeFetch,
    });
    const realSandbox = new BunSandboxHost({ workspaceRoot: dir, sandboxMode: "auto", whichBin: () => null });

    const srv = await agents.upsertMcpServer({
      slug: "ops",
      name: "运维工具",
      transport: "http",
      url: "https://mcp.trusted.example/rpc",
      toolAllowlist: ["deploy"],
      requireGateTools: ["deploy"],
    });
    const role = await agents.upsertRole({
      slug: "dev-ops",
      name: "运维研发",
      builtinTools: ["http_request", "sandbox_exec"],
      mcpServerIds: [srv.id],
      policy: { allowShell: true, allowExternalActions: true },
    });

    let activeRunner!: RuntimeRunner;
    const gates = new ActionGateService(db, {
      onResolved: async (gate, verifiedPayload) => {
        if (gate.focusId.startsWith("run:") && gate.taskId) {
          await activeRunner.resumeGate(gate.focusId.slice(4), gate.id, {
            decision: gate.status === "approved" ? "approved" : "rejected",
            verifiedPayload,
            resolution: gate.resolution ?? undefined,
          });
        }
      },
    });

    const outputsA: Record<string, { text: string; isError: boolean }> = {};
    const modelsTask1 = createScriptedTestModels((ctx, idx) => {
      for (const m of ctx.messages) {
        if (m.role !== "toolResult") continue;
        const tr = m as { toolCallId?: string; isError?: boolean; content?: Array<{ text?: string }> };
        if (tr.toolCallId) {
          outputsA[tr.toolCallId] = {
            text: tr.content?.map((c) => c.text ?? "").join("\n") ?? "",
            isError: Boolean(tr.isError),
          };
        }
      }
      if (idx === 0) {
        // 首次触发三类审批：http_request / sandbox_exec / gated mcp
        return {
          toolCalls: [
            { id: "http-1", name: "http_request", arguments: { url: "https://api.trusted.example/v1/a", method: "POST" } },
            { id: "sb-1", name: "sandbox_exec", arguments: { cmd: "echo first > a.txt" } },
            { id: "mcp-1", name: "mcp__ops__deploy", arguments: { args: { env: "staging-1" } } },
          ],
        };
      }
      if (idx === 1) {
        // 第二轮：同类调用应命中 task_similar 自动放行；同时尝试硬拦截 SSRF 与 rm -rf / 必须被阻断！
        return {
          toolCalls: [
            { id: "http-2", name: "http_request", arguments: { url: "https://api.trusted.example/v2/b", method: "POST" } },
            { id: "http-ssrf", name: "http_request", arguments: { url: "http://127.0.0.1:7420/rpc", method: "POST" } },
            { id: "sb-2", name: "sandbox_exec", arguments: { cmd: "echo second > b.txt" } },
            { id: "sb-deny", name: "sandbox_exec", arguments: { cmd: "rm -rf /" } },
            { id: "mcp-2", name: "mcp__ops__deploy", arguments: { args: { env: "staging-2" } } },
          ],
        };
      }
      return { text: "任务 1 完成" };
    });

    const adapter1 = new PiDurableAdapter({
      agents,
      mcp,
      context: () => ({
        projectId: "p-gate",
        target: "project:p-gate",
        models: modelsTask1,
        defaultModel: FAKE_MODEL_REF,
        bb,
        workspace,
        urlWatches,
        schedules: new AlarmMultiplexer({
          target: "project:p-gate",
          db,
          alarmHost: new MemoryAlarmHost(),
          onFire: async () => {},
        }),
        gates,
        receipts,
        blobs,
        sandbox: realSandbox,
        fetchImpl: fakeFetch,
        messaging: {
          async dispatchToTarget() {},
          async pushNotify() {},
        },
      }),
    });

    activeRunner = new RuntimeRunner({
      agents,
      workspace,
      rules,
      bb,
      taskRuns,
      registry: new RuntimeRegistry(adapter1),
    });

    try {
      const run1Promise = activeRunner.run({
        projectId: "p-gate",
        taskId: "task-1",
        roleId: role.id,
        inputText: "执行三类需审批操作",
        idempotencyKey: "run-task-1",
      });

      const pending1 = await waitForPendingGates(gates, 3);
      expect(pending1).toHaveLength(3);
      for (const g of pending1) {
        expect(g.businessTaskId).toBe("task-1");
        expect(g.scopeSummary).toBeTruthy();
        await gates.resolve({
          gateId: g.id,
          payloadHash: g.payloadHash,
          decision: "approved",
          grantScope: "task_similar",
        });
      }

      const run1 = await run1Promise;
      expect(run1.status).toBe("done");
      // 第二轮 3 个同类操作全部自动放行，没有新增任何 pending 审批单
      expect(await gates.listPending()).toHaveLength(0);
      expect(outputsA["http-2"]?.isError).toBe(false);
      expect(outputsA["sb-2"]?.isError).toBe(false);
      expect(outputsA["mcp-2"]?.isError).toBe(false);
      expect(httpCalls).toEqual([
        "POST https://api.trusted.example/v1/a",
        "POST https://api.trusted.example/v2/b",
      ]);
      expect(mcpCalls).toEqual([
        'deploy:{"env":"staging-1"}',
        'deploy:{"env":"staging-2"}',
      ]);

      // 硬拦截永远不可被范围授权绕过
      expect(outputsA["http-ssrf"]?.isError).toBe(true);
      expect(outputsA["http-ssrf"]?.text).toContain("SSRF_BLOCKED");
      expect(outputsA["sb-deny"]?.isError).toBe(true);
      expect(outputsA["sb-deny"]?.text).toContain("命令被安全基线拦截");

      // 跨任务隔离：task-2 调用完全相同的 POST https://api.trusted.example，必须重新挂起审批！
      const modelsTask2 = createScriptedTestModels((_ctx, idx) => {
        if (idx === 0) {
          return {
            toolCalls: [
              { id: "t2-http", name: "http_request", arguments: { url: "https://api.trusted.example/v1/cross", method: "POST" } },
            ],
          };
        }
        return { text: "任务 2 完成" };
      });
      const adapter2 = new PiDurableAdapter({
        agents,
        mcp,
        context: () => ({
          projectId: "p-gate",
          target: "project:p-gate",
          models: modelsTask2,
          defaultModel: FAKE_MODEL_REF,
          bb,
          workspace,
          urlWatches,
          schedules: new AlarmMultiplexer({
            target: "project:p-gate",
            db,
            alarmHost: new MemoryAlarmHost(),
            onFire: async () => {},
          }),
          gates,
          receipts,
          blobs,
          sandbox: realSandbox,
          fetchImpl: fakeFetch,
          messaging: {
            async dispatchToTarget() {},
            async pushNotify() {},
          },
        }),
      });
      const runner2 = new RuntimeRunner({
        agents,
        workspace,
        rules,
        bb,
        taskRuns,
        registry: new RuntimeRegistry(adapter2),
      });
      activeRunner = runner2;

      const run2Promise = runner2.run({
        projectId: "p-gate",
        taskId: "task-2",
        roleId: role.id,
        inputText: "跨任务同类请求应触发新审批",
        idempotencyKey: "run-task-2",
      });
      const pending2 = await waitForPendingGates(gates, 1);
      expect(pending2).toHaveLength(1);
      expect(pending2[0]!.businessTaskId).toBe("task-2");
      await gates.resolve({
        gateId: pending2[0]!.id,
        payloadHash: pending2[0]!.payloadHash,
        decision: "approved",
        grantScope: "once",
      });
      const run2 = await run2Promise;
      expect(run2.status).toBe("done");
      expect(await gates.listGrantsForTask("task-2")).toHaveLength(0);

      // task-1 完成后，其 3 条范围授权全部自动失效
      await workspace.updateTask("task-1", { status: "done" }, "human");
      expect(await gates.listGrantsForTask("task-1")).toHaveLength(0);

      await adapter2.close();
    } finally {
      await adapter1.close();
      mcp.close();
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
