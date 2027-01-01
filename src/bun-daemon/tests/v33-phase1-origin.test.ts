// PiPa v3.3 Phase 1 离线单元测试：
// - 老库（v3.2 表结构）平滑幂等迁移至 v3.3 新表与 tasks 扩展列
// - origin_messages 账本幂等写入、human/external 信任区分、物理禁删与禁篡改
// - dispatch_task 自动绑定/越权拦截、tasks.get 返回 originIntentRef、tasks.rerun 原意保真
// - pi-durable 与 McpBridge 双路径 read_origin_intent 回读与跨任务/跨项目 FORBIDDEN_ORIGIN_ACCESS 拦截
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskDetail } from "@pipa/protocol";
import { applyCoreMigrations, OriginMessageService, resolveOriginSource } from "@pipa/core";
import { BunSqliteDB } from "@pipa/platform/bun";
import { createScriptedTestModels, RoleCompiler } from "@pipa/runtime";
import { createBunDaemonApp } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

const SECRET = "v33-phase1-secret";

function rpcClient(app: ReturnType<typeof createBunDaemonApp>, secret = SECRET) {
  return async <T>(
    method: string,
    params: Record<string, unknown> = {},
    clientMutationId: string = crypto.randomUUID(),
  ): Promise<{ status: number; ok: boolean; result: T; error?: { code: string; message: string } }> => {
    const res = await app.request("/rpc", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({ id: crypto.randomUUID(), method, params, clientMutationId }),
    });
    const json = (await res.json()) as {
      ok: boolean;
      result: T;
      error?: { code: string; message: string };
    };
    return { status: res.status, ...json };
  };
}

