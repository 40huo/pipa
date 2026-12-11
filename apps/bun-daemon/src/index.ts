// 单机自托管 Bun HTTP 入口（仅绑回环地址，与 Cloudflare Worker 共享同一套 JSON-RPC 协议）
import type { RpcRequest, RpcResponse, ScheduleSpec } from "@pipa/protocol";
import { TeachRecorderService, verifyBearerAuth } from "@pipa/core";
import { BunSandboxHost } from "@pipa/platform/bun";
import {
  createRuntimeModels,
  createScriptedTestModels,
  FAKE_MODEL_REF,
  hasConfiguredModelKey,
  parseModelRef,
} from "@pipa/runtime";
import { Hono } from "hono";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { PipaLocalOrchestrator } from "./orchestrator.ts";

export function createBunDaemonApp(
  orch: PipaLocalOrchestrator,
  opts: { masterSecret?: string } = {},
): Hono {
  const app = new Hono();

  app.get("/health", (c) => c.json({ ok: true, runtime: "bun-daemon", version: "2.0.0-alpha.0" }));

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
          return ok({ messages: await unit.runtime.listMessages(undefined, Number(p.limit ?? 50)) });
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
        case "live.session":
          return ok({ available: true, sandboxId: String(p.sandboxId ?? "local"), mode: "local" });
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

  return app;
}

if (import.meta.main) {
  const dataDir = join(process.cwd(), ".pipa-v2-data");
  const piDir = join(dataDir, "pi");
  const sandboxDir = join(dataDir, "sandboxes");
  await mkdir(piDir, { recursive: true });
  await mkdir(sandboxDir, { recursive: true });

  const envMap = {
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    CLOUDFLARE_AI_GATEWAY_API_KEY: process.env.CLOUDFLARE_AI_GATEWAY_API_KEY,
    CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_AI_GATEWAY_ID: process.env.CLOUDFLARE_AI_GATEWAY_ID,
  };
  const useReal = hasConfiguredModelKey(envMap);
  const models = useReal
    ? createRuntimeModels(envMap)
    : createScriptedTestModels(() => ({
        text: "Pipa v2 单机 Bun Daemon 已就绪（未配置模型 API Key，当前为本地回显模式）。",
      }));
  const defaultModel = useReal
    ? parseModelRef(process.env.PIPA_MODEL ?? "anthropic/claude-sonnet-4-5")
    : FAKE_MODEL_REF;

  const orch = await PipaLocalOrchestrator.open({
    dbPath: join(dataDir, "pipa.sqlite"),
    piDir,
    sandbox: new BunSandboxHost({ workspaceRoot: sandboxDir }),
    defaultModel,
    modelsForProject: () => models,
  });
  const app = createBunDaemonApp(orch, { masterSecret: process.env.PIPA_MASTER_SECRET });
  const timer = setInterval(() => {
    void orch.tickAlarms();
  }, 30_000);
  timer.unref?.();

  Bun.serve({
    hostname: "127.0.0.1",
    port: 7421,
    fetch: app.fetch,
  });
  console.log("pipa v2 bun-daemon listening on http://127.0.0.1:7421");
}
