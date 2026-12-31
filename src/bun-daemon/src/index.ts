// 单机自托管 Bun HTTP + 全局 SSE + 远端 Runner WebSocket + Web SPA 统一入口（PiPa v3）
// - 仅绑回环地址，所有写 RPC 经过 clientMutationId 持久化幂等去重
// - 托管 web-dist/ 静态产物（真实路径 + 禁止符号链接逃逸校验）与 /api/export 数据主权导出
import type {
  ImChannelUpsertInput,
  PresenceUpdateInput,
  ProjectFields,
  TaskCreateParams, TaskUpdateParams, InboxItemInput, InboxStatus, PlanPromotion, PlanStatus, WakeupInput,
  LlmApiProtocol,
  LlmProviderUpsertInput,
  ReportCadenceUpsertInput,
  RpcRequest,
  RpcResponse,
  ScheduleSpec,
  TaskRunStatus,
  TaskStatusInput,
  UrlWatchStatus,
  AgentPackage,
} from "@pipa/protocol";
import {
  IdempotencyConflictError,
  type MutationReceipt,
  chatScope,
  parseAllowedHosts,
  sha256Hex,
  TeachRecorderService,
  verifyBearerAuth,
} from "@pipa/core";
import {
  ExternalIngressService,
  normalizeDingtalkEvent,
  normalizeFeishuEvent,
  normalizeGenericWebhook,
  normalizeTelegramUpdate,
  sendImPush,
  verifyDingtalkTimestampSign,
  verifyFeishuSignature,
  verifyFeishuToken,
  verifyHmacSha256,
} from "@pipa/connectors";
import { BunSandboxHost } from "@pipa/platform/bun";
import { parseAcpConfig, probeLlmProvider } from "@pipa/runtime";
import type { Server, WebSocketHandler } from "bun";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { buildExportBundle, buildExportTarGz } from "./export.ts";
import { acquireDataDirLock } from "./data-dir-lock.ts";
import { PipaLocalOrchestrator } from "./orchestrator.ts";
import type { RunnerWsData } from "./runner-hub.ts";
import { BunDaemonSseHub } from "./sse-hub.ts";

