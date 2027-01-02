import { expect, test } from "bun:test";
import { BunSqliteDB } from "@pipa/platform/bun";
import {
  AgentConfigService,
  AgentPackageService,
  applyCoreMigrations,
  TaskRunService,
  UnifiedBlackboard,
  WorkspaceService,
} from "../src/index.ts";

test("3.0 原库增量迁移保留任务和留档，播种只执行一次，旧写入状态也归一", async () => {
  const db = new BunSqliteDB();
  try {
    await db.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT, status TEXT DEFAULT 'open',
      title TEXT, doc_uri TEXT, request_text TEXT, created_at INTEGER, updated_at INTEGER, outcome_at INTEGER);
      CREATE TABLE task_runs (id TEXT PRIMARY KEY, task_id TEXT, project_id TEXT, status TEXT, focus_id TEXT,
      request_text TEXT, summary TEXT, started_at INTEGER, ended_at INTEGER, outcome_at INTEGER,
      artifact_uris_json TEXT, evidence_refs_json TEXT, usage_json TEXT);
      INSERT INTO tasks(id,project_id,status) VALUES ('a','p','open'),('b','p','running'),('c','p','done');
      INSERT INTO task_runs(id,task_id,project_id,status,summary) VALUES ('old','c','p','done','原始留档');`);
    await applyCoreMigrations(db);
    const agents = new AgentConfigService(db);
    expect((await agents.listRoles()).map((r) => r.id)).toEqual([
      "concierge",
      "developer",
      "monitor",
      "researcher",
      "writer",
    ]);
    await agents.upsertRole({ id: "writer", name: "主笔" });
    await agents.deleteRole("monitor");
    await applyCoreMigrations(db);
    expect(await agents.getRole("monitor")).toBeNull();
    expect((await agents.getRole("writer"))?.name).toBe("主笔");
    const workspace = new WorkspaceService(db, new UnifiedBlackboard(db));
    expect((await workspace.listTasks()).map((t) => t.status).sort()).toEqual(["doing", "done", "todo"]);
    expect(
      await workspace.updateTask("a", { status: "running", roleId: "writer", note: "退回" }),
    ).toMatchObject({ status: "doing", roleId: "writer", note: "退回" });
    const runs = new TaskRunService(db);
    expect(await runs.finishRun("old", { status: "failed", summary: "误写" })).toMatchObject({
      status: "done",
      summary: "原始留档",
      runtimeId: "pi-durable",
      nodeId: "server",
    });
  } finally {
    db.close();
  }
});

test("凭证强制加密，修改端点不沿用密钥，角色 YAML + SKILL.md 可跨库导入且冲突整体回滚", async () => {
  const a = new BunSqliteDB();
  const b = new BunSqliteDB();
  try {
    await Promise.all([applyCoreMigrations(a), applyCoreMigrations(b)]);
    const config = new AgentConfigService(a, "fake-master");
    const remote = new AgentConfigService(b);
    const reg = {
      slug: "mock",
      name: "模拟",
      transport: "http" as const,
      url: "http://mock.invalid",
      toolAllowlist: ["read"],
      env: { MOCK: "fake-env" },
      headers: { Authorization: "fake-header" },
    };
    await expect(remote.upsertMcpServer(reg)).rejects.toThrow("PIPA_MASTER_SECRET");
    const server = await config.upsertMcpServer(reg);
    await config.upsertMcpServer({ id: server.id, name: "已更名" });
    expect((await config.getStoredMcpServer(server.id)).env).toEqual(reg.env);
    const raw = await a.first<{ env_enc: string; headers_enc: string }>("SELECT * FROM mcp_servers");
    for (const value of [raw!.env_enc, raw!.headers_enc]) expect(value).toStartWith("aesgcm:v1:");
    const skill = await config.upsertSkill({
      slug: "draft",
      name: "草稿",
      contentMd: "# 仅正文\n内容",
      sourceUri: "https://private.invalid",
      injectMode: "always",
    });
    const role = await config.upsertRole({
      slug: "custom",
      name: "自定义",
      systemPrompt: "甲\n乙",
      builtinTools: ["bb_read"],
      mcpServerIds: [server.id],
      skillIds: [skill.id],
      policy: { allowShell: true, allowedWorkdirs: ["/private"] },
    });
    const pkg = await new AgentPackageService(config).exportPackage({ roleId: role.id });
    expect(JSON.stringify([raw, server, pkg])).not.toMatch(/fake-env|fake-header|fake-master/);
    expect(JSON.stringify(pkg)).not.toMatch(/private|mcpServer|mock\.invalid|aesgcm/);
    const importer = new AgentPackageService(remote);
    const result = await importer.importPackage(pkg);
    expect(result.role).toMatchObject({
      enabled: false,
      systemPrompt: "甲\n乙",
      skillIds: [result.skills[0]!.id],
      mcpServerIds: [],
      policy: { allowShell: false, allowExternalActions: false, allowedWorkdirs: [] },
    });
    expect(result.skills[0]).toMatchObject({ contentMd: skill.contentMd, injectMode: "always" });
    await expect(
      importer.importPackage({ ...pkg, skills: ["---\nname: extra\n---\n不应写入"] }),
    ).rejects.toThrow();
    expect(await remote.listSkills()).toHaveLength(1);
    await expect(importer.importPackage({ skills: ["---\nname: leak\n---\nBearer mock"] })).rejects.toThrow(
      "凭证",
    );
    expect(await config.upsertMcpServer({ id: server.id, url: "https://other.invalid" })).toMatchObject({
      hasEnv: false,
      hasHeaders: false,
    });
    await config.deleteSkill(skill.id);
    await config.deleteMcpServer(server.id);
    expect(await config.getRole(role.id)).toMatchObject({ skillIds: [], mcpServerIds: [] });
  } finally {
    a.close();
    b.close();
  }
});
