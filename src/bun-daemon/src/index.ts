// 单机自托管 Bun HTTP + WebSocket 入口（仅绑回环地址，与 Cloudflare Worker 共享同一套 JSON-RPC 与 WS 协议）
import type {
  LlmApiProtocol,
  LlmProviderUpsertInput,
  RpcRequest,
  RpcResponse,
  ScheduleSpec,
} from "@pipa/protocol";
import { TeachRecorderService, verifyBearerAuth } from "@pipa/core";
import {
  ExternalIngressService,
  normalizeGenericWebhook,
  normalizeTelegramUpdate,
  verifyHmacSha256,
} from "@pipa/connectors";
import { BunSandboxHost } from "@pipa/platform/bun";
import { probeLlmProvider } from "@pipa/runtime";
import type { Server, WebSocketHandler } from "bun";
import { Hono } from "hono";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { PipaLocalOrchestrator } from "./orchestrator.ts";
import { BunDaemonWsHub, type DaemonWsData, WsEdgeHost } from "./ws-hub.ts";

export interface BunDaemonAppOptions {
  masterSecret?: string;
  telegramSecret?: string;
  webhookSecret?: string;
  defaultModelLabel?: string;
  hasRealModel?: boolean;
  fetchImpl?: typeof fetch;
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
    onDispatch: async (projectId, event, inboxUri) => {
      const unit = await orch.getOrOpenProject(projectId);
      await unit.runtime.enqueue({
        idempotencyKey: event.idempotencyKey ?? event.id,
        text: `[外部输入] 已落盘黑板条目 ${inboxUri}\n${JSON.stringify(event.payload)}`,
        triggerHeader: `${event.type} uri=${inboxUri}`,
        wait: false,
      });
    },
  });

  app.get("/health", (c) =>
    c.json({ ok: true, runtime: "bun-daemon", version: "2.0.0-alpha.0" }),
  );

  app.post("/rpc", async (c) => {
    if (!verifyBearerAuth(c.req.header("authorization"), opts.masterSecret)) {
      return c.json(
        { id: "", ok: false, error: { code: "UNAUTHORIZED", message: "无效鉴权令牌" } },
        401,
      );
    }
    const req = (await c.req.json()) as RpcRequest;
    const ok = (result: unknown) => c.json({ id: req.id, ok: true, result } satisfies RpcResponse);
    const fail = (code: string, message: string) =>
      c.json({ id: req.id, ok: false, error: { code, message } } satisfies RpcResponse, 400);
    const p = req.params ?? {};

    try {
      switch (req.method) {
        case "now.snapshot":
          return ok(await orch.workspace.nowSnapshot());
        case "projects.create":
          return ok(
            await orch.workspace.createProject({
              title: String(p.title ?? ""),
              slug: p.slug ? String(p.slug) : undefined,
              charterMd: p.charterMd ? String(p.charterMd) : undefined,
              updatedBy: "human",
            }),
          );
        case "projects.send": {
          const projectId = String(p.projectId ?? "personal-ops");
          const unit = await orch.getOrOpenProject(projectId);
          return ok(
            await unit.runtime.enqueue({
              idempotencyKey: req.clientMutationId ?? req.id,
              text: String(p.text ?? ""),
              triggerHeader: "human.msg",
              mode: p.mode === "steer" ? "steer" : "queue",
              wait: Boolean(p.wait),
            }),
          );
        }
        case "bb.get":
          return ok(await orch.bb.read(String(p.uri ?? "")));
        case "bb.put":
          return ok(
            await orch.bb.write({
              uri: String(p.uri ?? ""),
              body: String(p.body ?? ""),
              title: p.title ? String(p.title) : undefined,
              tags: Array.isArray(p.tags) ? (p.tags as string[]) : undefined,
              expectedRev: typeof p.expectedRev === "number" ? p.expectedRev : undefined,
              updatedBy: "human",
            }),
          );
        case "bb.search":
          return ok(
            await orch.bb.search({
              query: String(p.query ?? ""),
              tags: Array.isArray(p.tags) ? (p.tags as string[]) : undefined,
              prefix: p.prefix ? String(p.prefix) : undefined,
              limit: typeof p.limit === "number" ? p.limit : undefined,
            }),
          );
        case "bb.delta":
          return ok(await orch.bb.delta(Number(p.sinceBbSeq ?? 0), Number(p.limit ?? 100)));
        case "schedules.create": {
          const projectId = String(p.projectId ?? "personal-ops");
          const unit = await orch.getOrOpenProject(projectId);
          return ok(await unit.schedules.create(p.spec as ScheduleSpec, "human"));
        }
        case "gates.resolve":
          return ok(
            await orch.gates.resolve({
              gateId: String(p.gateId ?? ""),
              payloadHash: String(p.payloadHash ?? ""),
              decision: p.decision === "approved" ? "approved" : "rejected",
              resolution: p.resolution ? String(p.resolution) : undefined,
            }),
          );
        case "projects.list":
          return ok(await orch.workspace.listProjects());
        case "projects.messages": {
          const projectId = String(p.projectId ?? "personal-ops");
          const unit = await orch.getOrOpenProject(projectId);
          return ok({
            messages: await unit.runtime.listMessages(undefined, Number(p.limit ?? 50)),
          });
        }
        case "tasks.list":
          return ok(await orch.workspace.listTasks(p.projectId ? String(p.projectId) : undefined));
        case "tasks.create":
          return ok(
            await orch.workspace.createTask({
              projectId: String(p.projectId ?? "personal-ops"),
              title: String(p.title ?? ""),
              briefMd: p.briefMd ? String(p.briefMd) : undefined,
              updatedBy: "human",
            }),
          );
        case "tasks.update":
          return ok(
            await orch.workspace.updateTask(String(p.id ?? ""), {
              title: p.title ? String(p.title) : undefined,
              status: p.status as "open" | "running" | "waiting" | "done" | undefined,
            }),
          );
        case "schedules.list": {
          const snap = await orch.workspace.nowSnapshot();
          return ok(snap.activeSchedules);
        }
        case "schedules.toggle": {
          const projectId = String(p.projectId ?? "personal-ops");
          const unit = await orch.getOrOpenProject(projectId);
          return ok(
            await unit.schedules.setStatus(
              String(p.id ?? ""),
              p.status === "paused" || p.status === "cancelled" ? p.status : "active",
            ),
          );
        }
        case "schedules.runNow": {
          const projectId = String(p.projectId ?? "personal-ops");
          const unit = await orch.getOrOpenProject(projectId);
          return ok({ fired: await unit.schedules.onAlarm(Date.now()) });
        }
        case "gates.list":
          return ok(await orch.gates.listPending());
        case "edge.nodes":
          return ok({ nodes: await orch.listOnlineEdgeNodes() });
        case "llm.list":
          return ok(await orch.llmConfig.getSnapshot());
        case "llm.upsert": {
          const snap = await orch.llmConfig.upsert(p as unknown as LlmProviderUpsertInput);
          await orch.reloadLlmProviders();
          return ok(snap);
        }
        case "llm.delete": {
          const snap = await orch.llmConfig.delete(String(p.id ?? ""));
          await orch.reloadLlmProviders();
          return ok(snap);
        }
        case "llm.setDefault": {
          const snap = await orch.llmConfig.setDefault(
            String(p.providerId ?? ""),
            p.model ? String(p.model) : undefined,
          );
          await orch.reloadLlmProviders();
          return ok(snap);
        }
        case "llm.test": {
          let apiKey = typeof p.apiKey === "string" ? p.apiKey : "";
          if (!apiKey && p.id) {
            const stored = await orch.llmConfig.getStored(String(p.id));
            apiKey = stored?.apiKey ?? "";
          }
          return ok(
            await probeLlmProvider(
              {
                protocol: (p.protocol as LlmApiProtocol) ?? "openai-completions",
                baseUrl: String(p.baseUrl ?? ""),
                apiKey,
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
            version: "2.0.0-alpha.0",
            defaultModel: opts.defaultModelLabel ?? modelStatus.defaultModel,
            hasRealModel: opts.hasRealModel ?? modelStatus.hasRealModel,
            onlineEdgeNodes: await orch.listOnlineEdgeNodes(),
          });
        }
        case "live.session":
          return ok({
            available: false,
            streamConnected: false,
            sandboxId: String(p.sandboxId ?? "local"),
            mode: "unconfigured",
            note: "当前为单机模式，尚未接入远端 WebRTC 实时浏览器流；Teach-a-Task 轨迹录制可正常使用。",
          });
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
      return fail("RPC_ERROR", err instanceof Error ? err.message : String(err));
    }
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

  return app;
}

/** 构造带真实 WebSocket（/ws 客户端实时流 + /edge/ws 反向隧道）的完整 Bun.serve 处理器 */
export function createBunDaemonServer(
  orch: PipaLocalOrchestrator,
  opts: BunDaemonAppOptions = {},
): {
  app: Hono;
  hub: BunDaemonWsHub;
  fetch: (req: Request, server: Server<DaemonWsData>) => Promise<Response | undefined> | Response | undefined;
  websocket: WebSocketHandler<DaemonWsData>;
} {
  const edgeHost = new WsEdgeHost();
  orch.setEdgeHost(edgeHost);
  const hub = new BunDaemonWsHub(orch, edgeHost);

  orch.subscribeRealtime({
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
  });

  const app = createBunDaemonApp(orch, opts);

  const fetch = (req: Request, server: Server<DaemonWsData>) => {
    const url = new URL(req.url);
    if (url.pathname === "/ws" || url.pathname === "/edge/ws") {
      const token =
        req.headers.get("authorization") ??
        (url.searchParams.get("token") ? `Bearer ${url.searchParams.get("token")}` : null);
      if (!verifyBearerAuth(token, opts.masterSecret)) {
        return Response.json(
          { ok: false, error: { code: "UNAUTHORIZED", message: "无效鉴权令牌" } },
          { status: 401 },
        );
      }
      const data: DaemonWsData =
        url.pathname === "/edge/ws"
          ? { kind: "edge", nodeId: url.searchParams.get("nodeId") ?? "default" }
          : { kind: "client", watches: new Map(), seq: 0 };
      const upgraded = server.upgrade(req, { data });
      if (upgraded) return undefined;
      return new Response("WebSocket Upgrade Required", { status: 426 });
    }
    return app.fetch(req);
  };

  const websocket: WebSocketHandler<DaemonWsData> = {
    open: (ws) => hub.onOpen(ws),
    message: (ws, msg) => {
      void hub.onMessage(ws, msg);
    },
    close: (ws) => hub.onClose(ws),
  };

  return { app, hub, fetch, websocket };
}

export { BunDaemonWsHub, WsEdgeHost, type DaemonWsData } from "./ws-hub.ts";

if (import.meta.main) {
  const dataDir = process.env.PIPA_DATA_DIR || join(process.cwd(), ".pipa-v2-data");
  const piDir = join(dataDir, "pi");
  const sandboxDir = join(dataDir, "sandboxes");
  await mkdir(piDir, { recursive: true });
  await mkdir(sandboxDir, { recursive: true });

  // 零环境变量开箱即用：LLM 供应商、端点、协议、密钥与模型全部在产品界面中配置并热生效
  const orch = await PipaLocalOrchestrator.open({
    dbPath: join(dataDir, "pipa.sqlite"),
    piDir,
    sandbox: new BunSandboxHost({ workspaceRoot: sandboxDir }),
    masterSecret: process.env.PIPA_MASTER_SECRET,
  });
  const srv = createBunDaemonServer(orch, {
    masterSecret: process.env.PIPA_MASTER_SECRET,
    telegramSecret: process.env.PIPA_TELEGRAM_SECRET,
    webhookSecret: process.env.PIPA_WEBHOOK_SECRET,
  });
  const timer = setInterval(() => {
    void orch.tickAlarms();
  }, 30_000);
  timer.unref?.();

  const port = Number(process.env.PIPA_PORT ?? 7421);
  const status = orch.getModelStatus();
  Bun.serve<DaemonWsData>({
    hostname: "127.0.0.1",
    port,
    fetch: srv.fetch,
    websocket: srv.websocket,
  });
  console.log(
    `pipa v2 bun-daemon listening on http://127.0.0.1:${port} (ws: /ws, edge: /edge/ws, model: ${status.defaultModel})`,
  );
}
