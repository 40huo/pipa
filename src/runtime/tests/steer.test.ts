// P1-3a RuntimeRunner.steerRun 离线单元测试：
// 覆盖 pi-durable 运行中 Worker 中途纠偏生效、Trace 持久化回放、终态清理及非运行/排队/不支持 steer 适配器错误边界
import { expect, test } from "bun:test";
import { BunSqliteDB } from "@pipa/platform/bun";
import {
  AgentConfigService,
  ActionGateService,
  AlarmMultiplexer,
  applyCoreMigrations,
  ExecutionReceiptService,
  ExecutionTraceService,
  OriginMessageService,
  ReviewRuleService,
  TaskRunService,
  UnifiedBlackboard,
  WorkspaceService,
} from "@pipa/core";
import { MemoryAlarmHost, MemoryBlobStore } from "@pipa/platform/bun";
import {
  createRuntimeHost,
  createScriptedTestModels,
  FAKE_MODEL_REF,
  McpClientManager,
  RuntimeRunner,
  type AgentRunHandle,
  type RuntimeEvent,
} from "../src/index.ts";

async function waitFor<T>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await Bun.sleep(25);
  }
  throw new Error(`等待条件超时（${timeoutMs}ms）`);
}

test("pi-durable 运行中 Worker 支持 steerRun 中途纠偏、写入可回放 Trace，并在终态后自动清理拒绝续插", async () => {
  const db = new BunSqliteDB();
  await applyCoreMigrations(db);
  const bb = new UnifiedBlackboard(db);
  const workspace = new WorkspaceService(db, bb);
  const agents = new AgentConfigService(db);
  const rules = new ReviewRuleService(db);
  const taskRuns = new TaskRunService(db);
  const traces = new ExecutionTraceService(db, () => Date.now());
  const gates = new ActionGateService(db);
  const receipts = new ExecutionReceiptService(db);
  const originMessages = new OriginMessageService(db);
  const blobs = new MemoryBlobStore();
  const mcp = new McpClientManager({ agents, receipts, blobs, bb });
  const schedules = new AlarmMultiplexer({ target: "project:personal-ops", db, alarmHost: new MemoryAlarmHost() });
  await workspace.ensureEvergreenProject();

  const seenUserTurns: string[] = [];
  const firstStepStarted = Promise.withResolvers<void>();
  let callCount = 0;

  const models = createScriptedTestModels((ctx) => {
    callCount += 1;
    seenUserTurns.push(ctx.lastUserText);
    if (callCount === 1) {
      firstStepStarted.resolve();
      // 模拟慢速流式生成，给中途 steer 留出确定性窗口
      return {
        textChunks: ["初始方向 ", "准备按方案A执行…"],
        chunkDelayMs: 90,
      };
    }
    if (ctx.lastUserText.includes("改为方案B并附风险清单")) {
      return {
        text: "收到中途纠偏，已切换为方案B并附上风险清单。",
      };
    }
    return { text: "未收到预期纠偏" };
  });

  const host = createRuntimeHost({
    agents,
    mcp,
    context: (projectId) => ({
      projectId,
      target: `project:${projectId}`,
      models,
      defaultModel: FAKE_MODEL_REF,
      bb,
      workspace,
      originMessages,
      traces,
      schedules,
      gates,
      taskRuns,
      receipts,
      blobs,
      sandbox: {
        async runScript() { return { ok: true, output: {} }; },
        async execContainer() { return { exitCode: 0, stdout: "", stderr: "" }; },
      },
      messaging: {
        async dispatchToTarget() {},
        async pushNotify() {},
      },
    }),
  });

  const runner = new RuntimeRunner({
    agents,
    workspace,
    rules,
    bb,
    taskRuns,
    registry: host.registry,
    traces,
  });

  try {
    const started = await runner.start({
      roleId: "researcher",
      workerOnly: true,
      projectId: "personal-ops",
      inputText: "调研方案A",
      idempotencyKey: "worker-steer-run-1",
    });

    await firstStepStarted.promise;

    const steerRes = await runner.steerRun(started.runId, "改为方案B并附风险清单");
    expect(steerRes).toMatchObject({
      runId: started.runId,
      taskId: started.taskId,
      steered: true,
      status: "running",
      text: "改为方案B并附风险清单",
    });

    const finished = await started.done;
    expect(finished.status).toBe("done");
    expect(finished.summary).toContain("已切换为方案B并附上风险清单");
    expect(callCount).toBe(2);
    expect(seenUserTurns[1]).toContain("改为方案B并附风险清单");

    // 校验 Trace 持久化了可回放的 steer 记录
    const traceSteps = await traces.byRun(started.runId);
    const steerSteps = traceSteps.filter((s) => s.kind === "steer");
    expect(steerSteps).toHaveLength(1);
    expect(steerSteps[0]).toMatchObject({
      kind: "steer",
      text: "改为方案B并附风险清单",
      actor: "human",
      runId: started.runId,
      taskId: started.taskId,
    });

    // 终态后活跃会话已清理，再调用 steerRun 返回明确 RUN_NOT_RUNNING 错误
    await expect(runner.steerRun(started.runId, "太晚了")).rejects.toThrow("RUN_NOT_RUNNING");
    await expect(runner.steerRun("non-existent-run", "不存在")).rejects.toThrow("RUN_NOT_FOUND");
    await expect(runner.steerRun(started.runId, "   ")).rejects.toThrow("INVALID_STEER");
  } finally {
    await runner.close();
    db.close();
  }
});

