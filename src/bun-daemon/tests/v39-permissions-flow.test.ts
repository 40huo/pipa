import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoReadTools } from "@pipa/core";
import { buildProjectSandbox, BunSandboxHost } from "@pipa/platform/bun";
import type { ActionGate, RpcResponse, V35RpcMethods } from "@pipa/protocol";
import { createScriptedTestModels, type ScriptedModelStep } from "@pipa/runtime";
import { createBunDaemonApp } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";
import { git, initTempRepo } from "./helpers/git.ts";

const masterSecret = "fake-permissions";
const call = (name: string, args: Record<string, unknown>, id = name) => ({ name, arguments: args, id });
const codeTools = (names: string[]) => names.filter(t => t.startsWith("repo_") || t === "sandbox_exec").sort();
const reads = [...repoReadTools].sort();
const hasOS = process.platform === "darwin" ? !!Bun.which("sandbox-exec") :
  process.platform === "linux" && !!Bun.which("bwrap");

function client(orch: PipaLocalOrchestrator) {
  const app = createBunDaemonApp(orch, { masterSecret });
  return async function rpc<K extends keyof V35RpcMethods>(
    method: K, params: V35RpcMethods[K]["params"],
  ): Promise<V35RpcMethods[K]["result"]> {
    const res = await app.request("/rpc", {
      method: "POST",
      headers: { authorization: `Bearer ${masterSecret}`, "content-type": "application/json" },
      body: JSON.stringify({ id: crypto.randomUUID(), method, params, clientMutationId: crypto.randomUUID() }),
    });
    const body = await res.json() as RpcResponse;
    if (!body.ok) throw new Error(body.error.message);
    return body.result as V35RpcMethods[K]["result"];
  };
}

function capture(ctx: Parameters<ScriptedModelStep>[0], results: Map<string, string>) {
  for (const m of ctx.messages) if (m.role === "toolResult")
    results.set(m.toolCallId, m.content.map(c => c.type === "text" ? c.text : "").join(""));
}

