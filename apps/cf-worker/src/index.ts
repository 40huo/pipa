// Pipa v2 Cloudflare Serverless 主入口：HTTP JSON-RPC + Hibernating WS + UserHubDO + ProjectDO
import type {
  LlmApiProtocol,
  LlmProviderUpsertInput,
  RpcRequest,
  RpcResponse,
  ScheduleSpec,
} from "@pipa/protocol";
import { D1UnifiedDB } from "@pipa/platform/cloudflare";
import {
  ActionGateService,
  applyCoreMigrations,
  LlmConfigService,
  TeachRecorderService,
  UnifiedBlackboard,
  verifyBearerAuth,
  WorkspaceService,
} from "@pipa/core";
import {
  ExternalIngressService,
  normalizeGenericWebhook,
  normalizeTelegramUpdate,
  verifyHmacSha256,
} from "@pipa/connectors";
import { probeLlmProvider } from "@pipa/runtime";
import { Hono } from "hono";
import type { Env } from "./env.ts";
export { ProjectDO } from "./do/project-do.ts";
export { UserHubDO } from "./do/user-hub-do.ts";

const app = new Hono<{ Bindings: Env }>();

app.get("/health", (c) => c.json({ ok: true, runtime: "cloudflare-workers", version: "2.0.0-alpha.0" }));

app.get("/ws", async (c) => {
  const token = c.req.header("authorization") ?? (c.req.query("token") ? `Bearer ${c.req.query("token")}` : null);
  if (!verifyBearerAuth(token, c.env.MASTER_SECRET)) {
    return c.json({ ok: false, error: { code: "UNAUTHORIZED", message: "无效鉴权令牌" } }, 401);
  }
  const hubId = c.env.USER_HUB.idFromName("default");
  const hub = c.env.USER_HUB.get(hubId);
  return hub.fetch(c.req.raw as unknown as import("@cloudflare/workers-types").Request) as unknown as Promise<Response>;
});

