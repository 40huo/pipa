import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyCoreMigrations,
  GitWorktreeManager,
  inspectWorktreeState,
  sha256Hex,
} from "@pipa/core";
import { BunSandboxHost, BunSqliteDB } from "@pipa/platform/bun";
import { createScriptedTestModels, RoleCompiler } from "@pipa/runtime";
import { connectNode } from "../../runtime/src/adapters/remote-node/runner.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";
import { createBunDaemonServer, type RunnerWsData } from "../src/index.ts";

const masterSecret = "fake-isolation-secret";

async function git(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed (${code}): ${stderr}`);
  return stdout.trim();
}

async function initTempRepo(baseDir: string): Promise<{ repoDir: string; baseSha: string }> {
  const repoDir = join(baseDir, "repo");
  await Bun.$`mkdir -p ${repoDir}`.quiet();
  await git(repoDir, ["init", "-b", "main"]);
  await writeFile(join(repoDir, "shared.txt"), "base-line\n");
  await git(repoDir, ["add", "shared.txt"]);
  await git(repoDir, ["commit", "-m", "init"]);
  const baseSha = await git(repoDir, ["rev-parse", "HEAD"]);
  return { repoDir: await realpath(repoDir), baseSha };
}

async function waitUntil<T>(fn: () => Promise<T>, timeoutMs = 4000): Promise<T> {
  const end = performance.now() + timeoutMs;
  while (performance.now() < end) {
    const val = await fn();
    if (val) return val;
    await Bun.sleep(15);
  }
  throw new Error("等待条件超时");
}

test("双 Worker 并发修改同一临时 Git 仓库的同一文件：独立 worktree/分支产出干净补丁且互不覆盖", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-iso-wt-"));
  const dataDir = join(dir, "control");
  const sandboxRoot = join(dataDir, "sandboxes");
  await mkdir(sandboxRoot, { recursive: true });
  const { repoDir, baseSha } = await initTempRepo(dir);
  const workerOutputs = new Map<string, string>();
  const models = createScriptedTestModels((ctx) => {
    const joined = JSON.stringify(ctx.messages);
    const isA = joined.includes("WORKER_A");
    const marker = isA ? "change-from-worker-A" : "change-from-worker-B";
    const key = isA ? "A" : "B";
    const toolResults = ctx.messages.filter((m) => m.role === "toolResult");
    if (toolResults.length === 0) {
      return {
        toolCalls: [
          {
            id: `call-${key}`,
            name: "sandbox_exec",
            arguments: {
              cmd: `printf '${marker}\\n' > shared.txt && git rev-parse --show-toplevel && git diff && bun --version`,
            },
          },
        ],
      };
    }
    workerOutputs.set(key, JSON.stringify(toolResults[0] ?? ""));
    return { text: `完成 ${key}` };
  });

  const orch = await PipaLocalOrchestrator.open({
    masterSecret,
    dbPath: join(dataDir, "pipa.sqlite"),
    sandboxRoot,
    controlDataDir: dataDir,
    sandbox: new BunSandboxHost({ workspaceRoot: sandboxRoot, controlDataDir: dataDir }),
    modelsForProject: () => models,
  });

  try {
    const project = await orch.workspace.createProject({
      slug: "pipa-dev",
      title: "PiPa 研发",
      instructionsMd: "INST_MARKER_FOR_WORKER",
      repoConfig: {
        repoRef: "local/pipa-demo",
        localPath: repoDir,
        defaultBranch: "main",
        defaultBaseSha: baseSha,
        trustedRunners: ["server"],
      },
    });
    const coder = await orch.agents.upsertRole({
      slug: "coder",
      name: "编码员",
      kind: "worker",
      builtinTools: ["sandbox_exec"],
      policy: { allowShell: true, allowedWorkdirs: ["repo"] },
    });

    // 验证 Worker 编译提示词包含项目 instructionsMd 与仓库信息
    const compiler = new RoleCompiler({
      agents: orch.agents,
      workspace: orch.workspace,
      rules: orch.rules,
      bb: orch.bb,
    });
    const compiled = await compiler.compile(coder.id, project.id);
    expect(compiled.systemPrompt).toContain("INST_MARKER_FOR_WORKER");
    expect(compiled.systemPrompt).toContain("local/pipa-demo");

    const parent = await orch.workspace.createTask({
      projectId: project.id,
      title: "并行修改 shared.txt",
      actor: "human",
    });
    const taskA = await orch.workspace.createTask({
      projectId: project.id,
      parentTaskId: parent.id,
      stage: 1,
      roleId: coder.id,
      title: "子任务 A",
      requestText: "WORKER_A 修改 shared.txt",
      actor: "human",
    });
    const taskB = await orch.workspace.createTask({
      projectId: project.id,
      parentTaskId: parent.id,
      stage: 1,
      roleId: coder.id,
      title: "子任务 B",
      requestText: "WORKER_B 修改 shared.txt",
      actor: "human",
    });

    const [runA, runB] = await Promise.all([
      orch.runner.run({
        projectId: project.id,
        taskId: taskA.id,
        roleId: coder.id,
        workerOnly: true,
        inputText: "WORKER_A 修改 shared.txt",
        idempotencyKey: "wt-a",
      }),
      orch.runner.run({
        projectId: project.id,
        taskId: taskB.id,
        roleId: coder.id,
        workerOnly: true,
        inputText: "WORKER_B 修改 shared.txt",
        idempotencyKey: "wt-b",
      }),
    ]);

    expect(runA.status).toBe("done");
    expect(runB.status).toBe("done");
    expect(runA.nodeId).toBe("server");
    expect(runB.nodeId).toBe("server");
    expect(runA.repoRef).toBe("local/pipa-demo");
    expect(runB.repoRef).toBe("local/pipa-demo");
    expect(runA.baseSha).toBe(baseSha);
    expect(runB.baseSha).toBe(baseSha);
    expect(runA.ownerRunId).toBe(runA.id);
    expect(runB.ownerRunId).toBe(runB.id);
    expect(runA.branch).not.toBe(runB.branch);
    expect(runA.worktreePath).not.toBe(runB.worktreePath);

    // 验证主仓库未受任何污染，两份 worktree 各自拥有独立补丁且 bun 可执行
    expect(await readFile(join(repoDir, "shared.txt"), "utf8")).toBe("base-line\n");
    expect(await readFile(join(runA.worktreePath!, "shared.txt"), "utf8")).toBe("change-from-worker-A\n");
    expect(await readFile(join(runB.worktreePath!, "shared.txt"), "utf8")).toBe("change-from-worker-B\n");
    expect(workerOutputs.get("A")).toContain("+change-from-worker-A");
    expect(workerOutputs.get("A")).not.toContain("change-from-worker-B");
    expect(workerOutputs.get("B")).toContain("+change-from-worker-B");
    expect(workerOutputs.get("B")).not.toContain("change-from-worker-A");

    // 验证断连/异常现场探测能准确拿到未提交文件
    const stateA = await inspectWorktreeState(runA.worktreePath!);
    expect(stateA.dirty).toBe(true);
    expect(stateA.dirtyFiles.some((f) => f.includes("shared.txt"))).toBe(true);

    // 验证任务表持久化了归属字段
    const freshA = await orch.workspace.getTask(taskA.id);
    expect(freshA).toMatchObject({
      nodeId: "server",
      repoRef: "local/pipa-demo",
      worktreePath: runA.worktreePath,
      branch: runA.branch,
      baseSha,
      ownerRunId: runA.id,
    });
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("重复重派互斥：并发两次不同 clientMutationId 的 tasks.rerun 全程最多 1 个活跃写者且严格串行", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-iso-lease-"));
  let activeModelCalls = 0;
  let maxConcurrentModelCalls = 0;
  let maxActiveDbRuns = 0;
  let maxActiveDbLeases = 0;

  const orch = await PipaLocalOrchestrator.open({
    masterSecret,
    dbPath: join(dir, "pipa.sqlite"),
    modelsForProject: () =>
      createScriptedTestModels((ctx) => {
        activeModelCalls++;
        maxConcurrentModelCalls = Math.max(maxConcurrentModelCalls, activeModelCalls);
        const running = orch.db.raw.query("SELECT id FROM task_runs WHERE status='running'").all();
        const leases = orch.db.raw.query("SELECT id FROM write_leases WHERE status='active'").all();
        maxActiveDbRuns = Math.max(maxActiveDbRuns, running.length);
        maxActiveDbLeases = Math.max(maxActiveDbLeases, leases.length);
        const label = JSON.stringify(ctx.messages).includes("SECOND") ? "2" : "1";
        setTimeout(() => {
          activeModelCalls--;
        }, 70);
        return {
          textChunks: [`完成轮次：`, label],
          chunkDelayMs: 60,
        };
      }),
  });

  const daemon = createBunDaemonServer(orch, { masterSecret });
  const rpc = async (method: string, params: Record<string, unknown>, mutationId: string) => {
    const res = await daemon.app.request("/rpc", {
      method: "POST",
      headers: {
        authorization: `Bearer ${masterSecret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: mutationId, method, params, clientMutationId: mutationId }),
    });
    return { status: res.status, body: (await res.json()) as { ok: boolean; result?: unknown; error?: { code: string; message: string } } };
  };

  try {
    const task = await orch.workspace.createTask({
      projectId: "personal-ops",
      title: "互斥重派验证",
      roleId: "researcher",
      actor: "human",
    });

    const [r1, r2] = await Promise.all([
      rpc("tasks.rerun", { id: task.id, instruction: "FIRST", wait: true }, "rerun-mut-1"),
      rpc("tasks.rerun", { id: task.id, instruction: "SECOND", wait: true }, "rerun-mut-2"),
    ]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r1.body.ok).toBe(true);
    expect(r2.body.ok).toBe(true);
    expect(maxConcurrentModelCalls).toBe(1);
    expect(maxActiveDbRuns).toBe(1);
    expect(maxActiveDbLeases).toBe(1);

    const runs = await orch.taskRuns.listRuns({ taskId: task.id });
    expect(runs).toHaveLength(2);
    expect(runs.every((r) => r.status === "done")).toBe(true);
    expect(runs[1]!.startedAt).toBeGreaterThanOrEqual(runs[0]!.endedAt!);

    // 历史租约全部转为 released 且无物理删除
    const leases = await orch.leases.list({ taskId: task.id });
    expect(leases).toHaveLength(2);
    expect(leases.every((l) => l.status === "released" && l.releasedAt !== null)).toBe(true);

    // 底层 startRun 再次直插同任务活跃写者必被 SQLite 租约硬拦截
    await orch.taskRuns.startRun({
      id: "holder-run",
      taskId: task.id,
      projectId: "personal-ops",
      requestText: "占锁",
    });
    await expect(
      orch.taskRuns.startRun({
        id: "conflict-run",
        taskId: task.id,
        projectId: "personal-ops",
        requestText: "冲突写者",
      }),
    ).rejects.toThrow("LEASE_BUSY");
    // 同 worktree 跨任务同样互斥
    const otherTask = await orch.workspace.createTask({
      projectId: "personal-ops",
      title: "同工作树冲突测试",
      actor: "human",
    });
    const sharedWt = join(dir, "same-wt");
    await orch.taskRuns.finishRun("holder-run", { status: "done" });
    await orch.taskRuns.startRun({
      id: "wt-holder",
      taskId: task.id,
      projectId: "personal-ops",
      worktreePath: sharedWt,
      requestText: "占 worktree",
    });
    await expect(
      orch.taskRuns.startRun({
        id: "wt-conflict",
        taskId: otherTask.id,
        projectId: "personal-ops",
        worktreePath: sharedWt,
        requestText: "抢 worktree",
      }),
    ).rejects.toThrow("LEASE_BUSY");
    await orch.taskRuns.finishRun("wt-holder", { status: "done" });
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("授权 workspaceDir 正确进入 .git 仓库 + 拒绝控制面目录 + 受信 Runner 校验", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-iso-dir-"));
  const dataDir = join(dir, "control");
  const sandboxRoot = join(dataDir, "sandboxes");
  await mkdir(sandboxRoot, { recursive: true });
  const { repoDir } = await initTempRepo(dir);
  let capturedOutput = "";

  const sandbox = new BunSandboxHost({
    workspaceRoot: sandboxRoot,
    controlDataDir: dataDir,
    workdirAliases: { repo: repoDir },
  });

  const orch = await PipaLocalOrchestrator.open({
    masterSecret,
    dbPath: join(dataDir, "pipa.sqlite"),
    sandboxRoot,
    controlDataDir: dataDir,
    sandbox,
    modelsForProject: () =>
      createScriptedTestModels((ctx) => {
        const toolResults = ctx.messages.filter((m) => m.role === "toolResult");
        if (toolResults.length === 0) {
          return {
            toolCalls: [
              {
                id: "call-alias",
                name: "sandbox_exec",
                arguments: { cmd: "pwd && test -d .git && echo GIT_OK && bun --version" },
              },
            ],
          };
        }
        capturedOutput = JSON.stringify(toolResults[0] ?? "");
        return { text: "完成检查" };
      }),
  });

  try {
    const coder = await orch.agents.upsertRole({
      slug: "alias-coder",
      name: "别名编码员",
      kind: "worker",
      builtinTools: ["sandbox_exec"],
      policy: { allowShell: true, allowedWorkdirs: ["repo"] },
    });
    const run = await orch.runner.run({
      projectId: "personal-ops",
      roleId: coder.id,
      workspaceDir: "repo",
      inputText: "检查仓库目录",
      idempotencyKey: "alias-check",
    });
    expect(run.status).toBe("done");
    expect(capturedOutput).toContain(repoDir);
    expect(capturedOutput).toContain("GIT_OK");
    expect(capturedOutput).toMatch(/\d+\.\d+\.\d+/);

    // 禁止直接把工作目录指向控制面目录（SQLite / 主密钥）
    await expect(
      sandbox.execContainer("personal-ops", "pwd", { authorizedRoot: dataDir }),
    ).rejects.toThrow("FORBIDDEN_WORKDIR");
    const wtMgr = new GitWorktreeManager({ sandboxRoot, controlDataDir: dataDir });
    await expect(
      wtMgr.ensureTaskWorktree({
        projectId: "p1",
        taskId: "t1",
        repoConfig: { repoRef: "bad", localPath: dataDir },
      }),
    ).rejects.toThrow("FORBIDDEN_WORKTREE_PATH");

    // 受信 Runner 限制：server 不在列表内时拒绝派发
    const restricted = await orch.workspace.createProject({
      slug: "restricted",
      title: "仅远端项目",
      repoConfig: { repoRef: "org/restricted", trustedRunners: ["trusted-node"] },
    });
    await expect(
      orch.runner.run({
        projectId: restricted.id,
        roleId: coder.id,
        inputText: "尝试本机执行",
        idempotencyKey: "untrusted-check",
      }),
    ).rejects.toThrow("UNTRUSTED_RUNNER");
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("远端节点断连保留原节点与现场快照：未显式对账前禁止 any_online_node 自动换机续写", async () => {
  const tokenA = "a".repeat(64);
  const tokenB = "b".repeat(64);
  const orch = await PipaLocalOrchestrator.open({ masterSecret });
  const remoteCoder = await orch.agents.upsertRole({
    slug: "remote-coder",
    name: "远端编码员",
    kind: "worker",
    runtimeId: "acp:fake",
    executionTarget: "any_online_node",
    policy: { allowShell: true, allowedWorkdirs: ["repo"] },
    builtinTools: ["bb_read"],
  });
  const daemon = createBunDaemonServer(orch, { masterSecret });
  const server = Bun.serve<RunnerWsData>({
    hostname: "127.0.0.1",
    port: 0,
    fetch: daemon.fetch,
    websocket: daemon.websocket,
  });
  const url = `ws://127.0.0.1:${server.port}/ws/runner`;
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const res = await daemon.app.request("/rpc", {
      method: "POST",
      headers: { authorization: `Bearer ${masterSecret}`, "content-type": "application/json" },
      body: JSON.stringify({ id: crypto.randomUUID(), method, params, clientMutationId: crypto.randomUUID() }),
    });
    return { status: res.status, body: (await res.json()) as { ok: boolean; result?: unknown; error?: { code: string; message: string } } };
  };

  await rpc("runner.nodes.register", { id: "node-a", name: "节点A", tokenHash: await sha256Hex(tokenA) });
  await rpc("runner.nodes.register", { id: "node-b", name: "节点B", tokenHash: await sha256Hex(tokenB) });

  const hb = { type: "heartbeat", capabilities: { runtimes: ["acp:fake"], workdirs: ["repo"], mcp: ["pipa"] } };
  let nodeBStarted = 0;

  const wsA = connectNode(url, { "X-Pipa-Node": "node-a", Authorization: `Bearer ${tokenA}` });
  let wsB: WebSocket | undefined;
  try {
    wsA.onopen = () => wsA.send(JSON.stringify(hb));
    wsA.onmessage = ({ data }) => {
      const msg = JSON.parse(String(data));
      if (msg.type === "start") {
        wsA.send(JSON.stringify({ type: "started", runId: msg.job.runId, sessionId: "sess-a" }));
        wsA.send(JSON.stringify({ type: "event", runId: msg.job.runId, event: { kind: "text_delta", text: "半成品" } }));
        wsA.close();
      }
    };
    await waitUntil(async () => (await orch.nodes.list("node-a"))[0]?.status === "online");

    const disconnected = await orch.runner.run({
      projectId: "personal-ops",
      roleId: remoteCoder.id,
      inputText: "改代码",
      idempotencyKey: "disconnect-test",
    });
    expect(disconnected.status).toBe("retried");
    expect(disconnected.nodeId).toBe("node-a");

    const taskAfterDrop = await orch.workspace.getTask(disconnected.taskId);
    expect(taskAfterDrop?.disconnectSnapshot).toMatchObject({
      nodeId: "node-a",
      worktreePath: "repo",
      reconciled: false,
    });

    // 现在让 node-b 上线（node-a 仍离线）：Outbox 绝不得自动切换到 node-b 续写
    wsB = connectNode(url, { "X-Pipa-Node": "node-b", Authorization: `Bearer ${tokenB}` });
    wsB.onopen = () => wsB!.send(JSON.stringify(hb));
    wsB.onmessage = ({ data }) => {
      const msg = JSON.parse(String(data));
      if (msg.type === "start") {
        nodeBStarted++;
        wsB!.send(JSON.stringify({ type: "started", runId: msg.job.runId, sessionId: "sess-b" }));
        wsB!.send(JSON.stringify({ type: "event", runId: msg.job.runId, event: { kind: "finished", status: "done", text: "node-b 完成" } }));
      }
    };
    await waitUntil(async () => (await orch.nodes.list("node-b"))[0]?.status === "online");
    await orch.drainOutbox();
    await Bun.sleep(60);
    expect(nodeBStarted).toBe(0);

    // 手动重派到 node-b 同样被未对账护栏拦截
    await expect(
      orch.runner.run({
        projectId: "personal-ops",
        taskId: disconnected.taskId,
        roleId: remoteCoder.id,
        inputText: "换机续写",
        idempotencyKey: "failover-blocked",
      }),
    ).rejects.toThrow("UNRECONCILED_DISCONNECT");

    // Agent 不可自行确认对账
    const deniedReconcile = await rpc("tasks.reconcile", { id: disconnected.taskId, actor: "agent" });
    expect(deniedReconcile.status).toBe(403);

    // 人工显式对账后，允许切换节点续写并成功完成
    const okReconcile = await rpc("tasks.reconcile", {
      id: disconnected.taskId,
      note: "已核实 node-a 无未推改动",
    });
    expect(okReconcile.status).toBe(200);
    const reconciledTask = await orch.workspace.getTask(disconnected.taskId);
    expect(reconciledTask?.disconnectSnapshot?.reconciled).toBe(true);

    const resumed = await orch.runner.run({
      projectId: "personal-ops",
      taskId: disconnected.taskId,
      roleId: remoteCoder.id,
      inputText: "对账后由 node-b 续写",
      idempotencyKey: "failover-allowed",
    });
    expect(resumed.status).toBe("done");
    expect(resumed.nodeId).toBe("node-b");
    expect(nodeBStarted).toBe(1);
  } finally {
    wsA.close();
    wsB?.close();
    await server.stop(true);
    await orch.close();
  }
});

test("存量数据库平滑升级：补齐仓库、隔离工作树字段与 write_leases 表", async () => {
  const db = new BunSqliteDB(":memory:");
  await db.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
      status TEXT NOT NULL, charter_uri TEXT NOT NULL, pulse_text TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL,
      status TEXT NOT NULL, doc_uri TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE task_runs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, project_id TEXT NOT NULL,
      focus_id TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, request_text TEXT NOT NULL DEFAULT '',
      artifact_uris_json TEXT NOT NULL DEFAULT '[]', evidence_refs_json TEXT NOT NULL DEFAULT '[]',
      summary TEXT NOT NULL DEFAULT '', outcome_at INTEGER NOT NULL, started_at INTEGER NOT NULL,
      ended_at INTEGER, usage_json TEXT NOT NULL DEFAULT '{}');
    INSERT INTO projects VALUES ('p1', 'old', '旧项目', 'active', 'bb://projects/old/charter.md', '', 1);
  `);
  await applyCoreMigrations(db);
  const projectCols = new Set((await db.query<{ name: string }>("PRAGMA table_info(projects)")).map((c) => c.name));
  const taskCols = new Set((await db.query<{ name: string }>("PRAGMA table_info(tasks)")).map((c) => c.name));
  const runCols = new Set((await db.query<{ name: string }>("PRAGMA table_info(task_runs)")).map((c) => c.name));
  expect(projectCols.has("repo_config_json")).toBe(true);
  for (const col of ["node_id", "repo_ref", "worktree_path", "branch", "base_sha", "owner_run_id", "disconnect_snapshot_json"]) {
    expect(taskCols.has(col)).toBe(true);
  }
  for (const col of ["repo_ref", "worktree_path", "branch", "base_sha", "owner_run_id"]) {
    expect(runCols.has(col)).toBe(true);
  }
  expect(await db.first("SELECT name FROM sqlite_master WHERE type='table' AND name='write_leases'")).not.toBeNull();
  db.close();
});
