import { expect, test } from "bun:test";
import { BunSqliteDB } from "@pipa/platform/bun";
import type { ProjectPermissionMode, RolePolicy } from "@pipa/protocol";
import {
  AgentConfigService, applyCoreMigrations, normalizeRolePolicy, repoReadTools, repoWriteTools,
  resolveEffectiveRolePermissions, UnifiedBlackboard, WorkspaceService,
} from "../src/index.ts";

test("旧布尔开关双向同步、显式档位优先，目录和预算独立保留", async () => {
  const legacy = { allowShell: true, allowExternalActions: true, allowedWorkdirs: ["dev"], maxRunMinutes: 9, maxCostUsd: 1 };
  const policy = normalizeRolePolicy(legacy);
  expect(policy).toEqual({ ...legacy, workspaceAccess: "worktree_write", shellAccess: "worktree_dev",
    externalAccess: "gated_write", blackboardAccess: "write" });
  expect(policy.allowedWorkdirs).not.toBe(legacy.allowedWorkdirs);
  expect(normalizeRolePolicy(policy)).toEqual(policy);
  expect(normalizeRolePolicy({ ...legacy, workspaceAccess: "read_only", shellAccess: "none",
    externalAccess: "readonly_http", blackboardAccess: "read" })).toMatchObject({
    ...legacy, allowShell: false, allowExternalActions: false, workspaceAccess: "read_only", blackboardAccess: "read",
  });
  expect(normalizeRolePolicy({ allowShell: false, shellAccess: "readonly_checks", externalAccess: "gated_write" }))
    .toMatchObject({ allowShell: true, allowExternalActions: true, workspaceAccess: "none" });
  for (const field of ["workspaceAccess", "shellAccess", "externalAccess", "blackboardAccess"]) {
    for (const value of ["root", null, false]) {
      expect(() => normalizeRolePolicy({ [field]: value } as Partial<RolePolicy>)).toThrow("档位无效");
    }
  }
  expect(() => normalizeRolePolicy({ maxCostUsd: -1 })).toThrow("费用");
  expect(() => normalizeRolePolicy({ allowedWorkdirs: [""] })).toThrow("目录");
  expect(() => normalizeRolePolicy({ allowShell: 1 as unknown as boolean })).toThrow("布尔值");

  const db = new BunSqliteDB();
  try {
    await applyCoreMigrations(db);
    const agents = new AgentConfigService(db);
    const { id } = await agents.upsertRole({ slug: "old", name: "旧角色", policy: legacy });
    expect((await agents.getRole(id))?.policy).toEqual(policy);
    const off = await agents.upsertRole({ id, policy: { allowShell: false, allowExternalActions: false } });
    expect(off.policy).toMatchObject({ shellAccess: "none", workspaceAccess: "none", externalAccess: "readonly_http" });
    const on = await agents.upsertRole({ id, policy: { ...legacy, shellAccess: "readonly_checks",
      workspaceAccess: "read_only", externalAccess: "none" } });
    expect(on.builtinTools).toEqual([...repoReadTools, "sandbox_exec"]);
    expect((await agents.upsertRole({ id, policy: { allowShell: true, allowExternalActions: false } })).policy)
      .toEqual(on.policy);
    expect((await agents.upsertRole({ id, builtinTools: [], policy: { workspaceAccess: "worktree_write" } })).builtinTools)
      .toEqual([]);
    const narrowed = (await agents.getRole(id))!;
    expect((await agents.upsertRole({ id, policy: { ...narrowed.policy, maxCostUsd: 2 } })).builtinTools).toEqual([]);
  } finally {
    db.close();
  }
});

test("项目权限模式兼容旧表，读写均校验，Agent 不能更新模式或仓库", async () => {
  const db = new BunSqliteDB();
  try {
    await applyCoreMigrations(db);
    const workspace = new WorkspaceService(db, new UnifiedBlackboard(db));
    const { id } = await workspace.createProject({ title: "旧项目" });
    await db.exec("ALTER TABLE projects DROP COLUMN permission_mode");
    await applyCoreMigrations(db);
    await applyCoreMigrations(db);
    expect((await workspace.getProject(id))?.permissionMode).toBe("standard");
    const mode = "invalid" as ProjectPermissionMode;
    await expect(workspace.createProject({ title: "无效", permissionMode: mode })).rejects.toThrow("项目权限模式无效");
    await expect(workspace.updateProject(id, { permissionMode: mode })).rejects.toThrow("项目权限模式无效");
    await expect(workspace.createProject({ title: "越权", actor: "agent", permissionMode: "strict" })).rejects.toThrow("仅人");
    await expect(workspace.updateProject(id, { actor: "agent", permissionMode: "strict" })).rejects.toThrow("仅人");
    await expect(workspace.updateProject(id, { repoConfig: null }, "agent")).rejects.toThrow("仅人");
    expect((await workspace.updateProject(id, { permissionMode: "read_only" }))?.permissionMode).toBe("read_only");
    expect((await workspace.updateProject(id, { title: "更名" }, "agent"))?.permissionMode).toBe("read_only");
    expect((await workspace.listProjects()).map(p => p.permissionMode)).toEqual(["read_only"]);
    await db.run("UPDATE projects SET permission_mode='unknown'");
    await expect(workspace.getProject(id)).rejects.toThrow("项目权限模式无效");
    await expect(workspace.listProjects()).rejects.toThrow("项目权限模式无效");
  } finally {
    db.close();
  }
});

