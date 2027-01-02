// PiPa v3.8 P1-3a 端到端离线回归测试：
// 1. 项目主管线程与非默认全局线程在运行中通过 chat.send(mode="steer") 真实触发 whenBusy="steer"、落盘用户消息与 Trace，保持幂等与附件兼容
// 2. 同会话串行 + 不丢待审回报红线：中途 Steer 不覆盖、不丢弃并发到达的后台任务汇报或 held_updates，待轮次收敛后完整合批呈现
// 3. 运行中 pi-durable Worker 经 task_runs.steer 收到中途纠偏、SSE 与 Trace 落盘可回放；校验鉴权、幂等及对已结束/不支持 steer 的明确报错
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ChatReceipt,
  ChatThread,
  ConciergeMessageItem,
  Project,
  ServerFrame,
  TaskRunLaunchResult,
  TaskRunSteerResult,
  TraceStep,
} from "@pipa/protocol";
import {
  createScriptedTestModels,
  type AgentRunHandle,
  type RuntimeEvent,
} from "@pipa/runtime";
import { createBunDaemonApp, createBunDaemonServer, type RunnerWsData } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";
import { openSseStream } from "./helpers/sse.ts";

const SECRET = "v38-p1-3a-steer-secret";

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 6000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await Bun.sleep(30);
  }
  throw new Error(`等待条件超时（${timeoutMs}ms）`);
}

async function rpcJson<T>(
  base: string,
  method: string,
  params: Record<string, unknown>,
  opts?: { mutationId?: string; secret?: string | null },
): Promise<{
  status: number;
  body: { ok: boolean; result: T; error?: { code: string; message: string } };
}> {
  const mutationId = opts?.mutationId ?? crypto.randomUUID();
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts?.secret !== null) {
    headers["authorization"] = `Bearer ${opts?.secret ?? SECRET}`;
  }
  const res = await fetch(`${base}/rpc`, {
    method: "POST",
    headers,
    body: JSON.stringify({ id: mutationId, method, params, clientMutationId: mutationId }),
  });
  return {
    status: res.status,
    body: (await res.json()) as {
      ok: boolean;
      result: T;
      error?: { code: string; message: string };
    },
  };
}

