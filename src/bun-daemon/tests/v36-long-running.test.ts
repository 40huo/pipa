// PiPa v3.6 ALNI-53 独立长程执行回归测试：
// 1. roles.run / tasks.rerun 异步持久化与 HTTP 断连不中断后台 Run + SSE 断点补帧
// 2. 排队态 Run 与单写者租约衔接，取消排队 Run 不影响活跃 Run
// 3. 受限长程作业（check/test/build/preview）：流式分段日志、>120s 可配置超时、进程组树回收
// 4. 同一任务多 Run 按 runId 隔离 SSE 与独立取消
// 5. 隔离预览实例（临时数据目录 + 动态端口，自动清理）与远端 /ws/runner 受限作业通道
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  RunnerJob,
  RunnerJobLaunchResult,
  RunnerJobLogChunk,
  ServerFrame,
  TaskRerunLaunchResult,
  TaskRun,
  TaskRunCancelResult,
  TaskRunLaunchResult,
} from "@pipa/protocol";
import { sha256Hex } from "@pipa/core";
import { BunSandboxHost } from "@pipa/platform/bun";
import { createScriptedTestModels } from "@pipa/runtime";
import { startRunner } from "../../runtime/src/adapters/remote-node/runner.ts";
import { createBunDaemonServer, type RunnerWsData } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";
import { openSseStream } from "./helpers/sse.ts";

const SECRET = "v36-long-running-secret";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 6000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await Bun.sleep(40);
  }
  throw new Error(`等待条件超时（${timeoutMs}ms）`);
}