const oldPolicy = { allowShell: false, allowedWorkdirs: [], allowExternalActions: false, maxRunMinutes: 30, maxCostUsd: 5 };
const docs = ["bb_read", "bb_write", "bb_append", "bb_patch", "bb_list", "bb_search"];
async function oldRoles(db: BunSqliteDB) {
  await applyCoreMigrations(db);
  await db.exec("DELETE FROM meta_counters WHERE key='roles_v39_seeded'; DELETE FROM agent_roles WHERE id='developer'");
  for (const id of ["researcher", "monitor", "writer"]) {
    const tools = [...docs, "read_origin_intent"];
    if (id !== "writer") tools.push("watch_url", "unwatch_url", "http_request");
    if (id === "monitor") tools.push("notify");
    await db.run("UPDATE agent_roles SET builtin_tools_json=?, policy_json=? WHERE id=?",
      [JSON.stringify(tools), JSON.stringify(oldPolicy), id]);
  }
  return new AgentConfigService(db);
}

test("老库仅升级完整默认角色，补种 developer 一次，用户后来删除的角色不复活", async () => {
  const db = new BunSqliteDB();
  try {
    const agents = await oldRoles(db);
    await applyCoreMigrations(db);
    expect(await agents.getRole("developer")).toMatchObject({
      slug: "developer", name: "研发工程师", kind: "worker", isBuiltin: true,
      builtinTools: [...docs, ...repoReadTools, ...repoWriteTools, "sandbox_exec", "http_request", "read_origin_intent", "manage_task"],
    });
    for (const id of ["researcher", "monitor", "writer"]) {
      const role = (await agents.getRole(id))!;
      expect(role.policy).toMatchObject({
        workspaceAccess: "read_only", blackboardAccess: "write", allowShell: id === "monitor",
        shellAccess: id === "monitor" ? "readonly_checks" : "none",
        externalAccess: id === "writer" ? "none" : "readonly_http",
      });
      expect(role.builtinTools.filter(t => t.startsWith("repo_"))).toEqual([...repoReadTools]);
    }
    await agents.deleteRole("developer");
    await agents.deleteRole("writer");
    await applyCoreMigrations(db);
    expect(await agents.getRole("developer")).toBeNull();
    expect(await agents.getRole("writer")).toBeNull();
  } finally {
    db.close();
  }
});

test("人工改过提示词、策略、工具或已占 developer slug，原始行逐字节不动", async () => {
  const db = new BunSqliteDB();
  try {
    const agents = await oldRoles(db);
    await agents.upsertRole({ name: "自己的角色", slug: "developer", builtinTools: ["bb_read"] });
    await db.exec(`UPDATE agent_roles SET system_prompt='我的提示' WHERE id='writer';
      UPDATE agent_roles SET builtin_tools_json='[]' WHERE id='monitor';
      UPDATE agent_roles SET policy_json=json_set(policy_json,'$.maxCostUsd',1) WHERE id='researcher'`);
    const rows = () => db.query("SELECT * FROM agent_roles ORDER BY id");
    const before = await rows();
    await applyCoreMigrations(db);
    await applyCoreMigrations(db);
    expect(await rows()).toEqual(before);
    expect(await agents.getRole("developer")).toBeNull();
  } finally {
    db.close();
  }
});

test("四种 Worker × 三种项目模式 × 有无仓库，角色工具只能按权限收窄", async () => {
  const db = new BunSqliteDB();
  try {
    await applyCoreMigrations(db);
    const agents = new AgentConfigService(db);
    for (const permissionMode of ["standard", "read_only", "strict"] as const) {
      for (const repoConfig of [null, { repoRef: "demo" }]) {
        for (const role of await agents.listRoles()) {
          const effective = resolveEffectiveRolePermissions(role, { permissionMode, repoConfig });
          const worker = role.kind === "worker";
          const dev = role.id === "developer";
          const write = !!repoConfig && dev && permissionMode !== "read_only";
          expect(effective).toMatchObject({
            workspaceAccess: !worker || !repoConfig ? "none" : write ? "worktree_write" : "read_only",
            shellAccess: !repoConfig || !(dev || role.id === "monitor") ? "none" : write ? "worktree_dev" : "readonly_checks",
            externalAccess: role.id === "writer" ? "none" : "readonly_http",
            blackboardAccess: "write", requiresManualDispatch: permissionMode === "strict",
            requiresShellApproval: write && permissionMode === "strict",
          });
          expect(effective.summary.length).toBeGreaterThan(0);
          for (const name of repoReadTools) expect(effective.allowedTools.includes(name)).toBe(worker && !!repoConfig);
          for (const name of repoWriteTools) expect(effective.allowedTools.includes(name)).toBe(write);
          expect(effective.allowedTools.includes("sandbox_exec")).toBe(effective.shellAccess !== "none");
          expect(effective.allowedTools.includes("dispatch_task")).toBe(!worker);
          expect(effective.allowedTools.includes("bb_write")).toBeTrue();
        }
      }
    }
    const custom = (await agents.getRole("developer"))!;
    custom.policy = { ...custom.policy, externalAccess: "none", blackboardAccess: "read", shellAccess: "none" };
    custom.builtinTools = ["bb_read", "bb_patch", "repo_edit", "sandbox_exec", "http_request", "external_action", "dispatch_task"];
    expect(resolveEffectiveRolePermissions(custom, { repoConfig: { repoRef: "test" } }).allowedTools)
      .toEqual(["bb_read", "repo_edit"]);
  } finally {
    db.close();
  }
});
