import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyCoreMigrations } from "@pipa/core";
import { BunSandboxHost } from "@pipa/platform/bun";
import type { RequiredCheck, V35RpcMethods } from "@pipa/protocol";
import { createScriptedTestModels, RemoteNodeAdapter } from "@pipa/runtime";
import { createBunDaemonServer } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";
import { git, initTempRepo } from "./helpers/git.ts";

const masterSecret = "fake-commit-gate";

function client(o: PipaLocalOrchestrator) {
  const { app } = createBunDaemonServer(o, { masterSecret });
  return async function rpc<K extends keyof V35RpcMethods>(
    method: K, params: V35RpcMethods[K]["params"], clientMutationId: string = crypto.randomUUID(),
  ) {
    const res = await app.request("/rpc", {
      method: "POST", headers: { authorization: `Bearer ${masterSecret}`, "content-type": "application/json" },
      body: JSON.stringify({ id: crypto.randomUUID(), method, params, clientMutationId }),
    });
    const body = await res.json() as { ok: boolean; result: V35RpcMethods[K]["result"]; error?: { message: string } };
    if (!body.ok) throw new Error(body.error?.message);
    return body.result;
  };
}

async function fixture(dir: string) {
  const { repoDir } = await initTempRepo(dir);
  const mode = join(dir, "exit-mode");
  await writeFile(mode, "7");
  // 故障开关在仓库外，切换退出码不改变被测提交。
  await writeFile(join(repoDir, "package.json"), JSON.stringify({
    scripts: { check: "bun ./check.ts", "build:web": "echo built" },
  }));
  await writeFile(join(repoDir, "check.ts"), `
    console.log("检查开始");
    const mode = await Bun.file(${JSON.stringify(mode)}).text();
    if (mode === "hold") await Bun.sleep(30000);
    if (mode === "dirty") {
      await Bun.write("shared.txt", "临时改动");
      process.exit(0);
    }
    process.exit(Number(mode));
  `);
  await writeFile(join(repoDir, "contract.test.ts"), `
    import { expect, test } from "bun:test";
    test("共享字段", async () => expect(await Bun.file("shared.txt").text()).toContain("api"));
  `);
  await git(repoDir, ["add", "."]);
  await git(repoDir, ["commit", "-m", "临时检查与共享字段契约"]);
  const baseSha = await git(repoDir, ["rev-parse", "HEAD"]);
  const data = join(dir, "control");
  await mkdir(join(data, "sandboxes"), { recursive: true });
  let reviewTaskId = "";
  const o = await PipaLocalOrchestrator.open({
    masterSecret, dbPath: join(data, "pipa.sqlite"), sandboxRoot: join(data, "sandboxes"),
    sandbox: new BunSandboxHost({ workspaceRoot: join(data, "sandboxes"), controlDataDir: data }),
    modelsForProject: () => createScriptedTestModels(ctx => {
      const last = ctx.messages.findLast(m => m.role !== "system");
      if (last?.role !== "user") return { text: "已记录" };
      const body = JSON.stringify(last.content);
      for (const action of ["approve_subtask", "complete_subtask"]) {
        if (body.includes(action)) return { toolCalls: [
          { name: "manage_task", id: action, arguments: { id: reviewTaskId, action } },
        ] };
      }
      if (body.includes("修改字段")) {
        const field = body.includes("接口端") ? "api" : "web";
        return { toolCalls: [{ name: "sandbox_exec", id: "patch", arguments: { cmd: `echo ${field} > shared.txt` } }] };
      }
      if (body.includes("命令失败")) return { toolCalls: [
        { name: "sandbox_exec", id: "exit", arguments: { cmd: "exit 7" } },
      ] };
      return { text: "已交付" };
    }),
  });
  const rpc = client(o);
  const { id: projectId } = await rpc("projects.create", { title: "离线自举", repoConfig: {
    repoRef: "local/qualification", localPath: repoDir, defaultBaseSha: baseSha, trustedRunners: ["server", "node-a"],
  } });
  const coder = await o.agents.upsertRole({
    slug: "integration", name: "集成", kind: "worker", builtinTools: ["sandbox_exec"],
    policy: { allowShell: true, allowedWorkdirs: ["repo"] },
  });
  const create = (title: string, parentTaskId?: string, stage?: number, requiredChecks?: RequiredCheck[]) =>
    rpc("tasks.create", { title, projectId, parentTaskId, stage, requiredChecks, dispatchMode: "backlog_only" });
  const run = (taskId: string, inputText: string, roleId = coder.id) => o.runner.run({
    taskId, projectId, roleId, inputText, workerOnly: true, idempotencyKey: crypto.randomUUID(),
  });
  async function review(id: string, action: string) {
    reviewTaskId = id;
    const { turnId } = await rpc("chat.send", { threadId: "concierge", text: action, wait: true });
    const result = (await o.traces.byTurn("concierge", turnId)).find(step => step.kind === "tool_end");
    if (result?.kind !== "tool_end") throw new Error("主管未调用验收工具");
    return result;
  }
  return { o, rpc, projectId, repoDir, baseSha, mode, create, run, review };
}

