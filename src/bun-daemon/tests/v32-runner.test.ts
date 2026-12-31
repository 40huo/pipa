import { expect, test } from "bun:test";
import { mkdtemp, rm, readdir, mkdir, rename, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@pipa/core";
import {
  parseRunnerConfig,
  startRunner,
  connectNode,
} from "../../runtime/src/adapters/remote-node/runner.ts";
import { resolveJob } from "../../runtime/src/adapters/acp/config.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";
import { createBunDaemonServer, type DaemonWsData } from "../src/index.ts";

const masterSecret = "fake-control-secret";
const nodeToken = "b".repeat(64);
const id = "laptop";
const env = { ONLY_FAKE: "yes", UNLISTED: "no", PIPA_MASTER_SECRET: masterSecret };
const config = (dir: string) => ({
  id,
  nodeToken,
  url: "wss://fake.invalid/ws/runner",
  workdirs: { repo: dir },
  runtimes: {
    "acp:fake": {
      command: process.execPath,
      args: [join(import.meta.dir, "fixtures/fake-acp.ts")],
      env: ["ONLY_FAKE"],
    },
  },
});
const request = {
  projectId: "personal-ops",
  roleId: "writer",
  idempotencyKey: "node",
  inputText: "隧道",
  maxDurationMs: 3000,
};
const heartbeat = {
  type: "heartbeat",
  capabilities: { runtimes: ["acp:fake"], workdirs: ["repo"], mcp: ["pipa"] },
};

async function waitUntil<T>(fn: () => Promise<T>) {
  const end = performance.now() + 3000;
  do {
    const value = await fn();
    if (value) return value;
    await Bun.sleep(15);
  } while (performance.now() < end);
  throw new Error("节点等待超时");
}

async function setup() {
  const orch = await PipaLocalOrchestrator.open({ masterSecret });
  await orch.agents.upsertRole({
    id: "writer",
    runtimeId: "acp:fake",
    executionTarget: "node:laptop",
    policy: { allowShell: true, allowedWorkdirs: ["repo", "other"] },
    builtinTools: ["bb_read", "bb_write"],
  });
  const daemon = createBunDaemonServer(orch, { masterSecret });
  const server = Bun.serve<DaemonWsData>({
    hostname: "127.0.0.1",
    port: 0,
    fetch: daemon.fetch,
    websocket: daemon.websocket,
  });
  const url = `ws://127.0.0.1:${server.port}/ws/runner`;
  const rpc = async (method: string, params: Record<string, unknown> = {}, secret = masterSecret) => {
    const res = await daemon.app.request("/rpc", {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ id: "test", method, params, clientMutationId: crypto.randomUUID() }),
    });
    return { status: res.status, ...((await res.json()) as { result: unknown }) };
  };
  const registered = await rpc("runner.nodes.register", { id, tokenHash: await sha256Hex(nodeToken) });
  expect(registered.result).toMatchObject({ id, status: "offline" });
  const online = () => waitUntil(async () => (await orch.nodes.list())[0]?.status === "online");
  return {
    orch,
    url,
    rpc,
    online,
    async close() {
      await server.stop(true);
      await orch.close();
    },
  };
}

test("节点配对摘要、鉴权、心跳和撤销与人类控制面隔离，不泄露令牌或 SQLite", async () => {
  const { orch, rpc, online, url, close } = await setup();
  const ws = connectNode(url, { "X-Pipa-Node": id, Authorization: `Bearer ${nodeToken}` });
  try {
    ws.onopen = () => ws.send(JSON.stringify(heartbeat));
    await online();
    expect((await rpc("runner.nodes.list", {}, nodeToken)).status).toBe(401);
    const status = await rpc("runner.nodes.get", { id });
    expect(status.result).toMatchObject({ id, status: "online", capabilities: heartbeat.capabilities });
    expect(JSON.stringify(status)).not.toContain(await sha256Hex(nodeToken));
    expect(JSON.stringify(await orch.db.query("SELECT * FROM runner_nodes"))).not.toContain(nodeToken);
    for (const secret of [masterSecret, "f".repeat(64)]) {
      expect(
        (
          await fetch(url.replace("ws:", "http:"), {
            headers: { authorization: `Bearer ${secret}`, "X-Pipa-Node": id },
          })
        ).status,
      ).toBe(401);
    }
    expect((await rpc("runner.nodes.revoke", { id })).result).toMatchObject({ status: "revoked" });
    expect(
      (
        await fetch(url.replace("ws:", "http:"), {
          headers: { authorization: `Bearer ${nodeToken}`, "X-Pipa-Node": id },
        })
      ).status,
    ).toBe(401);
    expect((await orch.registry.healthCheck()).some((r) => r.kind === "remote-node")).toBeFalse();
  } finally {
    ws.close();
    await close();
  }
});

