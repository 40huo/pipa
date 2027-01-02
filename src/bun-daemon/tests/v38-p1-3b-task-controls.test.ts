import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyCoreMigrations } from "@pipa/core";
import { BunSandboxHost } from "@pipa/platform/bun";
import type { Task, TaskRollbackReceipt } from "@pipa/protocol";
import { createScriptedTestModels } from "@pipa/runtime";
import { createBunDaemonServer } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";
import { git, initTempRepo } from "./helpers/git.ts";

const masterSecret = "fake-task-controls";

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "pipa-controls-"));
  const { repoDir } = await initTempRepo(dir);
  const mode = join(dir, "exit-code");
  await writeFile(mode, "7");
  await writeFile(join(repoDir, "package.json"), JSON.stringify({ scripts: { check: "bun check.ts" } }));
  await writeFile(join(repoDir, "check.ts"), `
    const code = Number(await Bun.file(${JSON.stringify(mode)}).text());
    console.error("离线检查日志 " + code);
    process.exit(code);
  `);
  await git(repoDir, ["add", "."]);
  await git(repoDir, ["commit", "-m", "离线检查"]);
  const baseSha = await git(repoDir, ["rev-parse", "HEAD"]);
  const data = join(dir, "control");
  const sandboxRoot = join(data, "sandboxes");
  await mkdir(sandboxRoot, { recursive: true });
  let reviewId: string | undefined;
  const o = await PipaLocalOrchestrator.open({
    masterSecret, dbPath: join(data, "pipa.sqlite"), sandboxRoot, deferDeliveryToOutbox: true,
    sandbox: new BunSandboxHost({ workspaceRoot: sandboxRoot, controlDataDir: data }),
    modelsForProject: () => createScriptedTestModels(ctx => {
      if (reviewId && ctx.messages.findLast(m => m.role !== "system")?.role === "user") {
        const id = reviewId;
        reviewId = undefined;
        return { toolCalls: ["approve_subtask", "complete_subtask"].map(action => ({
          name: "manage_task", id: action, arguments: { action, id },
        })) };
      }
      return { text: "交付" };
    }),
  });
  const { app } = createBunDaemonServer(o, { masterSecret });
  async function request(method: string, params: object, key: string | null = crypto.randomUUID(), token = masterSecret) {
    const res = await app.request("/rpc", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ id: crypto.randomUUID(), method, params, clientMutationId: key ?? undefined }),
    });
    const body = await res.json() as { result: unknown; error?: { code: string; message: string } };
    if (body.error) throw new Error(`${res.status} ${body.error.code} ${body.error.message}`);
    return body.result;
  }
  const { id: projectId } = await o.workspace.createProject({ title: "离线研发", repoConfig: {
    repoRef: "test/controls", localPath: repoDir, defaultBranch: "main", defaultBaseSha: baseSha,
  } });
  const { id: roleId } = await o.agents.upsertRole({
    slug: "coder", name: "开发", kind: "worker", builtinTools: ["sandbox_exec"],
    policy: { allowShell: true, allowedWorkdirs: ["repo"] },
  });
  const create = (params: object = {}) => request("tasks.create", {
    projectId, title: "本机任务", dispatchMode: "backlog_only", ...params,
  }) as Promise<Task>;
  const run = (taskId: string) => o.runner.run({
    roleId, taskId, projectId, inputText: "执行", idempotencyKey: crypto.randomUUID(), workerOnly: true,
  });
  const check = (taskId: string) => o.jobExecutor.start({ taskId, projectId, kind: "check" }).then(job => job.done);
  async function review(taskId: string) {
    reviewId = taskId;
    const { turnId } = await request("chat.send", { threadId: "concierge", text: "验收子任务", wait: true }) as { turnId: string };
    return (await o.traces.byTurn("concierge", turnId)).filter(s => s.kind === "tool_end");
  }
  return { dir, o, request, repoDir, baseSha, mode, projectId, roleId, create, run, check, review };
}

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => { f = await fixture(); });
afterEach(async () => {
  await f.o.close();
  await rm(f.dir, { recursive: true, force: true });
});