async function delayCheckReceipt(o: PipaLocalOrchestrator, taskId: string, projectId: string, release: Promise<void>) {
  const paused = Promise.withResolvers<void>();
  const finish = o.jobs.finish.bind(o.jobs);
  o.jobs.finish = async (runId, result) => {
    o.jobs.finish = finish;
    paused.resolve();
    await release;
    return finish(runId, result);
  };
  const job = await o.jobExecutor.start({ taskId, projectId, kind: "check" });
  await paused.promise;
  return job;
}

test("自举资格：并发改同一字段、执行器断连、exit 7 / 取消、冲突解决后的迟到绿灯均保住现场和屏障", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-commit-"));
  const { o, rpc, projectId, repoDir, baseSha, mode, create, run, review } = await fixture(dir);
  const release = Promise.withResolvers<void>();
  try {
    const parent = await create("跨端字段");
    const a = await create("接口端", parent.id, 1);
    const b = await create("客户端", parent.id, 1);
    const { id } = await create("集成", parent.id, 2, ["check", "test"]);
    const next = await rpc("tasks.create", { projectId, title: "下一阶段", parentTaskId: parent.id,
      stage: 3, dispatchMode: "direct_worker", roleId: "writer" });
    const detail = () => rpc("tasks.get", { id });
    const job = (kind: RequiredCheck, wait = true) => rpc("runner.jobs.run", { projectId, taskId: id, kind, wait });
    const [left, right] = await Promise.all([run(a.id, "接口端修改字段"), run(b.id, "客户端修改字段")]);
    expect(left.worktreePath).not.toBe(right.worktreePath);
    expect(await readFile(join(repoDir, "shared.txt"), "utf8")).toBe("base-line\n");
    const commits = await Promise.all([left, right].map(async (worker, i) => {
      const path = worker.worktreePath!;
      expect(await readFile(join(path, "shared.txt"), "utf8")).toBe(i ? "web\n" : "api\n");
      await git(path, ["commit", "-am", "修改共享字段"]);
      await rpc("tasks.complete", { id: worker.taskId });
      return git(path, ["rev-parse", "HEAD"]);
    }));
    const integration = await run(id, "准备独立集成分支");
    const path = integration.worktreePath!;
    await git(path, ["cherry-pick", commits[0]!]);
    const remote = await o.agents.upsertRole({ slug: "remote", name: "远端", kind: "worker",
      runtimeId: "acp:fake", executionTarget: "any_online_node", policy: { allowShell: true, allowedWorkdirs: ["repo"] } });
    const node = new RemoteNodeAdapter("node-a", ["acp:fake"], frame => {
      const msg = frame as { type: string; job: { runId: string } };
      if (msg.type !== "start") return;
      const { runId } = msg.job;
      writeFileSync(join(path, "draft.txt"), "未提交现场");
      void node.receive({ type: "started", runId, sessionId: "fixture" });
      void node.receive({ type: "event", runId, event: { kind: "text_delta", text: "断连前日志" } });
      void node.close();
    }, ["repo"]);
    o.registry.registerNode(node);
    const dropped = await run(id, "模拟断连", remote.id);
    expect(dropped.status).toBe("retried");
    expect((await detail())?.task.disconnectSnapshot).toMatchObject({
      worktreePath: path, nodeId: "node-a", reconciled: false, dirty: true, dirtyFiles: ["?? draft.txt"],
    });
    expect(JSON.stringify((await detail())?.runs.find(r => r.id === dropped.id)?.traceSteps)).toContain("断连前日志");
    await expect(run(id, "禁止直接换机")).rejects.toThrow("UNRECONCILED_DISCONNECT");
    await expect(rpc("tasks.complete", { id })).rejects.toThrow("对账");
    expect(await readFile(join(path, "draft.txt"), "utf8")).toBe("未提交现场");
    await rpc("tasks.reconcile", { id, note: "保留并提交现场" });
    await git(path, ["add", "draft.txt"]);
    await git(path, ["commit", "-m", "保留现场"]);
    const old = await run(id, "命令失败后模型仍交付");
    expect(old).toMatchObject({ status: "done", baseSha, headSha: await git(path, ["rev-parse", "HEAD"]) });
    expect(JSON.stringify(await o.traces.byRun(old.id))).toContain("exit_code: 7");
    expect((await detail())?.task).toMatchObject({ status: "in_review", checkResults: [], deliveryRunId: old.id });
    await expect(rpc("tasks.complete", { id })).rejects.toThrow("缺少必需检查");
    await expect(rpc("tasks.update", { id, status: "done" })).rejects.toThrow("缺少必需检查");
    await expect(rpc("runner.jobs.run", { taskId: id, projectId, kind: "check", command: "true" })).rejects.toThrow("预设命令");
    await expect(rpc("runner.jobs.run", { taskId: id, projectId, kind: "check", cwd: repoDir })).rejects.toThrow("预设命令");
    const failed = await job("check");
    expect(failed.job).toMatchObject({ status: "failed", exitCode: 7, checkedSha: old.headSha, deliveryRunId: old.id });
    for (const action of ["approve_subtask", "complete_subtask"]) {
      const result = await review(id, action);
      expect(result.ok).toBeFalse();
      expect(JSON.stringify(result)).toContain("退出码 7");
    }
    expect((await rpc("tasks.get", { id: next.id }))?.task.blockedCount).toBe(1);
    expect((await detail())?.task.status).toBe("in_review");
    await writeFile(mode, "0");
    expect((await job("check")).status).toBe("done");
    await expect(rpc("tasks.complete", { id })).rejects.toThrow("test");
    expect((await job("test")).status).toBe("done");
    await writeFile(mode, "hold");
    const running = await job("check", false);
    const limit = performance.now() + 4000;
    while (!(await rpc("runner.jobs.logs", { runId: running.runId })).length) {
      if (performance.now() > limit) throw new Error("未收到分段日志");
      await Bun.sleep(10);
    }
    await expect(rpc("tasks.complete", { id })).rejects.toThrow("running");
    expect((await rpc("task_runs.cancel", { runId: running.runId })).cancelled).toBeTrue();
    await expect(rpc("tasks.complete", { id })).rejects.toThrow("cancelled");
    expect((await review(id, "approve_subtask")).ok).toBeFalse();

    // 已在旧提交上真实跑绿，只延迟回执入库，模拟旧绿灯晚于新候选到达。
    await writeFile(mode, "0");
    const late = await delayCheckReceipt(o, id, projectId, release.promise);
    await expect(git(path, ["cherry-pick", commits[1]!])).rejects.toThrow();
    expect(await git(path, ["diff", "--name-only", "--diff-filter=U"])).toBe("shared.txt");
    await expect(rpc("tasks.deliver", { id })).rejects.toThrow("冲突");
    await writeFile(join(path, "shared.txt"), "api + web\n");
    await git(path, ["add", "shared.txt"]);
    await git(path, ["cherry-pick", "--continue"]);
    const headSha = await git(path, ["rev-parse", "HEAD"]);
    expect(headSha).not.toBe(old.headSha);
    await expect(rpc("tasks.complete", { id })).rejects.toThrow("HEAD 已变更");
    await expect(rpc("tasks.deliver", { id, headSha: old.headSha! })).rejects.toThrow("HEAD 已变更");
    const delivery = { id, headSha, prRef: "org/fixture#42" };
    const delivered = await rpc("tasks.deliver", delivery, "deliver-new");
    expect(await rpc("tasks.deliver", delivery, "deliver-new")).toEqual(delivered);
    release.resolve();
    expect(await late.done).toMatchObject({ status: "done", exitCode: 0, checkedSha: old.headSha });
    await expect(rpc("tasks.complete", { id })).rejects.toThrow("证据不属于");
    expect((await review(id, "complete_subtask")).ok).toBeFalse();
    expect((await rpc("tasks.get", { id: next.id }))?.runs).toHaveLength(0);
    const check = await job("check");
    expect(check.run).toMatchObject({ headSha, baseSha, prRef: delivery.prRef, rollbackRef: baseSha,
      diffRef: `${baseSha}..${headSha}`, deliveryRunId: delivered.deliveryRunId, requiredChecks: ["check", "test"] });
    await expect(rpc("tasks.complete", { id })).rejects.toThrow("checkedSha");
    const tested = await job("test");
    expect(tested.status).toBe("done");
    expect((await detail())?.task).toMatchObject({ headSha, baseSha, rollbackRef: baseSha,
      diffRef: `${baseSha}..${headSha}`, prRef: delivery.prRef, checkResults: [check, tested].map(c => ({
        runId: c.runId, checkedSha: headSha, logRef: `job-log://${c.runId}`, exitCode: 0, status: "done",
      })) });
    expect((await rpc("runner.jobs.get", { runId: late.launch.runId }))).toMatchObject({
      checkedSha: old.headSha, status: "done", exitCode: 0,
    });
    expect((await rpc("runner.jobs.logs", { runId: check.runId })).some(c => c.text.includes("检查开始"))).toBeTrue();
    expect((await review(id, "complete_subtask")).ok).toBeTrue();
    await o.waitAllIdle();
    expect((await detail())?.task.status).toBe("done");
    expect((await rpc("tasks.get", { id: next.id }))?.runs).toHaveLength(1);
    expect((await rpc("tasks.get", { id: parent.id }))?.task.status).not.toBe("done");
    expect(await git(repoDir, ["rev-parse", "HEAD"])).toBe(baseSha);
  } finally {
    release.resolve();
    await o.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("取消必需检查仍阻塞阶段、手动依赖、父任务和唤醒，重开后同一 SHA 也须重新通过", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-barrier-"));
  const { o, rpc, projectId, baseSha, create, run } = await fixture(dir);
  try {
    const parent = await create("主任务");
    const check = await create("构建", parent.id, 1, ["build"]);
    const id = check.id;
    const ordinary = await create("文档", parent.id, 1);
    const later = await create("发布前", parent.id, 2);
    const manual = await rpc("tasks.create", { projectId, title: "手动依赖", blockedBy: [id], dispatchMode: "backlog_only" });
    await rpc("tasks.update", { id: ordinary.id, status: "cancelled" });
    await run(id, "构建前交付");
    const build = () => rpc("runner.jobs.run", { taskId: id, projectId, kind: "build", wait: true });
    expect((await build()).job).toMatchObject({ status: "done", checkedSha: baseSha });
    await rpc("tasks.update", { id, status: "cancelled" });
    // 模拟从旧视图启动，验证迁移可以替换已有同名视图并保留证据。
    await o.db.exec(`DROP VIEW task_blockers;
      CREATE VIEW task_blockers AS SELECT e.task_id,b.id taskId,b.title,b.status,b.stage,e.via
      FROM task_edges e JOIN tasks b ON b.id=e.blocked_by_task_id WHERE b.status NOT IN ('done','cancelled')`);
    await applyCoreMigrations(o.db);
    await applyCoreMigrations(o.db);
    for (const t of [later, manual]) {
      expect((await rpc("tasks.get", { id: t.id }))?.task.blockedBy).toEqual([
        { taskId: id, stage: 1, status: "cancelled", title: "构建", via: t.id === later.id ? "stage" : "manual" },
      ]);
      await expect(rpc("tasks.complete", { id: t.id })).rejects.toThrow("构建");
      await expect(o.taskRuns.enqueueRun({ taskId: t.id, projectId, requestText: "不能抢跑" })).rejects.toThrow("TASK_BLOCKED");
    }
    await expect(rpc("tasks.complete", { id: parent.id })).rejects.toThrow("构建");
    await expect(rpc("tasks.update", { id: later.id, stage: 1, actor: "agent" })).rejects.toThrow("不可移除");
    await expect(rpc("tasks.update", { id, stage: null, actor: "agent" })).rejects.toThrow("仅人");
    await expect(rpc("tasks.update", { id: manual.id, blockedBy: [], actor: "agent" })).rejects.toThrow("不可移除");
    const wake = await rpc("wakeups.create", {
      kind: "condition", title: "阶段结束", targetKind: "global_chat", conditionType: "until_children_done",
      conditionConfig: { parentTaskId: parent.id, upToStage: 1, targetState: "ended" }, instructionMd: "核实阶段",
    });
    expect(wake.status).toBe("active");
    await rpc("tasks.update", { id, status: "todo" });
    await expect(rpc("tasks.complete", { id })).rejects.toThrow("候选提交");
    await rpc("tasks.deliver", { id, headSha: baseSha });
    await expect(rpc("tasks.complete", { id })).rejects.toThrow("本次交付");
    expect((await build()).status).toBe("done");
    expect((await rpc("tasks.complete", { id }))?.status).toBe("done");
    expect((await rpc("wakeups.get", { id: wake.id }))?.status).toBe("fired");
    expect((await rpc("tasks.get", { id: later.id }))?.task.blockedCount).toBe(0);
    expect((await rpc("tasks.get", { id: manual.id }))?.task.blockedCount).toBe(0);
    await o.waitAllIdle();
  } finally {
    await o.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("同一提交按入队顺序采信最新作业，顶层必须由人验收，空清单保留普通任务行为", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-evidence-"));
  const { o, rpc, projectId, create, run, mode, review } = await fixture(dir);
  const release = Promise.withResolvers<void>();
  try {
    const { id } = await create("人工终审", undefined, undefined, ["check"]);
    const delivery = await run(id, "交付");
    await writeFile(mode, "0");
    const late = await delayCheckReceipt(o, id, projectId, release.promise);
    await writeFile(mode, "7");
    const failed = await rpc("runner.jobs.run", { taskId: id, projectId, kind: "check", wait: true });
    expect(failed.job.exitCode).toBe(7);
    release.resolve();
    expect((await late.done).exitCode).toBe(0);
    await expect(rpc("tasks.complete", { id })).rejects.toThrow("退出码 7");
    await writeFile(mode, "0");
    const good = await rpc("runner.jobs.run", { taskId: id, projectId, kind: "check", wait: true });
    expect(good.job.checkedSha).toBe(delivery.headSha);
    expect((await review(id, "approve_subtask")).ok).toBeFalse();
    await expect(rpc("tasks.complete", { id, actor: "agent" })).rejects.toThrow("人工");
    await writeFile(join(delivery.worktreePath!, "shared.txt"), "新版本\n");
    await expect(rpc("tasks.update", { id, status: "done" })).rejects.toThrow("未提交");
    await git(delivery.worktreePath!, ["commit", "-am", "验收前新提交"]);
    await expect(rpc("tasks.complete", { id })).rejects.toThrow("HEAD 已变更");
    const newDelivery = await rpc("tasks.deliver", { id });
    expect(newDelivery.headSha).not.toBe(delivery.headSha);
    await expect(rpc("tasks.complete", { id })).rejects.toThrow("checkedSha");
    await rpc("runner.jobs.run", { taskId: id, projectId, kind: "check", wait: true });
    expect((await rpc("tasks.update", { id, status: "done" }))?.status).toBe("done");
    await expect(rpc("runner.jobs.run", { taskId: id, projectId, kind: "check" })).rejects.toThrow("关闭");
    await expect(o.taskRuns.startRun({ taskId: id, projectId, requestText: "迟到的写者" })).rejects.toThrow("关闭");
    expect((await rpc("tasks.get", { id }))?.task.deliveryRunId).toBe(newDelivery.deliveryRunId);
    const doc = await create("普通文档", undefined, undefined, []);
    expect((await rpc("tasks.complete", { id: doc.id }))?.status).toBe("done");
    await expect(create("无效检查", undefined, undefined, ["preview" as RequiredCheck])).rejects.toThrow("必需检查");
  } finally {
    release.resolve();
    await o.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("作业返回 0 后回执落盘前取消，不能把退出码当成成功终态", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-late-cancel-"));
  const { o, rpc, projectId, create, run, mode } = await fixture(dir);
  const release = Promise.withResolvers<void>();
  try {
    const { id } = await create("取消回执", undefined, undefined, ["check"]);
    const delivery = await run(id, "交付");
    await writeFile(mode, "0");
    const late = await delayCheckReceipt(o, id, projectId, release.promise);
    const cancellation = o.jobExecutor.cancel(late.launch.runId);
    release.resolve();
    expect(await cancellation).toMatchObject({ cancelled: true, status: "cancelled" });
    expect(await late.done).toMatchObject({ exitCode: 0, status: "cancelled" });
    expect((await rpc("task_runs.get", { runId: late.launch.runId }))?.status).toBe("cancelled");
    await expect(rpc("tasks.complete", { id })).rejects.toThrow("cancelled");
    await writeFile(mode, "dirty");
    const altered = await rpc("runner.jobs.run", { taskId: id, projectId, kind: "check", wait: true });
    expect(altered.job).toMatchObject({ status: "failed", exitCode: 0 });
    expect(altered.job.errorText).toContain("工作树");
    await writeFile(join(delivery.worktreePath!, "shared.txt"), "base-line\n");
    await expect(rpc("tasks.complete", { id })).rejects.toThrow("failed");
    await writeFile(mode, "0");
    const finish = o.jobs.finish.bind(o.jobs);
    o.jobs.finish = (runId, result) => finish(runId, { ...result, status: "done", exitCode: 7 });
    const invalid = await rpc("runner.jobs.run", { taskId: id, projectId, kind: "check", wait: true });
    expect(invalid.job).toMatchObject({ exitCode: 7, status: "done" });
    await expect(rpc("tasks.complete", { id })).rejects.toThrow("退出码 7");
  } finally {
    release.resolve();
    await o.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("项目主管可声明检查，无法在更新或验收时撤销清单、伪造通过", async () => {
  let parentTaskId = "", child = "";
  const o = await PipaLocalOrchestrator.open({
    masterSecret,
    modelsForProject: () => createScriptedTestModels(ctx => {
      const last = ctx.messages.findLast(m => m.role !== "system");
      if (last?.role !== "user") return { text: "结束" };
      if (JSON.stringify(last.content).includes("拆分")) return { toolCalls: [
        { name: "manage_task", id: "create", arguments: { action: "create", title: "检查", parentTaskId,
          stage: 1, dispatchMode: "backlog_only", requiredChecks: ["check", "test"] } },
      ] };
      return { toolCalls: [
        { name: "manage_task", id: "remove", arguments: { action: "update", id: child, requiredChecks: [] } },
        { name: "manage_task", id: "override", arguments: { action: "approve_subtask", id: child, requiredChecks: [] } },
        { name: "manage_task", id: "approve", arguments: { action: "complete_subtask", id: child } },
      ] };
    }),
  });
  try {
    const rpc = client(o);
    const { id: projectId } = await rpc("projects.create", { title: "主管测试", leadRoleId: "writer" });
    const threadId = `project:${projectId}`;
    parentTaskId = (await rpc("tasks.create", { title: "父任务", projectId, dispatchMode: "backlog_only" })).id;
    await rpc("chat.send", { threadId, text: "拆分", wait: true });
    const task = (await rpc("tasks.children", { parentTaskId })).stages[0]!.tasks[0]!;
    expect(task.requiredChecks).toEqual(["check", "test"]);
    child = task.id;
    await rpc("tasks.update", { id: child, status: "in_review" });
    const { turnId } = await rpc("chat.send", { threadId, text: "尝试绕过", wait: true });
    expect((await o.traces.byTurn(threadId, turnId)).filter(s => s.kind === "tool_end" && !s.ok)).toHaveLength(3);
    expect((await rpc("tasks.get", { id: child }))?.task).toMatchObject({
      requiredChecks: ["check", "test"], status: "in_review", checkResults: [],
    });
  } finally {
    await o.close();
  }
});
