import type {
  ScheduleSpec,
  TaskStatusInput,
  InboxItemInput,
  PlanInput,
  WakeupInput,
} from "@pipa/protocol";
import type { WatchCondition } from "@pipa/core";
import {
  defineTool,
  arr,
  bool,
  lit,
  nullable,
  num,
  obj,
  opt,
  str,
  union,
  unknown,
} from "../../host.ts";
import { type ToolContext, textResult, readFocusMeta } from "./context.ts";

export function workflowRegistrations(context: ToolContext) {
  const { deps, run, threadId, scope, mode, outside, inProject, outsideTask } = context;

  const manageProject = defineTool({
    name: "manage_project",
    description: "更新当前项目脉冲摘要或状态；总控 Concierge 还可新建项目。",
    parameters: obj({
      action: union([lit("create"), lit("update")]),
      id: opt(str()),
      slug: opt(str()),
      title: opt(str()),
      status: opt(union([lit("active"), lit("paused"), lit("archived")])),
      pulse_text: opt(str({ description: "展示在 Now 首页的 1-2 行人话进展摘要" })),
      charter_md: opt(str()),
    }),
    async execute(args, api, ctx) {
      const meta = await readFocusMeta(api, ctx);
      if (args.action === "create") {
        if (meta?.kind !== "concierge") {
          return textResult("仅总控 Concierge 允许新建项目。", true);
        }
        if (!args.title) return textResult("新建项目必须提供 title。", true);
        const proj = await deps.workspace.createProject({
          actor: "agent",
          slug: args.slug,
          title: args.title,
          charterMd: args.charter_md,
          updatedBy: `focus:${meta.focusId}`,
        });
        return textResult(JSON.stringify(proj));
      }

      const targetId = args.id ?? deps.projectId;
      const updated = await deps.workspace.updateProject(targetId, {
        actor: "agent",
        title: args.title,
        status: args.status,
        pulseText: args.pulse_text,
      });
      if (!updated) return textResult(`未找到项目：${targetId}`, true);
      return textResult(JSON.stringify(updated));
    },
  });

  // manage_task 的验收入口只接受子任务 ID，不能在同一调用内先改权限再验收。
  const manageTask = defineTool({
    name: "manage_task",
    description:
      "创建或更新任务。研发任务创建时可声明 requiredChecks，验收须全部通过本次提交的预设检查。Worker 最多推进至 in_review。主管可用 approve_subtask 验收已交付且无需人工终审的子任务。",
    parameters: obj({
      action: union([lit("create"), lit("update"), lit("approve_subtask"), lit("complete_subtask")]),
      parentTaskId: opt(str()), stage: opt(nullable(num())), blockedBy: opt(arr(str())),
      requiresHumanReview: opt(bool()), dispatchMode: opt(mode),
      requiredChecks: opt(arr(union([lit("check"), lit("test"), lit("build")]))),
      id: opt(str()),
      project_id: opt(str({ description: "可选目标项目 ID（仅总管家可跨项目归类）" })),
      title: opt(str()),
      status: opt(union([lit("todo"), lit("doing"), lit("open"), lit("running"), lit("waiting"), lit("in_review"), lit("done"), lit("cancelled")])),
      role_id: opt(str({ description: "可选负责角色 ID" })),
      note: opt(str({ description: "可选轻量备注" })),
      request_text: opt(str({ description: "可选需求说明" })),
      doc_uri: opt(str()),
      brief_md: opt(str()),
    }),
    async execute(args, api, ctx) {
      const meta = await readFocusMeta(api, ctx);
      if (args.action !== "create" && args.requiredChecks !== undefined)
        return textResult("必需检查清单仅可在创建任务时声明", true);
      if ((meta?.kind === "worker" || run?.spec.role.kind === "worker") &&
          (args.action !== "update" || args.status === "cancelled" || !run?.spec.taskId || args.id !== run.spec.taskId ||
           args.parentTaskId !== undefined || args.stage !== undefined || args.blockedBy !== undefined ||
           args.requiresHumanReview !== undefined || args.dispatchMode !== undefined || args.role_id !== undefined)) {
        return textResult("Worker 只能更新本次派发的任务", true);
      }
      const targetProjectId =
        meta?.kind === "concierge" && args.project_id ? args.project_id : deps.projectId;
      if (deps.projectScope && (targetProjectId !== deps.projectId ||
          (args.action !== "create" && await outsideTask(args.id)) ||
          (args.doc_uri && !await inProject(args.doc_uri)))) return textResult(outside, true);
      try {
        if (args.action === "approve_subtask" || args.action === "complete_subtask") {
          if (!args.id || (meta?.kind !== "concierge" && meta?.kind !== "project_lead"))
            return textResult("仅主管可验收指定子任务", true);
          return textResult(JSON.stringify(await deps.workspace.graph.approveSubtask(args.id, meta.kind === "project_lead" ? deps.projectId : scope)));
        }
        const graph = { parentTaskId: args.parentTaskId, stage: args.stage,
          blockedBy: args.blockedBy ? [...args.blockedBy] : undefined, requiresHumanReview: args.requiresHumanReview };
        if (args.action === "create") {
          if (!args.title) return textResult("创建任务必须提供 title。", true);
          const task = await deps.workspace.createTask({
            ...graph, dispatchMode: args.parentTaskId ? args.dispatchMode ?? "auto_lead" : undefined,
            requiredChecks: args.requiredChecks ? [...args.requiredChecks] : undefined,
            projectId: targetProjectId,
            originMessageId: meta?.activeOriginMessageId || null,
            title: args.title,
            status: args.status as TaskStatusInput | undefined,
            roleId: args.role_id,
            note: args.note,
            requestText: args.request_text,
            docUri: args.doc_uri,
            briefMd: args.brief_md,
            updatedBy: `focus:${meta?.focusId || api.conversationId}`,
            actor: "agent",
          });
          return textResult(JSON.stringify(task));
        }
        if (!args.id) return textResult("更新任务必须提供 id。", true);
        const updated = await deps.workspace.updateTask(
          args.id,
          {
            ...graph, dispatchMode: args.dispatchMode,
            title: args.title, status: args.status, roleId: args.role_id,
            note: args.note, requestText: args.request_text, docUri: args.doc_uri,
          },
          "agent",
        );
        if (!updated) return textResult(`未找到任务：${args.id}`, true);
        return textResult(JSON.stringify(updated));
      } catch (err) {
        return textResult(err instanceof Error ? err.message : String(err), true);
      }
    },
  });

  const scheduleTool = defineTool({
    name: "schedule",
    description:
      "维护定时唤醒与持续监测日程（支持 at/every/cron/idle、起止边界 start_at/end_at、时区、最大次数与可选 role_id 直派 Worker）。",
    parameters: obj({
      action: union([lit("create"), lit("pause"), lit("resume"), lit("cancel"), lit("list")]),
      id: opt(str()),
      project_id: opt(str({ description: "可选目标项目 ID（仅总管家可跨项目维护）" })),
      role_id: opt(str({ description: "可选绑定执行的 Worker 角色 ID；省略则唤醒总管家" })),
      title: opt(str()),
      kind: opt(union([lit("at"), lit("every"), lit("cron"), lit("idle")])),
      expr: opt(str({ description: "at: ISO时间 | every: 1m/15m/1h | cron: 5段cron" })),
      timezone: opt(str({ description: "IANA 时区，如 Asia/Shanghai" })),
      start_at: opt(str({ description: "可选绝对开始时间（ISO-8601 带偏移）" })),
      end_at: opt(str({ description: "可选绝对结束时间（ISO-8601 带偏移）" })),
      active_window: opt(str({ description: "可选每日允许窗口如 08:00-23:00" })),
      max_runs: opt(num()),
      script_uri: opt(str({ description: "可选 0-Token 预检脚本黑板 URI" })),
      task_id: opt(str()),
      wake_prompt: opt(str({ description: "到点唤醒时投递的指令" })),
    }),
    async execute(args, api, ctx) {
      const meta = await readFocusMeta(api, ctx);
      const targetProjectId =
        meta?.kind === "concierge" && args.project_id ? args.project_id : deps.projectId;
      if (deps.projectScope && (targetProjectId !== deps.projectId || await outsideTask(args.task_id) ||
          (args.script_uri && !await inProject(args.script_uri)))) return textResult(outside, true);
      const targetSchedules =
        deps.getSchedulesForProject?.(targetProjectId) ?? deps.schedules;
      if (args.action === "list") {
        const list = await targetSchedules.list();
        return textResult(JSON.stringify(list, null, 2));
      }
      if (args.action === "create") {
        if (!args.title || !args.kind || !args.expr || !args.wake_prompt) {
          return textResult("创建日程需要 title、kind、expr 与 wake_prompt。", true);
        }
        const spec: ScheduleSpec = {
          title: args.title,
          kind: args.kind,
          expr: args.expr,
          timezone: args.timezone ?? meta?.timezone ?? deps.defaultTimezone,
          startAt: args.start_at,
          endAt: args.end_at,
          activeWindow: args.active_window,
          maxRuns: args.max_runs,
          scriptUri: args.script_uri,
          taskId: args.task_id,
          roleId: args.role_id ?? null,
          wakePrompt: args.wake_prompt,
        };
        const created = await targetSchedules.create(
          spec,
          `focus:${meta?.focusId || api.conversationId}`,
        );
        return textResult(JSON.stringify(created));
      }
      if (!args.id) return textResult("操作已有日程需要提供 id。", true);
      const statusMap = {
        pause: "paused",
        resume: "active",
        cancel: "cancelled",
      } as const;
      const updated = await targetSchedules.setStatus(args.id, statusMap[args.action]);
      if (!updated) return textResult(`未找到日程：${args.id}`, true);
      return textResult(JSON.stringify(updated));
    },
  });

  const watchBb = defineTool({
    name: "watch_bb",
    description: "订阅或取消订阅统一文档库的 URI 前缀或 tag:<标签>，变更时自动唤醒总管家。",
    parameters: obj({
      action: union([lit("subscribe"), lit("unsubscribe"), lit("list")]),
      project_id: opt(str({ description: "可选目标项目 ID（仅总管家可跨项目订阅）" })),
      pattern: opt(str({ description: "URI 前缀如 bb://projects/alpha/ 或 tag:pricing" })),
      reason: opt(str({ description: "订阅原因" })),
    }),
    async execute(args, api, ctx) {
      const meta = await readFocusMeta(api, ctx);
      const watchTarget =
        meta?.kind === "concierge" && args.project_id
          ? `project:${args.project_id}`
          : deps.target;
      if (args.action === "list") {
        return textResult(JSON.stringify(await deps.bb.listSubscriptions(watchTarget)));
      }
      if (!args.pattern) return textResult("需要提供 pattern。", true);
      if (args.action === "subscribe") {
        const sub = await deps.bb.subscribe(watchTarget, args.pattern, args.reason ?? "");
        return textResult(JSON.stringify(sub));
      }
      const removed = await deps.bb.unsubscribe(watchTarget, args.pattern);
      return textResult(JSON.stringify({ ok: removed }));
    },
  });

  // watch_url / unwatch_url（跨 Turn 外部只读轮询订阅，0-Token 确定性求值 + SSRF 硬拦截）
  const watchUrlTool = defineTool({
    name: "watch_url",
    description:
      "为当前任务注册只读 GET/HEAD 外部 HTTP(S) 条件订阅（0-Token 轮询）。命中后自动唤醒原任务续跑；严禁内网/私网地址与明文鉴权头。",
    parameters: obj({
      url: str({ description: "完整 http/https URL（禁内嵌账密）" }),
      condition: unknown({
        description:
          "确定性条件对象：status_in / json_path_eq / json_path_exists / body_hash_changed / contains_text",
      }),
      method: opt(union([lit("GET"), lit("HEAD")])),
      headers: opt(unknown({ description: "可选非敏感普通请求头（鉴权请改用 secret_alias）" })),
      secret_alias: opt(str({ description: "可选凭证代理别名" })),
      interval_sec: opt(num({ description: "轮询间隔秒数（最小 60，默认 300）" })),
      max_duration_sec: opt(num({ description: "最长监听秒数（默认 86400，最长 604800）" })),
      task_id: opt(str({ description: "任务 ID（Worker 仅可绑定自身任务）" })),
    }),
    async execute(args, api, ctx) {
      if (!deps.urlWatches) {
        return textResult("外部事件订阅服务未启用。", true);
      }
      const meta = await readFocusMeta(api, ctx);
      const isWorker = meta?.kind === "worker" || (run && run.spec.role.kind === "worker");
      const targetTaskId = isWorker ? run?.spec.taskId : (args.task_id ?? run?.spec.taskId ?? meta?.activeTaskId);
      if (isWorker && args.task_id && args.task_id !== run?.spec.taskId) {
        return textResult("FORBIDDEN_WATCH_SCOPE：Worker 仅可为本任务创建外部事件订阅", true);
      }
      if (!targetTaskId) {
        return textResult("INVALID_TOOL_ARGS：watch_url 需要关联有效的 task_id", true);
      }
      try {
        const cleanHeaders: Record<string, string> | undefined =
          args.headers && typeof args.headers === "object" && !Array.isArray(args.headers)
            ? Object.fromEntries(
                Object.entries(args.headers).filter(
                  (e): e is [string, string] => typeof e[1] === "string",
                ),
              )
            : undefined;
        const created = await deps.urlWatches.create({
          taskId: targetTaskId,
          projectId: !run && !deps.projectScope ? meta?.activeTaskProjectId || deps.projectId : deps.projectId,
          roleId: run?.spec.role.id ?? null,
          threadId,
          url: args.url,
          method: args.method,
          headers: cleanHeaders,
          secretAlias: args.secret_alias,
          condition: args.condition as WatchCondition,
          intervalSec: args.interval_sec,
          maxDurationSec: args.max_duration_sec,
          createdBy: `focus:${meta?.focusId || api.conversationId}`,
        });
        return textResult(JSON.stringify(created));
      } catch (err) {
        return textResult(err instanceof Error ? err.message : String(err), true);
      }
    },
  });

  const unwatchUrlTool = defineTool({
    name: "unwatch_url",
    description: "退订外部 HTTP(S) 条件订阅（Worker 仅可退订本任务订阅）。",
    parameters: obj({
      id: str({ description: "订阅 ID" }),
    }),
    async execute(args, api, ctx) {
      if (!deps.urlWatches) {
        return textResult("外部事件订阅服务未启用。", true);
      }
      const meta = await readFocusMeta(api, ctx);
      const isWorker = meta?.kind === "worker" || (run && run.spec.role.kind === "worker");
      try {
        const cancelled = await deps.urlWatches.cancel(
          args.id,
          isWorker && run?.spec.taskId ? { taskId: run.spec.taskId } : deps.projectScope ? { projectId: deps.projectId } : undefined,
        );
        if (!cancelled) return textResult(`未找到订阅：${args.id}`, true);
        return textResult(JSON.stringify(cancelled));
      } catch (err) {
        return textResult(err instanceof Error ? err.message : String(err), true);
      }
    },
  });

  function workflowResult(fn: () => unknown) {
    try { return textResult(JSON.stringify(fn())); }
    catch (err) { return textResult(err instanceof Error ? err.message : "工作流操作失败", true); }
  }
  const lead = !run || run.spec.role.kind === "concierge";
  const planFields = {
    title: str(), requestText: opt(str()), roleId: opt(str()), dispatchMode: opt(mode),
    priority: opt(union([lit("urgent"), lit("high"), lit("medium"), lit("low"), lit("none")])),
    requiresHumanReview: opt(bool()),
  };
  const addItem = defineTool({
    name: "inbox_add_item",
    description: "投入外部线索，dedupeKey 使用同来源稳定 ID。采集源由本次调度绑定。",
    parameters: obj({ title: str(), dedupeKey: str(), bodyMd: opt(str()), sourceRef: opt(str()),
      externalUrl: opt(str()), suggestedProjectId: opt(str()), suggestedPriority: opt(str()) }),
    async execute(args) {
      return workflowResult(() => {
        if (!deps.inbox || (!lead && !run?.spec.collectorId)) throw new Error("无采集授权");
        const item = deps.inbox.addFromAgent(args as InboxItemInput, run?.spec.collectorId, scope);
        return { id: item.id, status: item.status };
      });
    },
  });
  const savePlan = defineTool({
    name: "inbox_save_plan",
    description: "仅保存待人勾选的规划草案。每条建议关联一个或多个不同的 new 条目，可用 stages 拆为分阶段子任务。",
    parameters: obj({ title: str(), summaryMd: opt(str()), proposedActions: arr(obj({
      ...planFields, id: opt(str()), inboxItemIds: arr(str()), projectId: opt(str()), reason: str(),
      needsHumanDecision: bool(), stages: opt(arr(obj({ stage: num(), tasks: arr(obj(planFields)) }))),
    })) }),
    async execute(args, api, ctx) {
      const meta = await readFocusMeta(api, ctx);
      return workflowResult(() => {
        if (!deps.inbox || !threadId || meta?.kind !== "concierge") throw new Error("仅主管对话可保存规划");
        return deps.inbox.savePlan(args as PlanInput, threadId, scope, meta.activeTurnId);
      });
    },
  });
  const wakeTarget = union([lit("global_chat"), lit("project_chat"), lit("task_lead"), lit("role")]);
  const createWake = defineTool({
    name: "create_wakeup",
    description: "创建条件、单次或周期唤醒。时间戳用毫秒，默认 48 小时过期。子任务阶段默认等到待验收或终结。",
    parameters: obj({
      title: str(), instructionMd: str(), kind: union([lit("condition"), lit("one_shot"), lit("recurring")]),
      targetKind: wakeTarget, targetId: opt(str()), expiresAt: opt(num()), maxFires: opt(num()),
      fireAt: opt(num()), afterSec: opt(num()), timezone: opt(str()), cronExpr: opt(str()), intervalSec: opt(num()),
      conditionType: opt(union([lit("until_task"), lit("until_tasks"), lit("until_children_done"), lit("until_url_watch")])),
      conditionConfig: opt(obj({ taskId: opt(str()), taskIds: opt(arr(str())), parentTaskId: opt(str()),
        upToStage: opt(num()), watchId: opt(str()), wakeOnBlocked: opt(bool()),
        targetState: opt(union([lit("ready"), lit("ended"), lit("done"), lit("blocked")])) })),
    }),
    async execute(args) {
      return workflowResult(() => deps.wakeups!.create(args as WakeupInput, undefined, threadId ?? "concierge", scope));
    },
  });
  const listWake = defineTool({
    name: "list_wakeups", description: "按目标查询唤醒规则。", replay: "safe",
    parameters: obj({ targetKind: opt(wakeTarget), targetId: opt(str()) }),
    async execute(args) { return workflowResult(() => deps.wakeups!.list(args, scope)); },
  });
  const cancelWake = defineTool({
    name: "cancel_wakeup", description: "取消指定的活跃唤醒规则。", parameters: obj({ id: str() }),
    async execute(args) { return workflowResult(() => deps.wakeups!.change(args.id, "cancel", undefined, scope)); },
  });

  return {
    planning: [
      ...(deps.inbox && (lead || run?.spec.collectorId) ? [addItem] : []),
      ...(deps.inbox && lead && threadId ? [savePlan] : []),
      ...(deps.wakeups && lead ? [createWake, listWake, cancelWake] : []),
    ],
    management: [manageProject, manageTask, scheduleTool, watchBb, watchUrlTool, unwatchUrlTool],
  };
}