app.post("/rpc", async (c) => {
  if (!verifyBearerAuth(c.req.header("authorization"), c.env.MASTER_SECRET)) {
    return c.json({ id: "", ok: false, error: { code: "UNAUTHORIZED", message: "无效鉴权令牌" } }, 401);
  }
  const req = (await c.req.json()) as RpcRequest;
  const db = new D1UnifiedDB(c.env.USER_D1);
  await applyCoreMigrations(db);

  const bb = new UnifiedBlackboard(db, {
    onEvent: async (event, matched) => {
      const hubId = c.env.USER_HUB.idFromName("default");
      const hub = c.env.USER_HUB.get(hubId);
      await hub.fetch("https://hub.internal/internal/fanout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event, subscriptions: matched }),
      });
    },
  });
  const workspace = new WorkspaceService(db, bb);
  const gates = new ActionGateService(db);
  const llmConfig = new LlmConfigService(db, { encryptionSecret: c.env.MASTER_SECRET });

  const ok = (result: unknown) => c.json({ id: req.id, ok: true, result } satisfies RpcResponse);
  const fail = (code: string, message: string) =>
    c.json({ id: req.id, ok: false, error: { code, message } } satisfies RpcResponse, 400);

  const p = req.params ?? {};

  try {
    switch (req.method) {
      case "now.snapshot": {
        await workspace.ensureEvergreenProject();
        return ok(await workspace.nowSnapshot());
      }
      case "projects.create": {
        const proj = await workspace.createProject({
          title: String(p.title ?? ""),
          slug: p.slug ? String(p.slug) : undefined,
          charterMd: p.charterMd ? String(p.charterMd) : undefined,
          updatedBy: "human",
        });
        return ok(proj);
      }
      case "projects.send": {
        const projectId = String(p.projectId ?? "personal-ops");
        const stub = c.env.PROJECT_DO.get(c.env.PROJECT_DO.idFromName(projectId));
        const res = await stub.fetch("https://project.internal/internal/message", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            projectId,
            text: String(p.text ?? ""),
            idempotencyKey: req.clientMutationId ?? req.id,
            mode: p.mode === "steer" ? "steer" : "queue",
          }),
        });
        return ok(await res.json());
      }
      case "bb.get": {
        return ok(await bb.read(String(p.uri ?? "")));
      }
      case "bb.put": {
        return ok(
          await bb.write({
            uri: String(p.uri ?? ""),
            body: String(p.body ?? ""),
            title: p.title ? String(p.title) : undefined,
            tags: Array.isArray(p.tags) ? (p.tags as string[]) : undefined,
            expectedRev: typeof p.expectedRev === "number" ? p.expectedRev : undefined,
            updatedBy: "human",
          }),
        );
      }
      case "bb.search": {
        return ok(
          await bb.search({
            query: String(p.query ?? ""),
            tags: Array.isArray(p.tags) ? (p.tags as string[]) : undefined,
            prefix: p.prefix ? String(p.prefix) : undefined,
            limit: typeof p.limit === "number" ? p.limit : undefined,
          }),
        );
      }
      case "bb.delta": {
        return ok(await bb.delta(Number(p.sinceBbSeq ?? 0), Number(p.limit ?? 100)));
      }
      case "schedules.create": {
        const projectId = String(p.projectId ?? "personal-ops");
        const stub = c.env.PROJECT_DO.get(c.env.PROJECT_DO.idFromName(projectId));
        const res = await stub.fetch("https://project.internal/internal/schedule", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            projectId,
            spec: p.spec as ScheduleSpec,
            createdBy: "human",
          }),
        });
        return ok(await res.json());
      }
      case "gates.resolve": {
        const { gate, verifiedPayload } = await gates.resolve({
          gateId: String(p.gateId ?? ""),
          payloadHash: String(p.payloadHash ?? ""),
          decision: p.decision === "approved" ? "approved" : "rejected",
          resolution: p.resolution ? String(p.resolution) : undefined,
        });
        if (gate.taskId) {
          const stub = c.env.PROJECT_DO.get(c.env.PROJECT_DO.idFromName(gate.projectId));
          await stub.fetch("https://project.internal/internal/gate-signal", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              projectId: gate.projectId,
              taskId: gate.taskId,
              gateId: gate.id,
              decision: gate.status,
              verifiedPayload,
              resolution: gate.resolution ?? undefined,
            }),
          });
        }
        const hub = c.env.USER_HUB.get(c.env.USER_HUB.idFromName("default"));
        await hub.fetch("https://hub.internal/internal/gate-event", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "resolved", gateId: gate.id, status: gate.status }),
        });
        return ok({ gate });
      }
      case "projects.list": {
        return ok(await workspace.listProjects());
      }
      case "projects.messages": {
        const projectId = String(p.projectId ?? "personal-ops");
        const limit = Number(p.limit ?? 50);
        const stub = c.env.PROJECT_DO.get(c.env.PROJECT_DO.idFromName(projectId));
        const res = await stub.fetch(
          `https://project.internal/internal/messages?projectId=${encodeURIComponent(projectId)}&limit=${limit}`,
        );
        return ok(await res.json());
      }
      case "tasks.list": {
        return ok(await workspace.listTasks(p.projectId ? String(p.projectId) : undefined));
      }
      case "tasks.create": {
        return ok(
          await workspace.createTask({
            projectId: String(p.projectId ?? "personal-ops"),
            title: String(p.title ?? ""),
            briefMd: p.briefMd ? String(p.briefMd) : undefined,
            updatedBy: "human",
          }),
        );
      }
      case "tasks.update": {
        return ok(
          await workspace.updateTask(String(p.id ?? ""), {
            title: p.title ? String(p.title) : undefined,
            status: p.status as "open" | "running" | "waiting" | "done" | undefined,
          }),
        );
      }
      case "schedules.list": {
        const snap = await workspace.nowSnapshot();
        return ok(snap.activeSchedules);
      }
      case "schedules.toggle": {
        const projectId = String(p.projectId ?? "personal-ops");
        const stub = c.env.PROJECT_DO.get(c.env.PROJECT_DO.idFromName(projectId));
        const res = await stub.fetch("https://project.internal/internal/schedule/toggle", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            projectId,
            id: String(p.id ?? ""),
            status: p.status === "paused" || p.status === "cancelled" ? p.status : "active",
          }),
        });
        return ok(await res.json());
      }
      case "gates.list": {
        return ok(await gates.listPending());
      }
      case "edge.nodes": {
        const hub = c.env.USER_HUB.get(c.env.USER_HUB.idFromName("default"));
        const res = await hub.fetch("https://hub.internal/internal/edge-nodes");
        return ok(await res.json());
      }
      case "llm.list": {
        return ok(await llmConfig.getSnapshot());
      }
      case "llm.upsert": {
        return ok(await llmConfig.upsert(p as unknown as LlmProviderUpsertInput));
      }
      case "llm.delete": {
        return ok(await llmConfig.delete(String(p.id ?? "")));
      }
      case "llm.setDefault": {
        return ok(
          await llmConfig.setDefault(
            String(p.providerId ?? ""),
            p.model ? String(p.model) : undefined,
          ),
        );
      }
      case "llm.test": {
        let apiKey = typeof p.apiKey === "string" ? p.apiKey : "";
        if (!apiKey && p.id) {
          const stored = await llmConfig.getStored(String(p.id));
          apiKey = stored?.apiKey ?? "";
        }
        return ok(
          await probeLlmProvider({
            protocol: (p.protocol as LlmApiProtocol) ?? "openai-completions",
            baseUrl: String(p.baseUrl ?? ""),
            apiKey,
            model: p.model ? String(p.model) : undefined,
          }),
        );
      }
      case "settings.info": {
        const hub = c.env.USER_HUB.get(c.env.USER_HUB.idFromName("default"));
        const res = await hub.fetch("https://hub.internal/internal/edge-nodes");
        const data = (await res.json()) as { nodes?: string[] };
        const llmSnap = await llmConfig.getSnapshot();
        const activeProv = llmSnap.providers.find((x) => x.id === llmSnap.activeProviderId);
        return ok({
          runtime: "cloudflare-workers",
          version: "2.0.0-alpha.0",
          defaultModel: activeProv
            ? `${activeProv.name} / ${activeProv.defaultModel}`
            : "未配置模型",
          hasRealModel: Boolean(activeProv),
          onlineEdgeNodes: data.nodes ?? [],
        });
      }
      case "live.session": {
        const hasRunner = Boolean(c.env.SANDBOX_RUNNER);
        return ok({
          available: hasRunner,
          streamConnected: false,
          sandboxId: String(p.sandboxId ?? "default"),
          mode: hasRunner ? "webrtc" : "unconfigured",
          note: hasRunner
            ? "已绑定沙箱容器，等待建立 WebRTC 实时画面会话。"
            : "尚未绑定 Cloudflare Sandbox 容器，当前仅可使用 Teach-a-Task 轨迹录制。",
        });
      }
      case "teach.start": {
        const teach = new TeachRecorderService(bb);
        return ok(
          await teach.start({
            title: String(p.title ?? "新示教技能"),
            projectId: String(p.projectId ?? "personal-ops"),
          }),
        );
      }
      case "teach.step": {
        const teach = new TeachRecorderService(bb);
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
        const teach = new TeachRecorderService(bb);
        const projectId = String(p.projectId ?? "personal-ops");
        const plan = teach.buildDistillPrompt({
          traceUri: String(p.traceUri ?? ""),
          title: String(p.title ?? "新示教技能"),
          skillSlug: p.skillSlug ? String(p.skillSlug) : undefined,
        });
        const stub = c.env.PROJECT_DO.get(c.env.PROJECT_DO.idFromName(projectId));
        await stub.fetch("https://project.internal/internal/message", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            projectId,
            text: plan.prompt,
            idempotencyKey: req.clientMutationId ?? req.id,
          }),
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