describe("PiPa v3.3 Phase 1: Schema 迁移与 origin_intent_ref", () => {
  test("v3.2 老库幂等迁移补齐 v3.3 新表与 tasks 扩展列且保留存量数据", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pipa-v33-mig-"));
    const dbPath = join(dir, "legacy.sqlite");
    const db = new BunSqliteDB(dbPath);
    try {
      // 构造缺少 v3.3 扩展列的旧版 projects / tasks 表
      await db.batch([
        {
          sql: `CREATE TABLE projects (
            id TEXT PRIMARY KEY,
            slug TEXT NOT NULL UNIQUE,
            title TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'active',
            charter_uri TEXT NOT NULL,
            pulse_text TEXT NOT NULL DEFAULT '',
            goal_revision INTEGER NOT NULL DEFAULT 1,
            updated_at INTEGER NOT NULL
          )`,
        },
        {
          sql: `CREATE TABLE tasks (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL REFERENCES projects(id),
            title TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'todo',
            role_id TEXT,
            note TEXT NOT NULL DEFAULT '',
            doc_uri TEXT NOT NULL,
            request_text TEXT NOT NULL DEFAULT '',
            outcome_at INTEGER,
            created_at INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL
          )`,
        },
        {
          sql: `INSERT INTO projects (id, slug, title, charter_uri, updated_at)
                VALUES ('p1', 'p1', 'Legacy Project', 'bb://projects/p1/charter.md', 100)`,
        },
        {
          sql: `INSERT INTO tasks (id, project_id, title, status, doc_uri, request_text, updated_at)
                VALUES ('t1', 'p1', 'Legacy Task', 'in_review', 'bb://projects/p1/tasks/t1.md', 'old req', 100)`,
        },
      ]);

      // 连续执行两次迁移验证幂等性
      await applyCoreMigrations(db);
      await applyCoreMigrations(db);

      const tables = await db.query<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`,
      );
      const tableNames = new Set(tables.map((t) => t.name));
      for (const expected of [
        "origin_messages",
        "concierge_messages",
        "concierge_held_updates",
        "concierge_wake_state",
        "url_watches",
      ]) {
        expect(tableNames.has(expected)).toBe(true);
      }

      const taskCols = await db.query<{ name: string }>(`PRAGMA table_info(tasks)`);
      const colNames = new Set(taskCols.map((c) => c.name));
      for (const expectedCol of [
        "origin_message_id",
        "wait_reason",
        "wait_summary",
        "last_failure_summary",
      ]) {
        expect(colNames.has(expectedCol)).toBe(true);
      }

      const wakeRow = await db.first<{ id: string }>(
        `SELECT id FROM concierge_wake_state WHERE id = 'singleton'`,
      );
      expect(wakeRow?.id).toBe("singleton");

      const legacyTask = await db.first<{ id: string; status: string; origin_message_id: string | null }>(
        `SELECT id, status, origin_message_id FROM tasks WHERE id = 't1'`,
      );
      expect(legacyTask).toEqual({ id: "t1", status: "in_review", origin_message_id: null });
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("origin_messages 信任区分（human vs external）、幂等落盘与物理禁删", async () => {
    expect(resolveOriginSource("web")).toEqual({ channel: "web", actorKind: "human" });
    expect(resolveOriginSource("feishu")).toEqual({ channel: "feishu", actorKind: "human" });
    expect(resolveOriginSource("dingtalk")).toEqual({ channel: "dingtalk", actorKind: "human" });
    expect(resolveOriginSource("telegram")).toEqual({ channel: "telegram", actorKind: "human" });
    expect(resolveOriginSource("email")).toEqual({ channel: "email", actorKind: "external" });
    expect(resolveOriginSource("github")).toEqual({ channel: "webhook", actorKind: "external" });
    expect(resolveOriginSource("webhook:ci")).toEqual({ channel: "webhook", actorKind: "external" });

    const db = new BunSqliteDB(":memory:");
    try {
      await applyCoreMigrations(db);
      const origins = new OriginMessageService(db, () => 1_700_000_000_000);
      const first = await origins.record({
        channel: "web",
        actorKind: "human",
        body: "帮我整理本周架构评审重点",
        attachmentRefs: [{ kind: "bb", ref: "bb://projects/demo/notes.md", name: "评审纪要" }],
        idempotencyKey: "idem-1",
      });
      const dup = await origins.record({
        channel: "web",
        actorKind: "human",
        body: "重复投递内容",
        idempotencyKey: "idem-1",
      });
      expect(dup.id).toBe(first.id);
      expect(dup.body).toBe("帮我整理本周架构评审重点");

      const ref = await origins.getIntentRef(first.id, 6);
      expect(ref).toEqual({
        messageId: first.id,
        channel: "web",
        actorKind: "human",
        excerpt: "帮我整理本周…",
        truncated: true,
        createdAt: 1_700_000_000_000,
        attachmentRefs: [{ kind: "bb", ref: "bb://projects/demo/notes.md", name: "评审纪要" }],
      });

      await expect(origins.deleteMessage(first.id, "agent")).rejects.toThrow("FORBIDDEN_AGENT_DELETE");
      await expect(origins.deleteMessage(first.id, "human")).rejects.toThrow("IMMUTABLE_ARCHIVE");
    } finally {
      db.close();
    }
  });

  test("端到端：dispatch_task 自动绑定原话、拦截伪造引用、Worker read_origin_intent 隔离与 tasks.rerun 保真", async () => {
    let forgedDispatchToolResult = "";
    let workerReadOwnResult = "";
    let workerReadForeignResult = "";
    let workerReadForeignError = false;
    let rerunWorkerOriginResult = "";
    let foreignOriginId = "";
    let createdTaskId = "";

    let conciergeStep = 0;
    let workerStep = 0;
    let rerunStep = 0;

    const models = createScriptedTestModels((req) => {
      const serialized = JSON.stringify(req.messages ?? []);
      const isConcierge = req.systemText.includes("kind=concierge");
      // 总管家 Turn：先尝试伪造绑定他人 origin_message_id，再正常省略 origin_message_id 派发
      if (isConcierge && serialized.includes("请帮我起草发布说明")) {
        if (conciergeStep === 0) {
          conciergeStep += 1;
          return {
            toolCalls: [
              {
                id: "c-forge",
                name: "dispatch_task",
                arguments: {
                  role_id: "researcher",
                  objective: "总管家转述摘要：整理 v3.3 发布说明",
                  origin_message_id: foreignOriginId,
                },
              },
            ],
          };
        }
        if (conciergeStep === 1) {
          conciergeStep += 1;
          // 跨秒时 pi 会在工具结果后追加系统时间，按调用 ID 验证实际回包。
          const last = req.messages.findLast(m => m.role === "toolResult" && m.toolCallId === "c-forge");
          forgedDispatchToolResult = JSON.stringify(last);
          return {
            toolCalls: [
              {
                id: "c-ok",
                name: "dispatch_task",
                arguments: {
                  role_id: "researcher",
                  objective: "总管家转述摘要：整理 v3.3 发布说明",
                },
              },
            ],
          };
        }
        return { text: "已派发调研专员整理发布说明。" };
      }

      // 换角重跑 Worker（writer）：回读原话验证 rerun 保真
      if (!isConcierge && serialized.includes("补充：强调向后兼容")) {
        if (rerunStep === 0) {
          rerunStep += 1;
          return {
            toolCalls: [{ id: "r-read", name: "read_origin_intent", arguments: {} }],
          };
        }
        if (rerunStep === 1) {
          rerunStep += 1;
          const last = req.messages.findLast(m => m.role === "toolResult" && m.toolCallId === "r-read") as { content?: unknown };
          rerunWorkerOriginResult = JSON.stringify(last.content ?? last);
          return { text: "已按原意补充向后兼容说明。" };
        }
      }

      // 首次 Worker（researcher）：先读本任务原话，再越权尝试读取其他任务的原话
      if (!isConcierge && serialized.includes("总管家转述摘要：整理 v3.3 发布说明")) {
        if (workerStep === 0) {
          workerStep += 1;
          return {
            toolCalls: [{ id: "w-read-own", name: "read_origin_intent", arguments: {} }],
          };
        }
        if (workerStep === 1) {
          workerStep += 1;
          const last = req.messages.findLast(m => m.role === "toolResult" && m.toolCallId === "w-read-own") as { content?: unknown };
          workerReadOwnResult = JSON.stringify(last.content ?? last);
          return {
            toolCalls: [
              {
                id: "w-read-foreign",
                name: "read_origin_intent",
                arguments: { message_id: foreignOriginId },
              },
            ],
          };
        }
        if (workerStep === 2) {
          workerStep += 1;
          const last = req.messages.findLast(m => m.role === "toolResult" && m.toolCallId === "w-read-foreign") as {
            content?: unknown;
            isError?: boolean;
          };
          workerReadForeignResult = JSON.stringify(last.content ?? last);
          workerReadForeignError = Boolean(last.isError);
          return { text: "已完成初稿。" };
        }
      }

      return { text: "ok" };
    });

    const orch = await PipaLocalOrchestrator.open({
      dbPath: ":memory:",
      masterSecret: SECRET,
      modelsForProject: () => models,
    });
    const app = createBunDaemonApp(orch, { masterSecret: SECRET });
    const rpc = rpcClient(app);

    try {
      // 预先写入一条其他项目的无关原始消息，模拟越权探针目标
      const foreignMsg = await orch.originMessages.record({
        channel: "feishu",
        actorKind: "human",
        projectId: "other-project",
        body: "机密：其他项目的私密预算讨论",
      });
      foreignOriginId = foreignMsg.id;

      const sent = await rpc("concierge.send", {
        projectId: "personal-ops",
        text: "请帮我起草发布说明，必须保留『先灰度 10%』的原话要求",
        wait: true,
      });
      expect(sent.ok).toBe(true);
      expect(forgedDispatchToolResult).toContain("FORBIDDEN_ORIGIN_REF");

      expect(workerReadOwnResult).toContain("先灰度 10%");
      expect(workerReadOwnResult).toContain("human_origin");
      expect(workerReadOwnResult).not.toContain("[项目上下文:");

      expect(workerReadForeignError).toBe(true);
      expect(workerReadForeignResult).toContain("FORBIDDEN_ORIGIN_ACCESS");

      const tasks = await orch.workspace.listTasks({ projectId: "personal-ops" });
      expect(tasks.length).toBe(1);
      createdTaskId = tasks[0]!.id;
      const boundOriginId = tasks[0]!.originMessageId!;
      expect(boundOriginId).toBeTruthy();

      const detailRes = await rpc<TaskDetail>("tasks.get", { id: createdTaskId });
      expect(detailRes.ok).toBe(true);
      expect(detailRes.result.originIntentRef?.messageId).toBe(boundOriginId);
      expect(detailRes.result.originIntentRef?.channel).toBe("web");
      expect(detailRes.result.originIntentRef?.actorKind).toBe("human");
      expect(detailRes.result.originIntentRef?.excerpt).toContain("先灰度 10%");

      // Agent 尝试篡改任务已绑定的 originMessageId 必须被物理拦截
      await expect(
        orch.workspace.updateTask(createdTaskId, { originMessageId: foreignOriginId }, "agent"),
      ).rejects.toThrow("FORBIDDEN_ORIGIN_MUTATION");

      // 退回换角重跑（writer）：originMessageId 与原话回读必须完全保真
      const rerunRes = await rpc<TaskDetail>("tasks.rerun", {
        id: createdTaskId,
        roleId: "writer",
        instruction: "补充：强调向后兼容",
        wait: true,
      });
      expect(rerunRes.ok).toBe(true);
      expect(rerunRes.result.task.originMessageId).toBe(boundOriginId);
      expect(rerunRes.result.originIntentRef?.messageId).toBe(boundOriginId);
      expect(rerunWorkerOriginResult).toContain("先灰度 10%");
      expect(rerunRes.result.runs.length).toBe(2);
    } finally {
      await orch.close();
    }
  });

  test("外部 Webhook 入站标记 external_untrusted 且 McpBridge 路径强隔离 read_origin_intent", async () => {
    const orch = await PipaLocalOrchestrator.open({
      dbPath: ":memory:",
      masterSecret: SECRET,
      modelsForProject: () => createScriptedTestModels(() => ({ text: "已收悉外部事件" })),
    });
    const app = createBunDaemonApp(orch, { masterSecret: SECRET });

    try {
      const hookRes = await app.request("/hooks/github", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-delivery": "gh-delivery-v33-1",
          "x-github-event": "issues",
        },
        body: JSON.stringify({
          action: "opened",
          issue: { number: 42, title: "外部报告：线上延迟上升" },
          sender: { login: "ext-user" },
        }),
      });
      expect(hookRes.status).toBe(200);
      await orch.waitAllIdle();

      const foreignMsg = await orch.originMessages.record({
        channel: "web",
        actorKind: "human",
        projectId: "other-project",
        body: "不该被跨任务访问的隐私原话",
      });

      const extRows = await orch.db.query<{ id: string }>(
        `SELECT id FROM origin_messages WHERE channel = 'webhook'`,
      );
      expect(extRows.length).toBe(1);
      const extOrigin = await orch.originMessages.get(extRows[0]!.id);
      expect(extOrigin?.actorKind).toBe("external");
      expect(extOrigin?.attachmentRefs[0]?.kind).toBe("bb");
      expect(extOrigin?.attachmentRefs[0]?.ref).toStartWith("bb://inbox/");

      const task = await orch.workspace.createTask({
        projectId: "personal-ops",
        title: "跟进外部 issue",
        roleId: "researcher",
        originMessageId: extOrigin!.id,
      });
      const run = await orch.taskRuns.startRun({
        taskId: task.id,
        projectId: "personal-ops",
        roleId: "researcher",
        requestText: "跟进",
      });

      const compiler = new RoleCompiler({
        agents: orch.agents,
        workspace: orch.workspace,
        rules: orch.rules,
        bb: orch.bb,
      });
      const compiled = await compiler.compile("researcher", "personal-ops");
      expect(compiled.builtinTools).toContain("read_origin_intent");

      const lease = orch.bridge.open(
        {
          runId: run.id,
          taskId: task.id,
          projectId: "personal-ops",
          originMessageId: extOrigin!.id,
          role: compiled,
          inputText: "跟进",
          idempotencyKey: "bridge-origin-test",
          maxDurationMs: 10_000,
          maxCostUsd: 1,
        },
        new AbortController().signal,
        () => {},
      );

      try {
        const listReply = (await lease.request(lease.token, {
          jsonrpc: "2.0",
          id: "list-1",
          method: "tools/list",
        })) as { result: { tools: Array<{ name: string }> } };
        expect(listReply.result.tools.map((t) => t.name)).toContain("read_origin_intent");

        // 本任务合法回读：明确返回 external_untrusted
        const okReply = (await lease.request(lease.token, {
          jsonrpc: "2.0",
          id: "call-ok",
          method: "tools/call",
          params: { name: "read_origin_intent", arguments: {} },
        })) as { result: { isError: boolean; content: Array<{ text: string }> } };
        expect(okReply.result.isError).toBe(false);
        const parsed = JSON.parse(okReply.result.content[0]!.text);
        expect(parsed.readonly).toBe(true);
        expect(parsed.channel).toBe("webhook");
        expect(parsed.actor_kind).toBe("external");
        expect(parsed.trust_label).toBe("external_untrusted");
        expect(parsed.attachment_refs[0].ref).toStartWith("bb://inbox/");

        // 跨任务越权读取：硬拒绝 FORBIDDEN_ORIGIN_ACCESS
        const denyReply = (await lease.request(lease.token, {
          jsonrpc: "2.0",
          id: "call-deny",
          method: "tools/call",
          params: { name: "read_origin_intent", arguments: { message_id: foreignMsg.id } },
        })) as { result: { isError: boolean; content: Array<{ text: string }> } };
        expect(denyReply.result.isError).toBe(true);
        expect(denyReply.result.content[0]!.text).toContain("FORBIDDEN_ORIGIN_ACCESS");

        // 多余参数越权拦截
        const extraReply = (await lease.request(lease.token, {
          jsonrpc: "2.0",
          id: "call-extra",
          method: "tools/call",
          params: { name: "read_origin_intent", arguments: { limit: 10 } },
        })) as { result: { isError: boolean; content: Array<{ text: string }> } };
        expect(extraReply.result.isError).toBe(true);
        expect(extraReply.result.content[0]!.text).toContain("工具参数越权");
      } finally {
        lease.close();
      }
    } finally {
      await orch.close();
    }
  });
});