test("人工回退核验鉴权、写租约、未结束作业与分支归属，只重置任务检出，幂等保留完整历史", async () => {
  const { o, request, repoDir, baseSha, projectId, create, run } = f;
  const { id } = await create({ requiredChecks: ["check"] });
  const started = await run(id);
  const path = started.worktreePath!;
  await writeFile(join(path, "shared.txt"), "新提交");
  await git(path, ["commit", "-am", "交付版本"]);
  const fromSha = await git(path, ["rev-parse", "HEAD"]);
  const delivery = await request("tasks.deliver", { id, prRef: "test#1" }) as Task;
  const before = await o.taskRuns.listRuns({ taskId: id });
  const traces = await o.traces.byRun(started.id);
  expect(traces.length).toBeGreaterThan(0);
  const rollback = (extra = {}) => request("tasks.rollback", { id, ...extra }, "rollback") as Promise<TaskRollbackReceipt>;
  await expect(request("tasks.rollback", { id }, "x", "invalid")).rejects.toThrow("401");
  await expect(rollback({ actor: "agent" })).rejects.toThrow("403");
  await expect(request("tasks.rollback", { id }, null)).rejects.toThrow("clientMutationId");
  await expect(rollback({ expectedDeliveryRunId: started.id })).rejects.toThrow("ROLLBACK_UNSAFE");
  const owner = "other-owner";
  expect(o.leases.acquire({ taskId: id, nodeId: "server", ownerRunId: owner, worktreePath: path }).ok).toBeTrue();
  await expect(rollback()).rejects.toThrow("LEASE_BUSY");
  o.leases.release(owner);
  const other = await create();
  expect(o.leases.acquire({ taskId: other.id, nodeId: "server", ownerRunId: owner, worktreePath: path }).ok).toBeTrue();
  await expect(rollback()).rejects.toThrow("LEASE_BUSY");
  o.leases.release(owner);
  const queued = await o.taskRuns.enqueueRun({ taskId: id, projectId, requestText: "排队", focusId: "job:test" });
  await expect(rollback()).rejects.toThrow("LEASE_BUSY");
  await o.taskRuns.cancelQueuedRun(queued.id);
  // 即使旧记录误指向主检出，也不能据此执行清理。
  await writeFile(join(repoDir, "main-only.txt"), "主检出现场");
  await o.db.run("UPDATE tasks SET worktree_path=?,branch='main' WHERE id=?", [repoDir, id]);
  await expect(rollback()).rejects.toThrow("ROLLBACK_UNSAFE");
  expect(await readFile(join(repoDir, "main-only.txt"), "utf8")).toBe("主检出现场");
  await o.db.run("UPDATE tasks SET worktree_path=?,branch=? WHERE id=?", [path, started.branch, id]);
  await git(path, ["switch", "--detach"]);
  await expect(rollback()).rejects.toThrow("ROLLBACK_UNSAFE");
  await git(path, ["switch", started.branch!]);
  await git(path, ["switch", "-c", "unrelated"]);
  await expect(rollback()).rejects.toThrow("ROLLBACK_UNSAFE");
  expect((await o.workspace.getTask(id))?.deliveryRunId).toBe(delivery.deliveryRunId);
  expect(o.leases.getActiveForTask(id)).toBeNull();
  await git(path, ["switch", started.branch!]);
  await writeFile(join(path, "shared.txt"), "未提交");
  await writeFile(join(path, "scratch.txt"), "暂存");
  await git(path, ["add", "scratch.txt"]);
  await writeFile(join(path, "draft.txt"), "未跟踪");
  const [receipt, replay] = await Promise.all([rollback(), rollback()]);
  expect(replay).toEqual(receipt);
  expect(receipt).toMatchObject({ taskId: id, actor: "human", fromSha, branch: started.branch, rollbackRef: baseSha });
  expect(await git(path, ["status", "--porcelain"])).toBe("");
  expect(await git(path, ["rev-parse", "HEAD"])).toBe(baseSha);
  expect(await git(path, ["rev-parse", receipt.backupRef])).toBe(fromSha);
  expect(await git(repoDir, ["rev-parse", "main"])).toBe(baseSha);
  expect(await git(repoDir, ["rev-parse", "unrelated"])).toBe(fromSha);
  expect(await readFile(join(path, "shared.txt"), "utf8")).toBe("base-line\n");
  expect(await o.workspace.getTask(id)).toMatchObject({ status: "waiting", headSha: null, prRef: null, deliveryRunId: null });
  await expect(request("tasks.complete", { id })).rejects.toThrow("候选提交");
  expect((await o.taskRuns.listRuns({ taskId: id })).filter(r => r.id !== queued.id)).toEqual(before);
  expect(await o.traces.byRun(started.id)).toEqual(traces);
  await writeFile(join(path, "second.txt"), "重放不能清理后续更改");
  expect(await rollback()).toEqual(receipt);
  expect(await Bun.file(join(path, "second.txt")).exists()).toBeTrue();
  const events = await o.db.query<{ payload: string }>("SELECT payload FROM events WHERE type='task.rollback'");
  expect(events.map(event => JSON.parse(event.payload))).toEqual([receipt]);
  await expect(rollback({ expectedDeliveryRunId: null })).rejects.toThrow("IDEMPOTENCY_CONFLICT");
});