app.get("/edge/ws", async (c) => {
  const token =
    c.req.header("authorization") ??
    (c.req.query("token") ? `Bearer ${c.req.query("token")}` : null);
  if (!verifyBearerAuth(token, c.env.MASTER_SECRET)) {
    return c.json({ ok: false, error: { code: "UNAUTHORIZED", message: "无效 Edge 令牌" } }, 401);
  }
  const hubId = c.env.USER_HUB.idFromName("default");
  const hub = c.env.USER_HUB.get(hubId);
  return hub.fetch(c.req.raw as unknown as import("@cloudflare/workers-types").Request) as unknown as Promise<Response>;
});

async function buildIngress(env: Env): Promise<ExternalIngressService> {
  const db = new D1UnifiedDB(env.USER_D1);
  await applyCoreMigrations(db);
  const bb = new UnifiedBlackboard(db, {
    onEvent: async (event, matched) => {
      const hub = env.USER_HUB.get(env.USER_HUB.idFromName("default"));
      await hub.fetch("https://hub.internal/internal/fanout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event, subscriptions: matched }),
      });
    },
  });
  const workspace = new WorkspaceService(db, bb);
  return new ExternalIngressService({
    db,
    bb,
    workspace,
    onDispatch: async (projectId, event, inboxUri) => {
      const stub = env.PROJECT_DO.get(env.PROJECT_DO.idFromName(projectId));
      await stub.fetch("https://project.internal/internal/event", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId,
          event,
          reason: `收到外部输入（${inboxUri}）`,
        }),
      });
    },
  });
}

app.post("/hooks/telegram", async (c) => {
  if (c.env.TELEGRAM_SECRET) {
    const hdr = c.req.header("x-telegram-bot-api-secret-token");
    if (hdr !== c.env.TELEGRAM_SECRET) {
      return c.json({ ok: false, error: "INVALID_TELEGRAM_SECRET" }, 401);
    }
  }
  const payload = await c.req.json();
  const signal = normalizeTelegramUpdate(payload);
  if (!signal) return c.json({ ok: true, ignored: true });
  const ingress = await buildIngress(c.env);
  return c.json({ ok: true, ...(await ingress.ingestSignal(signal)) });
});

app.post("/hooks/:source", async (c) => {
  const source = c.req.param("source");
  const rawBody = await c.req.text();
  if (c.env.WEBHOOK_SECRET) {
    const sig = c.req.header("x-hub-signature-256") ?? c.req.header("x-pipa-signature");
    if (!(await verifyHmacSha256(rawBody, sig, c.env.WEBHOOK_SECRET))) {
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
  const ingress = await buildIngress(c.env);
  return c.json({ ok: true, ...(await ingress.ingestSignal(signal)) });
});

export default {
  fetch: app.fetch,
  /** Cloudflare Email Workers 原生入口：零自建 SMTP 拥有无限专属项目邮箱 */
  async email(
    message: { from: string; to: string; raw: ReadableStream<Uint8Array> },
    env: Env,
  ): Promise<void> {
    const rawText = await new Response(message.raw).text();
    const ingress = await buildIngress(env);
    await ingress.ingestRawEmail(rawText, { from: message.from, to: message.to });
  },
};
