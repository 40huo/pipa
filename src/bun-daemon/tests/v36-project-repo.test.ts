import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RpcResponse, V35RpcMethods } from "@pipa/protocol";
import { createScriptedTestModels } from "@pipa/runtime";
import { createBunDaemonApp } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";
import { git, initTempRepo } from "./helpers/git.ts";

const masterSecret = "fake-project-repo";

function client(orch: PipaLocalOrchestrator, secret: string | undefined = masterSecret) {
  const app = createBunDaemonApp(orch, { masterSecret: secret });
  async function request(method: string, params: object, token = masterSecret, clientMutationId?: string) {
    return app.request("/rpc", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ id: crypto.randomUUID(), method, params, clientMutationId }),
    });
  }
  async function rpc<K extends keyof V35RpcMethods>(
    method: K, params: V35RpcMethods[K]["params"], key?: string,
  ): Promise<V35RpcMethods[K]["result"]> {
    const res = await request(method, params, masterSecret,
      method === "projects.create" || method === "projects.update" ? key ?? crypto.randomUUID() : undefined);
    const body = await res.json() as RpcResponse;
    if (!body.ok) throw new Error(body.error.message);
    return body.result as V35RpcMethods[K]["result"];
  }
  return { request, rpc };
}

async function fixture(dir: string) {
  const { repoDir, baseSha } = await initTempRepo(dir);
  const data = join(dir, "control");
  await mkdir(join(data, "sandboxes"), { recursive: true });
  const orch = await PipaLocalOrchestrator.open({
    masterSecret, dbPath: join(data, "pipa.sqlite"),
    acp: { runtimes: {}, workdirs: { source: repoDir, protected: data } },
    modelsForProject: () => createScriptedTestModels(() => ({ text: "完成" })),
  });
  return { orch, ...client(orch), repoDir, baseSha, data };
}

