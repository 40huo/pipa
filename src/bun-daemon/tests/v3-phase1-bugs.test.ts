// PiPa v3 Phase 1 硬验收回归：钉死 ALNI-21 实测复现的 5 个基线 Bug 与物理安全红线
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunSqliteDB, MemoryAlarmHost } from "@pipa/platform/bun";
import {
  ActionGateService,
  AlarmMultiplexer,
  applyCoreMigrations,
  mergeCharterWithHumanPriority,
  OutboxService,
  TaskRunService,
  UnifiedBlackboard,
  WorkspaceService,
} from "@pipa/core";
import { createScriptedTestModels } from "@pipa/runtime";
import { createBunDaemonApp } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

describe("PiPa v3 Phase 1：5 个基线 Bug 回归与核心不变量", () => {
  test("Bug 1：全写 RPC 基于 clientMutationId 持久化幂等（10 次重放同 ID，同键改参报 409 冲突）", async () => {
    const orch = await PipaLocalOrchestrator.open();
    const app = createBunDaemonApp(orch);

    const sendRpc = async (body: Record<string, unknown>) => {
      const res = await app.request("/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return {
        status: res.status,
        json: (await res.json()) as {
          ok: boolean;
          result?: { id: string; title: string };
          error?: { code: string; message: string };
        },
      };
    };

    // 10 次并发 + 串行重放同一 clientMutationId 创建项目，必须只建 1 个且返回完全相同的 id
    const mutationId = "mut-create-proj-001";
    const batch = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        sendRpc({
          id: `req-par-${i}`,
          method: "projects.create",
          clientMutationId: mutationId,
          params: { title: "量化风控系统", slug: "quant-risk" },
        }),
      ),
    );
    for (let i = 0; i < 5; i++) {
      batch.push(
        await sendRpc({
          id: `req-seq-${i}`,
          method: "projects.create",
          clientMutationId: mutationId,
          params: { title: "量化风控系统", slug: "quant-risk" },
        }),
      );
    }

    expect(batch.every((r) => r.status === 200 && r.json.ok)).toBe(true);
    const ids = new Set(batch.map((r) => r.json.result?.id));
    expect(ids.size).toBe(1);

    const allProjects = await orch.workspace.listProjects();
    expect(allProjects.filter((p) => p.slug === "quant-risk")).toHaveLength(1);

    // 同键改参必须返回 409 IDEMPOTENCY_CONFLICT
    const conflict = await sendRpc({
      id: "req-conflict",
      method: "projects.create",
      clientMutationId: mutationId,
      params: { title: "改名后的项目", slug: "quant-risk" },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.json.ok).toBe(false);
    expect(conflict.json.error?.code).toBe("IDEMPOTENCY_CONFLICT");

    await orch.close();
  });

  test("Bug 2：冷启动自动发现并调度所有活跃日程（无人打开项目也能准时触发）", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "pipa-v3-coldstart-"));
    const dbPath = join(tmp, "pipa.sqlite");
    const piDir = join(tmp, "pi");
    let virtualNow = Date.parse("2026-12-20T08:00:00+08:00");
    const firedTargets: string[] = [];

    try {
      // 实例 1：新建独立项目并创建定时日程，随后关闭进程
      const orch1 = await PipaLocalOrchestrator.open({
        dbPath,
        piDir,
        now: () => virtualNow,
        modelsForProject: () => createScriptedTestModels(() => ({ text: "ok" })),
      });
      const proj = await orch1.workspace.createProject({
        id: "cold-proj",
        slug: "cold-proj",
        title: "冷启动巡检项目",
      });
      const unit1 = await orch1.getOrOpenProject(proj.id);
      await unit1.schedules.create(
        {
          title: "09:00 巡检",
          kind: "at",
          expr: "2026-12-20T09:00:00+08:00",
          timezone: "Asia/Shanghai",
          wakePrompt: "执行冷启动后的准时巡检",
        },
        "human",
      );
      await orch1.close();

      // 实例 2：全新冷启动，绝不手动调用 getOrOpenProject("cold-proj")！
      const orch2 = await PipaLocalOrchestrator.open({
        dbPath,
        piDir,
        now: () => virtualNow,
        modelsForProject: () => createScriptedTestModels(() => ({ text: "冷启动巡检完成" })),
        onScheduleFired: (pid, meta) => {
          firedTargets.push(`${pid}:${meta.title}`);
        },
      });

      virtualNow = Date.parse("2026-12-20T09:00:00+08:00");
      const fired = await orch2.tickAlarms(virtualNow);
      await orch2.waitAllIdle();

      expect(fired).toHaveLength(1);
      expect(firedTargets).toEqual(["cold-proj:09:00 巡检"]);
      await orch2.close();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("Bug 3：事务级 Outbox 崩溃补送（业务提交后投递前崩溃，重启后自动补送不丢唤醒）", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "pipa-v3-outbox-"));
    const dbPath = join(tmp, "pipa.sqlite");
    const piDir = join(tmp, "pi");
    let virtualNow = Date.parse("2026-12-21T08:00:00+08:00");
    const deliveredWakes: string[] = [];

    try {
      // 阶段 1：开启 deferDeliveryToOutbox 模拟「业务事务已提交但投递前进程崩溃」
      const orch1 = await PipaLocalOrchestrator.open({
        dbPath,
        piDir,
        now: () => virtualNow,
        deferDeliveryToOutbox: true,
        modelsForProject: () => createScriptedTestModels(() => ({ text: "done" })),
      });
      await orch1.workspace.createProject({ id: "src-p", slug: "src-p", title: "源项目" });
      await orch1.workspace.createProject({ id: "sub-p", slug: "sub-p", title: "订阅项目" });
      await orch1.bb.subscribe("project:sub-p", "tag:alert", "监控告警文档");

      // 写入触发订阅扇出 -> 同事务落盘 outbox，但此时尚未投递
      await orch1.bb.write(
        {
          uri: "bb://projects/src-p/alert.md",
          body: "# 磁盘告警\n\n使用率 92%",
          tags: ["alert"],
          updatedBy: "human",
        },
        "project:src-p",
      );

      // 定时日程到点推进 -> 同事务落盘 outbox，但投递前崩溃
      const unitSrc = await orch1.getOrOpenProject("src-p");
      await unitSrc.schedules.create(
        {
          title: "整点巡检",
          kind: "at",
          expr: "2026-12-21T09:00:00+08:00",
          timezone: "Asia/Shanghai",
          wakePrompt: "补送验证巡检",
        },
        "human",
      );
      virtualNow = Date.parse("2026-12-21T09:00:00+08:00");
      await unitSrc.schedules.onAlarm(virtualNow);

      const pendingBeforeCrash = await orch1.outbox.listPending(virtualNow);
      expect(pendingBeforeCrash).toHaveLength(2);
      await orch1.close();

      // 阶段 2：进程重启恢复（autoDrainOnOpen 默认开启）-> 两条 Outbox 自动补送并全部标 delivered
      const orch2 = await PipaLocalOrchestrator.open({
        dbPath,
        piDir,
        now: () => virtualNow,
        modelsForProject: (pid) =>
          createScriptedTestModels((ctx) => {
            const last = [...ctx.messages].reverse().find((m) => m.role === "user");
            if (last && typeof last.content === "string") {
              deliveredWakes.push(`${pid}:${last.content.slice(0, 20)}`);
            }
            return { text: "已收到补送" };
          }),
      });
      await orch2.waitAllIdle();

      expect(await orch2.outbox.listPending(virtualNow)).toHaveLength(0);
      expect(deliveredWakes).toHaveLength(2);
      expect(deliveredWakes.some((w) => w.startsWith("sub-p:"))).toBe(true);
      expect(deliveredWakes.some((w) => w.startsWith("src-p:"))).toBe(true);

      // 再次手动 drainOutbox 绝不重复投递
      const secondDrain = await orch2.drainOutbox(virtualNow);
      expect(secondDrain.delivered).toBe(0);
      await orch2.close();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("Bug 4：并发审批仅产生 1 条 gate.resolved 且仅执行 1 次 + goal_revision 变更拦截过期审批", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const bb = new UnifiedBlackboard(db);
    const workspace = new WorkspaceService(db, bb);
    await workspace.createProject({ id: "p-gate", slug: "p-gate", title: "审批项目" });

    let resolvedCallbackCount = 0;
    const gates = new ActionGateService(db, {
      onResolved: async () => {
        resolvedCallbackCount++;
      },
    });

    const gate = await gates.create({
      projectId: "p-gate",
      focusId: "f-1",
      kind: "approve",
      title: "转账审批",
      preview: "向供应商打款 1000 元",
      payload: { amount: 1000 },
    });

    // 10 个并发 resolve 请求同时到达
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        gates.resolve({
          gateId: gate.id,
          payloadHash: gate.payloadHash,
          decision: "approved",
          resolution: `approver-${i}`,
        }),
      ),
    );

    const winners = results.filter((r) => r.status === "fulfilled");
    const losers = results.filter((r) => r.status === "rejected");
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(9);
    expect(resolvedCallbackCount).toBe(1);

    const resolvedEvents = await db.query<{ id: string }>(
      `SELECT id FROM events WHERE type = 'gate.resolved'`,
    );
    expect(resolvedEvents).toHaveLength(1);

    // 验证 goal_revision 变更后，基于旧目标创建的待审批门控自动失效拒绝执行
    const staleGate = await gates.create({
      projectId: "p-gate",
      focusId: "f-2",
      kind: "approve",
      title: "旧目标外发",
      preview: "基于 v1 目标发送方案",
      payload: { plan: "v1" },
    });
    await workspace.updateProject("p-gate", { bumpGoalRevision: true });

    await expect(
      gates.resolve({
        gateId: staleGate.id,
        payloadHash: staleGate.payloadHash,
        decision: "approved",
      }),
    ).rejects.toThrow("GATE_GOAL_REVISION_STALE");

    const afterStale = await gates.get(staleGate.id);
    expect(afterStale?.status).toBe("expired");
    db.close();
  });

  test("Bug 5：中文子串混合召回（FTS5 已有命中时，LIKE 子串命中文档绝不漏召回）", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const bb = new UnifiedBlackboard(db);

    // 文档 A 用空格分隔，unicode61 FTS5 可以命中 “试点”
    await bb.write({
      uri: "bb://knowledge/doc-fts.md",
      title: "文档A",
      body: "当前项目状态： 试点 阶段推进中。",
      updatedBy: "human",
    });
    // 文档 B 为连续无空格中文，“试点”嵌在长词中间，unicode61 FTS5 无法独立切分
    await bb.write({
      uri: "bb://knowledge/doc-cjk-substr.md",
      title: "文档B",
      body: "本季度核心架构仅试点部署方案已完成内部评审。",
      updatedBy: "human",
    });

    const hits = await bb.search({ query: "试点", limit: 10 });
    const uris = hits.map((h) => h.uri);
    expect(uris).toContain("bb://knowledge/doc-fts.md");
    expect(uris).toContain("bb://knowledge/doc-cjk-substr.md");
    db.close();
  });

  test("物理安全底线：done 归人拍板 + 禁止 Agent 删除档案 + 项目活简报人手改段落优先", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const bb = new UnifiedBlackboard(db);
    const workspace = new WorkspaceService(db, bb);
    const taskRuns = new TaskRunService(db);
    const proj = await workspace.createProject({
      id: "alpha",
      slug: "alpha",
      title: "Alpha 项目",
    });

    const task = await workspace.createTask({
      projectId: proj.id,
      title: "接入支付回调",
      requestText: "实现回调验签",
      actor: "agent",
    });

    // Agent 不可标 done，最高到 in_review
    await expect(
      workspace.updateTask(task.id, { status: "done" }, "agent"),
    ).rejects.toThrow("FORBIDDEN_AGENT_DONE");
    const inReview = await workspace.updateTask(task.id, { status: "in_review" }, "agent");
    expect(inReview?.status).toBe("in_review");
    // 人类可标 done
    const doneTask = await workspace.updateTask(task.id, { status: "done" }, "human");
    expect(doneTask?.status).toBe("done");

    // 禁止 Agent 删除文档、任务与执行留档
    await expect(bb.deleteDoc(proj.charterUri, "agent")).rejects.toThrow("FORBIDDEN_AGENT_DELETE");
    await expect(workspace.deleteTask(task.id, "agent")).rejects.toThrow("FORBIDDEN_AGENT_DELETE");
    const run = await taskRuns.recordRun({
      taskId: task.id,
      projectId: proj.id,
      status: "done",
      requestText: "实现回调验签",
      summary: "已完成验签单测",
    });
    await expect(taskRuns.deleteRun(run.id, "agent")).rejects.toThrow("FORBIDDEN_AGENT_DELETE");

    // 活简报人手改段落优先：人类改过「已确认决定」后，Bot 尝试改写必须自动保留人类段落
    await workspace.updateProjectCharter({
      projectId: proj.id,
      actor: "human",
      bumpGoalRevision: true,
      body: [
        "# Alpha 项目",
        "",
        "## 目标",
        "仅做内测试点，Q1 不对外发布。",
        "",
        "## 已确认决定",
        "<!-- human-locked -->",
        "- 人类拍板：对外口径一律写「仅试点」。",
        "",
        "## 讨论建议",
        "- 旧建议。",
      ].join("\n"),
    });

    const botAttempt = await workspace.updateProjectCharter({
      projectId: proj.id,
      actor: "agent",
      body: [
        "# Alpha 项目",
        "",
        "## 目标",
        "Bot 误以为已全面上线。",
        "",
        "## 已确认决定",
        "- Bot 试图覆盖人类结论。",
        "",
        "## 讨论建议",
        "- Bot 新增：建议补充压测脚本。",
      ].join("\n"),
    });

    expect(botAttempt.preservedSections).toContain("已确认决定");
    const latestCharter = await bb.read(proj.charterUri);
    expect(latestCharter?.entry.body).toContain("人类拍板：对外口径一律写「仅试点」");
    expect(latestCharter?.entry.body).not.toContain("Bot 试图覆盖人类结论");
    expect(latestCharter?.entry.body).toContain("建议补充压测脚本");

    // 顺带验证纯函数合并与 Outbox/Alarm 独立实例化
    const mergedPure = mergeCharterWithHumanPriority(
      "## 已确认决定\n<!-- human-locked -->\n- 保留\n\n## 讨论建议\n- A",
      "## 已确认决定\n- 覆盖\n\n## 讨论建议\n- B",
      "human",
    );
    expect(mergedPure.merged).toContain("- 保留");
    expect(mergedPure.merged).toContain("- B");
    expect(new OutboxService(db)).toBeDefined();
    expect(
      new AlarmMultiplexer({
        target: "project:alpha",
        db,
        alarmHost: new MemoryAlarmHost(),
      }),
    ).toBeDefined();

    db.close();
  });
});
