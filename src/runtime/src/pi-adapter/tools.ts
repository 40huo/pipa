// PiPa v3 正交工具原语（全部通过 pi-durable defineTool 定义）
// 硬边界：
// - Agent 物理禁止将 task 标为 done、禁止删除任何文档或任务记录
// - 写项目活简报时自动保留人类锁定段落
// - spawn_focus 派生子 Worker 时强制落盘 task + task_runs 不可变留档
// - external_action 走 Action Gate + ExecutionReceipt 三段式外部回执（未知结果自动重发 0 次）
import type {
  ActionGate,
  FocusKind,
  NotifyUrgency,
  ScheduleSpec,
  TaskStatus,
} from "@pipa/protocol";
import type { BlobStore, MessagingHost, SandboxHost, SecretProxy } from "@pipa/platform";
import {
  checkCommandSafety,
  mergeCharterWithHumanPriority,
  type ActionGateService,
  type AlarmMultiplexer,
  type ExecutionReceiptService,
  type TaskRunService,
  type UnifiedBlackboard,
  type WorkspaceService,
} from "@pipa/core";
import {
  defineTool,
  SubmissionSettled,
  type ConversationId,
  type Harness,
  type ModelRef,
  type ToolExecutionApi,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { arr, lit, num, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import { FocusMetaDoc, GateDecisionSignal } from "./signals.ts";
import { maybeSpillOutput } from "./spill.ts";

export interface PipaToolsDeps {
  projectId: string;
  target: string; // 'hub' | 'project:<id>'
  bb: UnifiedBlackboard;
  workspace: WorkspaceService;
  schedules: AlarmMultiplexer;
  gates: ActionGateService;
  taskRuns?: TaskRunService;
  receipts?: ExecutionReceiptService;
  blobs: BlobStore;
  sandbox: SandboxHost;
  secrets?: SecretProxy;
  fetchImpl?: typeof fetch;
  messaging: MessagingHost;
  defaultModel: ModelRef;
  getDefaultModel?: () => ModelRef;
  defaultTimezone: string;
  getHarness: () => Harness;
  executeExternalAction?: (payload: {
    action: string;
    params: Record<string, unknown>;
  }) => Promise<string>;
}

const DEFAULT_WORKER_TOOLS = ["bb_read", "bb_write", "bb_search"];

function textResult(text: string, isError = false) {
  return {
    output: [{ type: "text" as const, text }],
    isError,
  };
}

async function readFocusMeta(api: ToolExecutionApi, ctx: Parameters<ToolRegistration["execute"]>[2]) {
  return api.snapshot(FocusMetaDoc, api.conversationId, ctx);
}

function extractAssistantText(
  modelMessages: readonly { role: string; content?: unknown }[] | undefined,
): string {
  if (!modelMessages) return "";
  const parts: string[] = [];
  for (const m of modelMessages) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const c of m.content) {
      if (c && typeof c === "object" && (c as { type?: string }).type === "text") {
        const text = (c as { text?: unknown }).text;
        if (typeof text === "string") parts.push(text);
      }
    }
  }
  return parts.join("\n");
}