test("只填本地目录即可创建项目，探测与保存不泄露 origin 凭据，读取后可派工到独立工作树", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-bind-"));
  const { orch, rpc, repoDir, baseSha, data } = await fixture(dir);
  try {
    await git(repoDir, ["remote", "add", "origin", "https://demo:fake-key@git.example.invalid/team/demo.git?token=fake-query#fake-part"]);
    const info = await rpc("projects.inspectRepo", { localPath: repoDir });
    expect(info).toEqual({
      resolvedPath: repoDir, exists: true, isGitRepo: true, currentBranch: "main", headSha: baseSha,
      suggestedRepoRef: "git.example.invalid/team/demo", availableWorkdirs: ["source", "protected"],
      availableRunners: ["server"],
    });
    const params = { title: "研发", repoConfig: { localPath: ` ${repoDir} ` } };
    const project = await rpc("projects.create", params, "bind");
    expect(project.repoConfig).toMatchObject({
      localPath: repoDir, repoRef: info.suggestedRepoRef, defaultBranch: "main",
    });
    expect(JSON.stringify(project)).not.toContain("fake-");
    await git(repoDir, ["remote", "remove", "origin"]);
    expect(await rpc("projects.create", params, "bind")).toEqual(project);
    expect((await rpc("projects.detail", { id: project.id }))?.project.repoConfig).toEqual(project.repoConfig);
    const role = await orch.agents.upsertRole({
      slug: "coder", name: "编码员", kind: "worker", builtinTools: ["sandbox_exec"],
      policy: { allowShell: true, allowedWorkdirs: ["repo"] },
    });
    const task = await rpc("tasks.create", { projectId: project.id, title: "验证隔离", dispatchMode: "backlog_only" });
    const run = await orch.runner.run({
      taskId: task.id, projectId: project.id, roleId: role.id, workerOnly: true,
      inputText: "验证", idempotencyKey: "run",
    });
    expect(run).toMatchObject({ status: "done", repoRef: info.suggestedRepoRef, baseSha, branch: `pipa/task-${task.id}` });
    expect(run.worktreePath).toStartWith(await realpath(join(data, "sandboxes")));
    expect(await git(run.worktreePath!, ["rev-parse", "HEAD"])).toBe(baseSha);
    expect(await git(repoDir, ["branch", "--show-current"])).toBe("main");
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("仅标识、本地或远端别名可用，SSH 地址与无 origin 有安全回退，仅显式 null 清除", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-rebind-"));
  const { orch, rpc, repoDir, baseSha } = await fixture(dir);
  try {
    const { id, repoConfig } = await rpc("projects.create", { title: "兼容", repoConfig: { repoRef: "team/old" } });
    expect(repoConfig?.repoRef).toBe("team/old");
    const local = await rpc("projects.update", { id, repoConfig: { localPath: repoDir, repoRef: " " } });
    expect(local?.repoConfig).toMatchObject({ repoRef: "local:repo", localPath: repoDir, defaultBranch: "main" });
    expect((await rpc("projects.update", { id, description: "保留绑定" }))?.repoConfig).toEqual(local?.repoConfig);
    await git(repoDir, ["remote", "add", "origin", "git@git.example.invalid:team/demo.git"]);
    const alias = await rpc("projects.inspectRepo", { localPath: "source" });
    expect(alias).toMatchObject({ resolvedPath: repoDir, suggestedRepoRef: "git.example.invalid/team/demo" });
    expect((await rpc("projects.update", { id, repoConfig: { localPath: "source" } }))?.repoConfig)
      .toMatchObject({ localPath: "source", repoRef: alias.suggestedRepoRef });
    const manual = await rpc("projects.update", {
      id, repoConfig: { localPath: repoDir, repoRef: "custom", defaultBranch: "release", defaultBaseSha: baseSha },
    });
    expect(manual?.repoConfig).toMatchObject({ repoRef: "custom", defaultBranch: "release", defaultBaseSha: baseSha });
    const pasted = await rpc("projects.update", {
      id, repoConfig: { localPath: repoDir, repoRef: "ssh://fake-user:fake-secret@git.example.invalid:2222/team/custom.git" },
    });
    expect(pasted?.repoConfig?.repoRef).toBe("git.example.invalid:2222/team/custom");
    await git(repoDir, ["remote", "set-url", "origin", "file:///private/path/to/upstream.git"]);
    await git(repoDir, ["switch", "--detach", baseSha]);
    expect(await rpc("projects.inspectRepo", { localPath: repoDir })).toMatchObject({
      currentBranch: null, headSha: baseSha, suggestedRepoRef: "local:repo",
    });
    expect((await rpc("projects.inspectRepo", { localPath: "remote" })).error).toContain("远端 Runner");
    const remote = await rpc("projects.update", { id, repoConfig: { localPath: "remote", trustedRunners: ["laptop"] } });
    expect(remote?.repoConfig).toMatchObject({ repoRef: "local:remote", localPath: "remote", trustedRunners: ["laptop"] });
    await expect(rpc("projects.update", { id, repoConfig: {} })).rejects.toThrow("本地代码目录或仓库标识");
    expect((await orch.workspace.getProject(id))?.repoConfig).toEqual(remote?.repoConfig);
    expect((await rpc("projects.update", { id, repoConfig: null }))?.repoConfig).toBeNull();
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("探测、创建和更新共同拒绝无效目录、控制面双向重叠、别名及软链接，失败不改项目", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pipa-path-"));
  const { orch, rpc, repoDir, data } = await fixture(dir);
  try {
    const project = await rpc("projects.create", { title: "保留", repoConfig: { localPath: repoDir } });
    const before = await orch.workspace.listProjects();
    const plain = join(dir, "plain");
    await mkdir(plain);
    const link = join(dir, "link");
    await symlink(data, link);
    const internal = await initTempRepo(data);
    const linked = join(dir, "external-worktree");
    await git(internal.repoDir, ["worktree", "add", "--detach", linked, internal.baseSha]);
    for (const [localPath, message] of [
      [join(dir, "missing"), "不存在"], [plain, "不是有效的 Git 仓库"], [join(repoDir, "shared.txt"), "文件夹"],
      [dir, "控制面"], [data, "控制面"], [join(data, "sandboxes"), "控制面"], [link, "控制面"], ["protected", "控制面"],
      [linked, "控制面"],
    ]) {
      const info = await rpc("projects.inspectRepo", { localPath });
      expect(info.isGitRepo).toBe(false);
      expect(info.error).toContain(message);
      if (localPath === plain) expect(info.exists).toBe(true);
      if (message === "不存在") expect(info.exists).toBe(false);
      const repoConfig = { localPath, repoRef: "manual" };
      await expect(rpc("projects.create", { title: "不落库", repoConfig })).rejects.toThrow(message);
      await expect(rpc("projects.update", { id: project.id, repoConfig })).rejects.toThrow(message);
    }
    expect(await orch.workspace.listProjects()).toEqual(before);
  } finally {
    await orch.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("只读探测限已鉴权的人工控制面，创建和更新不可绕过目录鉴权", async () => {
  const orch = await PipaLocalOrchestrator.open({ masterSecret });
  try {
    const { request } = client(orch);
    expect((await request("projects.inspectRepo", {}, "fake-runner")).status).toBe(401);
    expect((await request("projects.inspectRepo", { actor: "agent" })).status).toBe(403);
    const localDev = client(orch, "");
    expect((await localDev.request("projects.inspectRepo", {})).status).toBe(403);
    expect((await localDev.request("projects.create", { title: "拒绝", repoConfig: { localPath: "/fake" } })).status).toBe(403);
    const remote = await localDev.rpc("projects.create", { title: "仅远端", repoConfig: { localPath: "remote" } });
    expect(remote.repoConfig?.repoRef).toBe("local:remote");
    for (const method of ["projects.create", "projects.update"]) {
      expect((await request(method, { actor: "agent", repoConfig: { localPath: "remote" } })).status).toBe(403);
      expect((await request(method, { actor: "agent", permissionMode: "standard" })).status).toBe(403);
      expect((await request(method, { actor: "agent", repoConfig: null })).status).toBe(403);
    }
    const project = await client(orch).rpc("projects.create", { title: "权限模式", permissionMode: "strict" });
    expect(project.permissionMode).toBe("strict");
    expect((await client(orch).rpc("projects.update", { id: project.id, permissionMode: "read_only" }))?.permissionMode)
      .toBe("read_only");
  } finally {
    await orch.close();
  }
});
