import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyCoreMigrations } from "@pipa/core";
import { BunSqliteDB } from "@pipa/platform/bun";
import type {
  ConciergeMessageItem, ExecutionChunk, ServerFrame, Task, TraceStep, V34RpcMethods,
} from "@pipa/protocol";
import { createScriptedTestModels } from "@pipa/runtime";
import { createBunDaemonApp, createBunDaemonServer, type RunnerWsData } from "../src/index.ts";
import { openSseStream } from "./helpers/sse.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

const secret = "fake-master-for-v34";
const projectId = "personal-ops";

function client(orch: PipaLocalOrchestrator) {
  const app = createBunDaemonApp(orch, { masterSecret: secret });
  async function call<T>(method: string, params: unknown, clientMutationId: string = crypto.randomUUID()) {
    const res = await app.request("/rpc", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify({ id: crypto.randomUUID(), method, params, clientMutationId }),
    });
    const json = await res.json() as { ok: boolean; result: T; error?: { message: string } };
    if (!json.ok) throw new Error(json.error?.message);
    return json.result;
  }
  return {
    call,
    rpc<K extends keyof V34RpcMethods>(method: K, params: V34RpcMethods[K]["params"], mutationId?: string) {
      return call<V34RpcMethods[K]["result"]>(method, params, mutationId);
    },
  };
}