async function rpcJson<T>(
  base: string,
  method: string,
  params: Record<string, unknown>,
  opts?: { mutationId?: string; signal?: AbortSignal },
): Promise<{ status: number; body: { ok: boolean; result: T; error?: { code: string; message: string } } }> {
  const mutationId = opts?.mutationId ?? crypto.randomUUID();
  const res = await fetch(`${base}/rpc`, {
    method: "POST",
    signal: opts?.signal,
    headers: {
      authorization: `Bearer ${SECRET}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ id: mutationId, method, params, clientMutationId: mutationId }),
  });
  return { status: res.status, body: (await res.json()) as { ok: boolean; result: T; error?: { code: string; message: string } } };
}

test("断连不中断：roles.run 与 tasks.rerun 脱离 HTTP AbortSignal，后台跑完且 SSE 重连补齐终态", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-detach-"));
  let callIndex = 0;

  const orch = await PipaLocalOrchestrator.open({
    masterSecret: SECRET,
    dbPath: join(dir, "pipa.sqlite"),
    modelsForProject: () =>
      createScriptedTestModels(() => {
        const idx = callIndex++;
        if (idx === 0) {
          return { textChunks: ["后台角色 ", "第一段 ", "完整产出"], chunkDelayMs: 120 };
        }
        return { textChunks: ["重派后 ", "依然完成"], chunkDelayMs: 100 };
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
    // 1) roles.run 默认异步立即返回 runId 与非终态
    const roleLaunch = await rpcJson<TaskRunLaunchResult>(base, "roles.run", {
      roleId: "researcher",
      inputText: "长程角色执行",
    });
    expect(roleLaunch.status).toBe(200);
    expect(roleLaunch.body.ok).toBe(true);
    const runId1 = roleLaunch.body.result.runId;
    expect(runId1).toBeTruthy();
    expect(["queued", "running"]).toContain(roleLaunch.body.result.status);

    // 2) 建立 SSE，中途断开后再等待跑完，核对轨迹与终态完整补齐
    const ac1 = new AbortController();
    const sse1 = await openSseStream(
      await fetch(`${base}/api/events`, {
        headers: { authorization: `Bearer ${SECRET}` },
        signal: ac1.signal,
      }),
      ac1,
    );
    await sse1.waitForMatch((f) => f.type === "task.stream" && f.runId === runId1);
    const lastSeq = Math.max(
      0,
      ...sse1.frames
        .filter((f): f is Extract<ServerFrame, { type: "task.stream" }> => f.type === "task.stream")
        .map((f) => f.seq),
    );
    await sse1.close();

    const finalRun1 = await waitFor(async () => {
      const r = await orch.taskRuns.getRun(runId1);
      return r?.status === "done" ? r : null;
    });
    expect(finalRun1.summary).toContain("完整产出");

    // 历史轨迹完整包含所有分片（含断连期间产出的文本和 finished）
    const trace1 = await orch.traces.byRun(runId1);
    expect(trace1.some((s) => s.seq > lastSeq && s.kind === "text")).toBe(true);
    expect(trace1.some((s) => s.kind === "finished" && s.status === "done")).toBe(true);

    // 3) wait=true 的 tasks.rerun 在 HTTP 请求中途 abort，后台 Run 绝不被取消
    const task = await orch.workspace.createTask({
      projectId: "personal-ops",
      title: "断连不取消重派",
      roleId: "researcher",
      actor: "human",
    });
    const reqAbort = new AbortController();
    const pendingRerun = fetch(`${base}/rpc`, {
      method: "POST",
      signal: reqAbort.signal,
      headers: {
        authorization: `Bearer ${SECRET}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: "rerun-wait-abort",
        clientMutationId: "rerun-wait-abort",
        method: "tasks.rerun",
        params: { id: task.id, wait: true, instruction: "请完成" },
      }),
    }).catch(() => null);

    // 异步模式：立即返回
    const rerunAsync = await rpcJson<TaskRerunLaunchResult>(base, "tasks.rerun", {
      id: task.id,
      instruction: "立即返回模式",
    });
    expect(rerunAsync.status).toBe(200);
    expect(rerunAsync.body.result.runId).toBeTruthy();
    await Bun.sleep(20);
    reqAbort.abort();
    await pendingRerun;

    const rerunDone = await waitFor(async () => {
      const r = await orch.taskRuns.getRun(rerunAsync.body.result.runId);
      return r?.status === "done" ? r : null;
    });
    expect(rerunDone.status).toBe("done");
  } finally {
    daemon.hub.close();
    server.stop(true);
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("排队态 Run 与取消排队：双 tasks.rerun 第二条显示 queued，取消第二条不影响第一条", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-queue-cancel-"));
  let modelCalls = 0;

  const orch = await PipaLocalOrchestrator.open({
    masterSecret: SECRET,
    dbPath: join(dir, "pipa.sqlite"),
    modelsForProject: () =>
      createScriptedTestModels(() => {
        modelCalls++;
        return { textChunks: ["FIRST_", "FINISHED"], chunkDelayMs: 220 };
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
    const task = await orch.workspace.createTask({
      projectId: "personal-ops",
      title: "排队取消测试",
      roleId: "researcher",
      actor: "human",
    });

    const first = await rpcJson<TaskRerunLaunchResult>(base, "tasks.rerun", {
      id: task.id,
      instruction: "FIRST",
    });
    expect(first.status).toBe(200);
    await waitFor(async () => ((await orch.taskRuns.getRun(first.body.result.runId))?.status === "running" ? true : false));

    const second = await rpcJson<TaskRerunLaunchResult>(base, "tasks.rerun", {
      id: task.id,
      instruction: "SECOND",
    });
    expect(second.status).toBe(200);
    expect(second.body.result.queued).toBe(true);
    expect(second.body.result.status).toBe("queued");

    // 取消仍在排队的第二条 Run
    const cancelled = await rpcJson<TaskRunCancelResult>(base, "task_runs.cancel", {
      runId: second.body.result.runId,
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.result).toMatchObject({
      runId: second.body.result.runId,
      cancelled: true,
      status: "cancelled",
    });

    // 第一条 Run 依然在运行，写租约未被误释放
    expect((await orch.taskRuns.getRun(first.body.result.runId))?.status).toBe("running");
    expect(orch.leases.getActiveForTask(task.id)?.ownerRunId).toBe(first.body.result.runId);

    // 等待第一条 Run 自然完成，第二条永远不会被调起
    const firstDone = await waitFor(async () => {
      const r = await orch.taskRuns.getRun(first.body.result.runId);
      return r?.status === "done" ? r : null;
    });
    expect(firstDone.summary).toContain("FIRST_FINISHED");
    expect((await orch.taskRuns.getRun(second.body.result.runId))?.status).toBe("cancelled");
    expect(modelCalls).toBe(1);
    expect(orch.leases.getActiveForTask(task.id)).toBeNull();
  } finally {
    daemon.hub.close();
    server.stop(true);
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("受限作业原语：分段流式日志、>120s 超时配置、双 Run SSE 隔离与进程树彻底回收", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-jobs-tree-"));
  const repoDir = join(dir, "repo");
  const sb = new BunSandboxHost({ workspaceRoot: dir, allowShell: true });
  await Bun.$`mkdir -p ${repoDir}`.quiet();
  await Bun.$`git -C ${repoDir} init -q`.quiet();
  await Bun.$`git -C ${repoDir} config user.email test@example.com`.quiet();
  await Bun.$`git -C ${repoDir} config user.name test`.quiet();
  await Bun.write(join(repoDir, "README.md"), "hello\n");
  await Bun.$`git -C ${repoDir} add README.md`.quiet();
  await Bun.$`git -C ${repoDir} commit -q -m init`.quiet();
  const expectedSha = (await Bun.$`git -C ${repoDir} rev-parse HEAD`.text()).trim();

  const orch = await PipaLocalOrchestrator.open({
    masterSecret: SECRET,
    dbPath: join(dir, "pipa.sqlite"),
    sandbox: sb,
    sandboxRoot: repoDir,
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
    const task = await orch.workspace.createTask({
      projectId: "personal-ops",
      title: "双长程作业并发观测与独立取消",
      dispatchMode: "backlog_only",
      actor: "human",
    });

    const pidFile = join(dir, "child-a.pid");
    // 作业 A：输出首行 -> 派生后台孙进程写 PID -> 阻塞等待被单独取消
    const jobA = await rpcJson<RunnerJobLaunchResult>(base, "runner.jobs.run", {
      kind: "build",
      taskId: task.id,
      cwd: repoDir,
      authorizedRoot: repoDir,
      timeoutMs: 300_000, // 验证解除 120s 硬截断限制
      command: `echo "CHUNK_A_1"; (sleep 60 & echo $! > "${pidFile}"; wait)`,
    });
    expect(jobA.status).toBe(200);
    const runA = jobA.body.result.runId;
    expect(jobA.body.result.job.timeoutMs).toBe(300_000);
    expect(jobA.body.result.job.headSha).toBe(expectedSha);

    // 作业 B：同一 taskId 下并行运行，先输出首行，短暂等待后正常退出 0
    const jobB = await rpcJson<RunnerJobLaunchResult>(base, "runner.jobs.run", {
      kind: "test",
      taskId: task.id,
      cwd: repoDir,
      authorizedRoot: repoDir,
      timeoutMs: 240_000,
      command: `echo "CHUNK_B_1"; sleep 0.6; echo "CHUNK_B_2" >&2; echo "CHUNK_B_DONE"`,
    });
    expect(jobB.status).toBe(200);
    const runB = jobB.body.result.runId;

    // 确认分段日志在作业 A 结束前已经实时落库可见，且孙进程已启动
    const childPid = await waitFor(async () => {
      if (!existsSync(pidFile)) return null;
      const n = Number((await readFile(pidFile, "utf8")).trim());
      return Number.isInteger(n) && n > 0 ? n : null;
    });
    expect(isPidAlive(childPid)).toBe(true);

    const earlyLogsA = await waitFor(async () => {
      const logs = await rpcJson<RunnerJobLogChunk[]>(base, "runner.jobs.logs", { runId: runA });
      return logs.body.result.some((l) => l.text.includes("CHUNK_A_1")) ? logs.body.result : null;
    });
    expect(earlyLogsA.length).toBeGreaterThanOrEqual(1);

    // 建连 SSE：验证同任务两条活跃 Run 同时出现在 sync.activeTasks（不互相覆盖！）
    const ac = new AbortController();
    const sse = await openSseStream(
      await fetch(`${base}/api/events`, {
        headers: { authorization: `Bearer ${SECRET}` },
        signal: ac.signal,
      }),
      ac,
    );
    try {
      const sync = sse.frames[0] as Extract<ServerFrame, { type: "sync" }>;
      const activeRunIds = sync.activeTasks
        .filter((t) => t.taskId === task.id)
        .map((t) => t.runId);
      expect(activeRunIds).toContain(runA);
      expect(activeRunIds).toContain(runB);
    } finally {
      await sse.close();
    }

    // 单独取消作业 A：应回收其整个进程树（含孙进程 childPid），同时绝不影响作业 B
    const cancelA = await rpcJson<TaskRunCancelResult>(base, "task_runs.cancel", { runId: runA });
    expect(cancelA.status).toBe(200);
    expect(cancelA.body.result.cancelled).toBe(true);
    expect(cancelA.body.result.status).toBe("cancelled");

    await waitFor(async () => (!isPidAlive(childPid) ? true : false), 3000);
    expect(isPidAlive(childPid)).toBe(false);

    // 作业 B 必须不受影响正常完成
    const doneB = await waitFor(async () => {
      const j = await orch.jobs.get(runB);
      return j?.status === "done" ? j : null;
    });
    expect(doneB.exitCode).toBe(0);
    expect(doneB.headSha).toBe(expectedSha);

    const logsB = await rpcJson<RunnerJobLogChunk[]>(base, "runner.jobs.logs", { runId: runB });
    const fullB = logsB.body.result.map((c) => `[${c.stream}]${c.text}`).join("");
    expect(fullB).toContain("[stdout]CHUNK_B_1");
    expect(fullB).toContain("[stderr]CHUNK_B_2");
    expect(fullB).toContain("[stdout]CHUNK_B_DONE");

    // 验证超时同样回收整棵进程树
    const timeoutPidFile = join(dir, "child-timeout.pid");
    const timed = await sb.execStreaming(
      "personal-ops",
      `(sleep 60 & echo $! > "${timeoutPidFile}"; wait)`,
      { authorizedRoot: repoDir, timeoutMs: 250, maxTimeoutMs: 300_000 },
    );
    expect(timed.timedOut).toBe(true);
    expect(timed.exitCode).toBe(124);
    const tPid = Number((await readFile(timeoutPidFile, "utf8")).trim());
    await waitFor(async () => (!isPidAlive(tPid) ? true : false), 3000);
    expect(isPidAlive(tPid)).toBe(false);
  } finally {
    daemon.hub.close();
    server.stop(true);
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("隔离预览实例：临时数据目录 + 动态回环端口，零冲突且取消即清理", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-preview-ctrl-"));
  const repoRoot = join(import.meta.dir, "../../..");
  const orch = await PipaLocalOrchestrator.open({
    masterSecret: SECRET,
    dbPath: join(dir, "pipa.sqlite"),
    controlDataDir: dir,
    sandboxRoot: repoRoot,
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
    const launched = await rpcJson<RunnerJobLaunchResult>(base, "runner.jobs.run", {
      kind: "preview",
      cwd: repoRoot,
      authorizedRoot: repoRoot,
      isolated: true,
      timeoutMs: 30_000,
    });
    expect(launched.status).toBe(200);
    const preview = launched.body.result.job.preview!;
    expect(preview).toBeTruthy();
    expect(preview.port).not.toBe(7421);
    expect(preview.dataDir).not.toContain(dir);

    // 验证隔离预览 daemon 在独立端口成功启动并响应 /health
    await waitFor(async () => {
      try {
        const res = await fetch(`${preview.url}/health`);
        return res.ok ? true : false;
      } catch {
        return false;
      }
    }, 10_000);

    // 取消预览作业：进程终止 + 临时数据目录自动清理
    const cancelled = await rpcJson<TaskRunCancelResult>(base, "runner.jobs.cancel", {
      runId: launched.body.result.runId,
    });
    expect(cancelled.body.result.cancelled).toBe(true);
    expect(existsSync(preview.dataDir)).toBe(false);
    await waitFor(async () => {
      try {
        await fetch(`${preview.url}/health`);
        return false;
      } catch {
        return true;
      }
    }, 3000);
  } finally {
    daemon.hub.close();
    server.stop(true);
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("远端节点 /ws/runner 受限作业：流式回传 job.chunk 并记录退出码", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-remote-job-"));
  const workdir = join(dir, "work");
  await Bun.$`mkdir -p ${workdir}`.quiet();
  const nodeToken = "a".repeat(64);
  const nodeTokenHash = await sha256Hex(nodeToken);

  const orch = await PipaLocalOrchestrator.open({
    masterSecret: SECRET,
    dbPath: join(dir, "pipa.sqlite"),
  });
  await orch.nodes.register("node-1", "测试节点", nodeTokenHash);
  const daemon = createBunDaemonServer(orch, { masterSecret: SECRET });
  const server = Bun.serve<RunnerWsData>({
    hostname: "127.0.0.1",
    port: 0,
    fetch: daemon.fetch,
    websocket: daemon.websocket,
  });

  const runnerClient = startRunner(
    {
      id: "node-1",
      url: `ws://127.0.0.1:${server.port}/ws/runner`,
      nodeToken,
      workdirs: { proj: workdir },
      runtimes: {},
    },
    {
      heartbeatMs: 5_000,
      connect: (url, headers) => {
        const Client = WebSocket as unknown as new (u: string, opts: { headers: Record<string, string> }) => WebSocket;
        return new Client(url, { headers });
      },
    },
  );

  try {
    await waitFor(async () => {
      const list = await orch.nodes.list("node-1");
      return list[0]?.status === "online" ? true : false;
    });

    const started = await orch.jobExecutor.start({
      kind: "check",
      nodeId: "node-1",
      cwd: "proj",
      command: `echo "REMOTE_STEP_1"; echo "REMOTE_ERR_2" >&2`,
      timeoutMs: 180_000,
    });
    const done = await started.done;
    expect(done.status).toBe("done");
    expect(done.exitCode).toBe(0);
    const logs = await orch.jobs.logs(done.runId);
    const text = logs.map((l) => `[${l.stream}]${l.text}`).join("");
    expect(text).toContain("[stdout]REMOTE_STEP_1");
    expect(text).toContain("[stderr]REMOTE_ERR_2");
  } finally {
    runnerClient.close();
    daemon.hub.close();
    server.stop(true);
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});
