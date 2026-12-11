// AI-Native ~10 个正交工具原语（全部通过 pi-durable defineTool 定义，内嵌 Auto-Spill 与 Action Gate 物理边界）
import type {
  ActionGate,
  EdgeRpcMethod,
  FocusKind,
  NotifyUrgency,
  ScheduleSpec,
  TaskStatus,
} from "@pipa/protocol";
import type { BlobStore, EdgeHost, MessagingHost, SandboxHost, SecretProxy } from "@pipa/platform";
import {
  checkCommandSafety,
  type ActionGateService,
  type AlarmMultiplexer,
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
  blobs: BlobStore;
  sandbox: SandboxHost;
  edge?: EdgeHost;
  secrets?: SecretProxy;
  fetchImpl?: typeof fetch;
  messaging: MessagingHost;
  defaultModel: ModelRef;
  /** 动态获取当前默认模型（支持用户热切换 LLM 配置后新派生的 Worker 立即生效） */
  getDefaultModel?: () => ModelRef;
  defaultTimezone: string;
  getHarness: () => Harness;
  /** 外部 L2 动作执行器（仅在人类通过 Action Gate 批准后以 verifiedPayload 调用） */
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

function extractAssistantText(modelMessages: readonly { role: string; content?: unknown }[] | undefined): string {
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
    description: "读取用户级统一黑板上的任意条目，支持按行切片与正则过滤。",
    replay: "safe",
    parameters: obj({
      uri: str({ description: "黑板 URI，如 bb://knowledge/notes.md" }),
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
        return textResult(`未找到黑板条目：${args.uri}`, true);
      }
      const header = [
        `uri: ${res.entry.uri}`,
        `rev: ${res.entry.rev} | bb_seq: ${res.entry.bbSeq} | total_lines: ${res.totalLines}`,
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

  // 2. bb_write（CAS 乐观锁 + 只读保护前缀校验）
  const bbWrite = defineTool({
    name: "bb_write",
    description: "写入或更新用户级统一黑板条目；更新已有条目建议传 expected_rev 防并发覆盖。",
    parameters: obj({
      uri: str({ description: "黑板 URI，必须以 bb:// 开头" }),
      body: str({ description: "Markdown 或 JSON 正文内容" }),
      title: opt(str({ description: "可选标题，省略时从正文首行 # 标题推导" })),
      tags: opt(arr(str(), { description: "可选标签数组，供跨项目检索与订阅匹配" })),
      expected_rev: opt(num({ description: "乐观锁版本号，不匹配时返回最新内容与冲突提示" })),
    }),
    async execute(args, api, ctx) {
      const meta = await readFocusMeta(api, ctx);
      const readonlyPrefixes = meta?.readonlyPrefixes ?? ["bb://profile/policies.yaml"];
      for (const prefix of readonlyPrefixes) {
        if (args.uri.startsWith(prefix)) {
          return textResult(`物理只读保护：禁止模型直接写入 ${prefix}，该条目仅允许人类修改。`, true);
        }
      }

      const res = await deps.bb.write(
        {
          uri: args.uri,
          body: args.body,
          title: args.title,
          tags: args.tags,
          expectedRev: args.expected_rev,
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
          bb_seq: res.entry.bbSeq,
          backlinks: res.backlinks,
        }),
      );
    },
  });

  // 3. bb_search
  const bbSearch = defineTool({
    name: "bb_search",
    description: "在用户级统一黑板中跨项目检索知识、记忆、计划、技能与产物。",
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

  // 4. spawn_focus（利用 pi-durable 子 Conversation + SubmissionSettled 信号实现崩溃安全的并行 Worker 派发！）
  const spawnFocus = defineTool({
    name: "spawn_focus",
    description:
      "派生一个全新隔离上下文的轻量 Worker Focus 执行子任务，支持一轮内并行调用多个 spawn_focus，完工后自动回传结果。",
    parameters: obj({
      objective: str({ description: "子 Worker 的明确任务目标、验收要求与建议写入的黑板 URI" }),
      mount_uris: opt(arr(str(), { description: "初始挂载给子 Worker 的黑板 URI" })),
      tools: opt(arr(str(), { description: "授予子 Worker 的最小工具集（默认 bb_read/bb_write/bb_search）" })),
      max_cost_usd: opt(num({ description: "子 Worker 硬预算上限（美元）" })),
    }),
    async execute(args, api, ctx) {
      const parentMeta = await readFocusMeta(api, ctx);
      if (parentMeta?.kind === "worker") {
        return textResult("Worker 不可再次派生子 Focus，请将拆分建议写回黑板交由项目主管决策。", true);
      }

      const checkpoint = api.checkpoint as
        | { childConvId: ConversationId; signalKey: string }
        | undefined;

      // 唤醒阶段：子 Worker 的 submission 已 settle，读取最终回答并返回给父 Focus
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
          return textResult(
            JSON.stringify({
              focus_id: String(checkpoint.childConvId),
              status: sig.value.status,
              reason: sig.value.status === "unanswered" ? sig.value.reason : undefined,
              result: finalText,
            }),
            sig.value.status !== "done",
          );
        }
      }

      // 首次调用：原子创建子 Conversation 并提交任务，然后 park 挂起等待 SubmissionSettled 信号（可跨崩溃续跑！）
      const requestedTools = (args.tools ?? DEFAULT_WORKER_TOOLS).filter(
        // Worker 物理禁止直联人或再派工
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
        checkpoint: { childConvId: childConv.id, signalKey },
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

  // 7. manage_task
  const manageTask = defineTool({
    name: "manage_task",
    description: "在项目下创建或更新轻量任务视图（详细正文与证据写入黑板）。",
    parameters: obj({
      action: union([lit("create"), lit("update")]),
      id: opt(str()),
      title: opt(str()),
      status: opt(union([lit("open"), lit("running"), lit("waiting"), lit("done")])),
      doc_uri: opt(str()),
      brief_md: opt(str()),
    }),
    async execute(args, api, ctx) {
      const meta = await readFocusMeta(api, ctx);
      if (args.action === "create") {
        if (!args.title) return textResult("创建任务必须提供 title。", true);
        const task = await deps.workspace.createTask({
          projectId: deps.projectId,
          title: args.title,
          status: args.status as TaskStatus | undefined,
          docUri: args.doc_uri,
          briefMd: args.brief_md,
          updatedBy: `focus:${meta?.focusId || api.conversationId}`,
        });
        return textResult(JSON.stringify(task));
      }
      if (!args.id) return textResult("更新任务必须提供 id。", true);
      const updated = await deps.workspace.updateTask(args.id, {
        title: args.title,
        status: args.status as TaskStatus | undefined,
        docUri: args.doc_uri,
      });
      if (!updated) return textResult(`未找到任务：${args.id}`, true);
      return textResult(JSON.stringify(updated));
    },
  });

  // 8. schedule（一等公民定时日程工具）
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
        const created = await deps.schedules.create(spec, `focus:${meta?.focusId || api.conversationId}`);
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

  // 9. watch_bb（跨项目黑板订阅联动）
  const watchBb = defineTool({
    name: "watch_bb",
    description: "订阅或取消订阅用户级统一黑板的 URI 前缀或 tag:<标签>，变更时自动唤醒本项目主管。",
    parameters: obj({
      action: union([lit("subscribe"), lit("unsubscribe"), lit("list")]),
      pattern: opt(str({ description: "URI 前缀如 bb://knowledge/flight 或 tag:travel" })),
      reason: opt(str({ description: "订阅原因（唤醒时提醒自己）" })),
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

  // 10. notify（分级推送：silent / normal / critical 穿透免打扰）
  const notifyTool = defineTool({
    name: "notify",
    description: "向人类发送分级通知：silent（仅更新脉冲不响铃）/ normal / critical（紧急穿透免打扰）。",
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

  // 11. external_action（L2 外部不可逆副作用工具：原生通过 pi-durable ToolPark 挂起等待 Action Gate 人类批准！）
  const externalAction = defineTool({
    name: "external_action",
    description:
      "执行具有外部不可逆副作用的动作（如对外发邮件、Git Push、提交外部订单）。调用时自动触发 Action Gate 挂起等待人类一键批准。",
    parameters: obj({
      action: str({ description: "动作类型，如 send_email / git_push / http_mutate" }),
      preview: str({ description: "给人类审批卡片展示的清晰摘要" }),
      params: unknown({ description: "精确动作参数对象（审批后锁定防篡改）" }),
    }),
    async execute(args, api, ctx) {
      const checkpoint = api.checkpoint as { gateId: string } | undefined;

      // 恢复阶段：人类在 App 或通知栏批准/拒绝后，信号唤醒此挂起工具
      if (checkpoint) {
        const sig = await api.readSignal(GateDecisionSignal, checkpoint.gateId, ctx);
        if (sig?.kind === "value") {
          if (sig.value.decision !== "approved") {
            return textResult(
              `人类已拒绝该外部动作（gate=${checkpoint.gateId}，备注：${sig.value.resolution ?? "无"}）。`,
              true,
            );
          }
          // 物理安全核心：严格使用数据库锁定的 verifiedPayload 执行，绝不再信任模型参数
          const locked = sig.value.verifiedPayload as {
            action: string;
            params: Record<string, unknown>;
          };
          // 诚实回执边界：宿主未接入真实外部执行器时，绝不伪造“已执行”成功回执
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
          const out = await deps.executeExternalAction(locked);
          return textResult(out);
        }
      }

      // 首次调用：创建带 payload_hash 的 ActionGate 并休眠等待人类审批信号（可跨崩溃/DO 驱逐续跑！）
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
        checkpoint: { gateId: gate.id },
        signals: [GateDecisionSignal.key(gate.id)],
      };
    },
  });

  // 12. http_request（GET L0 直通；非 GET/HEAD 自动走 L2 Action Gate；敏感凭证经 SecretProxy 按域名白名单注入，永不进上下文）
  const httpRequest = defineTool({
    name: "http_request",
    description:
      "发起 HTTP 请求。GET/HEAD 只读请求自动执行；POST/PUT/PATCH/DELETE 写入请求自动触发 Action Gate 等待批准。可通过 secret_alias 经凭证代理注入密钥。",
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

      // L0 只读直接放行
      if (method === "GET" || method === "HEAD") {
        return executeHttp({
          url: args.url,
          method,
          headers: safeHeaders,
          secret_alias: args.secret_alias,
        });
      }

      // L2 写入请求：走原生 Action Gate 挂起确认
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

  // 13. sandbox_exec（在隔离沙箱执行命令，内含纵深 DENY 校验与 8KB Auto-Spill）
  const sandboxExec = defineTool({
    name: "sandbox_exec",
    description: "在项目隔离沙箱中执行 shell 命令（跑代码、单测、数据处理），输出自动防爆窗。",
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

  // 14. edge_exec（经由反向隧道调用已授权本地 Mac/Linux Edge Node 的文件或命令）
  const edgeExec = defineTool({
    name: "edge_exec",
    description:
      "调用已连接的本地 Edge Node（如用户 MacBook）上的白名单目录文件或命令；设备离线时自动登记上线通知并优雅返回。",
    parameters: obj({
      node_id: str({ description: "目标本地节点 ID，如 macbook" }),
      method: union([lit("fs.read"), lit("fs.write"), lit("fs.list"), lit("shell.exec")]),
      params: unknown({ description: "调用参数，如 { path } 或 { cmd, cwd }" }),
      timeout_ms: opt(num()),
    }),
    async execute(args, api, ctx) {
      if (!deps.edge) {
        return textResult("当前未配置本地 Edge 隧道宿主。", true);
      }
      const res = await deps.edge.invoke(
        args.node_id,
        deps.projectId,
        args.method as EdgeRpcMethod,
        (args.params && typeof args.params === "object" ? args.params : {}) as Record<
          string,
          unknown
        >,
        args.timeout_ms ?? 30_000,
      );
      if (res.offline) {
        return textResult(
          JSON.stringify({ status: "edge_offline", queued: true, message: res.error }),
        );
      }
      if (!res.ok) {
        return textResult(res.error ?? "Edge 执行失败", true);
      }
      const meta = await readFocusMeta(api, ctx);
      const spilled = await maybeSpillOutput(res.output ?? "", {
        blobs: deps.blobs,
        bb: deps.bb,
        updatedBy: `focus:${meta?.focusId || api.conversationId}`,
      });
      return textResult(spilled.text);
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
    edgeExec,
  ];
  const registryToolsMap = new Map(all.map((t) => [t.name, t]));
  return { all, byName: registryToolsMap };
}

export function defaultToolsForKind(kind: FocusKind): string[] {
  if (kind === "worker") return [...DEFAULT_WORKER_TOOLS, "http_request", "sandbox_exec", "edge_exec"];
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
    "edge_exec",
  ];
}