test("v3.4 旧库重复迁移保留项目、历史消息与已改周期，新库不默认安装预设", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-34-migration-"));
  const dbPath = join(dir, "old.db");
  const db = new BunSqliteDB(dbPath);
  try {
    await db.exec(`
      CREATE TABLE concierge_messages(id TEXT PRIMARY KEY, role TEXT, kind TEXT, body TEXT, turn_id TEXT, created_at INTEGER);
      INSERT INTO concierge_messages VALUES('legacy','assistant','message','旧消息','turn',123);
      CREATE TABLE projects(id TEXT PRIMARY KEY, slug TEXT UNIQUE, title TEXT, status TEXT, charter_uri TEXT,
        pulse_text TEXT, goal_revision INTEGER, updated_at INTEGER);
      INSERT INTO projects VALUES('personal-ops','personal-ops','旧项目','active','bb://legacy','','1',123);
    `);
    await applyCoreMigrations(db);
    await applyCoreMigrations(db);
    db.close();
    const orch = await PipaLocalOrchestrator.open({ dbPath });
    try {
      const { rpc } = client(orch);
      expect((await rpc("chat.messages.list", { threadId: "concierge" })).messages[0]?.text).toBe("旧消息");
      const detail = await rpc("projects.detail", { id: projectId });
      expect(detail?.project).toMatchObject({ title: "旧项目", description: "", instructionsMd: "", leadRoleId: null });
      expect(detail?.threads).toHaveLength(1);
      expect(detail?.threads[0]?.messageCount).toBe(0);
      expect(await orch.reports.listCadences()).toEqual([]);
      const presets = await rpc("cadences.presets.list", {});
      expect(presets.map(p => p.id)).toEqual(["cascade", "weekly", "daily", "custom"]);
      expect(await orch.reports.listCadences()).toEqual([]);
      const chain = await rpc("cadences.presets.install", { presetId: "cascade" }, "one");
      expect(chain.map(c => c.slug)).toEqual(["biweekly", "quarterly", "annual"]);
      expect(chain[2]!.sourcePolicy).toMatchObject({ upstreamCadenceId: chain[1]!.id });
      await orch.reports.upsertCadence({ ...chain[0]!, enabled: false, name: "保留我的周期" });
      expect(await rpc("cadences.presets.install", { presetId: "cascade" }, "one")).toEqual(chain);
      expect((await rpc("cadences.presets.install", { presetId: "cascade" }))[0]?.enabled).toBe(false);
      await rpc("cadences.presets.install", { presetId: "weekly" });
      await expect(rpc("cadences.presets.install", { presetId: "unknown" })).rejects.toThrow();
      await expect(orch.db.run("DELETE FROM concierge_messages")).rejects.toThrow("IMMUTABLE_ARCHIVE");
    } finally { await orch.close(); }
    const reopened = await PipaLocalOrchestrator.open({ dbPath });
    try {
      expect(await reopened.reports.listCadences()).toHaveLength(4);
      expect((await reopened.reports.getCadence("cadence-biweekly"))?.name).toBe("保留我的周期");
    } finally { await reopened.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("v3.4 主管按 id/slug 切换，指令、活简报、文档与规则按项目注入，全局与同项目各线程互相隔离", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-34-chat-"));
  const seen: { project: string; prompt: string; history: string }[] = [];
  const options = {
    dbPath: join(dir, "core.db"), piDir: dir,
    modelsForProject: (project: string) => createScriptedTestModels(ctx => {
      seen.push({ project, prompt: ctx.systemText, history: JSON.stringify(ctx.messages) });
      return { text: "回复" };
    }),
  };
  let orch = await PipaLocalOrchestrator.open(options);
  try {
    const { rpc, call } = client(orch);
    const role = await orch.agents.upsertRole({ name: "开发主管", slug: "build-lead", systemPrompt: "角色指令-A" });
    const project = await rpc("projects.create", {
      slug: "release", title: "发版", description: "项目概览-A", instructionsMd: "发版指令-A",
      leadRoleId: role.slug, status: "paused", charterMd: "## 目标\n只给主管看的简报",
    });
    expect(project).toMatchObject({ leadRoleId: role.id, status: "paused" });
    await rpc("projects.update", { id: project.id, status: "active", leadRoleId: role.id });
    const scope = `project:${project.id}` as const;
    await orch.bb.write({ uri: "bb://projects/release/index.md", title: "索引文档-A",
      projectId: project.id, updatedBy: "human", body: "内容按需读取" });
    for (const [ruleScope, title] of [["global", "通用口径"], [scope, "项目口径-A"], ["project:personal-ops", "其他口径-B"]]) {
      const rule = await orch.rules.proposeOrAccumulate({ scope: ruleScope!, title: title!, ruleText: title! });
      await orch.rules.approve(rule.id, "human");
    }
    const [first] = await rpc("chat.threads.list", { scope });
    const second = await rpc("chat.threads.create", { scope, title: "独立线程" }, "thread");
    expect(await rpc("chat.threads.create", { scope, title: "独立线程" }, "thread")).toEqual(second);
    const detail = (await rpc("projects.detail", { id: project.id }))!;
    expect(detail.leadRole?.id).toBe(role.id);
    expect(detail.documents).toHaveLength(2);
    expect(detail.threads).toHaveLength(2);
    expect(detail.taskStats.total).toBe(0);
    await call("concierge.send", { text: "仅全局-1", wait: true });
    const input = { threadId: first!.id, text: "仅项目-2", wait: true };
    const sent = await rpc("chat.send", input, "turn");
    expect(await rpc("chat.send", input, "turn")).toEqual(sent);
    await rpc("chat.send", { threadId: second.id, text: "仅子线程-3", wait: true });
    expect(seen).toHaveLength(3);
    expect(seen[1]?.project).toBe(project.id);
    for (const s of ["角色指令-A", "项目概览-A", "发版指令-A", "只给主管看的简报", "索引文档-A", "项目口径-A", "通用口径"])
      expect(seen[1]?.prompt).toContain(s);
    expect(seen[1]?.prompt).not.toContain("其他口径-B");
    expect(seen[1]?.history).not.toContain("仅全局-1");
    expect(seen[2]?.history).not.toContain("仅项目-2");
    await rpc("projects.update", { id: project.id, leadRoleId: "concierge", instructionsMd: "新指令" });
    await call("projects.send", { projectId: project.id, text: "改派总管家", wait: true });
    expect(seen.at(-1)?.prompt).toContain("新指令");
    expect(seen.at(-1)?.prompt).not.toContain("角色指令-A");
    expect(seen.at(-1)?.history).toContain("仅项目-2");
    await orch.agents.upsertRole({ id: role.id, enabled: false });
    await expect(rpc("projects.update", { id: project.id, leadRoleId: role.id })).rejects.toThrow("停用");
    await orch.close();
    orch = await PipaLocalOrchestrator.open(options);
    const restored = client(orch);
    const global = await restored.call<{ messages: ConciergeMessageItem[] }>("concierge.messages", {});
    expect(global.messages.map(m => m.text)).toEqual(["仅全局-1", "回复"]);
    const history = await restored.rpc("chat.messages.list", { threadId: first!.id });
    expect(history.messages.map(m => m.text)).toEqual(["仅项目-2", "回复", "改派总管家", "回复"]);
    // 旧项目客户端只带 projectId，必须命中该项目的默认线程。
    expect(await restored.call("projects.messages", { projectId: project.id })).toEqual(history);
    expect(await restored.call("projects.messages", { projectId: "concierge" })).toEqual(global);
    expect(await restored.rpc("chat.messages.list", { threadId: "concierge" })).toEqual(global);
    await restored.rpc("chat.send", { threadId: second.id, text: "重启续聊", wait: true });
    expect(seen.at(-1)?.history).toContain("仅子线程-3");
    expect(seen.at(-1)?.history).not.toContain("改派总管家");
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("v3.4 默认派活按项目带回原意、直派与待办分流，同键重试及崩溃补送只产生一轮", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-34-outbox-"));
  const dbPath = join(dir, "core.db");
  const turns: string[] = [];
  let orch = await PipaLocalOrchestrator.open({ dbPath, deferDeliveryToOutbox: true });
  try {
    const project = await orch.workspace.createProject({ title: "研发", leadRoleId: "writer" });
    const params = { projectId: project.id, title: "开发任务", requestText: "原始下单要求" };
    const { rpc } = client(orch);
    const [t, replay] = await Promise.all([rpc("tasks.create", params, "same"), rpc("tasks.create", params, "same")]);
    expect(replay.id).toBe(t.id);
    expect(t.roleId).toBe("writer");
    expect((await orch.outbox.listPending()).filter(x => x.eventType === "task.dispatch")).toHaveLength(1);
    await orch.close();
    orch = await PipaLocalOrchestrator.open({
      dbPath,
      modelsForProject: () => createScriptedTestModels(ctx => {
        if (ctx.messages.findLast(m => m.role !== "system")?.role === "user") {
          turns.push(ctx.lastUserText);
          if (ctx.systemText.includes("项目主管 · 研发")) {
            return { toolCalls: [{ id: "dispatch", name: "dispatch_task", arguments: {
              role_id: "researcher", objective: "执行主管委派",
            } }] };
          }
        }
        return { text: "已交付" };
      }),
    });
    const live = client(orch);
    // 冷启动不能等到回复结束，否则等待审批的请求无法通过 RPC 解锁。
    expect((await orch.outbox.listAll("pending")).some(x => x.eventType === "task.dispatch")).toBeTrue();
    expect((await live.rpc("projects.detail", { id: project.id }))?.project.title).toBe("研发");
    await orch.waitAllIdle();
    await orch.drainOutbox();
    const detail = (await live.rpc("tasks.get", { id: t.id }))!;
    expect(detail.task.status).toBe("in_review");
    expect(detail.task.roleId).toBe("researcher");
    expect(detail.originIntentRef?.excerpt).toBe("原始下单要求");
    expect(detail.runs).toHaveLength(1);
    expect(detail.runs[0]?.taskId).toBe(t.id);
    expect(turns).toHaveLength(2);
    const auto = await live.rpc("tasks.create", { title: "交总管家", roleId: "concierge" });
    await orch.waitAllIdle();
    expect(turns.at(-1)).toContain("task.created id=" + auto.id);
    expect((await orch.conciergeState.listMessages()).at(-1)?.originMessageId).toBe(auto.originMessageId);
    const direct = await live.rpc("tasks.create", { ...params, roleId: "researcher", dispatchMode: "direct_worker" });
    await orch.waitAllIdle();
    expect((await orch.taskRuns.listRuns({ taskId: direct.id }))[0]?.roleId).toBe("researcher");
    const before = turns.length;
    const backlog = await live.rpc("tasks.create", { title: "仅待办", dispatchMode: "backlog_only" });
    await orch.waitAllIdle();
    expect(backlog.status).toBe("todo");
    expect(turns.length).toBe(before);
    await expect(live.rpc("tasks.create", { title: "直派", dispatchMode: "direct_worker" })).rejects.toThrow("Worker");
    const legacy = await live.rpc("tasks.create", { title: "直派", roleId: "concierge", dispatchMode: "direct_worker" });
    await orch.waitAllIdle();
    expect(turns.at(-1)).toContain("task.created id=" + legacy.id);
    await expect(live.rpc("tasks.create", { title: "越权", actor: "agent", status: "done" })).rejects.toThrow("FORBIDDEN_AGENT_DONE");
    expect(await orch.outbox.listAll("pending")).toHaveLength(0);
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const rawThinking = ["模拟推理：sk-fake-", "value，Bearer mock-token。", secret];
const rawAnswer = "已完成，token=mock-result";
const rawArgs = { uri: "bb://projects/personal-ops/missing?api_key=demo", secret: "mock-secret" };

function checkTrace(steps: TraceStep[]) {
  expect(JSON.stringify(steps)).not.toMatch(/已隐藏|已脱敏/);
  expect(steps.filter(s => s.kind === "thinking").map(s => s.text).join("")).toBe(rawThinking.join(""));
  expect(steps.filter(s => s.kind === "text").map(s => s.text).join("")).toBe(rawAnswer);
  const start = steps.find(s => s.kind === "tool_start" && s.callId === "ok");
  expect(start).toMatchObject({ kind: "tool_start", toolName: "bb_read" });
  if (start?.kind === "tool_start") expect(JSON.parse(start.argsJson).uri).toContain("charter.md");
  const end = steps.find(s => s.kind === "tool_end" && s.callId === "ok");
  expect(end).toMatchObject({ toolName: "bb_read", ok: true });
  if (end?.kind === "tool_end") {
    expect(end.durationMs).toBeGreaterThanOrEqual(0);
    expect(end.resultPreview).toContain("目标");
  }
  expect(steps.find(s => s.kind === "tool_start" && s.callId === "bad")).toMatchObject({
    argsJson: JSON.stringify(rawArgs),
  });
  const failure = steps.find(s => s.kind === "tool_end" && s.callId === "bad");
  expect(failure).toMatchObject({ toolName: "bb_read", ok: false });
  if (failure?.kind === "tool_end") expect(failure.errorText).toBeTruthy();
  expect(steps.some(s => s.kind === "usage" && s.usage.inputTokens! > 0)).toBe(true);
  expect(steps.at(-1)).toMatchObject({ kind: "finished", text: rawAnswer });
  expect(steps.every((s, i) => !i || s.seq > steps[i-1]!.seq)).toBe(true);
}

test("v3.4 总管家、主管、Worker 的轨迹原样留档，重启后按消息/轮次/执行回查", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-34-trace-"));
  const dbPath = join(dir, "core.db");
  let orch = await PipaLocalOrchestrator.open({
    dbPath, masterSecret: secret,
    modelsForProject: () => createScriptedTestModels(ctx => {
      if (ctx.messages.findLast(m => m.role !== "system")?.role === "user") return {
        thinkingChunks: rawThinking,
        chunkDelayMs: 5,
        toolCalls: [
          { id: "ok", name: "bb_read", arguments: { uri: "bb://projects/personal-ops/charter.md" } },
          { id: "bad", name: "bb_read", arguments: rawArgs },
        ],
      };
      return { textChunks: ["已完成，tok", "en=mock-result"] };
    }),
  });
  try {
    const { rpc, call } = client(orch);
    await rpc("projects.update", { id: projectId, leadRoleId: "writer" });
    await call("concierge.send", { text: "全局", wait: true }, "ct");
    const threadId = `project:${projectId}`;
    const receipt = await rpc("chat.send", { threadId, text: "主管", wait: true }, "pt");
    const task = await rpc("tasks.create", { title: "执行", roleId: "researcher", dispatchMode: "direct_worker" });
    await orch.waitAllIdle();
    await orch.close();
    orch = await PipaLocalOrchestrator.open({ dbPath, masterSecret: secret });
    const reader = client(orch);
    const global = await reader.call<{ messages: ConciergeMessageItem[] }>("concierge.messages", {});
    const local = await reader.rpc("chat.messages.list", { threadId });
    for (const list of [global.messages, local.messages]) {
      const message = list.at(-1)!;
      expect(message.text).toBe(rawAnswer);
      checkTrace(message.traceSteps!);
      expect(await reader.rpc("traces.byMessage", { messageId: message.id })).toEqual(message.traceSteps!);
    }
    checkTrace(await reader.rpc("traces.byTurn", { threadId, turnId: receipt.turnId }));
    expect(await reader.rpc("traces.byTurn", { threadId: "concierge", turnId: receipt.turnId })).toEqual([]);
    const detail = (await reader.rpc("tasks.get", { id: task.id }))!;
    const [run] = await reader.rpc("task_runs.list", { taskId: task.id });
    expect(run!.summary).toBe(rawAnswer);
    checkTrace(run!.traceSteps!);
    expect(run!.traceSteps).toEqual(detail.runs[0]?.traceSteps!);
    expect(await reader.rpc("traces.byRun", { runId: run!.id })).toEqual(run!.traceSteps!);
    const rows = await orch.db.query("SELECT * FROM execution_traces");
    expect(JSON.stringify(rows)).toContain("mock-secret");
    await expect(orch.db.run("UPDATE execution_traces SET data_json='{}'")).rejects.toThrow("IMMUTABLE_ARCHIVE");
    await expect(orch.db.run("DELETE FROM execution_traces")).rejects.toThrow("IMMUTABLE_ARCHIVE");
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("v3.4 全局 SSE 全量推送对话与任务执行流（无需 subscribe/unsubscribe），外溢全文可读取且关闭后不再推送", async () => {
  const orch = await PipaLocalOrchestrator.open({
    modelsForProject: () => createScriptedTestModels(ctx => ctx.messages.findLast(m => m.role !== "system")?.role === "user" ? {
      thinkingChunks: ["实时思考"],
      toolCalls: [{ id: "ws", name: "bb_list", arguments: { limit: 1, password: "mock-stream" } }],
    } : { text: "实时结果" }),
  });
  try {
    const daemon = createBunDaemonServer(orch, { masterSecret: secret });
    const ac = new AbortController();
    const sse = await openSseStream(
      await daemon.app.request("/api/events", {
        headers: { authorization: `Bearer ${secret}` },
        signal: ac.signal,
      }),
      ac,
    );
    const { frames } = sse;
    const threadId = `project:${projectId}`;
    const { rpc, call } = client(orch);
    await call("concierge.send", { text: "全局并发推送", wait: true });
    await rpc("chat.send", { threadId, text: "项目并发推送", wait: true });
    await sse.waitForMatch(f => f.type === "chat.stream" && f.threadId === threadId && f.chunk.kind === "finished");
    const conciergeChat = frames.filter(
      (f): f is Extract<ServerFrame, { type: "chat.stream" }> =>
        f.type === "chat.stream" && f.threadId === "concierge",
    );
    const projectChat = frames.filter(
      (f): f is Extract<ServerFrame, { type: "chat.stream" }> =>
        f.type === "chat.stream" && f.threadId === threadId,
    );
    expect(conciergeChat.filter(f => f.chunk.kind === "finished")).toHaveLength(1);
    expect(projectChat.filter(f => f.chunk.kind === "finished")).toHaveLength(1);

    const create = (title: string) => rpc("tasks.create", { title, dispatchMode: "backlog_only" });
    const a = await create("任务A");
    const b = await create("任务B");
    const run = (task: Task, key: string) => orch.runner.run({
      taskId: task.id, projectId, roleId: "writer", inputText: task.title, idempotencyKey: key,
    });
    await run(b, "b");
    const r = await run(a, "a");
    await sse.waitForMatch(f => f.type === "task.stream" && f.runId === r.id && f.chunk.kind === "finished");
    const taskFrames = frames.filter(
      (f): f is Extract<ServerFrame, { type: "task.stream" }> =>
        f.type === "task.stream" && f.taskId === a.id && f.runId === r.id,
    );
    expect(frames.some(f => f.type === "task.stream" && f.taskId === b.id)).toBeTrue();
    expect(taskFrames.filter(f => f.chunk.kind === "finished")).toHaveLength(1);
    expect(taskFrames.map(f => f.seq)).toEqual((await orch.traces.byRun(r.id)).map(s => s.seq));
    for (const events of [projectChat, taskFrames]) {
      for (const kind of ["state", "thinking_delta", "tool_start", "tool_end", "text_delta", "finished"]) {
        expect(events.some(f => f.chunk.kind === kind)).toBeTrue();
      }
      expect(events.find(f => f.chunk.kind === "tool_start")?.chunk).toMatchObject({
        argsJson: JSON.stringify({ limit: 1, password: "mock-stream" }),
      });
    }
    const recorder = orch.traces.recorder({ runId: r.id, taskId: a.id });
    const resultPreview = "password=mock-stream " + "文".repeat(5000) + " Bearer mock-tail";
    recorder.record({ kind: "tool_start", tool: "mock", argsJson: '{"token":"mock-stream"}', summary: "测试", callId: "spill" });
    recorder.record({ kind: "tool_end", callId: "spill", ok: false, resultPreview });
    await recorder.flush();
    await sse.waitForMatch(f => f.type === "task.stream" && f.chunk.kind === "tool_end" && f.chunk.callId === "spill");
    const last = [...frames].reverse().find(f => f.type === "task.stream" && f.chunk.kind === "tool_end" && f.chunk.callId === "spill")!;
    if (last.type === "task.stream" && last.chunk.kind === "tool_end") {
      expect(last.chunk.spillUri).toStartWith("trace://");
      expect(last.chunk.resultPreview).toBe(resultPreview.slice(0, 4096));
      expect(last.chunk.errorText).toBe(resultPreview.slice(0, 4096));
      expect((await rpc("traces.byRun", { runId: r.id })).at(-1)).toMatchObject({
        seq: last.seq, spillUri: last.chunk.spillUri, resultPreview: last.chunk.resultPreview,
      });
      const full = await rpc("traces.spill", { uri: last.chunk.spillUri! });
      expect(full?.text).toBe(resultPreview);
    } else throw new Error("缺少工具结束事件");
    await sse.close();
    const count = frames.length;
    recorder.record({ kind: "state", state: "done" });
    await recorder.flush();
    expect(frames.length).toBe(count);
  } finally { await orch.close(); }
});

test("RPC 未知方法在已知和未知命名空间下都保留请求 ID、状态码和错误体", async () => {
  const orch = await PipaLocalOrchestrator.open();
  try {
    const app = createBunDaemonApp(orch);
    for (const method of ["chat.missing", "tasks.missing", "docs.missing", "roles.missing", "missing"]) {
      const response = await app.request("/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "request-1", method }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        id: "request-1",
        ok: false,
        error: { code: "UNKNOWN_METHOD", message: `未知 RPC 方法：${method}` },
      });
    }
  } finally {
    await orch.close();
  }
});

test("v3.4 SPA 前端深链回退，API、资源、编码越界与目录符号链接拒绝，写请求仍需鉴权", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-34-spa-"));
  const orch = await PipaLocalOrchestrator.open();
  try {
    await Bun.write(join(dir, "index.html"), "<h1>app</h1>");
    await Bun.write(join(dir, "assets/app.js"), "export {}");
    await symlink(join(dir, "assets"), join(dir, "alias"));
    const app = createBunDaemonApp(orch, { staticDir: dir, masterSecret: secret });
    for (const path of ["/", "/chat/thread_a", "/projects/abc/chat", "/tasks/abc", "/docs/page", "/now", "/studio/roles"]) {
      expect(await (await app.request(path)).text()).toBe("<h1>app</h1>");
    }
    expect(await (await app.request("/assets/app.js")).text()).toBe("export {}");
    for (const path of ["/rpc", "/rpc/x", "/api", "/api/x", "/ws", "/ws/runner", "/healthcheck", "/hooks/x",
      "/missing.png", "/assets/unknown", "/alias/app.js", "/%2e%2e%2fsecret", "/docs/%00", "/%ZZ"]) {
      expect((await app.request(path)).status).toBe(404);
    }
    expect((await app.request("/rpc", { method: "POST", body: "{}" })).status).toBe(401);
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("v3.4 项目主管可改未锁定段落并创建监听，拒绝跨项目写入、改派和 Agent 完工，命中回原线程", async () => {
  let clock = 1_800_000_000_000;
  let version = "";
  let taskId = "";
  let otherId = "";
  const orch = await PipaLocalOrchestrator.open({
    now: () => clock,
    watchOptions: { dnsLookup: async () => ["93.184.216.34"] },
    fetchImpl: (async () => new Response("ready")) as unknown as typeof fetch,
    modelsForProject: () => createScriptedTestModels((ctx, i) => {
      if (ctx.lastUserText.includes("url_watch.triggered")) return { text: "收到外部信号" };
      if (i) return { text: "已登记" };
      return { toolCalls: [
        { id: "local", name: "bb_write", arguments: { uri: "bb://projects/scope/charter.md",
          body: "## 决定\n擅改\n## 进展\n新进展", if_version: version } },
        { id: "linked", name: "bb_read", arguments: { uri: "bb://docs/linked.md" } },
        { id: "foreign", name: "bb_write", arguments: { uri: "bb://projects/personal-ops/x.md",
          body: "越权", if_version: "new" } },
        { id: "task", name: "manage_task", arguments: { id: otherId, action: "update", title: "越权" } },
        { id: "done", name: "manage_task", arguments: { id: taskId, action: "update", status: "done" } },
        { id: "cross", name: "dispatch_task", arguments: {
          role_id: "writer", project_id: projectId, task_id: otherId, objective: "越权" } },
        { id: "url", name: "watch_url", arguments: { task_id: taskId, url: "https://ci.example.com/pipeline/1",
          interval_sec: 60, condition: { kind: "status_in", statuses: [200] } } },
      ] };
    }),
  });
  try {
    const { rpc } = client(orch);
    const project = await rpc("projects.create", {
      title: "范围", slug: "scope", leadRoleId: "writer",
      charterMd: "## 决定\n<!-- human-locked -->\n保留原话\n## 进展\n旧进展",
    });
    await orch.bb.write({ uri: "bb://docs/linked.md", projectId: project.id, docKind: "project_doc",
      title: "关联资料", body: "本项目资料", updatedBy: "human" });
    version = (await orch.bb.read(project.charterUri))!.entry.versionToken!;
    const thread = await rpc("chat.threads.create", { projectId: project.id, title: "监控" });
    taskId = (await rpc("tasks.create", { title: "跟进", projectId: project.id, dispatchMode: "backlog_only" })).id;
    otherId = (await rpc("tasks.create", { title: "其他", dispatchMode: "backlog_only" })).id;
    const receipt = await rpc("chat.send", { threadId: thread.id, text: "登记", wait: true });
    const steps = await orch.traces.byTurn(thread.id, receipt.turnId);
    for (const callId of ["foreign", "task", "cross", "done"]) {
      expect(steps.find(s => s.kind === "tool_end" && s.callId === callId)).toMatchObject({ ok: false });
    }
    for (const callId of ["local", "linked", "url"]) {
      expect(steps.find(s => s.kind === "tool_end" && s.callId === callId)).toMatchObject({ ok: true });
    }
    expect((await orch.workspace.getTask(otherId))?.title).toBe("其他");
    expect((await orch.workspace.getTask(taskId))?.status).toBe("waiting");
    expect(await orch.bb.read("bb://projects/personal-ops/x.md")).toBeNull();
    const body = (await orch.bb.read(project.charterUri))!.entry.body;
    expect(body).toContain("保留原话");
    expect(body).toContain("新进展");
    expect(body).not.toContain("擅改");
    clock += 90_000;
    await orch.tickAlarms(clock);
    await orch.waitAllIdle();
    const threads = await rpc("chat.threads.list", { projectId: project.id });
    expect(threads[0]?.messageCount).toBe(0);
    expect(await orch.conciergeState.listMessages()).toHaveLength(0);
    const trigger = (await orch.outbox.listAll()).find(i => i.eventType === "url_watch.triggered")!;
    const history = await orch.traces.byTurn(thread.id, trigger.idempotencyKey);
    expect(history.at(-1)).toMatchObject({ kind: "finished", text: "收到外部信号" });
  } finally { await orch.close(); }
});

test("v3.4 中止只作用于指定线程，失败回放且下一轮可继续", async () => {
  const started = Promise.withResolvers<void>();
  const orch = await PipaLocalOrchestrator.open({
    modelsForProject: () => createScriptedTestModels((_ctx, i) => {
      if (i > 0) return { text: "下一轮" };
      started.resolve();
      return { textChunks: ["分片", "完成"], chunkDelayMs: 60 };
    }),
  });
  try {
    const { rpc } = client(orch);
    const threadId = (await rpc("chat.threads.create", { title: "可中止" })).id;
    const receipt = await rpc("chat.send", { threadId, text: "取消此轮" });
    await started.promise;
    expect((await rpc("chat.abort", { threadId })).aborted).toBeTrue();
    await orch.waitAllIdle();
    const steps = await rpc("traces.byTurn", { threadId, turnId: receipt.turnId });
    expect(steps.some(s => s.kind === "error")).toBeTrue();
    expect(steps.at(-1)).toMatchObject({ kind: "finished", status: "cancelled" });
    expect((await rpc("chat.send", { threadId, text: "继续", wait: true })).answerText).toBe("下一轮");
  } finally { await orch.close(); }
});

test("v3.4 真实回环 SSE 建连首帧返回 sync 快照，按 taskId 接收最终产物与历史相同的序号", async () => {
  const orch = await PipaLocalOrchestrator.open({
    modelsForProject: () => createScriptedTestModels((_ctx, i) => i
      ? { text: "已写入测试文档" }
      : { thinkingChunks: ["检查文档"], toolCalls: [{ id: "write", name: "bb_write", arguments: {
        uri: "bb://projects/personal-ops/result.md", body: "完成", if_version: "new",
      } }] }),
  });
  const daemon = createBunDaemonServer(orch, { masterSecret: secret });
  const server = Bun.serve<RunnerWsData>({
    hostname: "127.0.0.1", port: 0, fetch: daemon.fetch, websocket: daemon.websocket,
  });
  const ac = new AbortController();
  const sse = await openSseStream(
    await fetch(`http://127.0.0.1:${server.port}/api/events`, {
      headers: { authorization: `Bearer ${secret}` },
      signal: ac.signal,
    }),
    ac,
  );
  try {
    // 浏览器旧 /ws 已彻底移除
    expect((await fetch(`http://127.0.0.1:${server.port}/ws`)).status).toBe(404);
    const task = await orch.workspace.createTask({ projectId, title: "回环测试" });
    const run = await orch.runner.run({
      taskId: task.id, projectId, roleId: "writer", inputText: task.title, idempotencyKey: "loopback",
    });
    await sse.waitForMatch(f => f.type === "task.stream" && f.runId === run.id && f.chunk.kind === "finished");
    const frames = sse.frames.filter(
      (f): f is Extract<ServerFrame, { type: "task.stream" }> =>
        f.type === "task.stream" && f.taskId === task.id && f.runId === run.id,
    );
    expect(frames.map(f => f.seq)).toEqual((await orch.traces.byRun(run.id)).map(s => s.seq));
    expect(frames.some(f => f.chunk.kind === "artifact" && f.chunk.uri === run.artifactUris[0])).toBeTrue();
    expect(frames.at(-1)?.chunk).toMatchObject({ kind: "finished", status: "done", text: run.summary });
  } finally {
    await sse.close();
    daemon.hub.close();
    server.stop(true);
    await orch.close();
  }
});

test("v3.4 实时与历史保留原始分片、嵌套头、JSON 格式、错误和产物 URI", async () => {
  const orch = await PipaLocalOrchestrator.open({ masterSecret: secret });
  try {
    const recorder = orch.traces.recorder({ threadId: "concierge", turnId: "fragments" });
    const live: ExecutionChunk[] = [];
    orch.traces.subscribe((_target, chunk) => { live.push(chunk); });
    const parts = ["普通文本 Bear", "er abc-", "def\nsecret", '="fake ', 'value"\n', "sk-ab", "cd ", "fake-master-", "for-v34 "];
    const start = {
      kind: "tool_start", callId: "task-123", tool: "mock", summary: "token=mock-summary",
      argsJson: JSON.stringify({ version_token: "v1-12345678", a: [{ headers: { "X-Api-Key": "xyz789" } }] }, null, 2),
    } as const;
    const end = {
      kind: "tool_end", callId: start.callId, tool: start.tool, ok: false, durationMs: 8,
      resultPreview: '{ "secret": "fake-result" }\n', errorText: "Authorization: Bearer abc-def",
    } as const;
    const uri = "https://example.com?access_token=mock-artifact";
    const events: ExecutionChunk[] = [
      ...parts.map(text => ({ kind: "thinking_delta" as const, text })),
      { kind: "text_delta", text: "Authorization: Bearer" },
      { kind: "usage", usage: { inputTokens: 3 } },
      { kind: "text_delta", text: " abc-def" },
      start, end, { kind: "artifact", uri },
      { kind: "error", errorText: end.errorText },
      { kind: "finished", status: "done", text: rawAnswer },
    ];
    for (const event of events) recorder.record(event);
    await recorder.flush();
    expect(live).toEqual(events);
    const steps = await orch.traces.byTurn("concierge", "fragments");
    expect(steps).toMatchObject([
      ...parts.map(text => ({ kind: "thinking", text })),
      { kind: "text", text: "Authorization: Bearer" },
      { kind: "usage", usage: { inputTokens: 3 } },
      { kind: "text", text: " abc-def" },
      { kind: "tool_start", callId: start.callId, argsJson: start.argsJson, summary: start.summary },
      { kind: "tool_end", resultPreview: end.resultPreview, errorText: end.errorText },
      { kind: "artifact", uri }, { kind: "error", errorText: end.errorText },
      { kind: "finished", text: rawAnswer },
    ]);
  } finally { await orch.close(); }
});

test("v3.4 下单时 Outbox 插入失败回滚原意、任务与回执，同键可安全重试", async () => {
  const orch = await PipaLocalOrchestrator.open({ deferDeliveryToOutbox: true });
  try {
    const { rpc } = client(orch);
    const order = () => rpc("tasks.create", { title: "事务测试" }, "transaction");
    await orch.db.exec(`CREATE TEMP TRIGGER fail_dispatch BEFORE INSERT ON outbox
      WHEN NEW.event_type='task.dispatch' BEGIN SELECT RAISE(ABORT,'模拟派活写入失败'); END`);
    await expect(order()).rejects.toThrow("模拟派活写入失败");
    const counts = () => orch.db.first(`SELECT
      (SELECT COUNT(*) FROM origin_messages WHERE idempotency_key='task-origin:transaction') AS origins,
      (SELECT COUNT(*) FROM tasks WHERE title='事务测试') AS tasks,
      (SELECT COUNT(*) FROM client_mutations WHERE mutation_id='transaction') AS receipts,
      (SELECT COUNT(*) FROM outbox WHERE event_type='task.dispatch') AS dispatches`);
    expect(await counts()).toEqual({ origins: 0, tasks: 0, receipts: 0, dispatches: 0 });
    await orch.db.exec("DROP TRIGGER fail_dispatch");
    const task = await order();
    expect(await order()).toEqual(task);
    expect(await counts()).toEqual({ origins: 1, tasks: 1, receipts: 1, dispatches: 1 });
  } finally { await orch.close(); }
});

test("v3.4 恢复时缺少会话或已超时的 Worker 留下失败轨迹且不会重发", async () => {
  const orch = await PipaLocalOrchestrator.open({ now: () => 10_000 });
  try {
    for (const expired of [false, true]) {
      const task = await orch.workspace.createTask({ projectId, title: "断点" });
      const run = await orch.taskRuns.startRun({
        taskId: task.id, projectId, roleId: "writer", requestText: task.title, startedAt: expired ? 1 : 9_900,
        intent: { requestHash: "test", policyHash: "test", maxDurationMs: 1000, maxCostUsd: 1 },
      });
      await orch.runner.recover(10_000);
      await orch.runner.recover(10_000);
      const status = expired ? "cancelled" : "failed";
      expect((await orch.taskRuns.getRun(run.id))?.status).toBe(status);
      const steps = await orch.traces.byRun(run.id);
      expect(steps.map(s => s.kind)).toEqual(["error", "finished"]);
      expect(steps[1]).toMatchObject({ kind: "finished", status });
      expect(await orch.taskRuns.listRuns({ taskId: task.id })).toHaveLength(1);
    }
  } finally { await orch.close(); }
});
