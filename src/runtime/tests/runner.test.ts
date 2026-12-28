import { expect, test } from "bun:test";
import { BunSqliteDB } from "@pipa/platform/bun";
import {
  AgentConfigService,
  applyCoreMigrations,
  ReviewRuleService,
  TaskRunService,
  UnifiedBlackboard,
  WorkspaceService,
} from "@pipa/core";
import {
  RuntimeRegistry,
  RuntimeRunner,
  type AcpRuntimeAdapter,
  type AgentRunHandle,
  type CompiledRunSpec,
  type RuntimeEvent,
} from "../src/index.ts";

const features = {
  streaming: true,
  durablePause: false,
  supportsMcpAttach: true,
  supportsSteer: false,
  supportsCancel: true,
};

async function setup(db: BunSqliteDB, startRun: AcpRuntimeAdapter["startRun"]) {
  await applyCoreMigrations(db);
  const bb = new UnifiedBlackboard(db);
  const workspace = new WorkspaceService(db, bb);
  const agents = new AgentConfigService(db);
  const rules = new ReviewRuleService(db);
  const taskRuns = new TaskRunService(db);
  const registry = new RuntimeRegistry();
  registry.registerAcp({
    kind: "acp",
    id: "acp:test",
    capabilities: features,
    healthCheck: async () => ({ ok: true }),
    close: async () => {},
    startRun,
  });
  const runner = new RuntimeRunner({ agents, workspace, rules, taskRuns, registry, bb });
  await workspace.ensureEvergreenProject();
  await agents.upsertRole({
    id: "writer",
    runtimeId: "acp:test",
    builtinTools: ["dispatch_task", "bb_write"],
  });
  return { runner, registry, agents, taskRuns, workspace };
}

const base = { roleId: "writer", projectId: "personal-ops", inputText: "执行" };

test("SPI 外层先留档再启动，超时、中止、超额及异常断流均留终态，幂等重放不重跑", async () => {
  const db = new BunSqliteDB();
  const cancelled = new Set<string>();
  const ledgerStates: string[] = [];
  let calls = 0;
  const ready = Promise.withResolvers<void>();
  const { runner, workspace, taskRuns } = await setup(db, async (spec) => {
    calls++;
    ledgerStates.push((await taskRuns.getRun(spec.runId))!.status);
    const key = spec.idempotencyKey;
    if (key === "init") throw new Error("模拟启动失败");
    if (key === "slow") await Bun.sleep(70);
    const stop = Promise.withResolvers<void>();
    return {
      runId: spec.runId,
      sessionId: "session",
      async *events(): AsyncIterable<RuntimeEvent> {
        yield { kind: "usage", usage: { costUsd: key === "cost" ? 6 : 1, inputTokens: 12 } };
        yield { kind: "text_delta", text: "部分文本" };
        yield { kind: "artifact", uri: "bb://result" };
        if (key === "eof") return;
        if (key === "throw") throw new Error("异常退出");
        if (key === "abort") ready.resolve();
        if (key === "timeout" || key === "abort") await stop.promise;
        yield { kind: "finished", status: "done", text: "完整文本" };
      },
      async cancel() {
        cancelled.add(key);
        stop.resolve();
      },
    };
  });
  try {
    for (const idempotencyKey of ["init", "throw", "eof"]) {
      const run = await runner.run({ ...base, idempotencyKey });
      expect(run.status).toBe("failed");
      expect(run.endedAt).not.toBeNull();
      if (idempotencyKey !== "init") expect(run.summary).toContain("部分文本");
    }
    const cost = await runner.run({ ...base, idempotencyKey: "cost", maxCostUsd: 100 });
    expect(cost).toMatchObject({ status: "cancelled", usage: { costUsd: 6 } });
    expect(cost.summary).toContain("费用上限");
    for (const idempotencyKey of ["timeout", "slow"]) {
      const run = await runner.run({ ...base, idempotencyKey, maxDurationMs: 20 });
      expect(run.status).toBe("cancelled");
      expect(run.summary).toContain("执行超时");
    }
    const signal = new AbortController();
    const pending = runner.run({ ...base, idempotencyKey: "abort", signal: signal.signal });
    await ready.promise;
    signal.abort();
    expect((await pending).status).toBe("cancelled");
    const input = { ...base, idempotencyKey: "success" };
    const [a, b] = await Promise.all([runner.run(input), runner.run(input)]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({
      status: "done",
      runtimeId: "acp:test",
      summary: "完整文本",
      artifactUris: ["bb://result"],
      usage: { inputTokens: 12 },
    });
    expect((await workspace.getTask(a.taskId))?.status).toBe("in_review");
    await expect(runner.run({ ...input, inputText: "换参" })).rejects.toThrow("幂等键冲突");
    await Bun.sleep(70);
    for (const key of ["timeout", "abort", "slow", "cost"]) expect(cancelled.has(key)).toBe(true);
    expect(calls).toBe(8);
    expect(ledgerStates).toEqual(Array(8).fill("running"));
    expect(await taskRuns.listRuns()).toHaveLength(8);
    expect(await taskRuns.listRuns({ status: "running" })).toHaveLength(0);
    expect(await db.query("SELECT * FROM events WHERE type='task_run.recorded'")).toHaveLength(8);
  } finally {
    await runner.close();
    db.close();
  }
});

test("节点接口按能力匹配，不回退本机，不向适配器传递未授权工具和目录", async () => {
  const db = new BunSqliteDB();
  const specs: CompiledRunSpec[] = [];
  const { agents, registry, runner } = await setup(db, async () => {
    throw new Error("不应在本机执行");
  });
  try {
    await agents.upsertRole({ id: "writer", executionTarget: "node:laptop" });
    const input = { ...base, idempotencyKey: "remote" };
    await expect(runner.run(input)).rejects.toThrow("远端执行节点");
    registry.registerNode({
      id: "remote:laptop",
      kind: "remote-node",
      capabilities: features,
      healthCheck: async () => ({ ok: true }),
      supports: (id) => id === "acp:test",
      async startRun(spec): Promise<AgentRunHandle> {
        specs.push(spec);
        return {
          runId: spec.runId,
          sessionId: "remote-session",
          cancel: async () => {},
          async *events() {
            yield { kind: "finished", status: "done", text: "已完成" };
          },
        };
      },
      close: async () => {},
    });
    await expect(runner.run({ ...input, workspaceDir: "/private" })).rejects.toThrow("工作目录");
    expect(await runner.run(input)).toMatchObject({
      nodeId: "laptop",
      runtimeId: "acp:test",
      sessionId: "remote-session",
    });
    expect(specs).toHaveLength(1);
    expect(specs[0]!.role.builtinTools).toEqual(["bb_write"]);
  } finally {
    await runner.close();
    db.close();
  }
});