test("离线任务等待，在线取消优先，中途掉线再经 Outbox 补跑，节点经同一连接调用 MCP", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runner-"));
  const { orch, url, online, close } = await setup();
  let runner: ReturnType<typeof startRunner> | undefined;
  const frames: string[] = [];
  try {
    // 模拟用户处于活跃状态派单至离线节点（Away 时非 Gate/unknown_halt 推送按 bypass_critical 暂缓）
    await orch.recordUserActivity();
    const offline = await orch.runner.run(request);
    expect(offline).toMatchObject({ nodeId: id, status: "retried" });
    expect(offline.summary).toContain("等待目标节点上线");
    // 刚进入 runner_offline 时先沉入后台摘要；超过 30min 阈值才浮出 Now pendingTasks
    const freshSnap = await orch.workspace.nowSnapshot();
    expect(freshSnap.pendingTasks.some((t) => t.id === offline.taskId)).toBeFalse();
    expect(freshSnap.backgroundSummary?.runnerWaitingTasks).toBe(1);
    expect(
      (await orch.workspace.nowSnapshot({ nowMs: Date.now() + 31 * 60_000 })).pendingTasks,
    ).toContainEqual(expect.objectContaining({ id: offline.taskId, status: "waiting", waitReason: "runner_offline" }));
    expect(orch.pushedNotifications.some((n) => n.body.includes("node:laptop"))).toBeTrue();
    for (let i = 0; i < 10; i++) await orch.drainOutbox();
    expect((await orch.outbox.listAll("pending"))[0]!.attempts).toBe(0);
    const cancelled = await orch.runner.run({ ...request, idempotencyKey: "human-cancel" });
    await orch.workspace.updateTask(cancelled.taskId, { status: "cancelled" });

    // 首次补跑在 CLI 已开始后断开，控制面应保存部分文本并新建一次待补跑。
    const flaky = connectNode(url, { "X-Pipa-Node": id, Authorization: `Bearer ${nodeToken}` });
    flaky.onopen = () => flaky.send(JSON.stringify(heartbeat));
    flaky.onmessage = ({ data }) => {
      frames.push(String(data));
      const message = JSON.parse(String(data));
      if (message.type === "start") {
        const { runId } = message.job;
        flaky.send(JSON.stringify({ type: "started", runId, sessionId: "first" }));
        flaky.send(JSON.stringify({ type: "event", runId, event: { kind: "text_delta", text: "断开前" } }));
        flaky.close();
      }
    };
    await waitUntil(
      async () =>
        (await orch.taskRuns.listRuns({ taskId: offline.taskId })).filter((x) => x.status === "retried")
          .length === 2,
    );
    const start = frames.map((s) => JSON.parse(s)).find((f) => f.type === "start");
    expect(Object.keys(start.job).sort()).toEqual(
      ["maxDurationMs", "prompt", "runId", "runtimeId", "workdir"].sort(),
    );
    expect(start.job.workdir).toBe("repo");
    expect((await orch.nodes.list())[0]?.status).toBe("offline");

    runner = startRunner(await parseRunnerConfig(config(dir), env), {
      connect: (_, headers) => {
        const ws = connectNode(url, headers);
        ws.addEventListener("message", (event) => frames.push(String(event.data)));
        return ws;
      },
    });
    await online();
    await waitUntil(async () => (await orch.workspace.getTask(offline.taskId))?.status === "in_review");
    await orch.waitAllIdle();
    await orch.drainOutbox();
    const runs = await orch.taskRuns.listRuns({ taskId: offline.taskId });
    expect(runs.map((r) => r.status)).toEqual(["retried", "retried", "done"]);
    const traces = await orch.traces.byRun(runs[2]!.id);
    expect(traces.some(t => t.kind === "thinking" && t.text === "思考")).toBeTrue();
    expect(traces.find(t => t.kind === "tool_start" && t.callId === "x")).toMatchObject({
      argsJson: JSON.stringify({ path: "demo.md", headers: { authorization: "Bearer fake-acp-value" } }),
    });
    expect(traces.find(t => t.kind === "tool_end" && t.callId === "x")).toMatchObject({
      durationMs: 42, resultPreview: JSON.stringify({ body: "模拟工具结果", secret: "fake-acp-value" }),
    });
    expect(runs[1]!.summary).toContain("断开前");
    expect(runs[2]).toMatchObject({
      sessionId: "acp-test-session",
      summary: "部分文本隧道成功",
      artifactUris: ["bb://projects/personal-ops/tunnel.md"],
    });
    expect((await orch.bb.read("bb://projects/personal-ops/tunnel.md"))?.entry.body).toBe("来自节点");
    expect(await orch.taskRuns.listRuns({ taskId: cancelled.taskId })).toHaveLength(1);
    expect(await orch.outbox.listAll("pending")).toHaveLength(0);
    expect(frames.some((frame) => frame.includes("mcp.result"))).toBeTrue();
    for (const forbidden of [masterSecret, nodeToken, dir, ".sqlite", "command", "PIPA_MASTER_SECRET"])
      expect(frames.join(" ")).not.toContain(forbidden);
    expect(await readdir(dir)).toEqual(["trace"]);
    const denied = await orch.runner.run({ ...request, workspaceDir: "other", idempotencyKey: "denied" });
    expect(denied.status).toBe("failed");
    expect(denied.summary).toContain("本机拒绝");
    await orch.agents.upsertRole({ id: "writer", executionTarget: "any_online_node" });
    expect(await orch.runner.run({ ...request, idempotencyKey: "any" })).toMatchObject({
      nodeId: id,
      status: "done",
    });
  } finally {
    runner?.close();
    await close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("runner.yaml 只接收 WSS 与本机白名单，拒绝路径替换、未知 CLI 和转发主密钥", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runner-"));
  try {
    const path = join(dir, "work");
    await mkdir(path);
    const input = config(path);
    const parsed = await parseRunnerConfig(input, env);
    const job = { workdir: "repo", runId: "test", runtimeId: "acp:fake", prompt: "test", maxDurationMs: 100 };
    const { endpoint } = await resolveJob(parsed, job);
    expect(endpoint).toMatchObject({ env: { ONLY_FAKE: "yes" } });
    expect(JSON.stringify(endpoint)).not.toContain(masterSecret);
    await expect(parseRunnerConfig({ ...input, url: "ws://127.0.0.1/ws/runner" }, env)).rejects.toThrow(
      "wss",
    );
    await expect(resolveJob(parsed, { ...job, runtimeId: "acp:unknown" })).rejects.toThrow("CLI");
    for (const path of ["/", "../", "__proto__", "constructor"])
      await expect(resolveJob(parsed, { ...job, workdir: path })).rejects.toThrow("目录");
    await rename(path, join(dir, "renamed"));
    await symlink(dir, path);
    await expect(resolveJob(parsed, job)).rejects.toThrow("真实路径");
    input.runtimes["acp:fake"].env = ["PIPA_MASTER_SECRET"];
    await expect(parseRunnerConfig(input, env)).rejects.toThrow("禁止转发");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("模拟 runner 出站握手、丢线自动重连与撤销，任务取消经隧道中止 ACP", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runner-"));
  const { orch, url, rpc, online, close } = await setup();
  let connects = 0;
  let socket: WebSocket | undefined;
  const runner = startRunner(await parseRunnerConfig(config(dir), env), {
    heartbeatMs: 80,
    reconnectMs: 25,
    connect: (_, headers) => {
      connects++;
      return (socket = connectNode(url, headers));
    },
  });
  try {
    await online();
    const first = (await orch.nodes.list())[0]!.lastHeartbeatAt!;
    await waitUntil(async () => (await orch.nodes.list())[0]!.lastHeartbeatAt! > first);
    socket!.close();
    await waitUntil(async () => connects > 1 && (await orch.nodes.list())[0]!.status === "online");
    const running = orch.runner.run({ ...request, inputText: "挂起" });
    const run = await waitUntil(async () => (await orch.taskRuns.listRuns()).find((r) => r.sessionId));
    expect((await rpc("tasks.update", { id: run.taskId, status: "cancelled" })).status).toBe(200);
    expect((await running).status).toBe("cancelled");
    await waitUntil(async () => (await Bun.file(join(dir, "trace")).text()).includes("session/cancel"));
    expect((await orch.workspace.getTask(run.taskId))!.status).toBe("cancelled");
    expect(await orch.outbox.listAll("pending")).toHaveLength(0);
    await rpc("runner.nodes.revoke", { id });
    await waitUntil(async () => socket?.readyState === WebSocket.CLOSED);
  } finally {
    runner.close();
    await close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("runner CLI 与控制面模块隔离，配对命令只在本机生成令牌与对应摘要", async () => {
  const entry = join(import.meta.dir, "../src/cli.ts");
  const built = await Bun.build({ entrypoints: [entry], target: "bun" });
  expect(built.success).toBeTrue();
  const source = await built.outputs[0]!.text();
  for (const forbidden of [
    "bun:sqlite",
    "@pipa/core",
    "@earendil-works",
    "PIPA_MASTER_SECRET",
    "runner_nodes",
  ])
    expect(source).not.toContain(forbidden);
  const result = Bun.spawn([process.execPath, entry, "runner", "token"], {
    env: {},
    stdout: "pipe",
    stderr: "ignore",
  });
  const keys = JSON.parse(await new Response(result.stdout).text());
  expect(await result.exited).toBe(0);
  expect(keys.nodeToken).toMatch(/^[0-9a-f]{64}$/);
  expect(keys.tokenHash).toBe(await sha256Hex(keys.nodeToken));
});