export interface BunDaemonAppOptions {
  masterSecret?: string;
  feishuVerificationToken?: string;
  feishuEncryptKey?: string;
  dingtalkSecret?: string;
  telegramSecret?: string;
  webhookSecret?: string;
  defaultModelLabel?: string;
  hasRealModel?: boolean;
  fetchImpl?: typeof fetch;
  /** 可选前端静态产物目录（默认项目根 web-dist） */
  staticDir?: string;
  /** 可选全局 SSE 事件中心（由 createBunDaemonServer 注入） */
  sseHub?: BunDaemonSseHub;
  /** 可选 SSE 心跳间隔（毫秒，默认 22s） */
  heartbeatIntervalMs?: number;
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

/** 校验静态文件真实路径，禁止目录穿越与符号链接逃逸 */
async function resolveSafeStaticFile(rootDir: string, reqPath: string): Promise<string | null> {
  const cleanRel = reqPath.replace(/^\/+/, "");
  if (cleanRel.includes("..") || cleanRel.includes("\0") || cleanRel.includes("\\")) {
    return null;
  }
  let realRoot: string;
  try {
    realRoot = await realpath(rootDir);
  } catch {
    return null;
  }
  const candidate = resolve(realRoot, cleanRel || "index.html");
  if (candidate !== realRoot && !candidate.startsWith(`${realRoot}/`)) {
    return null;
  }
  try {
    let current = realRoot;
    for (const segment of cleanRel.split("/").slice(0, -1)) {
      current = join(current, segment);
      if ((await lstat(current)).isSymbolicLink()) return null;
    }
    const st = await lstat(candidate);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const realTarget = await realpath(candidate);
    if (!realTarget.startsWith(`${realRoot}/`)) return null;
    return realTarget;
  } catch {
    return null;
  }
}

function projectFields(p: Record<string, unknown>): ProjectFields {
  return {
    leadRoleId: p.leadRoleId as ProjectFields["leadRoleId"],
    status: p.status as ProjectFields["status"],
    pulseText: p.pulseText as string | undefined,
    description: p.description as string | undefined,
    instructionsMd: p.instructionsMd as string | undefined,
  };
}

export function createBunDaemonApp(
  orch: PipaLocalOrchestrator,
  opts: BunDaemonAppOptions = {},
): Hono {
  const app = new Hono();

  const ingress = new ExternalIngressService({
    db: orch.db,
    bb: orch.bb,
    workspace: orch.workspace,
    onDispatch: async (projectId, event, inboxUri, signal) => {
      await orch.handleImInbound(projectId, event, inboxUri, signal);
    },
  });

  app.get("/health", (c) =>
    c.json({ ok: !orch.isDraining(), runtime: "bun-daemon", version: "3.5" }),
  );

  // 生产级健康探针：汇总 DB / Scheduler / Outbox / 在线节点状态，停机排水态返回 503
  app.get("/healthz", async (c) => {
    const report = await orch.healthReport();
    return c.json(report, report.ok ? 200 : 503);
  });

  // 一键数据主权导出包（.tar.gz 含纯 Markdown 树 + JSON 账本，或 ?format=json）
  app.get("/api/export", async (c) => {
    const tokenHeader =
      c.req.header("authorization") ??
      (c.req.query("token") ? `Bearer ${c.req.query("token")}` : null);
    if (!verifyBearerAuth(tokenHeader, opts.masterSecret)) {
      return c.json({ ok: false, error: { code: "UNAUTHORIZED", message: "无效鉴权令牌" } }, 401);
    }
    const format = c.req.query("format") ?? "tar.gz";
    const stamp = new Date().toISOString().slice(0, 10);
    if (format === "json") {
      const bundle = await buildExportBundle(orch);
      return new Response(JSON.stringify(bundle, null, 2), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "content-disposition": `attachment; filename="pipa-v3-export-${stamp}.json"`,
        },
      });
    }
    const archive = await buildExportTarGz(orch);
    return new Response(archive as BodyInit, {
      status: 200,
      headers: {
        "content-type": "application/gzip",
        "content-disposition": `attachment; filename="pipa-v3-export-${stamp}.tar.gz"`,
      },
    });
  });

  // 全局 SSE 实时事件流（替代浏览器 /ws 订阅制）
  app.get("/api/events", (c) => {
    const tokenHeader =
      c.req.header("authorization") ??
      (c.req.query("token") ? `Bearer ${c.req.query("token")}` : null);
    if (!verifyBearerAuth(tokenHeader, opts.masterSecret)) {
      return c.json({ ok: false, error: { code: "UNAUTHORIZED", message: "无效鉴权令牌" } }, 401);
    }
    if (!opts.sseHub) {
      return c.json({ ok: false, error: { code: "SSE_UNAVAILABLE", message: "实时事件流未初始化" } }, 503);
    }
    const rawAfter = c.req.header("last-event-id") ?? c.req.query("afterTraceSeq") ?? "";
    const parsedAfter = rawAfter.trim() !== "" ? Number(rawAfter.trim()) : 0;
    const afterTraceSeq =
      Number.isFinite(parsedAfter) && parsedAfter > 0 ? Math.floor(parsedAfter) : 0;
    return opts.sseHub.createResponse({
      signal: c.req.raw.signal,
      afterTraceSeq,
    });
  });

  app.post("/api/inbox/ingest/:collectorId", bodyLimit({
    maxSize: 128 * 1024,
    onError: c => c.json({ ok: false, error: { code: "PAYLOAD_TOO_LARGE", message: "入站载荷超过 128 KiB" } }, 413),
  }), async c => {
    const url = new URL(c.req.url);
    const origin = c.req.header("origin");
    if ((c.req.header("host") ?? url.host) !== url.host || (origin && origin !== url.origin))
      return c.json({ ok: false, error: { code: "FORBIDDEN", message: "请求来源不符" } }, 403);
    if (orch.isDraining()) return c.json({ ok: false, error: { code: "SERVICE_DRAINING", message: "服务正在停机" } }, 503);
    const auth = c.req.header("authorization");
    const token = c.req.header("x-inbox-token") ?? (auth?.startsWith("Bearer ") ? auth.slice(7).trim() : "");
    const master = Boolean(opts.masterSecret && verifyBearerAuth(auth, opts.masterSecret));
    try {
      const input = await c.req.json();
      const result = orch.inbox.ingest(c.req.param("collectorId"), {
        title: input.title, bodyMd: input.bodyMd ?? input.body_md, dedupeKey: input.dedupeKey ?? input.dedupe_key,
        sourceRef: input.sourceRef ?? input.source_ref, externalUrl: input.externalUrl ?? input.external_url,
        suggestedPriority: input.suggestedPriority ?? input.suggested_priority, rawPayload: input.rawPayload ?? input.raw_payload,
      }, token ? await sha256Hex(token) : undefined, master);
      return c.json({ ok: true, result });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("UNAUTHORIZED"))
        return c.json({ ok: false, error: { code: "UNAUTHORIZED", message: err.message } }, 401);
      return c.json({ ok: false, error: { code: "INVALID_INGEST", message: "投递失败，请检查标题、去重键、链接与采集配置" } }, 400);
    }
  });

  app.post("/rpc", async (c) => {
    if (!verifyBearerAuth(c.req.header("authorization"), opts.masterSecret)) {
      return c.json(
        { id: "", ok: false, error: { code: "UNAUTHORIZED", message: "无效鉴权令牌" } },
        401,
      );
    }
    const req = (await c.req.json()) as RpcRequest;
    const ok = (result: unknown) => c.json({ id: req.id, ok: true, result } satisfies RpcResponse);
    const fail = (code: string, message: string, status: 400 | 403 | 409 | 503 = 400) =>
      c.json({ id: req.id, ok: false, error: { code, message } } satisfies RpcResponse, status);
    const p = req.params ?? {};

    // 所有写 RPC 统一经过持久化 clientMutationId 幂等去重层；优雅停机期间停接新写单
    const mutate = async <T>(fn: (receipt?: MutationReceipt) => Promise<T>): Promise<T> => {
      if (orch.isDraining()) {
        throw new Error("SERVICE_DRAINING：服务正在优雅停机，已停止接收新操作");
      }
      const key = req.clientMutationId?.trim() || (req.method === "tasks.create" || req.method.startsWith("chat.")
        || req.method.startsWith("inbox.") || req.method.startsWith("wakeups.") || req.method.startsWith("tasks.dependencies.")
        || req.method === "tasks.update" || req.method === "tasks.complete" || req.method === "cadences.presets.install" ? req.id : undefined);
      const { result } = await orch.idempotency.run(key, req.method, p, fn);
      return result;
    };

    try {
      if (req.method.startsWith("runner.nodes.") && !opts.masterSecret)
        return fail("FORBIDDEN", "节点管理需要启用主密钥鉴权", 403);
      switch (req.method) {
        // === Now 首页快照 ===
        case "now.snapshot":
          return ok(
            await orch.workspace.nowSnapshot({
              runnerOfflineAlertMs: orch.runnerOfflineAlertMs,
            }),
          );

        // === Projects ===
        case "projects.detail":
          return ok(await orch.projectDetail(String(p.id ?? p.projectId ?? "")));
        case "projects.list":
          return ok(await orch.workspace.listProjects());
        case "projects.create":
          return ok(
            await mutate(() =>
              orch.workspace.createProject({
                ...projectFields(p),
                title: String(p.title ?? ""),
                slug: p.slug ? String(p.slug) : undefined,
                charterMd: p.charterMd ? String(p.charterMd) : undefined,
                updatedBy: "human",
              }),
            ),
          );
        case "projects.update":
          return ok(
            await mutate(() =>
              orch.workspace.updateProject(String(p.id ?? ""), {
                ...projectFields(p),
                title: p.title === undefined ? undefined : String(p.title ?? ""),
                bumpGoalRevision: Boolean(p.bumpGoalRevision),
              }),
            ),
          );
        case "projects.charter.update":
          return ok(
            await mutate(() =>
              orch.workspace.updateProjectCharter({
                projectId: String(p.projectId ?? ""),
                body: String(p.body ?? ""),
                actor: p.actor === "agent" ? "agent" : "human",
                updatedBy: p.updatedBy ? String(p.updatedBy) : "human",
                bumpGoalRevision: Boolean(p.bumpGoalRevision),
                message: p.message ? String(p.message) : undefined,
              }),
            ),
          );
        // 总管家默认线程始终为 concierge，兼容旧项目客户端的默认对话入口。
        case "concierge.status":
          return ok(await orch.getConciergeStatus());
        case "concierge.flushHolding":
          return ok(await mutate(async () => {
            await orch.recordUserActivity();
            return orch.flushHolding();
          }));
        // 被动在场态上报：绑定 SSE clientId，绝不刷新 last_user_activity_at
        case "presence.update":
          return ok(
            opts.sseHub
              ? opts.sseHub.updatePresence(p as unknown as PresenceUpdateInput)
              : { applied: false },
          );
        case "chat.threads.list":
          return ok(await orch.chat.list(chatScope(p)));
        case "chat.threads.create":
          return ok(await mutate(() => orch.chat.create(chatScope(p), String(p.title ?? ""))));
        case "chat.abort":
          return ok(await mutate(() => orch.abortChat(String(p.threadId ?? ""))));
        case "concierge.send":
        case "projects.send":
        case "chat.send":
        case "chat.messages.list":
        case "projects.messages":
        case "concierge.messages": {
          const threadId = req.method.startsWith("chat.") ? String(p.threadId ?? "") :
            req.method.startsWith("projects.") && p.projectId !== "concierge"
              ? `project:${p.projectId ?? "personal-ops"}` : "concierge";
          if (req.method.endsWith(".send")) {
            return ok(await mutate(() => orch.sendChat({
              threadId, turnId: req.clientMutationId?.trim() || req.id,
              text: String(p.text ?? ""), wait: Boolean(p.wait),
              mode: req.method === "concierge.send" && p.mode === "steer" ? "steer" : "queue",
              contextProjectId: req.method === "concierge.send" && typeof p.projectId === "string" &&
                p.projectId !== "concierge" ? p.projectId : undefined,
            })));
          }
          return ok({ messages: await orch.listChatMessages(threadId, Number(p.limit ?? 50)) });
        }
        case "traces.byMessage":
          return ok(await orch.traces.byMessage(String(p.messageId ?? "")));
        case "traces.byTurn":
          return ok(await orch.traces.byTurn(String(p.threadId ?? ""), String(p.turnId ?? "")));
        case "traces.byRun":
          return ok(await orch.traces.byRun(String(p.runId ?? "")));
        case "traces.spill":
          return ok(await orch.traces.spill(String(p.uri ?? "")));

        // 角色与技能只接受声明式定义。配置命令或发起执行须来自已鉴权的控制面。
        case "runner.nodes.register":
          if (p.tokenHash === await sha256Hex(opts.masterSecret!)) return fail("FORBIDDEN", "节点必须使用独立令牌", 403);
          return ok(await mutate(() => orch.nodes.register(String(p.id ?? ""), String(p.name ?? p.id ?? ""), String(p.tokenHash ?? ""))));
        case "runner.nodes.list":
          return ok(await orch.nodes.list());
        case "runner.nodes.get":
          return ok((await orch.nodes.list(String(p.id ?? "")))[0] ?? null);
        case "runner.nodes.revoke":
          return ok(await mutate(() => orch.nodes.revoke(String(p.id ?? ""))));
        case "runtimes.list":
          return ok(await orch.registry.healthCheck());
        case "roles.run":
          if (!opts.masterSecret) return fail("FORBIDDEN", "请先启用主密钥鉴权再运行角色", 403);
          return ok(await mutate(() => orch.runner.run({
            roleId: String(p.roleId ?? ""), projectId: String(p.projectId ?? "personal-ops"),
            taskId: typeof p.taskId === "string" ? p.taskId : undefined,
            workspaceDir: typeof p.workspaceDir === "string" ? p.workspaceDir : undefined,
            resumeSessionId: typeof p.resumeSessionId === "string" ? p.resumeSessionId : undefined,
            inputText: String(p.inputText ?? ""), idempotencyKey: req.clientMutationId ?? req.id,
            signal: c.req.raw.signal,
          })));
        case "roles.list":
          return ok(await orch.agents.listRoles());
        case "roles.get":
          return ok(await orch.agents.getRole(String(p.id)));
        case "roles.upsert":
          return ok(
            await mutate(async () => {
              const saved = await orch.agents.upsertRole(p);
              if (saved.kind === "concierge") await orch.reloadConciergeConfig();
              return saved;
            }),
          );
        case "roles.delete":
          return ok(
            await mutate(async () => {
              const deleted = await orch.agents.deleteRole(String(p.id));
              if (deleted) await orch.reloadConciergeConfig();
              return deleted;
            }),
          );
        case "skills.list":
          return ok(await orch.agents.listSkills());
        case "skills.get":
          return ok(await orch.agents.getSkill(String(p.id)));
        case "skills.upsert":
          return ok(await mutate(() => orch.agents.upsertSkill(p)));
        case "skills.delete":
          return ok(await mutate(() => orch.agents.deleteSkill(String(p.id))));
        case "mcp.list":
          return ok(await orch.agents.listMcpServers());
        case "mcp.get":
          return ok(await orch.agents.getMcpServer(String(p.id)));
        case "mcp.upsert":
          if (!opts.masterSecret) return fail("FORBIDDEN", "请先启用主密钥鉴权再配置 MCP", 403);
          return ok(await mutate(() => orch.agents.upsertMcpServer(p)));
        case "mcp.delete":
          if (!opts.masterSecret) return fail("FORBIDDEN", "请先启用主密钥鉴权再删除 MCP", 403);
          return ok(await mutate(() => orch.agents.deleteMcpServer(String(p.id))));
        case "agents.export":
          return ok(await orch.packages.exportPackage(p));
        case "agents.import":
          return ok(await mutate(() => orch.packages.importPackage(p as unknown as AgentPackage)));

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
            String(p.taskId), String(p.blockedByTaskId), req.method === "tasks.dependencies.add", r)));

        // === Tasks & TaskRuns（L1 强制不可变留档 + 轻量任务流） ===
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
        // === 外部 URL 事件订阅（0-Token 主动只读轮询） ===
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
            { ...p, title: String(p.title ?? "") } as TaskCreateParams, req.clientMutationId?.trim() || req.id, receipt,
          )));
        case "tasks.update":
          return ok(
            await mutate(async receipt => {
              const graph = p as unknown as TaskUpdateParams;
              const task = await orch.workspace.updateTask(
                String(p.id ?? ""),
                {
                  parentTaskId: graph.parentTaskId, stage: graph.stage, requiresHumanReview: graph.requiresHumanReview,
                  blockedBy: graph.blockedBy, dispatchMode: graph.dispatchMode, priority: graph.priority,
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
                for (const run of await orch.taskRuns.listRuns({ taskId: task.id, status: "running" }))
                  orch.runner.cancel(run.id);
              }
              return task;
            }),
          );
        case "tasks.rerun":
          if (!opts.masterSecret) return fail("FORBIDDEN", "请先启用主密钥鉴权再重跑任务", 403);
          return ok(
            await mutate(async () => {
              await orch.recordUserActivity();
              return orch.rerunTask({
                taskId: String(p.id ?? p.taskId ?? ""),
                roleId: typeof p.roleId === "string" || p.roleId === null ? p.roleId : undefined,
                note: typeof p.note === "string" ? p.note : undefined,
                instruction: typeof p.instruction === "string" ? p.instruction : undefined,
                idempotencyKey: req.clientMutationId ?? req.id,
                signal: c.req.raw.signal,
              });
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

        // === Docs（统一文档库 + 版本历史 Diff + 划词锚定评论） ===
        case "bb.list":
          return ok(
            await orch.bb.list({
              projectId:
                p.projectId === null ? null : p.projectId ? String(p.projectId) : undefined,
              docKind: p.docKind as
                | "global"
                | "charter"
                | "project_doc"
                | "task_detail"
                | "report"
                | "template"
                | "scratch"
                | undefined,
              prefix: p.prefix ? String(p.prefix) : undefined,
              includePreview: Boolean(p.includePreview),
              limit: typeof p.limit === "number" ? p.limit : 200,
            }),
          );
        case "bb.get":
          return ok(await orch.bb.read(String(p.uri ?? "")));
        case "bb.put":
          return ok(
            await mutate(async () => {
              if (p.actor !== "agent") await orch.recordUserActivity();
              const write = {
                uri: String(p.uri ?? ""),
                body: String(p.body ?? ""),
                title: p.title ? String(p.title) : undefined,
                tags: Array.isArray(p.tags) ? (p.tags as string[]) : undefined,
                expectedRev: typeof p.expectedRev === "number" ? p.expectedRev : undefined,
                ifVersion: typeof p.ifVersion === "string" ? p.ifVersion : undefined,
                projectId: p.projectId ? String(p.projectId) : undefined,
                docKind: p.docKind as
                  | "global"
                  | "charter"
                  | "project_doc"
                  | "task_detail"
                  | "report"
                  | "template"
                  | "scratch"
                  | undefined,
                message: p.message ? String(p.message) : undefined,
                updatedBy: p.actor === "agent" ? "agent" : String(p.updatedBy ?? "human"),
              };
              return p.actor === "agent"
                ? (await orch.workspace.writeAgentDoc(write)).result
                : orch.bb.write(write);
            }),
          );
        case "bb.delete":
          return ok(
            await orch.bb.deleteDoc(String(p.uri ?? ""), p.actor === "agent" ? "agent" : "human"),
          );
        case "bb.search":
          return ok(
            await orch.bb.search({
              query: String(p.query ?? ""),
              tags: Array.isArray(p.tags) ? (p.tags as string[]) : undefined,
              prefix: p.prefix ? String(p.prefix) : undefined,
              projectId: p.projectId ? String(p.projectId) : undefined,
              limit: typeof p.limit === "number" ? p.limit : undefined,
            }),
          );
        case "bb.delta":
          return ok(await orch.bb.delta(Number(p.sinceBbSeq ?? 0), Number(p.limit ?? 100)));
        case "docs.revisions":
          return ok(await orch.bb.listRevisions(String(p.uri ?? "")));
        case "docs.revision.get":
          return ok(await orch.bb.getRevision(String(p.uri ?? ""), Number(p.rev ?? 1)));
        case "docs.diff":
          return ok(
            await orch.bb.diffRevisions(
              String(p.uri ?? ""),
              Number(p.fromRev ?? 1),
              Number(p.toRev ?? 1),
            ),
          );
        case "docs.restore":
          return ok(
            await mutate(() =>
              orch.bb.restoreRevision(
                String(p.uri ?? ""),
                Number(p.targetRev ?? 1),
                "human",
                p.message ? String(p.message) : undefined,
              ),
            ),
          );
        case "docs.comments.list":
          return ok(
            await orch.comments.list(
              String(p.uri ?? ""),
              p.status === "open" || p.status === "resolved" ? p.status : undefined,
            ),
          );
        case "docs.comments.add":
          return ok(
            await mutate(() =>
              orch.comments.addComment({
                uri: String(p.uri ?? ""),
                docRev: typeof p.docRev === "number" ? p.docRev : undefined,
                anchorQuote: String(p.anchorQuote ?? ""),
                anchorContext: p.anchorContext ? String(p.anchorContext) : undefined,
                body: String(p.body ?? ""),
                author: p.author ? String(p.author) : "human",
                parentId: p.parentId ? String(p.parentId) : null,
              }),
            ),
          );
        case "docs.comments.resolve":
          return ok(
            await mutate(() =>
              orch.comments.resolve(String(p.id ?? ""), p.resolvedBy ? String(p.resolvedBy) : "human"),
            ),
          );
        case "docs.comments.reopen":
          return ok(await mutate(() => orch.comments.reopen(String(p.id ?? ""))));

        // === Report Cadences & Reports（可配置级联周期汇报引擎） ===
        case "cadences.presets.list":
          return ok(orch.reports.listPresets());
        case "cadences.presets.install":
          return ok(await mutate(() => orch.reports.installPreset(String(p.presetId ?? ""))));
        case "cadences.list":
          return ok(await orch.reports.listCadences());
        case "cadences.upsert":
          return ok(
            await mutate(() =>
              orch.reports.upsertCadence(p as unknown as ReportCadenceUpsertInput),
            ),
          );
        case "cadences.delete":
          return ok(
            await mutate(() =>
              orch.reports.deleteCadence(
                String(p.id ?? ""),
                p.actor === "agent" ? "agent" : "human",
              ),
            ),
          );
        case "reports.list":
          return ok(
            await orch.reports.listReports({
              cadenceId: p.cadenceId ? String(p.cadenceId) : undefined,
              status: p.status as "draft" | "in_review" | "approved" | undefined,
            }),
          );
        case "reports.get":
          return ok(
            p.docUri
              ? await orch.reports.getReportByDocUri(String(p.docUri))
              : await orch.reports.getReport(String(p.id ?? "")),
          );
        case "reports.generate":
          return ok(
            await mutate(() =>
              orch.reports.generateReport({
                cadenceId: String(p.cadenceId ?? ""),
                periodKey: p.periodKey ? String(p.periodKey) : undefined,
                periodStart: typeof p.periodStart === "number" ? p.periodStart : undefined,
                periodEnd: typeof p.periodEnd === "number" ? p.periodEnd : undefined,
                refMs: typeof p.refMs === "number" ? p.refMs : undefined,
                author: p.author ? String(p.author) : "human",
                customBody: typeof p.customBody === "string" ? p.customBody : undefined,
                submitForReview: Boolean(p.submitForReview),
              }),
            ),
          );
        case "reports.audit":
          return ok(await orch.reports.auditReport(String(p.reportId ?? p.id ?? "")));
        case "reports.submitReview":
          return ok(
            await mutate(() => orch.reports.submitForReview(String(p.reportId ?? p.id ?? ""))),
          );
        case "reports.requestRevision":
          return ok(
            await mutate(() => orch.reports.requestRevision(String(p.reportId ?? p.id ?? ""))),
          );
        case "reports.approve":
          return ok(
            await mutate(() =>
              orch.reports.approveReport(String(p.reportId ?? p.id ?? ""), {
                actor: p.actor === "agent" ? "agent" : "human",
                approvedBy: p.approvedBy ? String(p.approvedBy) : "human",
                expectedRev: typeof p.expectedRev === "number" ? p.expectedRev : undefined,
              }),
            ),
          );

        // === Review Rules（两级口径与偏好库） ===
        case "rules.list":
          return ok(
            await orch.rules.list({
              scope: p.scope ? String(p.scope) : undefined,
              status: p.status as "proposed" | "active" | "rejected" | undefined,
            }),
          );
        case "rules.propose":
          return ok(
            await mutate(() =>
              orch.rules.proposeOrAccumulate({
                scope: String(p.scope ?? "global"),
                title: String(p.title ?? ""),
                ruleText: String(p.ruleText ?? ""),
                triggerPattern: p.triggerPattern ? String(p.triggerPattern) : undefined,
                evidenceCommentId: p.evidenceCommentId ? String(p.evidenceCommentId) : undefined,
                createdBy: p.createdBy ? String(p.createdBy) : "human",
              }),
            ),
          );
        case "rules.approve":
          return ok(
            await mutate(() =>
              orch.rules.approve(
                String(p.id ?? ""),
                p.actor === "agent" ? "agent" : "human",
                p.approvedBy ? String(p.approvedBy) : "human",
              ),
            ),
          );
        case "rules.reject":
          return ok(
            await mutate(() =>
              orch.rules.reject(String(p.id ?? ""), p.actor === "agent" ? "agent" : "human"),
            ),
          );

        // === Schedules & Outbox ===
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

        // === Action Gates & Three-Stage Execution Receipts ===
        case "gates.list":
          return ok(await orch.gates.listPending());
        case "gates.resolve":
          return ok(
            await mutate(async () => {
              await orch.recordUserActivity();
              return orch.gates.resolve({
                gateId: String(p.gateId ?? ""),
                payloadHash: String(p.payloadHash ?? ""),
                decision: p.decision === "approved" ? "approved" : "rejected",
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

        // === IM Webhook Channels ===
        case "im.list":
          return ok(await orch.imChannels.listProfiles());
        case "im.upsert":
          return ok(
            await mutate(() => orch.imChannels.upsert(p as unknown as ImChannelUpsertInput)),
          );
        case "im.delete":
          return ok(await mutate(() => orch.imChannels.delete(String(p.id ?? ""))));
        case "im.test": {
          const ch = await orch.imChannels.getStored(String(p.id ?? ""));
          if (!ch) return fail("NOT_FOUND", `未找到 IM 推送通道：${String(p.id ?? "")}`);
          return ok(
            await sendImPush(
              ch,
              {
                title: "PiPa v3 推送连通测试",
                body: `通道「${ch.name}」配置正常，周期汇报与审批提醒将经此送达。`,
                urgency: "normal",
              },
              opts.fetchImpl,
            ),
          );
        }

        // === LLM Config & Settings ===
        case "llm.list":
          return ok(await orch.llmConfig.getSnapshot());
        case "llm.upsert":
          return ok(
            await mutate(async () => {
              const snap = await orch.llmConfig.upsert(p as unknown as LlmProviderUpsertInput);
              await orch.reloadLlmProviders();
              return snap;
            }),
          );
        case "llm.delete":
          return ok(
            await mutate(async () => {
              const snap = await orch.llmConfig.delete(String(p.id ?? ""));
              await orch.reloadLlmProviders();
              return snap;
            }),
          );
        case "llm.setDefault":
          return ok(
            await mutate(async () => {
              const snap = await orch.llmConfig.setDefault(
                String(p.providerId ?? ""),
                p.model ? String(p.model) : undefined,
              );
              await orch.reloadLlmProviders();
              return snap;
            }),
          );
        case "llm.fetchModels":
        case "llm.test": {
          if (req.method === "llm.fetchModels" && typeof p.protocol !== "string") {
            return fail("RPC_ERROR", "请选择模型协议");
          }
          const input = {
            id: typeof p.id === "string" ? p.id : undefined,
            protocol: (p.protocol as LlmApiProtocol) ?? "openai-completions",
            baseUrl: String(p.baseUrl ?? ""),
            apiKey: typeof p.apiKey === "string" ? p.apiKey : undefined,
          };
          if (req.method === "llm.fetchModels") {
            return ok(await orch.llmConfig.fetchModels(input, opts.fetchImpl, c.req.raw.signal));
          }
          return ok(
            await probeLlmProvider(
              {
                ...input,
                apiKey: await orch.llmConfig.resolveProbeKey(input),
                model: p.model ? String(p.model) : undefined,
              },
              opts.fetchImpl,
            ),
          );
        }
        case "settings.info": {
          const modelStatus = orch.getModelStatus();
          return ok({
            runtime: "bun-daemon",
            version: "3.0.0-alpha.0",
            defaultModel: opts.defaultModelLabel ?? modelStatus.defaultModel,
            hasRealModel: opts.hasRealModel ?? modelStatus.hasRealModel,
          });
        }

        // === Teach-a-Task ===
        case "teach.start": {
          const teach = new TeachRecorderService(orch.bb);
          return ok(
            await teach.start({
              title: String(p.title ?? "新示教技能"),
              projectId: String(p.projectId ?? "personal-ops"),
            }),
          );
        }
        case "teach.step": {
          const teach = new TeachRecorderService(orch.bb);
          return ok(
            await teach.appendStep(String(p.traceUri ?? ""), {
              kind: (p.kind as "navigate" | "click" | "type" | "api_call" | "note") ?? "note",
              target: p.target ? String(p.target) : undefined,
              value: p.value ? String(p.value) : undefined,
              detail: p.detail ? String(p.detail) : undefined,
            }),
          );
        }
        case "teach.finish": {
          const teach = new TeachRecorderService(orch.bb);
          const projectId = String(p.projectId ?? "personal-ops");
          const plan = teach.buildDistillPrompt({
            traceUri: String(p.traceUri ?? ""),
            title: String(p.title ?? "新示教技能"),
            skillSlug: p.skillSlug ? String(p.skillSlug) : undefined,
          });
          const unit = await orch.getOrOpenProject(projectId);
          await unit.runtime.enqueue({
            idempotencyKey: req.clientMutationId ?? req.id,
            text: plan.prompt,
            triggerHeader: "teach.finish",
            wait: Boolean(p.wait),
          });
          return ok(plan);
        }

        default:
          return fail("UNKNOWN_METHOD", `未知 RPC 方法：${req.method}`);
      }
    } catch (err) {
      if (err instanceof IdempotencyConflictError) {
        return fail(err.code, err.message, 409);
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("SERVICE_DRAINING")) {
        return fail("SERVICE_DRAINING", msg, 503);
      }
      if (msg.startsWith("FORBIDDEN_")) {
        return fail("FORBIDDEN", msg, 403);
      }
      const code = msg.split("：", 1)[0]!;
      if (code === "DEPENDENCY_CYCLE" || code === "TASK_BLOCKED") return fail(code, msg);
      if (code === "INBOX_CONFLICT" || code === "WAKEUP_INACTIVE") return fail(code, msg, 409);
      return fail("RPC_ERROR", msg);
    }
  });

  app.post("/hooks/feishu", async (c) => {
    const rawBody = await c.req.text();
    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return c.json({ ok: false, error: "INVALID_JSON" }, 400);
    }
    if (opts.feishuEncryptKey) {
      const okSig = await verifyFeishuSignature(
        c.req.header("x-lark-request-timestamp"),
        c.req.header("x-lark-request-nonce"),
        rawBody,
        c.req.header("x-lark-signature"),
        opts.feishuEncryptKey,
      );
      if (!okSig) return c.json({ ok: false, error: "INVALID_FEISHU_SIGNATURE" }, 401);
    }
    if (opts.feishuVerificationToken && !verifyFeishuToken(payload, opts.feishuVerificationToken)) {
      return c.json({ ok: false, error: "INVALID_FEISHU_TOKEN" }, 401);
    }
    const parsed = normalizeFeishuEvent(payload);
    if (parsed.challenge) return c.json({ challenge: parsed.challenge });
    if (!parsed.signal) return c.json({ ok: true, ignored: true });
    return c.json({ ok: true, ...(await ingress.ingestSignal(parsed.signal)) });
  });

  app.post("/hooks/dingtalk", async (c) => {
    if (opts.dingtalkSecret) {
      const okSig = await verifyDingtalkTimestampSign(
        c.req.header("timestamp"),
        c.req.header("sign"),
        opts.dingtalkSecret,
      );
      if (!okSig) return c.json({ ok: false, error: "INVALID_DINGTALK_SIGNATURE" }, 401);
    }
    const payload = await c.req.json();
    const signal = normalizeDingtalkEvent(payload);
    if (!signal) return c.json({ ok: true, ignored: true });
    return c.json({ ok: true, ...(await ingress.ingestSignal(signal)) });
  });

  app.post("/hooks/telegram", async (c) => {
    if (opts.telegramSecret) {
      const hdr = c.req.header("x-telegram-bot-api-secret-token");
      if (hdr !== opts.telegramSecret) {
        return c.json({ ok: false, error: "INVALID_TELEGRAM_SECRET" }, 401);
      }
    }
    const payload = await c.req.json();
    const signal = normalizeTelegramUpdate(payload);
    if (!signal) return c.json({ ok: true, ignored: true });
    return c.json({ ok: true, ...(await ingress.ingestSignal(signal)) });
  });

  app.post("/hooks/:source", async (c) => {
    const source = c.req.param("source");
    const rawBody = await c.req.text();
    if (opts.webhookSecret) {
      const sig = c.req.header("x-hub-signature-256") ?? c.req.header("x-pipa-signature");
      if (!(await verifyHmacSha256(rawBody, sig, opts.webhookSecret))) {
        return c.json({ ok: false, error: "INVALID_SIGNATURE" }, 401);
      }
    }
    const signal = normalizeGenericWebhook({
      source,
      rawBody,
      deliveryId: c.req.header("x-github-delivery") ?? c.req.header("x-pipa-delivery"),
      eventHeader: c.req.header("x-github-event") ?? c.req.header("x-pipa-event"),
      projectSlug: c.req.query("project"),
    });
    return c.json({ ok: true, ...(await ingress.ingestSignal(signal)) });
  });

  // 托管 Web SPA 静态产物（web-dist/），带路径越界与符号链接安全校验
  const staticRoot = opts.staticDir ?? resolve(import.meta.dir, "../../../web-dist");
  app.get("*", async (c) => {
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(c.req.url).pathname);
    } catch {
      return c.notFound();
    }
    if (/^\/+(?:(?:api|hooks|rpc|ws)(?:\/|$)|health)/i.test(pathname) ||
        /(?:^|\/)\.|[\\\0]|%[a-f\d]{2}/i.test(pathname)) return c.notFound();
    const exact = await resolveSafeStaticFile(staticRoot, pathname);
    const asset = extname(pathname) || /^\/(?:assets|static|_build|_next)(?:\/|$)/.test(pathname);
    if (!exact && asset) return c.notFound();
    const filePath = exact ?? await resolveSafeStaticFile(staticRoot, "/index.html");
    if (!filePath) {
      return c.text("PiPa v3 Web 工作台尚未构建，请运行 bun run build:web", 404);
    }
    const mime = MIME_BY_EXT[extname(filePath).toLowerCase()] ?? "application/octet-stream";
    return new Response(Bun.file(filePath), {
      status: 200,
      headers: { "content-type": mime },
    });
  });

  return app;
}

/** 构造带全局 SSE (/api/events)、远端节点 (/ws/runner) 与静态 SPA 托管的完整 Bun.serve 处理器 */
export function createBunDaemonServer(
  orch: PipaLocalOrchestrator,
  opts: BunDaemonAppOptions = {},
): {
  app: Hono;
  hub: BunDaemonSseHub;
  fetch: (
    req: Request,
    server: Server<RunnerWsData>,
  ) => Promise<Response | undefined> | Response | undefined;
  websocket: WebSocketHandler<RunnerWsData>;
} {
  const hub = opts.sseHub ?? new BunDaemonSseHub(orch, { heartbeatIntervalMs: opts.heartbeatIntervalMs });

  orch.subscribeRealtime({
    onWorkflow: (frame) => hub.broadcastClient(frame),
    onBbWritten: (summary) => {
      hub.broadcastBbDelta(summary);
    },
    onGateCreated: (gate) => {
      hub.broadcastGateCreated(gate);
    },
    onGateResolved: (gate) => {
      hub.broadcastGateResolved(gate.id, gate.status);
    },
    onPush: (msg) => {
      hub.broadcastNotification(msg);
    },
    onConciergeState: (state) => {
      hub.broadcastConciergeState(state);
    },
  });

  const app = createBunDaemonApp(orch, { ...opts, sseHub: hub });

  const fetch = async (req: Request, server: Server<RunnerWsData>) => {
    const url = new URL(req.url);
    if (url.pathname === "/ws/runner") {
      const nodeId = opts.masterSecret && (await orch.nodes.authenticate(req));
      if (!nodeId) return new Response("无效节点凭证", { status: 401 });
      const data: RunnerWsData = { kind: "runner", nodeId };
      if (server.upgrade(req, { data })) return;
      return new Response("WebSocket Upgrade Required", { status: 426 });
    }
    return app.fetch(req);
  };

  const websocket: WebSocketHandler<RunnerWsData> = {
    open: (ws) => orch.nodes.open(ws),
    message: (ws, msg) => void orch.nodes.message(ws, msg),
    close: (ws) => orch.nodes.disconnect(ws),
  };

  return { app, hub, fetch, websocket };
}

export { BunDaemonSseHub, type SseHubOptions } from "./sse-hub.ts";
export type { RunnerWsData } from "./runner-hub.ts";
export { buildExportBundle, buildExportTarGz } from "./export.ts";
export { backupSqliteFile, backupSqliteOnline, type BackupResult } from "./backup.ts";

async function startDaemon() {
  const dataDir = process.env.PIPA_DATA_DIR || join(process.cwd(), ".pipa-v3-data");
  const port = Number(process.env.PIPA_PORT ?? 7421);
  const lock = acquireDataDirLock(dataDir, port);
  const piDir = join(dataDir, "pi");
  const sandboxDir = join(dataDir, "sandboxes");
  await mkdir(piDir, { recursive: true });
  await mkdir(sandboxDir, { recursive: true });

  const acpFile = process.env.PIPA_ACP_CONFIG;
  if (acpFile && !process.env.PIPA_MASTER_SECRET) throw new Error("启用 ACP 前请配置主密钥");
  const runnerOfflineAlertMin = Number(process.env.PIPA_RUNNER_OFFLINE_ALERT_MIN);
  const orch = await PipaLocalOrchestrator.open({
    acp: acpFile ? await parseAcpConfig(Bun.YAML.parse(await Bun.file(acpFile).text()), process.env) : undefined,
    dbPath: join(dataDir, "pipa.sqlite"),
    piDir,
    sandbox: new BunSandboxHost({ workspaceRoot: sandboxDir }),
    masterSecret: process.env.PIPA_MASTER_SECRET,
    watchOptions: {
      allowedHosts: parseAllowedHosts(process.env.PIPA_WATCH_ALLOWED_HOSTS),
    },
    runnerOfflineAlertMs:
      Number.isFinite(runnerOfflineAlertMin) && runnerOfflineAlertMin > 0
        ? runnerOfflineAlertMin * 60_000
        : undefined,
  });
  const srv = createBunDaemonServer(orch, {
    masterSecret: process.env.PIPA_MASTER_SECRET,
    feishuVerificationToken: process.env.PIPA_FEISHU_VERIFICATION_TOKEN,
    feishuEncryptKey: process.env.PIPA_FEISHU_ENCRYPT_KEY,
    dingtalkSecret: process.env.PIPA_DINGTALK_SECRET,
    telegramSecret: process.env.PIPA_TELEGRAM_SECRET,
    webhookSecret: process.env.PIPA_WEBHOOK_SECRET,
  });
  const timer = setInterval(() => {
    if (!orch.isDraining()) void orch.tickAlarms();
  }, 30_000);
  timer.unref?.();

  const host = process.env.PIPA_HOST || "127.0.0.1";
  const status = orch.getModelStatus();
  const server = Bun.serve<RunnerWsData>({
    hostname: host,
    port,
    // 全局 SSE 心跳为 22s，显式放宽 Bun 默认 10s idleTimeout 避免长连接被误断
    idleTimeout: 120,
    fetch: srv.fetch,
    websocket: srv.websocket,
  });
  lock.setPort(server.port ?? port);

  const drain = async (reload: boolean) => {
    orch.beginDrain();
    clearInterval(timer);
    srv.hub.close();
    const stopped = server.stop(reload);
    await orch.gracefulShutdown({ timeoutMs: Number(process.env.PIPA_SHUTDOWN_TIMEOUT_MS ?? 15_000) });
    if (reload) await stopped;
    lock.release();
  };
  const shutdown = async (sig: string) => {
    if (orch.isDraining()) return;
    console.log(`PiPa v3.5 received ${sig}, starting graceful shutdown...`);
    try {
      await drain(false);
      console.log("PiPa v3.5 graceful shutdown completed.");
      process.exit(0);
    } catch (err) {
      console.error("PiPa v3.5 shutdown error:", err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);

  console.log(
    `PiPa v3.5 daemon listening on http://${host}:${server.port ?? port} (healthz: /healthz, events: /api/events, runner: /ws/runner, export: /api/export, model: ${status.defaultModel})`,
  );
  return async () => {
    process.off("SIGTERM", shutdown);
    process.off("SIGINT", shutdown);
    await drain(true);
  };
}

if (import.meta.main) {
  try {
    if (process.execArgv.includes("--hot")) {
      // Bun 热重载保留进程、描述符和监听器。顺序排水旧实例，避免同进程重复调度或锁住自己。
      const hot = globalThis as { pipaHotCleanup?: ReturnType<typeof startDaemon> };
      const previous = hot.pipaHotCleanup;
      hot.pipaHotCleanup = previous ? previous.then(dispose => dispose()).then(startDaemon) : startDaemon();
      await hot.pipaHotCleanup;
    } else {
      await startDaemon();
    }
  } catch (err) {
    console.error("PiPa 启动失败", err instanceof Error ? err.message : "无法初始化守护进程");
    process.exit(1);
  }
}