test("项目主管只读，真实派工继承项目路径、别名和缺省目录，开发与检查各用自己的授权根", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pipa-39-flow-")));
  const data = join(dir, "control");
  await mkdir(data);
  const { repoDir, baseSha } = await initTempRepo(dir);
  const link = join(dir, "source-link");
  await symlink(repoDir, link);
  const results = new Map<string, string>();
  const gates: ActionGate[] = [];
  let leadTools: string[] = [];
  let prompt = "";
  const orch = await PipaLocalOrchestrator.open({
    dbPath: join(data, "pipa.sqlite"), masterSecret,
    acp: { runtimes: {}, workdirs: { source: repoDir } },
    onGateCreated: gate => { gates.push(gate); },
    modelsForProject: () => createScriptedTestModels(ctx => {
      capture(ctx, results);
      const first = ctx.messages.findLast(m => m.role !== "system")?.role === "user";
      if (ctx.toolNames.includes("dispatch_task")) {
        prompt = ctx.systemText;
        leadTools = ctx.toolNames;
        if (!first) return { text: "已核验" };
        if (ctx.lastUserText.includes("主管阅读")) return { toolCalls: [
          call("repo_list", {}), call("repo_read", { path: "shared.txt" }),
          call("repo_search", { query: "base-line" }),
          call("repo_write", { path: "shared.txt", content: "禁止" }),
          call("sandbox_exec", { cmd: "touch bad" }),
        ] };
        const role = ["monitor", "researcher", "developer"].find(r => ctx.lastUserText.includes(r));
        if (role) return { toolCalls: [call("dispatch_task", {
          role_id: role, objective: `执行 ${role}`,
          ...(role === "monitor" ? { workspace_dir: repoDir } : role === "developer" ? { workspace_dir: "source" } : {}),
        }, "dispatch-" + role)] };
        return { text: "收到" };
      }
      if (first && ctx.lastUserText.includes("执行 developer")) return { toolCalls: [
        call("repo_edit", { path: "shared.txt", old_text: "base-line", new_text: "changed" }),
        call("repo_write", { path: "package.json", content: JSON.stringify({
          scripts: { build: "echo ready > build.txt", "test:unit": "cat build.txt shared.txt" },
        }) }),
      ] };
      if (ctx.messages.some(m => m.role === "toolResult" && m.toolCallId === "repo_edit") &&
          !ctx.messages.some(m => m.role === "toolResult" && m.toolCallId === "build"))
        return { toolCalls: [
          call("sandbox_exec", { cmd: "bun run build && bun run test:unit" }, "build"),
          call("sandbox_exec", { cmd: "git add shared.txt" }, "stage"),
        ] };
      if (first && ctx.lastUserText.includes("执行 monitor")) return { toolCalls: [
        call("sandbox_exec", { cmd: "pwd && cat shared.txt" }, "inspect"),
        call("sandbox_exec", { cmd: "touch bad" }, "write"),
        call("sandbox_exec", { cmd: "pwd", cwd: ".." }, "escape"),
      ] };
      if (first) return { toolCalls: [call("repo_read", { path: "shared.txt" }, "research")] };
      return { text: "已完成" };
    }),
  });
  try {
    const rpc = client(orch);
    const { id } = await rpc("projects.create", { title: "示例", leadRoleId: "developer", permissionMode: "standard",
      repoConfig: { localPath: link, repoRef: "local/flow", defaultBaseSha: baseSha, trustedRunners: ["server"] } });
    const threadId = `project:${id}` as const;
    const send = (text: string) => rpc("chat.send", { text, threadId, wait: true });
    await send("主管阅读");
    expect(codeTools(leadTools)).toEqual(reads);
    expect(results.get("repo_list")).toContain("shared.txt");
    expect(results.get("repo_read")).toContain("1\tbase-line");
    expect(results.get("repo_search")).toContain("shared.txt:1:base-line");
    expect(prompt).toContain("repoRef=local/flow 本地目录=就绪 permissionMode=standard");
    expect(prompt).toContain(`defaultBranch=main defaultBaseSha=${baseSha} trustedRunners=server`);
    expect(prompt).toContain("developer (研发工程师) [代码可写·隔离Worktree / 本地构建测试]");
    expect(prompt).toContain("[代码只读 / 只读检查]");
    expect(prompt).not.toContain(repoDir);
    const frozen = prompt;
    await send("继续");
    expect(prompt).toBe(frozen);
    const summary = (await rpc("projects.detail", { id }))!.permissionSummary!;
    expect(summary.lead?.slug).toBe("developer");
    expect(codeTools(summary.lead!.allowedTools)).toEqual(reads);
    expect(summary.workers.find(r => r.slug === "developer")).toMatchObject({
      workspaceAccess: "worktree_write", shellAccess: "worktree_dev",
    });
    for (const role of ["monitor", "researcher", "developer"]) {
      await send("派发 " + role);
      expect(results.get("dispatch-" + role)).toContain('"status":"done"');
    }
    expect(gates).toHaveLength(0);
    expect(results.get("research")).toContain("base-line");
    expect(results.get("write")).toContain("只读检查");
    expect(results.get("escape")).toContain("越界");
    const runs = await orch.taskRuns.listRuns({ projectId: id });
    expect(runs).toHaveLength(3);
    for (const run of runs.filter(r => r.roleId !== "developer")) {
      expect(run.worktreePath).toBeNull();
      expect(await orch.db.query("SELECT * FROM write_leases WHERE task_id=?", [run.taskId])).toHaveLength(0);
    }
    const dev = runs.find(r => r.roleId === "developer")!;
    expect(dev).toMatchObject({ branch: "pipa/task-" + dev.taskId, baseSha });
    expect(await readFile(join(dev.worktreePath!, "shared.txt"), "utf8")).toBe("changed\n");
    if (hasOS) {
      expect(results.get("inspect")).toContain(repoDir + "\nbase-line");
      expect(results.get("build")).toContain("ready\nchanged");
      expect(results.get("stage")).toContain("exit_code: 0");
      expect(await git(dev.worktreePath!, ["diff", "--cached", "--name-only"])).toBe("shared.txt");
    } else {
      expect(results.get("inspect")).toContain("SANDBOX_OS_UNAVAILABLE");
      expect(results.get("build")).toContain("SANDBOX_OS_UNAVAILABLE");
    }
    expect(await git(repoDir, ["status", "--porcelain"])).toBe("");
    await rpc("projects.update", { id, repoConfig: null });
    await send("解绑");
    expect(codeTools(leadTools)).toEqual([]);
    expect(prompt).toContain("本地目录=未就绪");
    await rpc("projects.update", { id, repoConfig: { localPath: repoDir } });
    await send("重新绑定");
    expect(codeTools(leadTools)).toEqual(reads);
    await rpc("projects.update", { id, repoConfig: { localPath: repoDir, trustedRunners: ["other"] } });
    await send("本机不受信");
    expect(codeTools(leadTools)).toEqual([]);
    expect((await rpc("projects.detail", { id }))!.permissionSummary!.lead!.workspaceAccess).toBe("none");
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("项目模式和实时矩阵同源，只读不取写租约，严格模式须人工派发并逐次审查写命令", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pipa-39-modes-")));
  const { repoDir } = await initTempRepo(dir);
  let pending = Promise.withResolvers<ActionGate>();
  const results = new Map<string, string>();
  const executed: string[] = [];
  let offered: string[] = [];
  let cmd = "bun run build";
  const orch = await PipaLocalOrchestrator.open({
    masterSecret, sandboxRoot: join(dir, "sandbox"),
    sandbox: {
      async runScript() { throw new Error("不应执行脚本"); },
      async execContainer(_id, command) {
        executed.push(command);
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
    },
    onGateCreated: gate => pending.resolve(gate),
    modelsForProject: () => createScriptedTestModels(ctx => {
      offered = ctx.toolNames;
      capture(ctx, results);
      if (ctx.messages.some(m => m.role === "toolResult")) return { text: "完成" };
      if (!ctx.toolNames.includes("sandbox_exec")) return { text: "纯非代码完成" };
      return { toolCalls: [call("sandbox_exec", { cmd })] };
    }),
  });
  try {
    const rpc = client(orch);
    const { id } = await rpc("projects.create", {
      title: "权限", repoConfig: { localPath: repoDir }, permissionMode: "read_only",
    });
    const role = await orch.agents.upsertRole({
      slug: "no-code", name: "无代码权限", kind: "worker", policy: { workspaceAccess: "none" },
    });
    const input = { projectId: id, roleId: "developer", inputText: "执行", maxDurationMs: 6000 };
    const request = () => ({ ...input, idempotencyKey: crypto.randomUUID() });
    await expect(orch.runner.run({ ...request(), roleId: role.id, workspaceDir: repoDir }))
      .rejects.toThrow("角色没有本项目");
    await expect(orch.runner.run({ ...request(), roleId: role.id, workspaceDir: dir }))
      .rejects.toThrow("跨项目工作目录未授权");
    await expect(orch.runner.start({ ...request(), workspaceDir: dir })).rejects.toThrow("跨项目工作目录未授权");
    const noCodeRun = await orch.runner.run({ ...request(), roleId: role.id });
    expect(noCodeRun).toMatchObject({ status: "done", worktreePath: null, summary: "纯非代码完成" });
    expect(codeTools(offered)).toEqual([]);
    const remoteOnly = await rpc("projects.create", {
      title: "仅远端仓库", repoConfig: { repoRef: "org/remote-only" },
    });
    const remoteWorkerRun = await orch.runner.run({
      projectId: remoteOnly.id, roleId: "researcher", inputText: "调研", idempotencyKey: crypto.randomUUID(), maxDurationMs: 6000,
    });
    expect(remoteWorkerRun).toMatchObject({ status: "done", worktreePath: null, summary: "纯非代码完成" });
    expect(codeTools(offered)).toEqual([]);
    await expect(orch.runner.run({
      projectId: remoteOnly.id, roleId: "researcher", inputText: "越界", workspaceDir: dir,
      idempotencyKey: crypto.randomUUID(), maxDurationMs: 6000,
    })).rejects.toThrow("跨项目工作目录未授权");
    const remoteAlias = await rpc("projects.create", {
      title: "远端别名仓库", repoConfig: { repoRef: "org/remote-alias", localPath: "remote-only-alias" },
    });
    const remoteAliasRun = await orch.runner.run({
      projectId: remoteAlias.id, roleId: "researcher", inputText: "调研", idempotencyKey: crypto.randomUUID(), maxDurationMs: 6000,
    });
    expect(remoteAliasRun).toMatchObject({ status: "done", worktreePath: null, summary: "纯非代码完成" });
    expect(codeTools(offered)).toEqual([]);
    await expect(orch.runner.run({
      projectId: remoteAlias.id, roleId: "researcher", inputText: "别名", workspaceDir: "remote-only-alias",
      idempotencyKey: crypto.randomUUID(), maxDurationMs: 6000,
    })).rejects.toThrow("项目本地仓库未就绪");
    await expect(orch.runner.run({
      projectId: remoteAlias.id, roleId: "researcher", inputText: "越界", workspaceDir: dir,
      idempotencyKey: crypto.randomUUID(), maxDurationMs: 6000,
    })).rejects.toThrow("跨项目工作目录未授权");
    await orch.agents.upsertRole({ id: role.id, enabled: false });
    const matrix = async () => (await rpc("projects.detail", { id }))!.permissionSummary!;
    const ro = await matrix();
    expect(ro.workers.some(w => w.roleId === role.id)).toBeFalse();
    const dev = ro.workers.find(w => w.slug === "developer")!;
    expect(dev).toMatchObject({ workspaceAccess: "read_only", shellAccess: "readonly_checks" });
    const run = await (await orch.runner.start({ ...request(), workspaceDir: repoDir })).done;
    expect(run).toMatchObject({ status: "done", worktreePath: null });
    expect(await orch.db.query("SELECT * FROM write_leases WHERE task_id=?", [run.taskId])).toHaveLength(0);
    expect((await git(repoDir, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)).toHaveLength(1);
    expect(codeTools(offered)).toEqual(codeTools(dev.allowedTools));
    expect(results.get("sandbox_exec")).toContain("只读检查");
    expect(executed).toEqual([]);
    await rpc("projects.update", { id, permissionMode: "strict" });
    expect((await matrix()).workers.find(w => w.slug === "developer")).toMatchObject({
      workspaceAccess: "worktree_write", shellAccess: "worktree_dev",
      requiresManualDispatch: true, requiresShellApproval: true,
    });
    expect((await orch.workspace.getTask(run.taskId))?.effectiveAutonomyMode).toBe("manual");
    await expect(orch.runner.run(request())).rejects.toThrow("人工确认派发");
    const gated = async (command: string, decision: "approved" | "rejected", humanDispatch = false,
      beforeDecision?: () => Promise<unknown>) => {
      cmd = command;
      pending = Promise.withResolvers<ActionGate>();
      const started = await orch.runner.start({ ...request(), humanDispatch });
      const gate = await Promise.race([pending.promise, started.done.then(r => { throw new Error(r.summary); })]);
      expect(gate.toolName).toBe("sandbox_exec");
      expect(JSON.parse(gate.payloadJson).cmd).toBe(command);
      await beforeDecision?.();
      await orch.gates.resolve({ gateId: gate.id, payloadHash: gate.payloadHash, decision });
      expect((await started.done).status).toBe("done");
    };
    await gated("bun run check", "rejected", true);
    expect(executed).toEqual([]);
    await gated("bun run test:unit", "approved", true);
    expect(executed).toEqual(["bun run test:unit"]);
    await gated("npm run build", "approved", true, () => rpc("projects.update", { id, permissionMode: "read_only" }));
    expect(results.get("sandbox_exec")).toContain("权限模式已变更");
    expect(executed).toEqual(["bun run test:unit"]);
    await rpc("projects.update", { id, permissionMode: "standard" });
    for (const command of ["git push", "curl https://example.invalid", "rm -rf dist"])
      await gated(command, "rejected");
    cmd = "rm -rf /";
    await orch.runner.run(request());
    expect(results.get("sandbox_exec")).toContain("安全基线拦截");
    expect(executed).toEqual(["bun run test:unit"]);
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("OS 沙箱只读挂载主检出，不创建 cwd、拒绝软链和相邻目录，缺少后端拒绝执行", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pipa-39-os-")));
  try {
    const { repoDir } = await initTempRepo(dir);
    const options = { authorizedRoot: repoDir, repoRoot: repoDir, readOnly: true };
    const workspaceRoot = join(dir, "sandbox");
    const linux = buildProjectSandbox({
      ...options, root: repoDir, cwd: repoDir, homeDir: join(dir, "home"), tmpDir: dir,
      cmd: "pwd", platform: "linux", sandboxMode: "auto", whichBin: () => "/usr/bin/bwrap",
    });
    expect(linux.backend).toBe("bwrap");
    expect(linux.argv).toContain("--unshare-net");
    const mount = linux.argv.indexOf(repoDir);
    expect(linux.argv.slice(mount - 1, mount + 2)).toEqual(["--ro-bind", repoDir, repoDir]);
    expect(linux.argv).not.toContain("/");
    expect(linux.argv).not.toContain(dir);
    const unavailable = new BunSandboxHost({ workspaceRoot, whichBin: () => null });
    await expect(unavailable.execContainer("p", "touch bad", options)).rejects.toThrow("SANDBOX_OS_UNAVAILABLE");
    const host = new BunSandboxHost({ workspaceRoot });
    const exec = (cmd: string, cwd?: string) => host.execContainer("p", cmd, { ...options, cwd });
    await writeFile(join(dir, "other.txt"), "相邻项目私有内容");
    await symlink(dir, join(repoDir, "other"));
    await expect(exec("pwd", "missing")).rejects.toThrow();
    await expect(exec("pwd", "other")).rejects.toThrow();
    expect(existsSync(join(repoDir, "missing"))).toBeFalse();
    if (hasOS) {
      const res = await exec("cat shared.txt; cat other/other.txt; echo changed > shared.txt");
      expect(res.stdout).toBe("base-line\n");
      expect(res.exitCode).not.toBe(0);
      expect(res.sandboxDegraded).toBeFalse();
    }
    expect(await readFile(join(repoDir, "shared.txt"), "utf8")).toBe("base-line\n");
    expect(existsSync(join(repoDir, "bad"))).toBeFalse();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