test("回退持有目录和任务双租约，Git 写入后中断不会保留旧证据或在重放时二次清理", async () => {
  const { o, request, create, run, projectId } = f;
  const { id } = await create({ requiredChecks: ["check"] });
  const worker = await run(id);
  const path = worker.worktreePath!;
  await writeFile(join(path, "draft.txt"), "回退前");
  const rollback = o.worktrees.rollbackTaskWorktree.bind(o.worktrees);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  o.worktrees.rollbackTaskWorktree = async input => {
    entered.resolve();
    await release.promise;
    await rollback(input);
    throw new Error("模拟写入后中断");
  };
  const requestRollback = () => request("tasks.rollback", { id }, "interrupted");
  const result = requestRollback();
  await entered.promise;
  try {
    expect(await o.leases.list({ taskId: id, status: "active" })).toHaveLength(2);
    await expect(run(id)).rejects.toThrow("LEASE_BUSY");
    await expect(o.jobExecutor.start({ taskId: id, projectId, kind: "build" })).rejects.toThrow("LEASE_BUSY");
    await expect(request("tasks.update", { id, status: "cancelled" })).rejects.toThrow("LEASE_BUSY");
    await expect(request("tasks.rollback", { id })).rejects.toThrow("LEASE_BUSY");
  } finally {
    release.resolve();
    await expect(result).rejects.toThrow("模拟写入后中断");
    o.worktrees.rollbackTaskWorktree = rollback;
  }
  expect(o.leases.getActiveForTask(id)).toBeNull();
  expect(await o.workspace.getTask(id)).toMatchObject({ status: "waiting", deliveryRunId: null });
  const draft = join(path, "draft.txt");
  expect(await Bun.file(draft).exists()).toBeFalse();
  await writeFile(draft, "新现场");
  await expect(requestRollback()).rejects.toThrow("不可自动重放");
  expect(await readFile(draft, "utf8")).toBe("新现场");
});

