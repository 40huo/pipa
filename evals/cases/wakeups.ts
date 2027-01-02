// 分类 6：通用 Wakeups 条件唤醒（until_task / until_children_done / until_url_watch）（3 个评测用例）
import { join } from "node:path";
import { createScriptedTestModels } from "../../src/runtime/src/index.ts";
import { PipaLocalOrchestrator } from "../../src/bun-daemon/src/orchestrator.ts";
import { CodeGrader } from "../grader.ts";
import { createEvalRpcClient, EVAL_MASTER_SECRET } from "../helpers.ts";
import type { EvalCase } from "../types.ts";

export const wakeupCases: EvalCase[] = [
  {
    id: "wakeup-until-task-and-blocked",
    title: "Wakeups until_task / until_tasks（含 wakeOnBlocked）原子 Outbox 投递",
    category: "wakeups",
    description:
      "验证 until_tasks 在全部任务 done 时触发、wakeOnBlocked 在任务失败遇阻时提前触发，断电/重启后经 Outbox 仅投递一次且 wakeup_events 受不可变护栏保护。",
    tags: ["wakeups", "until_task", "outbox", "v3.5"],
    supportsLive: false,
    async run(ctx) {
      const grader = new CodeGrader();
      const dbPath = join(ctx.tempDir, "wake-task.sqlite");
      const now = 1_800_000_000_000;
      const deliveredPrompts: string[] = [];

      const commonOpts = {
        dbPath,
        piDir: ctx.tempDir,
        masterSecret: EVAL_MASTER_SECRET,
        now: () => now,
        modelsForProject: () =>
          createScriptedTestModels((req) => {
            const last = req.messages.findLast((m) => m.role === "user");
            deliveredPrompts.push(JSON.stringify(last?.content ?? ""));
            return { text: "已收到条件唤醒并汇总。", usage: { input: 220, output: 50, cacheRead: 600, cacheWrite: 0 } };
          }),
      };

      let orch = await PipaLocalOrchestrator.open({ ...commonOpts, deferDeliveryToOutbox: true });
      let pairWakeId = "";
      let blockedWakeId = "";

      try {
        const { rpc } = createEvalRpcClient(orch);
        const taskA = await rpc("tasks.create", { title: "任务 A", dispatchMode: "backlog_only" });
        const taskB = await rpc("tasks.create", { title: "任务 B", dispatchMode: "backlog_only" });
        const taskC = await rpc("tasks.create", { title: "任务 C", dispatchMode: "backlog_only" });

        const pairWake = await rpc("wakeups.create", {
          title: "AB 完成后汇总",
          instructionMd: "汇总任务 A 与 B 交付物",
          targetKind: "global_chat",
          kind: "condition",
          conditionType: "until_tasks",
          conditionConfig: { taskIds: [taskA.id, taskB.id], targetState: "done" },
        });
        pairWakeId = pairWake.id;

        const blockedWake = await rpc("wakeups.create", {
          title: "C 遇阻立即升级",
          instructionMd: "处理任务 C 阻塞",
          targetKind: "global_chat",
          kind: "condition",
          conditionType: "until_task",
          conditionConfig: { taskId: taskC.id, targetState: "done", wakeOnBlocked: true },
        });
        blockedWakeId = blockedWake.id;

        await rpc("tasks.update", { id: taskA.id, status: "done" });
        grader.equal("pair_not_fired_before_all_done", (await rpc("wakeups.get", { id: pairWakeId }))?.firedCount, 0);

        const runC = await orch.taskRuns.startRun({ taskId: taskC.id, projectId: taskC.projectId, requestText: "执行 C" });
        await orch.taskRuns.finishRun(runC.id, { status: "failed", summary: "依赖缺失遇阻" });
        await rpc("tasks.update", { id: taskB.id, status: "done" });

        const blockedEvents = await rpc("wakeups.events", { wakeupId: blockedWakeId });
        const pairWakeState = await rpc("wakeups.get", { id: pairWakeId });
        grader.check(
          "wake_on_blocked_fired",
          blockedEvents.some((e) => e.kind === "fired" && (e.facts as { reason?: string })?.reason === "blocked"),
          "任务失败遇阻时 wakeOnBlocked 唤醒立即触发并记录 blocked 事实",
        );
        grader.equal("pair_wake_fired_once", pairWakeState?.firedCount, 1);

        let immutableBlocked = false;
        try {
          await orch.db.run("DELETE FROM wakeup_events");
        } catch (err) {
          immutableBlocked = String(err).includes("IMMUTABLE_ARCHIVE");
        }
        grader.check("wakeup_events_immutable", immutableBlocked, "wakeup_events 物理删除受 IMMUTABLE_ARCHIVE 保护");

        await orch.close();

        // 重启同库，验证 Outbox 幂等补送且无重复注入
        orch = await PipaLocalOrchestrator.open(commonOpts);
        await Promise.all([orch.drainOutbox(), orch.drainOutbox()]);
        await orch.waitAllIdle();

        grader.check(
          "outbox_replayed_exactly_once_after_restart",
          deliveredPrompts.length === 2 &&
            deliveredPrompts.every((p) => p.includes("[WAKEUP]")) &&
            (await orch.outbox.listPending()).length === 0,
          `重启后 2 条条件唤醒经 Outbox 精确投递一次（delivered=${deliveredPrompts.length}）`,
        );

        return {
          assertions: grader.build(),
          usage: { inputTokens: 440, outputTokens: 100, cacheReadTokens: 1200, cacheWriteTokens: 0 },
          executionKind: "offline_replay",
        };
      } finally {
        await orch.close();
      }
    },
  },
  {
    id: "wakeup-until-children-done",
    title: "Wakeups until_children_done 阶段子任务齐备触发项目主管",
    category: "wakeups",
    description:
      "验证 until_children_done(upToStage: 1) 在部分子任务完成时保持 active，全部 Stage 1 子任务进入待审后仅触发一次并路由至项目主管会话。",
    tags: ["wakeups", "until_children_done", "stages"],
    supportsLive: false,
    async run() {
      const grader = new CodeGrader();
      const wokeSystemPrompts: string[] = [];

      const orch = await PipaLocalOrchestrator.open({
        dbPath: ":memory:",
        masterSecret: EVAL_MASTER_SECRET,
        modelsForProject: () =>
          createScriptedTestModels((req) => {
            wokeSystemPrompts.push(req.systemText);
            return { text: "项目主管已收到阶段 1 验收唤醒。", usage: { input: 240, output: 45, cacheRead: 900, cacheWrite: 0 } };
          }),
      });

      try {
        const { rpc } = createEvalRpcClient(orch);
        const project = await rpc("projects.create", { title: "子任务汇聚项目", leadRoleId: "writer" });
        const parent = await rpc("tasks.create", { title: "父任务", projectId: project.id, dispatchMode: "backlog_only" });
        const c1 = await rpc("tasks.create", {
          title: "阶段 1 子任务 A",
          projectId: project.id,
          parentTaskId: parent.id,
          stage: 1,
          dispatchMode: "backlog_only",
        });
        const c2 = await rpc("tasks.create", {
          title: "阶段 1 子任务 B",
          projectId: project.id,
          parentTaskId: parent.id,
          stage: 1,
          dispatchMode: "backlog_only",
        });

        const wake = await rpc("wakeups.create", {
          kind: "condition",
          title: "阶段 1 齐备唤醒",
          targetKind: "task_lead",
          targetId: parent.id,
          instructionMd: "阶段 1 子任务已全部待审，请核查",
          conditionType: "until_children_done",
          conditionConfig: { parentTaskId: parent.id, upToStage: 1 },
        });

        await rpc("tasks.update", { id: c1.id, status: "in_review" });
        grader.equal("remains_active_with_partial_children", (await rpc("wakeups.get", { id: wake.id }))?.status, "active");

        const run2 = await orch.taskRuns.startRun({ taskId: c2.id, projectId: project.id, requestText: "执行子任务 B" });
        await orch.taskRuns.finishRun(run2.id, { status: "done", summary: "B 已交付" });
        await orch.waitAllIdle();

        const wakeAfter = await rpc("wakeups.get", { id: wake.id });
        grader.equal("fired_when_all_stage1_ready", wakeAfter?.status, "fired");
        grader.equal("fired_count_exact_one", wakeAfter?.firedCount, 1);
        grader.check(
          "routed_to_project_lead",
          wokeSystemPrompts.length === 1 && wokeSystemPrompts[0]!.includes("项目主管"),
          "唤醒精准投递至对应项目主管会话",
        );

        return {
          assertions: grader.build(),
          usage: { inputTokens: 240, outputTokens: 45, cacheReadTokens: 900, cacheWriteTokens: 0 },
          executionKind: "offline_replay",
        };
      } finally {
        await orch.close();
      }
    },
  },
  {
    id: "wakeup-until-url-watch",
    title: "Wakeups until_url_watch 外部 URL 状态命中联动唤醒",
    category: "wakeups",
    description:
      "验证 UrlWatchService 轮询（离线注入 dnsLookup 与 fetchImpl）命中 HTTP 200 条件后，联动触发 until_url_watch 唤醒并落盘完整事实。",
    tags: ["wakeups", "until_url_watch", "url-watch"],
    supportsLive: false,
    async run() {
      const grader = new CodeGrader();
      let now = 1_800_000_000_000;
      let statusCode = 202;
      const wokenTurns: string[] = [];

      const orch = await PipaLocalOrchestrator.open({
        dbPath: ":memory:",
        masterSecret: EVAL_MASTER_SECRET,
        now: () => now,
        watchOptions: { dnsLookup: async () => ["93.184.216.34"] },
        fetchImpl: (async () => new Response(statusCode === 200 ? "READY" : "WAIT", { status: statusCode })) as unknown as typeof fetch,
        modelsForProject: () =>
          createScriptedTestModels((req) => {
            wokenTurns.push(req.lastUserText);
            return { text: "URL 监控已就绪。", usage: { input: 200, output: 35, cacheRead: 700, cacheWrite: 0 } };
          }),
      });

      try {
        const { rpc } = createEvalRpcClient(orch);
        const project = await rpc("projects.create", { title: "发布监控", leadRoleId: "writer" });
        const task = await rpc("tasks.create", { projectId: project.id, title: "等待流水线绿灯", dispatchMode: "backlog_only" });

        const watch = await orch.urlWatches.create({
          taskId: task.id,
          projectId: project.id,
          threadId: `project:${project.id}`,
          url: "https://ci.example.org/pipeline/status",
          condition: { kind: "status_in", statuses: [200] },
          intervalSec: 60,
        });

        const wake = await rpc("wakeups.create", {
          title: "流水线就绪唤醒",
          instructionMd: "流水线已绿，推进发布检查",
          targetKind: "project_chat",
          targetId: project.id,
          kind: "condition",
          conditionType: "until_url_watch",
          conditionConfig: { watchId: watch.id },
        });

        // 首次轮询返回 202 -> 尚未触发
        now += 60_000;
        await orch.tickAlarms();
        await orch.waitAllIdle();
        grader.equal("not_triggered_on_202", (await rpc("wakeups.get", { id: wake.id }))?.status, "active");

        // 第二次轮询返回 200 -> 命中并触发唤醒
        statusCode = 200;
        now += 60_000;
        await orch.tickAlarms();
        await orch.waitAllIdle();

        const events = await rpc("wakeups.events", { wakeupId: wake.id });
        const fired = events.find((e) => e.kind === "fired");
        const activeAfter = await rpc("wakeups.list", { status: "active" });

        grader.check(
          "triggered_on_200_with_facts",
          Boolean(
            fired &&
              (fired.facts as { watchId?: string; status?: string })?.watchId === watch.id &&
              (fired.facts as { status?: string })?.status === "triggered",
          ),
          "URL 状态命中 200 后触发唤醒并持久化 watchId / triggered 事实",
        );
        grader.equal("no_active_wakeups_remaining", activeAfter.length, 0);
        grader.check(
          "project_chat_woken",
          wokenTurns.some((t) => t.includes("[WAKEUP]") && t.includes("流水线已绿")),
          `项目对话流收到 [WAKEUP] 条件唤醒指令 (turns=${wokenTurns.length})`,
        );

        return {
          assertions: grader.build(),
          usage: { inputTokens: 200, outputTokens: 35, cacheReadTokens: 700, cacheWriteTokens: 0 },
          executionKind: "offline_replay",
        };
      } finally {
        await orch.close();
      }
    },
  },
];
