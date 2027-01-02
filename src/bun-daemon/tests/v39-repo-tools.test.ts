import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoReadTools, repoWriteTools, resolveEffectiveRolePermissions } from "@pipa/core";
import type { ActionGate } from "@pipa/protocol";
import { createScriptedTestModels, RoleCompiler } from "@pipa/runtime";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";
import { git, initTempRepo } from "./helpers/git.ts";

const call = (name: string, args: Record<string, unknown>, id = name) => ({ id, name, arguments: args });

test("developer 经真实 pi-durable 工具读写独立工作树，主检出不动，长结果自动归档", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pipa-dev-tools-")));
  const data = join(dir, "control");
  await mkdir(data);
  const { repoDir, baseSha } = await initTempRepo(dir);
  const outputs = new Map<string, string>();
  let offered: string[] = [];
  const long = "甲".repeat(4000) + "结尾";
  const orch = await PipaLocalOrchestrator.open({
    dbPath: join(data, "pipa.sqlite"),
    modelsForProject: () => createScriptedTestModels((ctx, i) => {
      offered = ctx.toolNames;
      for (const m of ctx.messages) {
        if (m.role !== "toolResult") continue;
        outputs.set(m.toolCallId, m.content.map(c => c.type === "text" ? c.text : "").join(""));
      }
      if (!i) return { toolCalls: [
        call("repo_list", { max_depth: 2 }),
        call("repo_search", { query: "^base-", regex: true, glob: "*.txt", limit: 1 }),
        call("repo_read", { path: "shared.txt", limit: 1 }),
        call("repo_read", { path: "../secret" }, "traversal"),
        call("repo_write", { path: ".git/hooks/test", content: "no" }, "git"),
      ] };
      if (i === 1) return { toolCalls: [
        call("repo_write", { path: "src/large.txt", content: long }),
        call("repo_edit", { path: "shared.txt", old_text: "base-line", new_text: "updated", replace_all: false }),
      ] };
      if (i === 2) return { toolCalls: [
        call("repo_read", { path: "src/large.txt" }, "large"),
        call("repo_read", { path: "shared.txt" }, "changed"),
      ] };
      return { text: "完成" };
    }),
  });
  try {
    const project = await orch.workspace.createProject({ title: "研发", repoConfig: { localPath: repoDir } });
    const dev = (await orch.agents.getRole("developer"))!;
    const compiler = new RoleCompiler(orch);
    const compiled = await compiler.compile(dev.id, project.id);
    expect(compiled.builtinTools).toEqual(resolveEffectiveRolePermissions(dev, project).allowedTools);
    expect((await compiler.compile(dev.id, project.id, ["repo_read", "dispatch_task"])).builtinTools)
      .toEqual(["repo_read"]);
    const run = await orch.runner.run({
      projectId: project.id, roleId: "developer", workerOnly: true, inputText: "修改文件", idempotencyKey: "dev",
    });
    expect(run).toMatchObject({ status: "done", baseSha });
    expect(offered.filter(t => t.startsWith("repo_"))).toEqual([...repoReadTools, ...repoWriteTools]);
    expect(outputs.get("repo_list")).toBe("shared.txt");
    expect(outputs.get("repo_search")).toBe("shared.txt:1:base-line");
    expect(outputs.get("repo_read")).toContain("1\tbase-line");
    expect(outputs.get("traversal")).toContain("不允许");
    expect(outputs.get("git")).toContain("禁止访问 .git");
    expect(outputs.get("repo_write")).toContain("创建 src/large.txt");
    expect(outputs.get("repo_edit")).toContain("-base-line\n+updated");
    expect(outputs.get("changed")).toContain("1\tupdated");
    expect(outputs.get("large")).toContain("[AUTO-SPILL]");
    expect(Buffer.byteLength(outputs.get("large")!)).toBeLessThan(8192);
    const uri = run.artifactUris.find(uri => uri.startsWith("bb://scratch/spill-"));
    expect(outputs.get("large")).toContain(uri!);
    expect((await orch.bb.read(uri!))?.entry.body).toContain(long);
    expect(run.worktreePath).toStartWith(data + "-worktrees/");
    expect(await readFile(join(run.worktreePath!, "shared.txt"), "utf8")).toBe("updated\n");
    expect(await readFile(join(repoDir, "shared.txt"), "utf8")).toBe("base-line\n");
    expect(await git(repoDir, ["status", "--porcelain"])).toBe("");
    expect(existsSync(join(repoDir, ".git/hooks/test"))).toBeFalse();
    const task = { projectId: project.id, taskId: run.taskId, repoConfig: project.repoConfig!, repoTools: true };
    expect((await orch.worktrees.ensureTaskWorktree(task)).worktreePath).toBe(run.worktreePath!);
    await orch.worktrees.rollbackTaskWorktree({
      ...task, branch: run.branch!, worktreePath: run.worktreePath!, rollbackRef: baseSha,
      backupRef: "refs/pipa/rollbacks/TEST", beforeReset: () => {},
    });
    expect(await readFile(join(run.worktreePath!, "shared.txt"), "utf8")).toBe("base-line\n");
    expect(existsSync(join(run.worktreePath!, "src/large.txt"))).toBeFalse();
    await git(run.worktreePath!, ["switch", "-c", "different"]);
    await expect(orch.worktrees.ensureTaskWorktree(task)).rejects.toThrow("任务归属");
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("严格模式须由人派发，本地写命令先审批，拒绝后不执行", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pipa-strict-tools-")));
  const { repoDir } = await initTempRepo(dir);
  const pending = Promise.withResolvers<ActionGate>();
  let executed = 0;
  const orch = await PipaLocalOrchestrator.open({
    sandboxRoot: join(dir, "sandbox"),
    sandbox: {
      async runScript() { throw new Error("不应运行脚本"); },
      async execContainer() { executed++; return { exitCode: 0, stdout: "", stderr: "" }; },
    },
    onGateCreated: gate => pending.resolve(gate),
    modelsForProject: () => createScriptedTestModels((_ctx, i) => i ? { text: "结束" } : {
      toolCalls: [call("sandbox_exec", { cmd: "echo proposed > shared.txt" })],
    }),
  });
  try {
    const project = await orch.workspace.createProject({
      title: "严格", permissionMode: "strict", repoConfig: { localPath: repoDir },
    });
    const input = { projectId: project.id, roleId: "developer", inputText: "改动", idempotencyKey: "strict" };
    await expect(orch.runner.start(input)).rejects.toThrow("人工确认派发");
    const run = await orch.runner.start({ ...input, humanDispatch: true, maxDurationMs: 8000 });
    const gate = await Promise.race([pending.promise, run.done.then(r => { throw new Error(r.summary); })]);
    expect(gate.toolName).toBe("sandbox_exec");
    expect(executed).toBe(0);
    await orch.gates.resolve({ gateId: gate.id, payloadHash: gate.payloadHash, decision: "rejected" });
    expect((await run.done).status).toBe("done");
    expect(executed).toBe(0);
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("只读项目和只读角色仅见三个代码工具，伪造写调用、软链、写命令无副作用", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pipa-read-tools-")));
  const { repoDir } = await initTempRepo(dir);
  const data = join(dir, "control");
  await mkdir(data);
  await writeFile(join(data, "secret"), "private-marker");
  await symlink(data, join(repoDir, "link"));
  let offered: string[] = [];
  let output = "";
  const orch = await PipaLocalOrchestrator.open({
    dbPath: join(data, "pipa.sqlite"),
    modelsForProject: () => createScriptedTestModels((ctx, i) => {
      offered = ctx.toolNames;
      if (!i) return { toolCalls: [
        call("repo_list", {}),
        call("repo_read", { path: "shared.txt" }),
        call("repo_read", { path: "link/secret" }, "link"),
        call("repo_write", { path: "sub/file", content: "x" }),
        call("repo_edit", { path: "shared.txt", old_text: "base", new_text: "changed" }),
        call("sandbox_exec", { cmd: "echo write > shared.txt" }),
      ] };
      output = JSON.stringify(ctx.messages.filter(m => m.role === "toolResult"));
      return { text: "完成" };
    }),
  });
  try {
    const project = await orch.workspace.createProject({ title: "只读", repoConfig: { localPath: repoDir } });
    for (const roleId of ["researcher", "writer", "monitor", "developer"]) {
      if (roleId === "developer") await orch.workspace.updateProject(project.id, { permissionMode: "read_only" });
      const run = await orch.runner.run({
        projectId: project.id, roleId, workerOnly: true, inputText: "只读", idempotencyKey: roleId,
      });
      expect(run.status).toBe("done");
      expect(run.worktreePath).toBeNull();
      expect(offered.filter(t => t.startsWith("repo_"))).toEqual([...repoReadTools]);
      expect(output).toContain("base-line");
      expect(output).toContain("符号链接");
      expect(output).not.toContain("private-marker");
      if (roleId === "monitor" || roleId === "developer") expect(output).toContain("只读检查");
    }
    expect((await git(repoDir, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)).toHaveLength(1);
    expect(existsSync(join(repoDir, "sub"))).toBeFalse();
    expect(await readFile(join(repoDir, "shared.txt"), "utf8")).toBe("base-line\n");
    await orch.workspace.updateProject(project.id, { permissionMode: "strict" });
    await expect(orch.runner.run({
      projectId: project.id, roleId: "developer", inputText: "自动派发", idempotencyKey: "strict",
    })).rejects.toThrow("人工确认派发");
    await orch.workspace.updateProject(project.id, { permissionMode: "standard", repoConfig: null });
    const compiled = await new RoleCompiler(orch).compile("developer", project.id);
    expect(compiled.builtinTools.some(t => t.startsWith("repo_"))).toBeFalse();
    expect(compiled.policy.workspaceAccess).toBe("none");
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});