test("父任务人工模式实时约束旧派发、子任务越权、自动验收与下一阶段，保留人工派发路径", async () => {
  const { o, create, request, run, projectId, roleId } = f;
  await expect(create({ autonomyMode: "unknown" })).rejects.toThrow("自主度");
  const parent = await create({ autonomyMode: "supervised" });
  const first = await create({ parentTaskId: parent.id, stage: 1, dispatchMode: "direct_worker", roleId });
  const task = (id: string) => o.workspace.getTask(id);
  const update = (params: object) => request("tasks.update", { id: parent.id, ...params });
  expect(o.workspace.graph.isCurrentDispatch(first.id, `task.dispatch:${first.id}`)).toBeTrue();
  await update({ autonomyMode: "manual" });
  const next = await create({ parentTaskId: parent.id, stage: 2, autonomyMode: "supervised", dispatchMode: "direct_worker", roleId });
  expect(await task(next.id)).toMatchObject({ effectiveAutonomyMode: "manual", blockedCount: 1 });
  await applyCoreMigrations(o.db);
  await o.drainOutbox();
  expect(await o.taskRuns.listRuns({ taskId: first.id })).toHaveLength(0);
  await expect(update({ actor: "agent", autonomyMode: null })).rejects.toThrow("403");
  await expect(update({ id: first.id, actor: "agent", status: "cancelled" })).rejects.toThrow("403");
  await expect(update({ id: next.id, actor: "agent", stage: 1 })).rejects.toThrow("403");
  await expect(run(first.id)).rejects.toThrow("人工模式");
  await expect(o.taskRuns.startRun({ taskId: first.id, projectId, requestText: "自动" })).rejects.toThrow("人工模式");
  await expect(request("tasks.rerun", { id: first.id, actor: "agent", roleId })).rejects.toThrow("403");
  await request("tasks.rerun", { id: first.id, roleId, wait: true });
  expect((await task(first.id))?.status).toBe("in_review");
  const reviews = await f.review(first.id);
  expect(reviews).toMatchObject([{ ok: false }, { ok: false }]);
  expect(JSON.stringify(reviews)).toContain("人工模式");
  await request("tasks.complete", { id: first.id });
  expect((await task(next.id))?.blockedCount).toBe(0);
  await o.drainOutbox();
  expect(await o.taskRuns.listRuns({ taskId: next.id })).toHaveLength(0);
  expect((await o.outbox.listAll()).some(r => r.payload.taskId === next.id)).toBeFalse();
  await update({ autonomyMode: null });
  await o.drainOutbox();
  expect((await task(next.id))?.status).toBe("in_review");
  expect((await o.workspace.graph.approveSubtask(next.id)).status).toBe("done");
  await expect(o.workspace.graph.approveSubtask(parent.id)).rejects.toThrow("顶层");
  const highRisk = await create({ parentTaskId: parent.id, autonomyMode: "supervised", requiresHumanReview: true });
  await run(highRisk.id);
  await expect(o.workspace.graph.approveSubtask(highRisk.id)).rejects.toThrow("高风险");
});