test("项目主管线程与非默认全局线程运行中 chat.send(mode=steer) 真实触发 whenBusy=steer、保留附件与幂等并落盘 Trace", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-p13a-chat-steer-"));
  const stepStarted = new Map<string, PromiseWithResolvers<void>>();
  const threadCalls = new Map<string, number>();
  const capturedInputs = new Map<string, string[]>();

  const orch = await PipaLocalOrchestrator.open({
    masterSecret: SECRET,
    dbPath: join(dir, "pipa.sqlite"),
    modelsForProject: (projectId) =>
      createScriptedTestModels((ctx) => {
        const key = projectId;
        const n = (threadCalls.get(key) ?? 0) + 1;
        threadCalls.set(key, n);
        const list = capturedInputs.get(key) ?? [];
        list.push(ctx.lastUserText);
        capturedInputs.set(key, list);

        if (ctx.lastUserText.includes("纠偏指令")) {
          return { text: `已按纠偏执行（${key}）：${ctx.lastUserText.includes("spec.txt") ? "已读取附件" : "纯文本"}` };
        }
        stepStarted.get(key)?.resolve();
        return {
          textChunks: ["正在生成初稿…", "准备进一步展开…"],
          chunkDelayMs: 90,
        };
      }),
  });
  const daemon = createBunDaemonServer(orch, { masterSecret: SECRET });
  const server = Bun.serve<RunnerWsData>({
    hostname: "127.0.0.1",
    port: 0,
    fetch: daemon.fetch,
    websocket: daemon.websocket,
  });
  const base = `http://127.0.0.1:${server.port}`;

  try {
    // 1) 创建带自定义项目主管的项目与独立项目线程 + 非默认全局线程
    const lead = await orch.agents.upsertRole({
      name: "架构主管",
      slug: "arch-lead",
      kind: "concierge",
      systemPrompt: "你是架构主管。",
    });
    const projRes = await rpcJson<Project>(base, "projects.create", {
      slug: "alpha-steer",
      title: "Alpha 纠偏项目",
      leadRoleId: lead.id,
    });
    expect(projRes.body.ok).toBe(true);
    const project = projRes.body.result;
    const projectThreadId = `project:${project.id}`;

    const customThreadRes = await rpcJson<ChatThread>(base, "chat.threads.create", {
      scope: "global",
      title: "非默认全局线程",
    });
    expect(customThreadRes.body.ok).toBe(true);
    const customGlobalThreadId = customThreadRes.body.result.id;

    // 订阅 SSE 验证 steer 分片实时广播
    const ac = new AbortController();
    const sse = await openSseStream(
      await fetch(`${base}/api/events`, {
        headers: { authorization: `Bearer ${SECRET}` },
        signal: ac.signal,
      }),
      ac,
    );
    await sse.waitForMatch((f) => f.type === "sync");

    // 上传一个文本附件用于验证中途 Steer 兼容附件绑定
    const form = new FormData();
    form.append("file", new File(["核心约束：优先保兼容性"], "spec.txt", { type: "text/plain" }));
    form.append("threadId", projectThreadId);
    form.append("projectId", project.id);
    const uploadRes = await fetch(`${base}/api/attachments`, {
      method: "POST",
      headers: { authorization: `Bearer ${SECRET}` },
      body: form,
    });
    const uploadJson = (await uploadRes.json()) as { ok: true; attachment: { id: string } };
    expect(uploadJson.ok).toBe(true);
    const attId = uploadJson.attachment.id;

    // 2) 项目主管线程运行中发送 mode="steer"（带附件 + 校验 clientMutationId 幂等）
    const projGate = Promise.withResolvers<void>();
    stepStarted.set(project.id, projGate);

    const firstProjTurn = await rpcJson<ChatReceipt>(base, "chat.send", {
      threadId: projectThreadId,
      text: "请先起草方案一",
      wait: false,
    });
    expect(firstProjTurn.body.ok).toBe(true);
    await projGate.promise;

    const steerMutationId = "proj-steer-idem-1";
    const steerProjRes = await rpcJson<ChatReceipt>(
      base,
      "chat.send",
      {
        threadId: projectThreadId,
        text: "纠偏指令：切换方案二",
        attachmentIds: [attId],
        mode: "steer",
        wait: false,
      },
      { mutationId: steerMutationId },
    );
    expect(steerProjRes.status).toBe(200);
    expect(steerProjRes.body.ok).toBe(true);
    expect(steerProjRes.body.result.steered).toBe(true);

    // 相同 clientMutationId 重放返回同一回执，不触发二次插话
    const replaySteerRes = await rpcJson<ChatReceipt>(
      base,
      "chat.send",
      {
        threadId: projectThreadId,
        text: "纠偏指令：切换方案二",
        attachmentIds: [attId],
        mode: "steer",
        wait: false,
      },
      { mutationId: steerMutationId },
    );
    expect(replaySteerRes.body.result).toEqual(steerProjRes.body.result);

    await orch.waitAllIdle();

    const projMsgs = await rpcJson<{ messages: ConciergeMessageItem[] }>(base, "chat.messages.list", {
      threadId: projectThreadId,
      limit: 20,
    });
    const projList = projMsgs.body.result.messages;
    expect(projList.some((m) => m.role === "user" && m.text.includes("纠偏指令：切换方案二") && m.attachments?.[0]?.id === attId)).toBe(true);
    expect(projList.some((m) => m.role === "assistant" && m.text.includes("已按纠偏执行") && m.text.includes("已读取附件"))).toBe(true);

    // 校验该轮 Trace 持久化和 SSE 流均记录了 steer 事件
    const projTrace = await rpcJson<TraceStep[]>(base, "traces.byTurn", {
      threadId: projectThreadId,
      turnId: firstProjTurn.body.result.turnId,
    });
    expect(projTrace.body.result.filter((s) => s.kind === "steer")).toHaveLength(1);
    expect(projTrace.body.result.find((s) => s.kind === "steer")).toMatchObject({
      kind: "steer",
      text: "纠偏指令：切换方案二",
      actor: "human",
    });
    expect(
      sse.frames.some(
        (f) =>
          f.type === "chat.stream" &&
          f.threadId === projectThreadId &&
          f.chunk.kind === "steer" &&
          f.chunk.text === "纠偏指令：切换方案二",
      ),
    ).toBe(true);

    // 3) 非默认全局线程运行中发送 mode="steer"
    const globalGate = Promise.withResolvers<void>();
    stepStarted.set("personal-ops", globalGate);

    const firstCustomTurn = await rpcJson<ChatReceipt>(base, "chat.send", {
      threadId: customGlobalThreadId,
      text: "先整理待办清单",
      wait: false,
    });
    expect(firstCustomTurn.body.ok).toBe(true);
    await globalGate.promise;

    const steerCustomRes = await rpcJson<ChatReceipt>(base, "chat.send", {
      threadId: customGlobalThreadId,
      text: "纠偏指令：只保留高优三项",
      mode: "steer",
      wait: false,
    });
    expect(steerCustomRes.status).toBe(200);
    expect(steerCustomRes.body.ok).toBe(true);
    expect(steerCustomRes.body.result.steered).toBe(true);

    await orch.waitAllIdle();

    const customMsgs = await rpcJson<{ messages: ConciergeMessageItem[] }>(base, "chat.messages.list", {
      threadId: customGlobalThreadId,
      limit: 20,
    });
    expect(customMsgs.body.result.messages.some((m) => m.role === "user" && m.text.includes("纠偏指令：只保留高优三项"))).toBe(true);
    expect(customMsgs.body.result.messages.some((m) => m.role === "assistant" && m.text.includes("已按纠偏执行"))).toBe(true);

    const customTrace = await rpcJson<TraceStep[]>(base, "traces.byTurn", {
      threadId: customGlobalThreadId,
      turnId: firstCustomTurn.body.result.turnId,
    });
    expect(customTrace.body.result.filter((s) => s.kind === "steer")).toHaveLength(1);
    ac.abort();
  } finally {
    server.stop(true);
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("同会话串行 + 不丢待审回报红线：中途 Steer 不覆盖、不丢弃 held_updates 与并发到达的后台汇报，轮次收敛后合批呈现", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-p13a-held-redline-"));
  let nowMs = 1_700_000_000_000;
  const firstTurnActive = Promise.withResolvers<void>();
  const modelCalls: string[] = [];

  const orch = await PipaLocalOrchestrator.open({
    masterSecret: SECRET,
    dbPath: join(dir, "pipa.sqlite"),
    now: () => nowMs,
    modelsForProject: () =>
      createScriptedTestModels((ctx) => {
        modelCalls.push(ctx.lastUserText);
        if (ctx.lastUserText.includes("[回归汇总唤醒]") || ctx.lastUserText.includes("[静默期合并唤醒]")) {
          return {
            text: "汇总汇报已完成：包含后台交卷A与后台交卷B。",
            toolCalls: [
              {
                id: `pm-${modelCalls.length}`,
                name: "post_message",
                arguments: {
                  body: `已合并汇报待审进展：${ctx.lastUserText.includes("后台交卷A") && ctx.lastUserText.includes("后台交卷B") ? "完整无遗漏(A+B)" : "残缺"}`,
                  category: "finished",
                  notify: false,
                },
              },
            ],
            stopReason: "toolUse",
          };
        }
        if (ctx.lastUserText.includes("中途插话：先给摘要")) {
          return { text: "已按中途插话先给出摘要结论。" };
        }
        if (ctx.messages.some((m) => m.role === "toolResult")) {
          return { text: "完成" };
        }
        firstTurnActive.resolve();
        return {
          textChunks: ["开始分析任务…", "持续整理细节…"],
          chunkDelayMs: 110,
        };
      }),
  });
  const app = createBunDaemonApp(orch, { masterSecret: SECRET });

  async function callRpc<T>(method: string, params: Record<string, unknown>) {
    const id = crypto.randomUUID();
    const res = await app.request("/rpc", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${SECRET}`,
      },
      body: JSON.stringify({ id, method, params, clientMutationId: id }),
    });
    return (await res.json()) as { ok: boolean; result: T; error?: { code: string; message: string } };
  }

  try {
    // 1) 启动总管家第 1 轮长回答
    const startRes = await callRpc<ChatReceipt>("chat.send", {
      threadId: "concierge",
      text: "请详细评估本周交付计划",
      wait: false,
    });
    expect(startRes.ok).toBe(true);
    await firstTurnActive.promise;

    // 2) 会话忙期间：到达两条后台暂存进展（held_updates），并入队一条静默/回归唤醒
    await orch.conciergeState.recordSilentAck({
      reason: "holding_updates",
      isUserInitiated: false,
      turnId: "bg-report-a",
      heldUpdate: {
        sourceKind: "task_completed",
        sourceRef: "task-a",
        summary: "后台交卷A：接口性能基准已落盘",
      },
    });
    await orch.outbox.enqueue({
      idempotencyKey: "wake:busy-batch:1",
      eventType: "concierge.wake",
      target: "concierge",
      payload: { kind: "quiet", wakeSeq: 1 },
    });

    // 在第 1 轮尚在运行时尝试 drainOutbox：因会话忙必须 defer，不得提前标 flushed
    const midDrain = await orch.drainOutbox(nowMs);
    expect(midDrain.delivered).toBe(0);
    expect((await orch.conciergeState.listUnflushedUpdates(10)).length).toBe(1);

    // 3) 用户在此时中途 Steer 插话，同时第二条后台进展到达
    const steerRes = await callRpc<ChatReceipt>("chat.send", {
      threadId: "concierge",
      text: "中途插话：先给摘要",
      mode: "steer",
      wait: false,
    });
    expect(steerRes.ok).toBe(true);
    expect(steerRes.result.steered).toBe(true);

    await orch.conciergeState.recordSilentAck({
      reason: "holding_updates",
      isUserInitiated: false,
      turnId: "bg-report-b",
      heldUpdate: {
        sourceKind: "task_completed",
        sourceRef: "task-b",
        summary: "后台交卷B：安全巡检报告已就绪",
      },
    });

    // 4) 等待第 1 轮（含 steer）收敛并自动触发 onTurnIdle 补送合批后的 held_updates
    await orch.waitAllIdle();

    // 确认所有待审进展均在当前轮次收敛后完整合批交付、零遗漏
    expect((await orch.conciergeState.listUnflushedUpdates(10)).length).toBe(0);
    const msgs = await callRpc<{ messages: ConciergeMessageItem[] }>("chat.messages.list", {
      threadId: "concierge",
      limit: 30,
    });
    expect(msgs.result.messages.some((m) => m.role === "assistant" && m.text.includes("已按中途插话先给出摘要结论"))).toBe(true);
    expect(msgs.result.messages.some((m) => m.role === "assistant" && m.text.includes("完整无遗漏(A+B)"))).toBe(true);
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("task_runs.steer RPC 全链路：鉴权防越权、幂等去重、实时 SSE/Trace 落盘及非运行/不支持 steer 报错", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-p13a-worker-rpc-"));
  const workerStarted = Promise.withResolvers<void>();
  let workerCall = 0;

  const orch = await PipaLocalOrchestrator.open({
    masterSecret: SECRET,
    dbPath: join(dir, "pipa.sqlite"),
    modelsForProject: () =>
      createScriptedTestModels((ctx) => {
        workerCall += 1;
        if (workerCall === 1) {
          workerStarted.resolve();
          return {
            textChunks: ["Worker 正在调研 ", "默认目录…"],
            chunkDelayMs: 90,
          };
        }
        return {
          text: ctx.lastUserText.includes("只检查安全边界")
            ? "已按人工纠偏聚焦安全边界检查并完成交付。"
            : "未收到纠偏",
        };
      }),
  });

  // 注册一个不支持 steer 的 ACP 测试适配器以校验 RPC 返回 STEER_UNSUPPORTED
  const acpRunning = Promise.withResolvers<void>();
  const acpRelease = Promise.withResolvers<void>();
  orch.registry.registerAcp({
    kind: "acp",
    id: "acp:plain",
    capabilities: {
      streaming: true,
      durablePause: false,
      supportsMcpAttach: true,
      supportsSteer: false,
      supportsCancel: true,
    },
    healthCheck: async () => ({ ok: true }),
    close: async () => {},
    async startRun(spec): Promise<AgentRunHandle> {
      return {
        runId: spec.runId,
        sessionId: `sess-${spec.runId}`,
        async *events(): AsyncIterable<RuntimeEvent> {
          yield { kind: "state", state: "running" };
          acpRunning.resolve();
          await acpRelease.promise;
          yield { kind: "finished", status: "done", text: "ACP 完成" };
        },
        async cancel() {
          acpRelease.resolve();
        },
      };
    },
  });
  await orch.agents.upsertRole({
    id: "plain-acp-worker",
    slug: "plain-acp-worker",
    name: "外部 ACP Worker",
    kind: "worker",
    runtimeId: "acp:plain",
    builtinTools: ["bb_read"],
  });

  const daemon = createBunDaemonServer(orch, { masterSecret: SECRET });
  const server = Bun.serve<RunnerWsData>({
    hostname: "127.0.0.1",
    port: 0,
    fetch: daemon.fetch,
    websocket: daemon.websocket,
  });
  const base = `http://127.0.0.1:${server.port}`;

  // 另建一个未启用主密钥的 app 验证无鉴权禁止调用 task_runs.steer
  const unauthApp = createBunDaemonApp(orch, {});

  try {
    // 1) 未启用主密钥鉴权 -> 403 FORBIDDEN
    const noSecretRes = await unauthApp.request("/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "unauth-1", method: "task_runs.steer", params: { runId: "any", text: "hi" } }),
    });
    expect(noSecretRes.status).toBe(403);
    expect(((await noSecretRes.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN");

    // 2) Agent 绕权尝试互插 -> 403 FORBIDDEN
    const agentAttempt = await rpcJson(base, "task_runs.steer", {
      runId: "any",
      text: "agent 越权插话",
      actor: "agent",
    });
    expect(agentAttempt.status).toBe(403);
    expect(agentAttempt.body.error?.code).toBe("FORBIDDEN");

    // 3) 启动 pi-durable Worker 并建立 SSE 监听
    const ac = new AbortController();
    const sse = await openSseStream(
      await fetch(`${base}/api/events`, {
        headers: { authorization: `Bearer ${SECRET}` },
        signal: ac.signal,
      }),
      ac,
    );
    await sse.waitForMatch((f) => f.type === "sync");

    const launched = await rpcJson<TaskRunLaunchResult>(base, "roles.run", {
      roleId: "researcher",
      inputText: "分析整个仓库",
    });
    expect(launched.body.ok).toBe(true);
    const runId = launched.body.result.runId;
    await workerStarted.promise;

    const steerMutId = "worker-steer-mut-1";
    const steered = await rpcJson<TaskRunSteerResult>(
      base,
      "task_runs.steer",
      { runId, text: "只检查安全边界" },
      { mutationId: steerMutId },
    );
    expect(steered.status).toBe(200);
    expect(steered.body.ok).toBe(true);
    expect(steered.body.result).toMatchObject({
      runId,
      steered: true,
      status: "running",
      text: "只检查安全边界",
    });

    // 幂等重放返回同一回执；同 mutationId 不同文本报 409 冲突
    const replayed = await rpcJson<TaskRunSteerResult>(
      base,
      "task_runs.steer",
      { runId, text: "只检查安全边界" },
      { mutationId: steerMutId },
    );
    expect(replayed.status).toBe(200);
    expect(replayed.body.result).toEqual(steered.body.result);

    const conflict = await rpcJson<TaskRunSteerResult>(
      base,
      "task_runs.steer",
      { runId, text: "篡改参数" },
      { mutationId: steerMutId },
    );
    expect(conflict.status).toBe(409);

    // 等待 Worker 完成并核对交付摘要、SSE 实时分片与持久化 Trace
    await waitFor(async () => {
      const r = await orch.taskRuns.getRun(runId);
      return r?.status === "done" ? r : false;
    });
    const finalRun = (await orch.taskRuns.getRun(runId))!;
    expect(finalRun.summary).toContain("已按人工纠偏聚焦安全边界检查并完成交付");

    const traceSteps = await rpcJson<TraceStep[]>(base, "traces.byRun", { runId });
    expect(traceSteps.body.result.filter((s) => s.kind === "steer")).toHaveLength(1);
    expect(traceSteps.body.result.find((s) => s.kind === "steer")).toMatchObject({
      kind: "steer",
      text: "只检查安全边界",
      actor: "human",
    });
    expect(
      sse.frames.some(
        (f) =>
          f.type === "task.stream" &&
          f.runId === runId &&
          f.chunk.kind === "steer" &&
          f.chunk.text === "只检查安全边界",
      ),
    ).toBe(true);

    // 4) Run 已结束 -> 返回 409 RUN_NOT_RUNNING
    const afterDone = await rpcJson<TaskRunSteerResult>(base, "task_runs.steer", {
      runId,
      text: "结束后补插",
    });
    expect(afterDone.status).toBe(409);
    expect(afterDone.body.error?.code).toBe("RUN_NOT_RUNNING");

    // 5) 不支持 steer 的 ACP Worker -> 返回 409 STEER_UNSUPPORTED
    const acpLaunch = await rpcJson<TaskRunLaunchResult>(base, "roles.run", {
      roleId: "plain-acp-worker",
      inputText: "运行外部编码器",
    });
    expect(acpLaunch.body.ok).toBe(true);
    await acpRunning.promise;

    const acpSteer = await rpcJson<TaskRunSteerResult>(base, "task_runs.steer", {
      runId: acpLaunch.body.result.runId,
      text: "尝试插话 ACP",
    });
    expect(acpSteer.status).toBe(409);
    expect(acpSteer.body.error?.code).toBe("STEER_UNSUPPORTED");

    acpRelease.resolve();
    await waitFor(async () => {
      const r = await orch.taskRuns.getRun(acpLaunch.body.result.runId);
      return r?.status === "done" ? r : false;
    });
    ac.abort();
  } finally {
    acpRelease.resolve();
    server.stop(true);
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});
