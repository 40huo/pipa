import type {
  TaskUpdateParams,
  InboxItemInput,
  InboxStatus,
  MemoryDistillConfigInput,
  PlanPromotion,
  PlanStatus,
  WakeupInput,
  ScheduleSpec,
  TaskRunStatus,
  TaskStatusInput,
  UrlWatchStatus,
} from "@pipa/protocol";
import type { RpcContext } from "./router.ts";

export async function workflowsRpc({ c, orch, opts, req, p, ok, fail, mutate }: RpcContext) {
  if ((req.method === "tasks.create" || req.method === "tasks.update") && p.autonomyMode !== undefined &&
      (!opts.masterSecret || (p.actor !== undefined && p.actor !== "human")))
    return fail("FORBIDDEN", "仅已鉴权的人可以设置任务自主度", 403);
  switch (req.method) {
    case "inbox.collectors.list": return ok(orch.inbox.listCollectors());
    case "inbox.collectors.upsert": return ok(await mutate(r => orch.inbox.upsert(p, r)));
    case "inbox.collectors.delete": return ok(await mutate(async r => orch.inbox.delete(String(p.id), r)));
    case "inbox.collectors.runNow": return ok(await mutate(async r => orch.inbox.runNow(String(p.id), r)));
    case "inbox.items.list": return ok(orch.inbox.list(p));
    case "inbox.items.create": return ok(await mutate(async r => orch.inbox.create(p as unknown as InboxItemInput, r)));
    case "inbox.items.snooze":
    case "inbox.items.dismiss":
    case "inbox.items.updateStatus":
      return ok(await mutate(async r => orch.inbox.change(String(p.id),
        req.method === "inbox.items.snooze" ? "snoozed" : req.method === "inbox.items.dismiss" ? "dismissed" :
          p.status as InboxStatus, p.snoozeUntil as number | undefined, r)));
    case "inbox.memoryProposals.adopt":
      if (p.actor === "agent") return fail("FORBIDDEN", "仅人类可采纳记忆更新提案", 403);
      return ok(
        await mutate(async r => {
          await orch.recordUserActivity();
          return orch.inbox.adoptMemoryProposal(
            {
              id: String(p.id ?? ""),
              actor: "human",
              expectedVersion: typeof p.expectedVersion === "string" ? p.expectedVersion : undefined,
              proposedBody: typeof p.proposedBody === "string" ? p.proposedBody : undefined,
            },
            orch.bb,
            r,
          );
        }),
      );
    case "inbox.memoryProposals.dismiss":
      if (p.actor === "agent") return fail("FORBIDDEN", "仅人类可忽略记忆更新提案", 403);
      return ok(
        await mutate(async r => {
          await orch.recordUserActivity();
          return orch.inbox.dismissMemoryProposal(
            {
              id: String(p.id ?? ""),
              actor: "human",
              reason: typeof p.reason === "string" ? p.reason : undefined,
            },
            r,
          );
        }),
      );
    case "inbox.skillProposals.adopt":
      if (p.actor === "agent") return fail("FORBIDDEN", "仅人类可采纳技能沉淀提案", 403);
      return ok(
        await mutate(async r => {
          await orch.recordUserActivity();
          return orch.inbox.adoptSkillProposal(
            {
              id: String(p.id ?? ""),
              actor: "human",
              slug: typeof p.slug === "string" ? p.slug : undefined,
              name: typeof p.name === "string" ? p.name : undefined,
              description: typeof p.description === "string" ? p.description : undefined,
              injectMode: p.injectMode === "always" ? "always" : p.injectMode === "on_demand" ? "on_demand" : undefined,
              expectedVersion: typeof p.expectedVersion === "string" ? p.expectedVersion : undefined,
              contentMd: typeof p.contentMd === "string" ? p.contentMd : undefined,
              bindRoleIds: Array.isArray(p.bindRoleIds)
                ? p.bindRoleIds.filter((x): x is string => typeof x === "string")
                : undefined,
            },
            orch.bb,
            orch.agents,
            r,
          );
        }),
      );
    case "inbox.skillProposals.dismiss":
      if (p.actor === "agent") return fail("FORBIDDEN", "仅人类可忽略技能沉淀提案", 403);
      return ok(
        await mutate(async r => {
          await orch.recordUserActivity();
          return orch.inbox.dismissSkillProposal(
            {
              id: String(p.id ?? ""),
              actor: "human",
              reason: typeof p.reason === "string" ? p.reason : undefined,
            },
            r,
          );
        }),
      );
    case "memory.distill.status":
      return ok(await orch.memoryDistill.getState());
    case "memory.distill.update":
      if (p.actor === "agent") return fail("FORBIDDEN", "仅人类可修改闲时记忆提炼配置", 403);
      return ok(
        await mutate(async () => {
          await orch.recordUserActivity();
          return orch.memoryDistill.updateConfig(p as unknown as MemoryDistillConfigInput);
        }),
      );
    case "memory.distill.runNow":
      if (p.actor === "agent") return fail("FORBIDDEN", "仅人类可手动触发记忆提炼", 403);
      return ok(
        await mutate(async () => {
          await orch.recordUserActivity();
          return orch.runMemoryDistillNow({
            force: p.force !== false,
            wait: p.wait !== false,
          });
        }),
      );
    case "inbox.plans.schedule.get": return ok(orch.inbox.getSchedule());
    case "inbox.plans.schedule.set": return ok(await mutate(async r => orch.inbox.setSchedule(
      p.scheduleExpr as string | null, p.timezone as string | undefined, r)));
    case "inbox.plans.list": return ok(orch.inbox.listPlans(p.status as PlanStatus | undefined));
    case "inbox.plans.get": return ok(orch.inbox.getPlan(String(p.id)));
    case "inbox.plans.generate": return ok(await mutate(async r => orch.inbox.generate(r)));
    case "inbox.plans.promote":
      if (p.actor === "agent") return fail("FORBIDDEN", "仅人可以确认并转化规划", 403);
      return ok(await mutate(async r => orch.inbox.promote(p as unknown as PlanPromotion, r)));
    case "wakeups.list": return ok(orch.wakeups.list(p));
    case "wakeups.get": return ok(orch.wakeups.get(String(p.id)));
    case "wakeups.create": return ok(await mutate(async r => orch.wakeups.create(p as WakeupInput, r)));
    case "wakeups.cancel":
    case "wakeups.triggerNow": return ok(await mutate(async r => orch.wakeups.change(String(p.id),
      req.method === "wakeups.cancel" ? "cancel" : "triggerNow", r)));
    case "wakeups.events": return ok(orch.wakeups.events(p.wakeupId as string | undefined));
    case "tasks.children": return ok(orch.workspace.graph.children(String(p.parentTaskId)));
    case "tasks.dependencies.add":
    case "tasks.dependencies.remove":
      return ok(await mutate(async r => orch.workspace.graph.dependency(
        String(p.taskId), String(p.blockedByTaskId), req.method === "tasks.dependencies.add", r,
        p.actor === "agent" ? "agent" : "human")));

    case "tasks.list":
      return ok(
        await orch.workspace.listTasks({
          parentTaskId: p.parentTaskId as string | null | undefined,
          projectId: p.projectId ? String(p.projectId) : undefined,
          roleId: p.roleId ? String(p.roleId) : undefined,
          status: p.status as TaskStatusInput | TaskStatusInput[] | undefined,
          limit: typeof p.limit === "number" ? p.limit : undefined,
        }),
      );
    case "tasks.get": {
      const id = String(p.id ?? "");
      const task = await orch.workspace.getTask(id);
      if (!task) return ok(null);
      const runs = await orch.traces.withRuns(await orch.taskRuns.listRuns({ taskId: id }));
      const originIntentRef = task.originMessageId
        ? await orch.originMessages.getIntentRef(task.originMessageId)
        : null;
      const activeWatches = await orch.urlWatches.listForTaskDetail(id);
      return ok({ task, runs, originIntentRef, activeWatches });
    }
    case "watches.list":
      return ok(
        await orch.urlWatches.list({
          taskId: typeof p.taskId === "string" ? p.taskId : undefined,
          status: typeof p.status === "string" ? (p.status as UrlWatchStatus) : undefined,
          limit: typeof p.limit === "number" ? p.limit : undefined,
        }),
      );
    case "watches.cancel":
      return ok(
        await mutate(async () => {
          if (p.actor !== "agent") await orch.recordUserActivity();
          return orch.urlWatches.cancel(
            String(p.id ?? p.watchId ?? ""),
            p.actor === "agent" && typeof p.taskId === "string"
              ? { taskId: p.taskId }
              : undefined,
          );
        }),
      );
    case "tasks.create":
      return ok(await mutate(receipt => orch.createTask(
        { ...p, title: String(p.title ?? "") }, req.clientMutationId?.trim() || req.id, receipt,
      )));
    case "tasks.update":
      if (p.requiredChecks !== undefined)
        return fail("CHECK_REQUIRED", "必需检查清单在创建时确定，不能通过更新任务改写");
      return ok(
        await mutate(async receipt => {
          const graph = p as Partial<TaskUpdateParams>;
          const task = await orch.workspace.updateTask(
            String(p.id ?? ""),
            {
              parentTaskId: graph.parentTaskId, stage: graph.stage, requiresHumanReview: graph.requiresHumanReview,
              blockedBy: graph.blockedBy, dispatchMode: graph.dispatchMode, priority: graph.priority,
              autonomyMode: graph.autonomyMode,
              title: p.title ? String(p.title) : undefined,
              status: p.status as TaskStatusInput | undefined,
              roleId: typeof p.roleId === "string" || p.roleId === null ? p.roleId : undefined,
              note: typeof p.note === "string" ? p.note : undefined,
              requestText: typeof p.requestText === "string" ? p.requestText : undefined,
              outcomeAt: typeof p.outcomeAt === "number" ? p.outcomeAt : undefined,
            },
            p.actor === "agent" ? "agent" : "human", receipt,
          );
          if (task?.status === "cancelled") {
            const toCancel = [
              ...(await orch.taskRuns.listRuns({ taskId: task.id, status: "running" })),
              ...(await orch.taskRuns.listRuns({ taskId: task.id, status: "queued" })),
            ];
            for (const run of toCancel) {
              await orch.cancelRun(run.id, "任务已取消");
            }
          }
          return task;
        }),
      );
    case "tasks.deliver":
      if (!opts.masterSecret || p.actor === "agent") return fail("FORBIDDEN", "仅已鉴权的人可登记集成提交", 403);
      return ok(await mutate(receipt => orch.workspace.graph.deliver(String(p.id ?? ""),
        p.headSha as string | undefined, p.prRef as string | undefined, receipt)));
    case "tasks.rollback":
    case "tasks.confirmRetry": {
      if (!opts.masterSecret || (p.actor !== undefined && p.actor !== "human"))
        return fail("FORBIDDEN", "仅已鉴权的人可回退改动或确认重试", 403);
      const clientMutationId = typeof req.clientMutationId === "string" && req.clientMutationId.trim();
      if (!clientMutationId)
        return fail("INVALID_MUTATION_ID", "请提供 clientMutationId，防止重复操作");
      const id = String(p.id ?? p.taskId ?? "");
      if (req.method === "tasks.confirmRetry")
        return ok(await mutate(async receipt => orch.workspace.graph.confirmRetry(id, String(p.failedRunId ?? ""), receipt)));
      return ok(await mutate(async receipt => {
        if (orch.runner.isTaskBusy(id)) throw new Error("LEASE_BUSY：任务还有活跃写者，请先停止后再回退");
        return orch.workspace.rollbackTask(id, {
          actor: "human", clientMutationId, leases: orch.leases, receipt, signal: c.req.raw.signal,
          expectedDeliveryRunId: p.expectedDeliveryRunId as string | null | undefined,
          expectedOwnerRunId: p.expectedOwnerRunId as string | null | undefined,
        });
      }));
    }
    case "tasks.rerun":
      if (p.actor !== undefined && p.actor !== "human") return fail("FORBIDDEN", "仅人可确认重新派发", 403);
      if (!opts.masterSecret) return fail("FORBIDDEN", "请先启用主密钥鉴权再重跑任务", 403);
      return ok(
        await mutate(async () => {
          await orch.recordUserActivity();
          return orch.rerunTask({
            taskId: String(p.id ?? p.taskId ?? ""),
            roleId: typeof p.roleId === "string" || p.roleId === null ? p.roleId : undefined,
            note: typeof p.note === "string" ? p.note : undefined,
            instruction: typeof p.instruction === "string" ? p.instruction : undefined,
            workspaceDir: typeof p.workspaceDir === "string" ? p.workspaceDir : undefined,
            idempotencyKey: req.clientMutationId ?? req.id,
            wait: Boolean(p.wait),
          });
        }),
      );
    case "task_runs.get": {
      const run = await orch.taskRuns.getRun(String(p.runId ?? p.id ?? ""));
      if (!run) return ok(null);
      const [enriched] = await orch.traces.withRuns([run]);
      return ok(enriched ?? run);
    }
    case "task_runs.cancel":
      if (!opts.masterSecret) return fail("FORBIDDEN", "请先启用主密钥鉴权再取消运行", 403);
      return ok(
        await mutate(async () => {
          await orch.recordUserActivity();
          return orch.cancelRun(
            String(p.runId ?? p.id ?? ""),
            typeof p.reason === "string" && p.reason.trim() ? p.reason.trim() : undefined,
          );
        }),
      );
    case "task_runs.steer":
      if (p.actor !== undefined && p.actor !== "human") {
        return fail("FORBIDDEN", "仅人工操作允许向运行中的 Worker 注入中途纠偏指令", 403);
      }
      if (!opts.masterSecret) {
        return fail("FORBIDDEN", "请先启用主密钥鉴权再执行中途纠偏", 403);
      }
      return ok(
        await mutate(async () => {
          await orch.recordUserActivity(undefined, { deferDrain: true });
          return orch.steerRun(
            String(p.runId ?? p.id ?? ""),
            typeof p.text === "string" ? p.text : "",
          );
        }),
      );
    case "tasks.reconcile":
      if (p.actor === "agent") return fail("FORBIDDEN", "仅人工或受控控制面可确认断连对账", 403);
      return ok(
        await mutate(async (receipt) => {
          await orch.recordUserActivity();
          return orch.workspace.graph.reconcileDisconnect(
            String(p.id ?? p.taskId ?? ""),
            {
              note: typeof p.note === "string" ? p.note : undefined,
              reconciledBy: typeof p.reconciledBy === "string" ? p.reconciledBy : "human",
              clearSnapshot: Boolean(p.clearSnapshot),
            },
            receipt,
          );
        }),
      );
    case "leases.list":
      return ok(
        await orch.leases.list({
          taskId: typeof p.taskId === "string" ? p.taskId : undefined,
          status: p.status === "active" || p.status === "released" ? p.status : undefined,
          limit: typeof p.limit === "number" ? p.limit : undefined,
        }),
      );
    case "tasks.complete":
      return ok(
        await mutate(async receipt => {
          if (p.actor !== "agent") await orch.recordUserActivity();
          return orch.workspace.updateTask(
            String(p.id ?? p.taskId ?? ""),
            {
              status: "done",
              note: typeof p.note === "string" ? p.note : undefined,
              outcomeAt: typeof p.outcomeAt === "number" ? p.outcomeAt : undefined,
            },
            p.actor === "agent" ? "agent" : "human", receipt,
          );
        }),
      );
    case "tasks.delete":
      return ok(
        await orch.workspace.deleteTask(
          String(p.id ?? ""),
          p.actor === "agent" ? "agent" : "human",
        ),
      );
    case "task_runs.list":
      return ok(
        await orch.traces.withRuns(await orch.taskRuns.listRuns({
          projectId: p.projectId ? String(p.projectId) : undefined,
          taskId: p.taskId ? String(p.taskId) : undefined,
          status: p.status as TaskRunStatus | undefined,
          fromOutcomeAt: typeof p.fromOutcomeAt === "number" ? p.fromOutcomeAt : undefined,
          toOutcomeAt: typeof p.toOutcomeAt === "number" ? p.toOutcomeAt : undefined,
          limit: typeof p.limit === "number" ? p.limit : 200,
        })),
      );
    case "task_runs.record":
      return ok(
        await mutate(() =>
          orch.taskRuns.recordRun({
            taskId: String(p.taskId ?? ""),
            projectId: String(p.projectId ?? "personal-ops"),
            focusId: p.focusId ? String(p.focusId) : "manual",
            status: (p.status as TaskRunStatus) ?? "done",
            requestText: String(p.requestText ?? ""),
            summary: p.summary ? String(p.summary) : "",
            artifactUris: Array.isArray(p.artifactUris) ? (p.artifactUris as string[]) : [],
            evidenceRefs: Array.isArray(p.evidenceRefs)
              ? (p.evidenceRefs as Array<{ uri: string; rev: number; sha256: string }>)
              : [],
            outcomeAt: typeof p.outcomeAt === "number" ? p.outcomeAt : undefined,
          }),
        ),
      );
    case "task_runs.delete":
      return ok(
        await orch.taskRuns.deleteRun(
          String(p.id ?? ""),
          p.actor === "agent" ? "agent" : "human",
        ),
      );

    case "schedules.list": {
      const snap = await orch.workspace.nowSnapshot();
      return ok(snap.activeSchedules);
    }
    case "schedules.create":
      return ok(
        await mutate(async () => {
          const projectId = String(p.projectId ?? "personal-ops");
          const unit = await orch.getOrOpenProject(projectId);
          return unit.schedules.create(p.spec as ScheduleSpec, "human");
        }),
      );
    case "schedules.toggle":
      return ok(
        await mutate(async () => {
          const projectId = String(p.projectId ?? "personal-ops");
          const unit = await orch.getOrOpenProject(projectId);
          return unit.schedules.setStatus(
            String(p.id ?? ""),
            p.status === "paused" || p.status === "cancelled" ? p.status : "active",
          );
        }),
      );
    case "schedules.runNow": {
      if (orch.isDraining()) {
        return fail("SERVICE_DRAINING", "服务正在优雅停机，已停止触发日程", 503);
      }
      const projectId = String(p.projectId ?? "personal-ops");
      const unit = await orch.getOrOpenProject(projectId);
      return ok({ fired: await unit.schedules.onAlarm(Date.now()) });
    }
    case "outbox.list":
      return ok(await orch.outbox.listAll());
    case "outbox.drain":
      return ok(await orch.drainOutbox());

    case "gates.list":
      return ok(await orch.gates.listPending());
    case "gates.grants.list":
      return ok(
        await orch.gates.listGrantsForTask(String(p.taskId ?? ""), Boolean(p.includeInactive)),
      );
    case "gates.resolve":
      return ok(
        await mutate(async () => {
          await orch.recordUserActivity();
          const grantScope =
            p.grantScope === undefined || p.grantScope === "once"
              ? "once"
              : p.grantScope === "task_similar"
                ? "task_similar"
                : (() => {
                    throw new Error(`INVALID_GRANT_SCOPE：不支持的授权范围 "${String(p.grantScope)}"`);
                  })();
          return orch.gates.resolve({
            gateId: String(p.gateId ?? ""),
            payloadHash: String(p.payloadHash ?? ""),
            decision: p.decision === "approved" ? "approved" : "rejected",
            grantScope,
            resolution: p.resolution ? String(p.resolution) : undefined,
            expectedGoalRevision:
              typeof p.expectedGoalRevision === "number"
                ? p.expectedGoalRevision
                : undefined,
          });
        }),
      );
    case "receipts.list":
      return ok(
        await orch.receipts.list(
          p.status as "claimed" | "delivered" | "failed" | "unknown_halt" | undefined,
        ),
      );
    case "receipts.reconcile":
      return ok(
        await mutate(() =>
          orch.receipts.reconcileLateReceipt(String(p.receiptId ?? p.gateId ?? ""), {
            deliveryStatus: p.deliveryStatus === "failed" ? "failed" : "delivered",
            externalRef: p.externalRef ? String(p.externalRef) : undefined,
            note: p.note ? String(p.note) : undefined,
          }),
        ),
      );
  }
}
