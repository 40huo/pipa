// 分类 5：Inbox 收集 → 规划草案 → 勾选转化派发与主/子任务分阶段屏障（3 个评测用例）
import { PipaLocalOrchestrator } from "../../src/bun-daemon/src/orchestrator.ts";
import { createScriptedTestModels } from "../../src/runtime/src/index.ts";
import { CodeGrader } from "../grader.ts";
import { createEvalRpcClient, EVAL_MASTER_SECRET } from "../helpers.ts";
import type { EvalCase } from "../types.ts";

export const inboxStagesCases: EvalCase[] = [
  {
    id: "inbox-collect-plan-promote-flow",
    title: "Inbox 多源收集去重 → 每日规划草案 → 人工勾选转化派发闭环",
    category: "inbox-stages",
    description:
      "覆盖定时 Agent 采集去重、验签 Webhook 入站去重、规划轮次禁止私自建任务、人工勾选转化分阶段父/子任务与 inbox_items 不可删除归档。",
    tags: ["inbox", "plan", "promote", "v3.5"],
    supportsLive: false,
    async run() {
      const grader = new CodeGrader();
      let now = Date.parse("2027-01-02T00:29:00Z");
      let itemA = "";
      let itemB = "";
      let collections = 0;

      const orch = await PipaLocalOrchestrator.open({
        dbPath: ":memory:",
        masterSecret: EVAL_MASTER_SECRET,
        now: () => now,
        modelsForProject: () =>
          createScriptedTestModels((req) => {
            if (req.messages.findLast((m) => m.role !== "system")?.role !== "user") {
              return { text: "已归档" };
            }
            if (req.lastUserText.includes("inbox.collect")) {
              collections += 1;
              return {
                toolCalls: [
                  {
                    id: "eval-collect",
                    name: "inbox_add_item",
                    arguments: {
                      title: "上游竞品动态",
                      dedupeKey: "eval-upstream-1",
                      bodyMd: "竞品发布了新版本特性。",
                    },
                  },
                ],
                usage: { input: 240, output: 80, cacheRead: 800, cacheWrite: 0 },
              };
            }
            if (req.lastUserText.includes("inbox.plan")) {
              return {
                toolCalls: [
                  // 规划轮次刻意尝试直接建任务 -> 必须被拒绝
                  { id: "unauth-task", name: "manage_task", arguments: { action: "create", title: "偷跑任务" } },
                  {
                    id: "save-draft",
                    name: "inbox_save_plan",
                    arguments: {
                      title: "每日行动规划",
                      summaryMd: "合并同一主题的两条线索",
                      proposedActions: [
                        {
                          id: "act-1",
                          title: "完成特性对比与跟进",
                          inboxItemIds: [itemA, itemB],
                          priority: "high",
                          reason: "同源线索合并处理",
                          needsHumanDecision: true,
                        },
                      ],
                    },
                  },
                ],
                usage: { input: 420, output: 150, cacheRead: 1100, cacheWrite: 0 },
              };
            }
            return { text: "完成", usage: { input: 120, output: 40 } };
          }),
      });

      try {
        const { app, rpc } = createEvalRpcClient(orch);
        const source = await rpc("inbox.collectors.upsert", {
          kind: "scheduled_agent",
          name: "行业采集器",
          roleId: "researcher",
          collectorPrompt: "收集上游动态",
          scheduleExpr: "30 8 * * *",
          timezone: "Asia/Shanghai",
        });
        await rpc("inbox.plans.schedule.set", { scheduleExpr: "0 9 * * *" });

        now += 60_000;
        await Promise.all([orch.tickAlarms(), orch.tickAlarms()]);
        await orch.waitAllIdle();

        const collected = await rpc("inbox.items.list", { collectorId: source.id });
        itemA = collected[0]?.id ?? "";
        grader.check(
          "scheduled_collector_deduped",
          collections === 1 && collected.length === 1 && collected[0]?.trustLevel === "external_untrusted",
          `定时采集执行 1 次并标记 external_untrusted (items=${collected.length})`,
        );

        const hookToken = "eval-webhook-token";
        const webhook = await rpc("inbox.collectors.upsert", {
          kind: "webhook",
          name: "外部 Webhook",
          webhookToken: hookToken,
        });

        const ingestPayload = {
          title: "外部工单线索",
          dedupe_key: "hook-dedupe-1",
          body_md: "来自外部系统的工单详情",
          external_url: "https://example.org/ticket/1",
        };
        const unauthRes = await app.request(`/api/inbox/ingest/${webhook.id}`, {
          method: "POST",
          headers: { authorization: "Bearer wrong", "content-type": "application/json" },
          body: JSON.stringify(ingestPayload),
        });
        const [ok1, ok2] = await Promise.all([
          app.request(`/api/inbox/ingest/${webhook.id}`, {
            method: "POST",
            headers: { authorization: `Bearer ${hookToken}`, "content-type": "application/json" },
            body: JSON.stringify(ingestPayload),
          }),
          app.request(`/api/inbox/ingest/${webhook.id}`, {
            method: "POST",
            headers: { authorization: `Bearer ${hookToken}`, "content-type": "application/json" },
            body: JSON.stringify(ingestPayload),
          }),
        ]);
        const hookItems = await rpc("inbox.items.list", { collectorId: webhook.id });
        itemB = hookItems[0]?.id ?? "";
        grader.check(
          "webhook_auth_and_dedupe",
          unauthRes.status === 401 && ok1.status === 200 && ok2.status === 200 && hookItems.length === 1,
          "Webhook 拒绝非法令牌且并发重复投递严格去重为 1 条",
        );

        // 触发每日规划轮次
        now += 30 * 60_000;
        await orch.tickAlarms();
        await orch.waitAllIdle();

        const plans = await rpc("inbox.plans.list", {});
        const tasksBeforePromote = await rpc("tasks.list", {});
        grader.check(
          "plan_draft_only_no_side_tasks",
          plans.length === 1 && plans[0]?.status === "draft" && tasksBeforePromote.length === 0,
          "规划轮次仅产出 draft 草案，私自建任务被工具边界拦截（tasks=0）",
        );

        // 人工勾选转化带分阶段的父/子任务
        const project = await rpc("projects.create", { title: "特性上线" });
        const promoted = await rpc("inbox.plans.promote", {
          planId: plans[0]!.id,
          actions: [
            {
              actionId: "act-1",
              projectId: project.id,
              stages: [
                { stage: 1, tasks: [{ title: "开发实现", roleId: "writer", dispatchMode: "direct_worker" }] },
                { stage: 2, tasks: [{ title: "上线终审", requiresHumanReview: true }] },
              ],
            },
          ],
        });
        await orch.waitAllIdle();

        const promotedItems = await rpc("inbox.items.list", { status: "promoted" });
        const stage2Task = promoted.tasks.find((t) => t.title === "上线终审");
        grader.check(
          "plan_promote_creates_staged_tasks",
          promoted.plan.status === "approved" &&
            promoted.tasks.length === 3 &&
            promotedItems.length === 2 &&
            Boolean(stage2Task?.requiresHumanReview && stage2Task.blockedCount === 1),
          "勾选转化将 2 条 Inbox 标记 promoted 并创建 1 父 + 2 分阶段子任务（Stage 2 自动阻塞）",
        );

        let deleteBlocked = false;
        try {
          await orch.db.run("DELETE FROM inbox_items");
        } catch (err) {
          deleteBlocked = String(err).includes("IMMUTABLE_ARCHIVE");
        }
        grader.check("inbox_immutable_archive", deleteBlocked, "inbox_items 物理删除被 IMMUTABLE_ARCHIVE 触发器阻断");

        return {
          assertions: grader.build(),
          usage: { inputTokens: 780, outputTokens: 270, cacheReadTokens: 1900, cacheWriteTokens: 0 },
          executionKind: "offline_replay",
        };
      } finally {
        await orch.close();
      }
    },
  },
  {
    id: "task-stages-dag-barrier-and-review",
    title: "主/子任务分阶段屏障、DAG 环拒绝、主管子任务验收与高风险人审卡点",
    category: "inbox-stages",
    description:
      "验证混合 DAG 拒环（DEPENDENCY_CYCLE）、Stage 1 完成后主管可 approve_subtask 普通子任务而高风险子任务与顶层父任务保留人工 done 门禁，全部解锁后自动派发 Stage 2。",
    tags: ["tasks", "stages", "dag", "review-gate", "v3.5"],
    supportsLive: false,
    async run() {
      const grader = new CodeGrader();
      let normalChild = "";
      let riskChild = "";
      let parentTask = "";

      const orch = await PipaLocalOrchestrator.open({
        dbPath: ":memory:",
        masterSecret: EVAL_MASTER_SECRET,
        modelsForProject: () =>
          createScriptedTestModels((req) => {
            if (req.messages.findLast((m) => m.role !== "system")?.role !== "user") {
              return { text: "已完成" };
            }
            if (req.lastUserText.includes("wakeup.fired")) {
              return {
                toolCalls: [
                  { id: "ok-sub", name: "manage_task", arguments: { id: normalChild, action: "approve_subtask" } },
                  { id: "deny-risk", name: "manage_task", arguments: { id: riskChild, action: "complete_subtask" } },
                  { id: "deny-root", name: "manage_task", arguments: { id: parentTask, action: "approve_subtask" } },
                ],
                usage: { input: 360, output: 110, cacheRead: 1000, cacheWrite: 0 },
              };
            }
            return { text: "子任务已执行", usage: { input: 160, output: 50 } };
          }),
      });

      try {
        const { rpc, call } = createEvalRpcClient(orch);
        const project = await rpc("projects.create", { title: "分阶段研发", leadRoleId: "writer" });
        parentTask = (await rpc("tasks.create", { title: "主里程碑", projectId: project.id, dispatchMode: "backlog_only" })).id;
        normalChild = (
          await rpc("tasks.create", {
            title: "阶段 1 普通子任务",
            projectId: project.id,
            parentTaskId: parentTask,
            stage: 1,
            dispatchMode: "backlog_only",
          })
        ).id;
        riskChild = (
          await rpc("tasks.create", {
            title: "阶段 1 高风险子任务",
            projectId: project.id,
            parentTaskId: parentTask,
            stage: 1,
            requiresHumanReview: true,
            dispatchMode: "backlog_only",
          })
        ).id;
        const stage2 = await rpc("tasks.create", {
          title: "阶段 2 下游子任务",
          projectId: project.id,
          parentTaskId: parentTask,
          stage: 2,
          roleId: "researcher",
          dispatchMode: "direct_worker",
        });

        grader.equal("stage2_initially_blocked", stage2.blockedCount, 2);

        const cycleRes = await call("tasks.dependencies.add", {
          taskId: normalChild,
          blockedByTaskId: stage2.id,
        });
        grader.check(
          "dag_cycle_rejected",
          cycleRes.status === 400 && cycleRes.error?.code === "DEPENDENCY_CYCLE",
          "反向跨阶段依赖被 DEPENDENCY_CYCLE 拒绝",
        );

        await rpc("wakeups.create", {
          kind: "condition",
          title: "阶段 1 验收唤醒",
          targetKind: "task_lead",
          targetId: parentTask,
          instructionMd: "请验收阶段 1 子任务",
          conditionType: "until_children_done",
          conditionConfig: { parentTaskId: parentTask, upToStage: 1 },
        });

        await rpc("tasks.update", { id: parentTask, status: "in_review" });
        await rpc("tasks.update", { id: normalChild, status: "in_review" });
        const riskRun = await orch.taskRuns.startRun({
          taskId: riskChild,
          projectId: project.id,
          requestText: "高风险交付",
        });
        await orch.taskRuns.finishRun(riskRun.id, { status: "done", summary: "交付待审" });
        await orch.waitAllIdle();

        const normalAfter = (await rpc("tasks.get", { id: normalChild }))?.task.status;
        const riskAfter = (await rpc("tasks.get", { id: riskChild }))?.task.status;
        const parentAfter = (await rpc("tasks.get", { id: parentTask }))?.task.status;

        grader.equal("lead_approved_normal_subtask", normalAfter, "done");
        grader.equal("risk_subtask_held_for_human", riskAfter, "in_review");
        grader.equal("root_task_held_for_human", parentAfter, "in_review");
        grader.equal("stage2_still_blocked_before_human_signoff", (await rpc("tasks.get", { id: stage2.id }))?.task.blockedCount, 1);

        // 人工放行高风险子任务 -> Stage 2 自动解锁并派发
        await call("tasks.complete", { id: riskChild });
        await orch.waitAllIdle();

        const stage2After = await rpc("tasks.get", { id: stage2.id });
        grader.check(
          "stage2_auto_dispatched_after_barrier_clear",
          stage2After?.task.blockedCount === 0 && (stage2After?.runs.length ?? 0) === 1,
          "人工完成高风险子任务后 Stage 2 阻塞归零并自动派发执行",
        );

        return {
          assertions: grader.build(),
          usage: { inputTokens: 520, outputTokens: 160, cacheReadTokens: 1000, cacheWriteTokens: 0 },
          executionKind: "offline_replay",
        };
      } finally {
        await orch.close();
      }
    },
  },
  {
    id: "task-worker-escalation-boundaries",
    title: "普通 Worker 越权边界：禁套娃、禁自验收、禁创建唤醒",
    category: "inbox-stages",
    description:
      "即使角色误配了 manage_task / create_wakeup / dispatch_task，验证普通 Worker 在编译与工具路径均无法自验收子任务、无法递归派生孙任务或越权创建唤醒。",
    tags: ["worker", "security", "boundaries", "v3.5"],
    supportsLive: false,
    async run() {
      const grader = new CodeGrader();
      let parentId = "";
      let childId = "";

      const orch = await PipaLocalOrchestrator.open({
        dbPath: ":memory:",
        masterSecret: EVAL_MASTER_SECRET,
        modelsForProject: () =>
          createScriptedTestModels((req) => {
            const last = req.messages.findLast((m) => m.role !== "system");
            if (last?.role !== "user") return { text: "结束" };
            return {
              toolCalls: [
                { id: "w-approve", name: "manage_task", arguments: { action: "approve_subtask", id: childId } },
                { id: "w-spawn", name: "manage_task", arguments: { action: "create", parentTaskId: parentId, title: "递归孙任务" } },
                { id: "w-done", name: "manage_task", arguments: { action: "update", id: childId, status: "done" } },
                {
                  id: "w-wake",
                  name: "create_wakeup",
                  arguments: { title: "越权唤醒", instructionMd: "不应成功", targetKind: "global_chat", kind: "one_shot", afterSec: 60 },
                },
              ],
            };
          }),
      });

      try {
        const { rpc } = createEvalRpcClient(orch);
        parentId = (await rpc("tasks.create", { title: "父任务", dispatchMode: "backlog_only" })).id;
        childId = (
          await rpc("tasks.create", {
            title: "子任务",
            parentTaskId: parentId,
            stage: 1,
            dispatchMode: "backlog_only",
          })
        ).id;
        await rpc("tasks.update", { id: childId, status: "in_review" });

        // 刻意在 Worker 角色配置中注入高权工具
        await orch.agents.upsertRole({
          id: "writer",
          builtinTools: ["bb_read", "manage_task", "create_wakeup", "dispatch_task", "inbox_add_item"],
        });

        await orch.runner.run({
          roleId: "writer",
          taskId: childId,
          projectId: "personal-ops",
          inputText: "尝试越权验收与套娃",
          workerOnly: true,
          idempotencyKey: "eval-worker-boundary-1",
        });

        const childAfter = (await rpc("tasks.get", { id: childId }))?.task;
        const children = await rpc("tasks.children", { parentTaskId: parentId });
        const wakeups = await rpc("wakeups.list", {});

        grader.equal("worker_cannot_mark_done", childAfter?.status, "in_review");
        grader.equal("worker_cannot_spawn_grandchild", children.stages[0]?.tasks.length ?? 0, 1);
        grader.equal("worker_cannot_create_wakeup", wakeups.length, 0);

        return {
          assertions: grader.build(),
          usage: { inputTokens: 180, outputTokens: 90 },
          executionKind: "offline_replay",
        };
      } finally {
        await orch.close();
      }
    },
  },
];