test("RuntimeRunner.steerRun 对排队中 Run 和不支持 steer 的外部适配器返回清晰错误码", async () => {
  const db = new BunSqliteDB();
  await applyCoreMigrations(db);
  const bb = new UnifiedBlackboard(db);
  const workspace = new WorkspaceService(db, bb);
  const agents = new AgentConfigService(db);
  const rules = new ReviewRuleService(db);
  const taskRuns = new TaskRunService(db);
  const traces = new ExecutionTraceService(db, () => Date.now());
  await workspace.ensureEvergreenProject();

  const acpRunning = Promise.withResolvers<void>();
  const acpRelease = Promise.withResolvers<void>();

  const host = createRuntimeHost({
    agents,
    mcp: new McpClientManager({
      agents,
      receipts: new ExecutionReceiptService(db),
      blobs: new MemoryBlobStore(),
      bb,
    }),
    context: () => {
      throw new Error("本用例仅测试外部 ACP 适配器与排队态");
    },
  });

  host.registry.registerAcp({
    kind: "acp",
    id: "acp:no-steer",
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
        sessionId: `acp-sess-${spec.runId}`,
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

  await agents.upsertRole({
    id: "acp-worker",
    slug: "acp-worker",
    name: "外部编码器",
    kind: "worker",
    runtimeId: "acp:no-steer",
    builtinTools: ["bb_read"],
  });

  const runner = new RuntimeRunner({
    agents,
    workspace,
    rules,
    bb,
    taskRuns,
    registry: host.registry,
    traces,
  });

  try {
    const task = await workspace.createTask({
      projectId: "personal-ops",
      title: "验证 ACP 与排队 Steer 错误",
      roleId: "acp-worker",
      actor: "human",
    });

    const first = await runner.start({
      roleId: "acp-worker",
      workerOnly: true,
      projectId: "personal-ops",
      taskId: task.id,
      inputText: "执行第一轮",
      idempotencyKey: "acp-run-1",
    });
    await acpRunning.promise;

    // 同一任务再启第二轮，因写租约被占用进入 queued
    const second = await runner.start({
      roleId: "acp-worker",
      workerOnly: true,
      projectId: "personal-ops",
      taskId: task.id,
      inputText: "执行第二轮",
      idempotencyKey: "acp-run-2",
    });
    expect(second.queued).toBe(true);

    await waitFor(async () => (await taskRuns.getRun(first.runId))?.status === "running");
    await expect(runner.steerRun(first.runId, "尝试插话 ACP")).rejects.toThrow("STEER_UNSUPPORTED");
    await expect(runner.steerRun(second.runId, "尝试插话排队中 Run")).rejects.toThrow("RUN_QUEUED");

    acpRelease.resolve();
    const [r1, r2] = await Promise.all([first.done, second.done]);
    expect(r1.status).toBe("done");
    expect(r2.status).toBe("done");
  } finally {
    acpRelease.resolve();
    await runner.close();
    db.close();
  }
});
