// 单机自托管 Bun HTTP 入口（仅绑回环地址，与 Cloudflare Worker 共享同一套 JSON-RPC 协议）
import type { RpcRequest, RpcResponse, ScheduleSpec } from "@pipa/protocol";
import { createScriptedTestModels } from "@pipa/runtime";
import { Hono } from "hono";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { PipaLocalOrchestrator } from "./orchestrator.ts";

export function createBunDaemonApp(orch: PipaLocalOrchestrator): Hono {
  const app = new Hono();

  app.get("/health", (c) => c.json({ ok: true, runtime: "bun-daemon", version: "2.0.0-alpha.0" }));

  app.post("/rpc", async (c) => {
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
  await mkdir(piDir, { recursive: true });
  const orch = await PipaLocalOrchestrator.open({
    dbPath: join(dataDir, "pipa.sqlite"),
    piDir,
    modelsForProject: () =>
      createScriptedTestModels(() => ({ text: "Pipa v2 单机 Bun Daemon 已就绪。" })),
  });
  const app = createBunDaemonApp(orch);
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