test("同基线连续失败触发一次主管唤醒与人工待决，拒绝盲跑，确认及补充指令各自重置", async () => {
  const { create, run, check, request, baseSha, mode, o, projectId, roleId } = f;
  const { id } = await create({ requiredChecks: ["check"] });
  const worker = await run(id);
  const current = async () => (await o.workspace.getTask(id))!;
  await check(id);
  await writeFile(mode, "0");
  await check(id);
  await writeFile(mode, "8");
  await check(id);
  await writeFile(mode, "7");
  const a = await check(id);
  expect((await current()).status).toBe("in_review");
  await writeFile(join(worker.worktreePath!, "shared.txt"), "再次交付");
  await git(worker.worktreePath!, ["commit", "-am", "新候选"]);
  const delivery = await request("tasks.deliver", { id }) as Task;
  const b = await check(id);
  await applyCoreMigrations(o.db);
  const paused = await current();
  expect(paused).toMatchObject({ status: "waiting", waitReason: "needs_human", checkPause: {
    kind: "check", baseSha, exitCode: 7, attempts: [
      { runId: a.runId, headSha: baseSha, logRef: `job-log://${a.runId}` },
      { runId: b.runId, headSha: delivery.headSha, logRef: `job-log://${b.runId}` },
    ],
  } });
  for (const attempt of paused.checkPause!.attempts) expect(attempt.summary).toContain("离线检查日志 7");
  expect((await o.workspace.nowSnapshot()).pendingTasks.some(t => t.id === id)).toBeTrue();
  expect(o.wakeups.list({ targetId: id })).toMatchObject([{ targetKind: "task_lead", status: "fired" }]);
  expect((await o.outbox.listAll()).filter(item => item.eventType === "wakeup.fired")).toHaveLength(1);
  expect((await o.drainOutbox()).failed).toBe(0);
  const wake = (await o.outbox.listAll()).find(item => item.eventType === "wakeup.fired")!;
  expect(wake.status).toBe("delivered");
  expect((await o.traces.byTurn("concierge", wake.idempotencyKey)).some(step => step.kind === "finished")).toBeTrue();
  const before = (await o.taskRuns.listRuns({ taskId: id })).length;
  await expect(check(id)).rejects.toThrow("CHECK_PAUSED");
  await expect(run(id)).rejects.toThrow("CHECK_PAUSED");
  await expect(o.taskRuns.enqueueRun({ taskId: id, projectId, requestText: "自动" })).rejects.toThrow("CHECK_PAUSED");
  await expect(request("tasks.update", { id, actor: "agent", status: "todo" })).rejects.toThrow("CHECK_PAUSED");
  await expect(request("tasks.rerun", { id, roleId })).rejects.toThrow("CHECK_PAUSED");
  await expect(request("tasks.deliver", { id })).rejects.toThrow("CHECK_PAUSED");
  expect(await o.taskRuns.listRuns({ taskId: id })).toHaveLength(before);
  await expect(request("tasks.confirmRetry", { id, actor: "agent", failedRunId: b.runId })).rejects.toThrow("403");
  await expect(request("tasks.confirmRetry", { id, failedRunId: a.runId })).rejects.toThrow("已变化");
  await request("tasks.confirmRetry", { id, failedRunId: b.runId }, "confirm");
  expect(await current()).toMatchObject({ status: "in_review", checkPause: null });
  await expect(request("tasks.complete", { id })).rejects.toThrow("退出码");
  await check(id);
  expect((await current()).checkPause).toBeNull();
  await check(id);
  await request("tasks.confirmRetry", { id, failedRunId: b.runId }, "confirm");
  expect((await current()).status).toBe("waiting");
  await request("tasks.rerun", { id, roleId, instruction: "重新核实类型定义", wait: true });
  await check(id);
  expect(await current()).toMatchObject({ status: "in_review", checkPause: null });
  expect(o.wakeups.list({ targetId: id })).toHaveLength(2);
});

test("未声明必需检查的任务也识别本机预设检查，覆盖命令与取消均不能凑成两次失败", async () => {
  const { o, create, run, request, projectId, check } = f;
  const { id } = await create();
  await run(id);
  const custom = () => o.jobExecutor.start({ taskId: id, projectId, kind: "check", command: "exit 7" }).then(j => j.done);
  await custom();
  await custom();
  const first = await check(id);
  expect((await o.workspace.getTask(id))?.checkPause).toBeNull();
  const finish = o.jobs.finish.bind(o.jobs);
  o.jobs.finish = async (runId, result) => {
    o.jobs.finish = finish;
    return finish(runId, { ...result, signal: AbortSignal.abort() });
  };
  expect((await check(id)).status).toBe("cancelled");
  const a = await check(id);
  expect((await o.workspace.getTask(id))?.checkPause).toBeNull();
  const b = await check(id);
  const task = await o.workspace.getTask(id);
  expect(task?.checkPause?.attempts.map(item => item.runId)).toEqual([a.runId, b.runId]);
  expect(task?.requiredChecks).toEqual([]);
  await expect(request("tasks.confirmRetry", { id, failedRunId: first.runId })).rejects.toThrow("已变化");
  await request("tasks.confirmRetry", { id, failedRunId: b.runId });
  expect((await o.workspace.getTask(id))?.checkPause).toBeNull();
});