export function createPipaTools(deps: PipaToolsDeps): {
  all: ToolRegistration<any, any, any>[];
  byName: Map<string, ToolRegistration<any, any, any>>;
} {
  const originTarget = deps.target;

  // 1. bb_read（带 8KB Auto-Spill）
  const bbRead = defineTool({
    name: "bb_read",
    description: "读取用户级统一文档库上的任意条目，支持按行切片与正则过滤。",
    replay: "safe",
    parameters: obj({
      uri: str({ description: "文档 URI，如 bb://projects/demo/charter.md" }),
      offset: opt(num({ description: "起始行号（从 0 开始）" })),
      limit: opt(num({ description: "最大读取行数" })),
      grep: opt(str({ description: "可选行级正则过滤" })),
    }),
    async execute(args, api, ctx) {
      const res = await deps.bb.read(args.uri, {
        offset: args.offset,
        limit: args.limit,
        grep: args.grep,
      });
      if (!res) {
        return textResult(`未找到文档：${args.uri}`, true);
      }
      const header = [
        `uri: ${res.entry.uri}`,
        `rev: ${res.entry.rev} | sha256: ${res.entry.contentHash.slice(0, 12)} | bb_seq: ${res.entry.bbSeq} | total_lines: ${res.totalLines}`,
        `tags: ${JSON.stringify(res.entry.tags)} | backlinks: ${JSON.stringify(res.backlinks)}`,
        `---`,
        res.entry.body,
      ].join("\n");

      const meta = await readFocusMeta(api, ctx);
      const spilled = await maybeSpillOutput(header, {
        blobs: deps.blobs,
        bb: deps.bb,
        updatedBy: `focus:${meta?.focusId || api.conversationId}`,
      });
      return textResult(spilled.text);
    },
  });

  // 2. bb_write（CAS 乐观锁 + 只读保护前缀 + 项目活简报人工段落优先保护）
  const bbWrite = defineTool({
    name: "bb_write",
    description: "写入或更新文档条目；更新已有条目建议传 expected_rev 防并发覆盖。",
    parameters: obj({
      uri: str({ description: "文档 URI，必须以 bb:// 开头" }),
      body: str({ description: "Markdown 或 JSON 正文内容" }),
      title: opt(str({ description: "可选标题，省略时从正文首行 # 标题推导" })),
      tags: opt(arr(str(), { description: "可选标签数组" })),
      expected_rev: opt(num({ description: "乐观锁版本号" })),
      message: opt(str({ description: "可选修订说明" })),
    }),
    async execute(args, api, ctx) {
      const meta = await readFocusMeta(api, ctx);
      const readonlyPrefixes = meta?.readonlyPrefixes ?? ["bb://profile/policies.yaml"];
      for (const prefix of readonlyPrefixes) {
        if (args.uri.startsWith(prefix)) {
          return textResult(`物理只读保护：禁止模型直接写入 ${prefix}，该条目仅允许人类修改。`, true);
        }
      }

      // 活简报手改优先：若写入目标是项目 charter.md，自动保留人类手改/锁定段落
      let bodyToWrite = args.body;
      let preservedSections: string[] = [];
      if (args.uri.endsWith("/charter.md") || args.uri.startsWith("bb://plans/")) {
        const cur = await deps.bb.read(args.uri);
        if (cur) {
          const merged = mergeCharterWithHumanPriority(
            cur.entry.body,
            args.body,
            cur.entry.updatedBy,
          );
          bodyToWrite = merged.merged;
          preservedSections = merged.preservedSections;
        }
      }

      const res = await deps.bb.write(
        {
          uri: args.uri,
          body: bodyToWrite,
          title: args.title,
          tags: args.tags,
          expectedRev: args.expected_rev,
          projectId: args.uri.startsWith("bb://projects/") ? deps.projectId : undefined,
          message: args.message,
          updatedBy: `focus:${meta?.focusId || api.conversationId}`,
        },
        originTarget,
      );

      if (!res.ok) {
        return textResult(
          JSON.stringify({
            conflict: true,
            uri: res.uri,
            latest_rev: res.latestRev,
            updated_by: res.updatedBy,
            latest_body: res.latestBody.slice(0, 2000),
          }),
          true,
        );
      }

      return textResult(
        JSON.stringify({
          ok: true,
          uri: res.entry.uri,
          rev: res.entry.rev,
          sha256: res.entry.contentHash,
          bb_seq: res.entry.bbSeq,
          backlinks: res.backlinks,
          preserved_human_sections: preservedSections,
        }),
      );
    },
  });

  // 3. bb_search（混合 FTS5 + LIKE 中文子串召回）
  const bbSearch = defineTool({
    name: "bb_search",
    description: "在统一文档库中跨项目检索知识、简报、汇报与任务证据（支持中文子串）。",
    replay: "safe",
    parameters: obj({
      query: str({ description: "检索关键词" }),
      tags: opt(arr(str(), { description: "可选标签过滤" })),
      prefix: opt(str({ description: "可选 URI 前缀过滤" })),
      limit: opt(num({ description: "返回条数上限（默认 10）" })),
    }),
    async execute(args) {
      const hits = await deps.bb.search({
        query: args.query,
        tags: args.tags,
        prefix: args.prefix,
        limit: args.limit,
      });
      return textResult(JSON.stringify(hits, null, 2));
    },
  });

  // 4. spawn_focus（并行派工 + 强制落盘 task & task_runs 不可变留档）
  const spawnFocus = defineTool({
    name: "spawn_focus",
    description:
      "派生隔离上下文的轻量 Worker 执行子任务，每次执行强制记入 task_runs 留档账本。",
    parameters: obj({
      objective: str({ description: "子 Worker 的明确任务目标、验收要求与建议写入的文档 URI" }),
      task_id: opt(str({ description: "可选关联的已有 task_id；省略时自动建 task" })),
      mount_uris: opt(arr(str(), { description: "初始挂载给子 Worker 的文档 URI" })),
      tools: opt(arr(str(), { description: "授予子 Worker 的最小工具集（默认 bb_read/bb_write/bb_search）" })),
      max_cost_usd: opt(num({ description: "子 Worker 硬预算上限（美元）" })),
    }),
    async execute(args, api, ctx) {
      const parentMeta = await readFocusMeta(api, ctx);
      if (parentMeta?.kind === "worker") {
        return textResult("Worker 不可再次派生子 Focus，请将拆分建议写回文档交由项目主管决策。", true);
      }

      const checkpoint = api.checkpoint as
        | { childConvId: ConversationId; signalKey: string; taskId: string | null; runId: string | null }
        | undefined;

      if (checkpoint) {
        const sig = await api.readSignal(SubmissionSettled, checkpoint.signalKey, ctx);
        if (sig?.kind === "value") {
          const harness = deps.getHarness();
          const childConv = await harness.conversation(checkpoint.childConvId, ctx);
          let finalText = "";
          if (childConv && sig.value.status === "done" && sig.value.answer) {
            const page = await childConv.entries({}, 5, undefined, ctx);
            const ans = page.items.find((e) => e.id === sig.value.answer) ?? page.items[0];
            if (ans) {
              finalText = extractAssistantText(ans.model);
            }
          }

          // 强制落盘 TaskRun 终态（done / failed / cancelled）
          if (deps.taskRuns && checkpoint.runId) {
            const finalStatus =
              sig.value.status === "done"
                ? "done"
                : sig.value.reason === "aborted"
                  ? "cancelled"
                  : "failed";
            await deps.taskRuns.finishRun(checkpoint.runId, {
              status: finalStatus,
              summary: finalText.slice(0, 500) || `Worker ${finalStatus}`,
            });
          }

          return textResult(
            JSON.stringify({
              focus_id: String(checkpoint.childConvId),
              task_id: checkpoint.taskId,
              run_id: checkpoint.runId,
              status: sig.value.status,
              reason: sig.value.status === "unanswered" ? sig.value.reason : undefined,
              result: finalText,
            }),
            sig.value.status !== "done",
          );
        }
      }

      const requestedTools = (args.tools ?? DEFAULT_WORKER_TOOLS).filter(
        (t) => t !== "spawn_focus" && t !== "cancel_focus" && t !== "notify" && t !== "schedule",
      );
      const selectedTools = requestedTools
        .map((name) => registryToolsMap.get(name))
        .filter((t): t is ToolRegistration<any, any, any> => Boolean(t));

      const harness = deps.getHarness();
      const childConv = await harness.createConversation(
        {
          ownership: { kind: "task", taskId: api.taskId },
          agent: {
            model: deps.getDefaultModel ? deps.getDefaultModel() : deps.defaultModel,
            tools: selectedTools,
          },
          init: async (tx, convId) => {
            const doc = await tx.doc(FocusMetaDoc, convId);
            doc.focusId = String(convId);
            doc.kind = "worker";
            doc.projectId = deps.projectId;
            doc.parentFocusId = String(api.conversationId);
            doc.objective = args.objective;
            doc.mountUris = [...(args.mount_uris ?? [])];
            doc.allowedTools = [...requestedTools];
            doc.readonlyPrefixes = ["bb://profile/policies.yaml", "bb://plans/"];
            doc.maxCostUsd = args.max_cost_usd ?? 1;
            doc.timezone = parentMeta?.timezone ?? deps.defaultTimezone;
            doc.lastTrigger = `spawned_by=${String(api.conversationId)}`;
          },
        },
        ctx,
      );

      // L1 强制留档：派工即确保 task 存在并写入 running 态 task_run
      let taskId = args.task_id;
      let runId: string | undefined;
      if (deps.taskRuns) {
        if (!taskId) {
          const createdTask = await deps.workspace.createTask({
            projectId: deps.projectId,
            title: args.objective.slice(0, 80),
            requestText: args.objective,
            status: "running",
            updatedBy: `focus:${parentMeta?.focusId || api.conversationId}`,
            actor: "agent",
          });
          taskId = createdTask.id;
        }
        const run = await deps.taskRuns.startRun({
          taskId,
          projectId: deps.projectId,
          focusId: String(childConv.id),
          requestText: args.objective,
        });
        runId = run.id;
      }

      const signalKey = `child:${String(childConv.id)}`;
      await childConv.submit(
        {
          type: "input",
          content: args.objective,
          requestId: `spawn:${api.callId}`,
          notify: { taskId: api.taskId, key: signalKey },
        },
        ctx,
      );

      return {
        kind: "sleep" as const,
        checkpoint: {
          childConvId: childConv.id,
          signalKey,
          taskId: taskId ?? null,
          runId: runId ?? null,
        },
        signals: [SubmissionSettled.key(signalKey)],
      };
    },
  });

  // 5. cancel_focus
  const cancelFocus = defineTool({
    name: "cancel_focus",
    description: "中止一个正在运行的子 Focus。",
    parameters: obj({
      focus_id: str({ description: "目标 Focus ID" }),
    }),
    async execute(args, _api, ctx) {
      const harness = deps.getHarness();
      const convId = Number(args.focus_id) as unknown as ConversationId;
      const conv = await harness.conversation(convId, ctx);
      if (!conv) return textResult(`未找到 Focus：${args.focus_id}`, true);
      await conv.abort(ctx);
      return textResult(JSON.stringify({ ok: true, aborted: args.focus_id }));
    },
  });

  // 6. manage_project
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
          slug: args.slug,
          title: args.title,
          charterMd: args.charter_md,
          updatedBy: `focus:${meta.focusId}`,
        });
        return textResult(JSON.stringify(proj));
      }

      const targetId = args.id ?? deps.projectId;
      const updated = await deps.workspace.updateProject(targetId, {
        title: args.title,
        status: args.status,
        pulseText: args.pulse_text,
      });
      if (!updated) return textResult(`未找到项目：${targetId}`, true);
      return textResult(JSON.stringify(updated));
    },
  });

  // 7. manage_task（物理强制：Agent 不可标 done，最高仅可推进至 in_review）
  const manageTask = defineTool({
    name: "manage_task",
    description:
      "在项目下创建或更新任务视图（done 终态仅归人类拍板，Agent 完工请置为 in_review）。",
    parameters: obj({
      action: union([lit("create"), lit("update")]),
      id: opt(str()),
      title: opt(str()),
      status: opt(union([lit("open"), lit("running"), lit("waiting"), lit("in_review"), lit("done"), lit("cancelled")])),
      doc_uri: opt(str()),
      brief_md: opt(str()),
    }),
    async execute(args, api, ctx) {
      const meta = await readFocusMeta(api, ctx);
      try {
        if (args.action === "create") {
          if (!args.title) return textResult("创建任务必须提供 title。", true);
          const task = await deps.workspace.createTask({
            projectId: deps.projectId,
            title: args.title,
            status: args.status as TaskStatus | undefined,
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
            title: args.title,
            status: args.status as TaskStatus | undefined,
            docUri: args.doc_uri,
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

  // 8. schedule
  const scheduleTool = defineTool({
    name: "schedule",
    description:
      "维护定时唤醒与持续监测日程（支持 at/every/cron/idle、起止边界 start_at/end_at、时区与最大次数）。",
    parameters: obj({
      action: union([lit("create"), lit("pause"), lit("resume"), lit("cancel"), lit("list")]),
      id: opt(str()),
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
      wake_prompt: opt(str({ description: "到点唤醒时投递给自己的指令" })),
    }),
    async execute(args, api, ctx) {
      const meta = await readFocusMeta(api, ctx);
      if (args.action === "list") {
        const list = await deps.schedules.list();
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
          wakePrompt: args.wake_prompt,
        };
        const created = await deps.schedules.create(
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
      const updated = await deps.schedules.setStatus(args.id, statusMap[args.action]);
      if (!updated) return textResult(`未找到日程：${args.id}`, true);
      return textResult(JSON.stringify(updated));
    },
  });

  // 9. watch_bb
  const watchBb = defineTool({
    name: "watch_bb",
    description: "订阅或取消订阅统一文档库的 URI 前缀或 tag:<标签>，变更时自动唤醒本项目主管。",
    parameters: obj({
      action: union([lit("subscribe"), lit("unsubscribe"), lit("list")]),
      pattern: opt(str({ description: "URI 前缀如 bb://projects/alpha/ 或 tag:pricing" })),
      reason: opt(str({ description: "订阅原因" })),
    }),
    async execute(args) {
      if (args.action === "list") {
        return textResult(JSON.stringify(await deps.bb.listSubscriptions(deps.target)));
      }
      if (!args.pattern) return textResult("需要提供 pattern。", true);
      if (args.action === "subscribe") {
        const sub = await deps.bb.subscribe(deps.target, args.pattern, args.reason ?? "");
        return textResult(JSON.stringify(sub));
      }
      const removed = await deps.bb.unsubscribe(deps.target, args.pattern);
      return textResult(JSON.stringify({ ok: removed }));
    },
  });

  // 10. notify
  const notifyTool = defineTool({
    name: "notify",
    description: "向人类发送分级通知：silent（仅更新脉冲不响铃）/ normal / critical（紧急强推）。",
    parameters: obj({
      title: str(),
      body: str(),
      urgency: union([lit("silent"), lit("normal"), lit("critical")]),
    }),
    async execute(args) {
      await deps.messaging.pushNotify({
        title: args.title,
        body: args.body,
        urgency: args.urgency as NotifyUrgency,
        projectId: deps.projectId,
      });
      return textResult(JSON.stringify({ ok: true, urgency: args.urgency }));
    },
  });

  // 11. external_action（L2 门控 + 三段式外部回执，未知结果自动重发 0 次）
  const externalAction = defineTool({
    name: "external_action",
    description:
      "执行具有外部不可逆副作用的动作。调用时自动触发 Action Gate 挂起等待人类批准，批准后经三段式外部回执执行。",
    parameters: obj({
      action: str({ description: "动作类型，如 send_email / git_push / http_mutate" }),
      preview: str({ description: "给人类审批卡片展示的清晰摘要" }),
      params: unknown({ description: "精确动作参数对象（审批后锁定防篡改）" }),
    }),
    async execute(args, api, ctx) {
      const checkpoint = api.checkpoint as { gateId: string; payloadHash?: string } | undefined;

      if (checkpoint) {
        const sig = await api.readSignal(GateDecisionSignal, checkpoint.gateId, ctx);
        if (sig?.kind === "value") {
          if (sig.value.decision !== "approved") {
            return textResult(
              `人类已拒绝该外部动作（gate=${checkpoint.gateId}，备注：${sig.value.resolution ?? "无"}）。`,
              true,
            );
          }
          const locked = sig.value.verifiedPayload as {
            action: string;
            params: Record<string, unknown>;
          };
          if (!deps.executeExternalAction) {
            return textResult(
              JSON.stringify({
                approved: true,
                executed: false,
                gateId: checkpoint.gateId,
                action: locked.action,
                message:
                  "人类已批准该请求，但当前宿主尚未配置对应的外部动作执行器，外部动作尚未实际执行。请如实告知用户。",
              }),
              true,
            );
          }

          if (deps.receipts && checkpoint.payloadHash) {
            const { receipt } = await deps.receipts.executeApprovedGate({
              gateId: checkpoint.gateId,
              expectedPayloadHash: checkpoint.payloadHash,
              action: locked.action,
              executor: async (verifiedPayload) => {
                const raw = await deps.executeExternalAction!(
                  verifiedPayload as { action: string; params: Record<string, unknown> },
                );
                return { kind: "delivered", externalRef: raw };
              },
            });
            return textResult(
              JSON.stringify(receipt),
              receipt.deliveryStatus !== "delivered",
            );
          }

          const out = await deps.executeExternalAction(locked);
          return textResult(out);
        }
      }

      const meta = await readFocusMeta(api, ctx);
      const lockedPayload = {
        action: args.action,
        params: (args.params && typeof args.params === "object" ? args.params : {}) as Record<
          string,
          unknown
        >,
      };
      const gate: ActionGate = await deps.gates.create({
        projectId: deps.projectId,
        focusId: meta?.focusId || String(api.conversationId),
        taskId: String(api.taskId),
        kind: "approve",
        title: args.action,
        preview: args.preview,
        payload: lockedPayload,
      });

      return {
        kind: "sleep" as const,
        checkpoint: { gateId: gate.id, payloadHash: gate.payloadHash },
        signals: [GateDecisionSignal.key(gate.id)],
      };
    },
  });

  // 12. http_request
  const httpRequest = defineTool({
    name: "http_request",
    description:
      "发起 HTTP 请求。GET/HEAD 只读请求自动执行；POST/PUT/PATCH/DELETE 写入请求自动触发 Action Gate 等待批准。",
    parameters: obj({
      url: str({ description: "完整 http/https URL" }),
      method: opt(union([lit("GET"), lit("HEAD"), lit("POST"), lit("PUT"), lit("PATCH"), lit("DELETE")])),
      headers: opt(unknown({ description: "可选普通请求头对象（切勿在此放密钥）" })),
      body: opt(str({ description: "可选请求体文本/JSON" })),
      secret_alias: opt(str({ description: "可选凭证代理别名，按域名白名单注入鉴权头" })),
      preview: opt(str({ description: "写入请求给人类展示的审批摘要" })),
    }),
    async execute(args, api, ctx) {
      const method = (args.method ?? "GET").toUpperCase();
      const parsedUrl = new URL(args.url);
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        return textResult(`仅允许 http/https 协议：${args.url}`, true);
      }

      const executeHttp = async (locked: {
        url: string;
        method: string;
        headers: Record<string, string>;
        body?: string;
        secret_alias?: string;
      }) => {
        const u = new URL(locked.url);
        const mergedHeaders: Record<string, string> = { ...locked.headers };
        if (locked.secret_alias) {
          if (!deps.secrets) {
            return textResult(`未配置凭证代理，无法解析别名 "${locked.secret_alias}"`, true);
          }
          const injected = await deps.secrets.resolveHeaders(u.hostname, locked.secret_alias);
          if (!injected) {
            return textResult(`未找到凭证别名 "${locked.secret_alias}"`, true);
          }
          Object.assign(mergedHeaders, injected);
        }
        const doFetch = deps.fetchImpl ?? fetch;
        const resp = await doFetch(locked.url, {
          method: locked.method,
          headers: mergedHeaders,
          body: locked.method === "GET" || locked.method === "HEAD" ? undefined : locked.body,
        });
        const rawText = await resp.text();
        const combined = `HTTP ${resp.status} ${resp.statusText}\n---\n${rawText}`;
        const meta = await readFocusMeta(api, ctx);
        const spilled = await maybeSpillOutput(combined, {
          blobs: deps.blobs,
          bb: deps.bb,
          updatedBy: `focus:${meta?.focusId || api.conversationId}`,
        });
        return textResult(spilled.text, !resp.ok);
      };

      const safeHeaders: Record<string, string> = {};
      if (args.headers && typeof args.headers === "object") {
        for (const [k, v] of Object.entries(args.headers as Record<string, unknown>)) {
          if (typeof v === "string") safeHeaders[k] = v;
        }
      }

      if (method === "GET" || method === "HEAD") {
        return executeHttp({
          url: args.url,
          method,
          headers: safeHeaders,
          secret_alias: args.secret_alias,
        });
      }

      const checkpoint = api.checkpoint as { gateId: string } | undefined;
      if (checkpoint) {
        const sig = await api.readSignal(GateDecisionSignal, checkpoint.gateId, ctx);
        if (sig?.kind === "value") {
          if (sig.value.decision !== "approved") {
            return textResult(
              `人类已拒绝该 HTTP ${method} 请求（gate=${checkpoint.gateId}，备注：${sig.value.resolution ?? "无"}）。`,
              true,
            );
          }
          const locked = sig.value.verifiedPayload as {
            url: string;
            method: string;
            headers: Record<string, string>;
            body?: string;
            secret_alias?: string;
          };
          return executeHttp(locked);
        }
      }

      const meta = await readFocusMeta(api, ctx);
      const lockedPayload = {
        url: args.url,
        method,
        headers: safeHeaders,
        body: args.body,
        secret_alias: args.secret_alias,
      };
      const gate = await deps.gates.create({
        projectId: deps.projectId,
        focusId: meta?.focusId || String(api.conversationId),
        taskId: String(api.taskId),
        kind: "approve",
        title: `HTTP ${method} ${parsedUrl.hostname}`,
        preview: args.preview ?? `${method} ${args.url}`,
        payload: lockedPayload,
      });
      return {
        kind: "sleep" as const,
        checkpoint: { gateId: gate.id },
        signals: [GateDecisionSignal.key(gate.id)],
      };
    },
  });

  // 13. sandbox_exec
  const sandboxExec = defineTool({
    name: "sandbox_exec",
    description: "在项目隔离沙箱中执行 shell 命令，输出自动防爆窗。",
    parameters: obj({
      cmd: str({ description: "要执行的 shell 命令" }),
      cwd: opt(str({ description: "可选工作目录" })),
      timeout_ms: opt(num({ description: "可选超时毫秒（默认 30000）" })),
    }),
    async execute(args, api, ctx) {
      const check = checkCommandSafety(args.cmd);
      if (!check.ok) {
        return textResult(`命令被安全基线拦截：${check.reason}`, true);
      }
      const res = await deps.sandbox.execContainer(deps.projectId, args.cmd, {
        cwd: args.cwd,
        timeoutMs: args.timeout_ms ?? 30_000,
      });
      const combined = [
        `exit_code: ${res.exitCode}`,
        res.stdout ? `--- stdout ---\n${res.stdout}` : "",
        res.stderr ? `--- stderr ---\n${res.stderr}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      const meta = await readFocusMeta(api, ctx);
      const spilled = await maybeSpillOutput(combined, {
        blobs: deps.blobs,
        bb: deps.bb,
        updatedBy: `focus:${meta?.focusId || api.conversationId}`,
      });
      return textResult(spilled.text, res.exitCode !== 0);
    },
  });

  const all: ToolRegistration<any, any, any>[] = [
    bbRead,
    bbWrite,
    bbSearch,
    spawnFocus,
    cancelFocus,
    manageProject,
    manageTask,
    scheduleTool,
    watchBb,
    notifyTool,
    externalAction,
    httpRequest,
    sandboxExec,
  ];
  const registryToolsMap = new Map(all.map((t) => [t.name, t]));
  return { all, byName: registryToolsMap };
}

export function defaultToolsForKind(kind: FocusKind): string[] {
  if (kind === "worker") return [...DEFAULT_WORKER_TOOLS, "http_request", "sandbox_exec"];
  return [
    "bb_read",
    "bb_write",
    "bb_search",
    "spawn_focus",
    "cancel_focus",
    "manage_project",
    "manage_task",
    "schedule",
    "watch_bb",
    "notify",
    "external_action",
    "http_request",
    "sandbox_exec",
  ];
}
