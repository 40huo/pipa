import http from "node:http";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { Audit } from "../src/audit.ts";
import { Bus } from "../src/bus.ts";
import { Clock } from "../src/clock.ts";
import type { Config } from "../src/config.ts";
import type { ConnectorDef } from "../src/connectors.ts";
import { Store } from "../src/state.ts";
import { createNote, taskPath } from "../src/vault.ts";
import { startServer, type ServerDeps } from "../src/web/server.ts";

// Web 边界（W 组）：令牌、Host/Origin、路径越界、未 setup 快照。
// node:http 而不是 fetch：fetch 会忽略自定义 Host 头，测不了防护。

const TOKEN = "test-token";
const servers: ReturnType<typeof startServer>[] = [];
let lastAudit: Audit;
const roots: string[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});

function freePort(): number {
  const sock = net.createServer();
  sock.listen(0, "127.0.0.1");
  const { port } = sock.address() as net.AddressInfo;
  sock.close();
  return port;
}

/** 起一个隔离实例。noVault 时模拟首次启动、还没做过 setup；seed 往 vault 里放任务笔记。 */
function serve(o: { noVault?: boolean; webDist?: string; seed?: (vault: string) => void; connector?: ConnectorDef } = {}): number {
  const dir = `/tmp/pipa-web-test-${crypto.randomUUID().slice(0, 8)}`;
  mkdirSync(join(dir, "50-Tasks"), { recursive: true });
  roots.push(dir);
  o.seed?.(dir);
  const bus = new Bus();
  const clock = new Clock("UTC");
  lastAudit = new Audit(dir, clock);
  const config: Config = {
    vault: o.noVault ? undefined : dir,
    timezone: "UTC",
    host: "127.0.0.1",
    port: freePort(),
    maxWorkers: 1,
    token: TOKEN,
  };
  const deps: ServerDeps = {
    config,
    clock,
    bus,
    store: new Store(join(dir, "state.json"), bus),
    audit: lastAudit,
    kernel: () => undefined,
    scheduler: () => undefined,
    connectors: () => ({ list: o.connector ? [o.connector] : [] }),
    onSetup: async () => {},
    webDist: o.webDist,
  };
  servers.push(startServer(deps));
  return config.port;
}

function get(port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path, headers }, (res) => {
      let body = "";
      res.on("data", (chunk: Buffer) => (body += chunk.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
  });
}

describe("Web 边界", () => {
  test("W-1 令牌不对是 401", async () => {
    const port = serve();
    expect((await get(port, "/api/state", { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await get(port, "/api/state")).status).toBe(401);
    expect((await get(port, "/api/state", { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
  });

  test("W-2 Host 不在白名单是 403", async () => {
    const port = serve();
    const r = await get(port, "/api/state", { host: "evil.example:7420", authorization: `Bearer ${TOKEN}` });
    expect(r.status).toBe(403);
  });

  test("W-3 跨源 Origin 是 403", async () => {
    const port = serve();
    const r = await get(port, "/api/state", { origin: "http://evil.example", authorization: `Bearer ${TOKEN}` });
    expect(r.status).toBe(403);
    for (const malformed of ["null", "not-a-url", "://bad"]) {
      const bad = await get(port, "/api/state", { origin: malformed, authorization: `Bearer ${TOKEN}` });
      expect(bad.status).toBe(403);
    }
  });

  test("W-4 artifacts 路径 %2F 编码逃逸是 400，文案直接可读", async () => {
    const port = serve();
    // 裸 ../ 在 URL 解析时就被规范化、到不了路由；%2F 编码才会到达 handler，Hono 解码后变成 ../。
    const r = await get(port, "/api/tasks/T-20261125-01/artifacts/..%2F..%2Fsecret.txt", { authorization: `Bearer ${TOKEN}` });
    expect(r.status).toBe(400);
    expect(r.body).toContain("路径越界");
  });

  test("W-5 静态路径 ..%2F 解码后逃逸，落到 SPA 壳，不泄文件", async () => {
    // 注入一个隔离的 web-dist（套在临时父目录里，绝不对 /tmp 本身做删除）：里面有壳，外面有想偷的文件；逃逸必须落回壳。
    const parent = `/tmp/pipa-web-static-test-${crypto.randomUUID().slice(0, 8)}`;
    const webDist = join(parent, "web-dist");
    mkdirSync(webDist, { recursive: true });
    await Bun.write(join(webDist, "_shell.html"), "<!doctype html><title>shell-marker</title>");
    await Bun.write(join(parent, "leak-secret.txt"), "ROOT-SECRET");
    roots.push(parent);
    const port = serve({ webDist });
    const r = await get(port, "/..%2Fleak-secret.txt");
    expect(r.status).toBe(200);
    expect(r.body).toContain("shell-marker");
    expect(r.body).not.toContain("ROOT-SECRET");
  });

  test("W-9 产物只走鉴权下载，保留中文文件名，不执行 HTML", async () => {
    const id = "T-20261125-01";
    const filename = "报告 #1.html";
    const port = serve({ seed(vault) {
      const folder = join(vault, "50-Tasks", "artifacts", id, "nested");
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, filename), "<h1>产物</h1>");
    } });
    const url = `http://127.0.0.1:${port}/api/tasks/${id}/artifacts/nested/${encodeURIComponent(filename)}`;
    expect((await fetch(url)).status).toBe(401);
    const response = await fetch(url, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("content-disposition")).toBe(`attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
    expect(await response.text()).toBe("<h1>产物</h1>");
    expect((await fetch(url.replace(/\/[^/]+$/, "/missing"), { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(404);
  });

  test("W-10 不提供符号链接形式的产物目录", async () => {
    const id = "T-20261125-01";
    const port = serve({ seed(vault) {
      const root = join(vault, "50-Tasks", "artifacts");
      mkdirSync(root);
      mkdirSync(join(vault, "other"));
      writeFileSync(join(vault, "other", "note.txt"), "not an artifact");
      symlinkSync(join(vault, "other"), join(root, id));
    } });
    const r = await get(port, `/api/tasks/${id}/artifacts/note.txt`, { authorization: `Bearer ${TOKEN}` });
    expect(r.status).toBe(400);
    expect(r.body).not.toContain("not an artifact");
  });

  test("W-11 没有显式授权的连接器不能从 Web 启动", async () => {
    const port = serve({ connector: { id: "fixture", run: "exit 1", map: { id: "id", title: "title" } } });
    const base = `http://127.0.0.1:${port}/api`;
    const headers = { authorization: `Bearer ${TOKEN}` };
    const state = await (await fetch(`${base}/state`, { headers })).json() as { connectors: { health: { skipped: string } }[] };
    expect(state.connectors[0].health.skipped).toContain("未在本机授权");
    expect((await fetch(`${base}/connectors/fixture/run`, { method: "POST", headers })).status).toBe(400);
  });

  test("W-6 未 setup 时 /api/state 给 setup 快照，不炸", async () => {
    const port = serve({ noVault: true });
    const r = await get(port, "/api/state", { authorization: `Bearer ${TOKEN}` });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).setup).toBe(true);
  });

  test("W-7 /api/state 把任务在等谁（blocked_by）带出来；没在等谁的不带这个字段", async () => {
    const port = serve({
      seed: (vault) => {
        createNote(taskPath(vault, "T-20261125-01"), { type: "task", id: "T-20261125-01", title: "等人的", status: "blocked", blocked_by: ["T-20261125-02"] }, "## 摘要\n");
        createNote(taskPath(vault, "T-20261125-02"), { type: "task", id: "T-20261125-02", title: "被等的", status: "running" }, "## 摘要\n");
      },
    });
    const r = await get(port, "/api/state", { authorization: `Bearer ${TOKEN}` });
    const tasks = JSON.parse(r.body).tasks as { id: string; blockedBy?: string[] }[];
    expect(tasks.find((t) => t.id === "T-20261125-01")!.blockedBy).toEqual(["T-20261125-02"]);
    expect("blockedBy" in tasks.find((t) => t.id === "T-20261125-02")!).toBe(false);
  });

  test("W-8 /api/audit 要令牌；返回最近的事件，新的在后；limit 不合法时退回默认", async () => {
    const port = serve();
    lastAudit.add("human", "task.status", { taskId: "T-20261125-01", from: "ready", to: "done" });
    lastAudit.add("router", "bash", { command: "ls" });
    expect((await get(port, "/api/audit")).status).toBe(401);
    const one = await get(port, "/api/audit?limit=1", { authorization: `Bearer ${TOKEN}` });
    expect(one.status).toBe(200);
    expect(JSON.parse(one.body).events).toEqual([{ command: "ls", t: expect.any(String), actor: "router", action: "bash" }]);
    for (const limit of ["abc", "-5", "99999"]) {
      const r = await get(port, `/api/audit?limit=${limit}`, { authorization: `Bearer ${TOKEN}` });
      expect(r.status).toBe(200);
      expect(JSON.parse(r.body).events.length).toBe(limit === "-5" ? 1 : 2);
    }
  });

  test("W-12 /api/roles 需要令牌；未启动内核时返回 400 可读提示", async () => {
    const port = serve();
    expect((await get(port, "/api/roles")).status).toBe(401);
    const unready = await get(port, "/api/roles", { authorization: `Bearer ${TOKEN}` });
    expect(unready.status).toBe(400);
    expect(unready.body).toContain("内核还没有就绪");
    const putRes = await fetch(`http://127.0.0.1:${port}/api/roles/demo`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "demo" }),
    });
    expect(putRes.status).toBe(401);
  });

  test("W-13 内核未启动时 /api/tasks/:id 的 running 为 false（即使账本残留 running）", async () => {
    const id = "T-20261125-01";
    const port = serve({
      seed(vault) {
        createNote(taskPath(vault, id), { type: "task", id, title: "旧任务", status: "running" }, "## 摘要\n");
        writeFileSync(join(vault, "state.json"), JSON.stringify({
          router: {},
          decisions: [],
          assignments: [{ id: "A-stale", taskId: id, role: "generalist", status: "running", createdAt: "2026-11-25T09:00:00" }],
          runs: {},
          missed: {},
          disabled: [],
          connectors: {},
          poisonedSessions: [],
        }));
      },
    });
    // serve() 里未调用 store.load()，这里用单独起服确保 store 读入残留 running 派工。
    const dir = `/tmp/pipa-web-test-${crypto.randomUUID().slice(0, 8)}`;
    mkdirSync(join(dir, "50-Tasks"), { recursive: true });
    roots.push(dir);
    createNote(taskPath(dir, id), { type: "task", id, title: "旧任务", status: "running" }, "## 摘要\n");
    const bus = new Bus();
    const clock = new Clock("UTC");
    const store = new Store(join(dir, "state.json"), bus);
    store.update((s) => {
      s.assignments.push({ id: "A-stale", taskId: id, role: "generalist", status: "running", createdAt: clock.stamp() });
    });
    const p2 = freePort();
    servers.push(startServer({
      config: { vault: dir, timezone: "UTC", host: "127.0.0.1", port: p2, maxWorkers: 1, token: TOKEN },
      clock,
      bus,
      store,
      audit: new Audit(dir, clock),
      kernel: () => undefined,
      scheduler: () => undefined,
      connectors: () => ({ list: [] }),
      onSetup: async () => {},
    }));
    const r = await get(p2, `/api/tasks/${id}`, { authorization: `Bearer ${TOKEN}` });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).running).toBe(false);
    // 确保首个实例也正常响应。
    expect((await get(port, `/api/tasks/${id}`, { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
  });

  test("W-14 /api/tasks/:id/options 与 /api/router/rotate 均需令牌，内核未就绪返回 400", async () => {
    const port = serve();
    const base = `http://127.0.0.1:${port}/api`;
    expect((await fetch(`${base}/tasks/T-20261125-01/options`, { method: "POST", body: JSON.stringify({ allowWorkerDone: true }) })).status).toBe(401);
    expect((await fetch(`${base}/router/rotate`, { method: "POST" })).status).toBe(401);
    const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
    const optRes = await fetch(`${base}/tasks/T-20261125-01/options`, { method: "POST", headers, body: JSON.stringify({ allowWorkerDone: true }) });
    expect(optRes.status).toBe(400);
    expect(await optRes.text()).toContain("内核还没有就绪");
    const rotRes = await fetch(`${base}/router/rotate`, { method: "POST", headers });
    expect(rotRes.status).toBe(400);
    expect(await rotRes.text()).toContain("内核还没有就绪");
  });

  test("W-15 提案审阅、规则保存、连接器授权与推送通道配置接口均受令牌保护并正常落盘", async () => {
    const dir = `/tmp/pipa-web-p3-${crypto.randomUUID().slice(0, 8)}`;
    mkdirSync(join(dir, "50-Tasks"), { recursive: true });
    mkdirSync(join(dir, "90-Meta", "proposals"), { recursive: true });
    writeFileSync(join(dir, "90-Meta", "runbook.md"), "# 旧 runbook\n");
    writeFileSync(join(dir, "90-Meta", "proposals", "p1.md"), "# 提案一\n\n改 runbook\n");
    roots.push(dir);

    const bus = new Bus();
    const clock = new Clock("UTC");
    const config: Config = { vault: dir, timezone: "UTC", host: "127.0.0.1", port: freePort(), maxWorkers: 1, token: TOKEN, trustedConnectors: {} };
    let connectors: ConnectorDef[] = [];
    const sent: string[] = [];
    const fakeFetch = (async (url: string | URL | Request) => {
      sent.push(String(url));
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    servers.push(startServer({
      config,
      clock,
      bus,
      store: new Store(join(dir, "state.json"), bus),
      audit: new Audit(dir, clock),
      kernel: () => undefined,
      scheduler: () => undefined,
      connectors: () => ({ list: connectors }),
      reloadConnectors: () => {
        const { loadConnectors } = require("../src/connectors.ts");
        connectors = loadConnectors(dir).connectors;
      },
      saveConfig: (patch) => Object.assign(config, patch),
      fetchFn: fakeFetch,
      onSetup: async () => {},
    }));

    const base = `http://127.0.0.1:${config.port}/api`;
    const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

    // 提案与应用
    expect((await fetch(`${base}/proposals`)).status).toBe(401);
    const propData = await (await fetch(`${base}/proposals`, { headers })).json() as { proposals: { name: string }[]; runbook: string };
    expect(propData.proposals.map((p) => p.name)).toEqual(["p1.md"]);
    const applyRes = await fetch(`${base}/proposals/p1.md/resolve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "apply", target: "runbook", content: "# 新 runbook\n" }),
    });
    expect(applyRes.status).toBe(200);
    const afterProp = await (await fetch(`${base}/proposals`, { headers })).json() as { proposals: unknown[]; runbook: string };
    expect(afterProp.proposals).toEqual([]);
    expect(afterProp.runbook).toBe("# 新 runbook\n");

    // 连接器保存、授权与删除
    const saveConn = await fetch(`${base}/connectors/demo`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ run: "echo '[]'", map: { id: "id", title: "title" }, authorize: true }),
    });
    expect(saveConn.status).toBe(200);
    expect(config.trustedConnectors?.demo).toBe("echo '[]'");
    const revoke = await fetch(`${base}/connectors/demo/authorize`, { method: "POST", headers, body: JSON.stringify({ authorized: false }) });
    expect(revoke.status).toBe(200);
    expect(config.trustedConnectors?.demo).toBeUndefined();
    expect((await fetch(`${base}/connectors/demo`, { method: "DELETE", headers })).status).toBe(200);

    // 推送通道配置与测试（只读视图不回吐密钥路径）
    const saveNotify = await fetch(`${base}/config/notify`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ enabled: true, webhookUrl: "https://hooks.example.com/tok-secret", levels: ["ask", "urgent"] }),
    });
    expect(saveNotify.status).toBe(200);
    const notifyView = await saveNotify.json() as { enabled: boolean; webhookConfigured: boolean; webhookHost?: string };
    expect(notifyView).toMatchObject({ enabled: true, webhookConfigured: true, webhookHost: "hooks.example.com" });
    expect(JSON.stringify(notifyView)).not.toContain("tok-secret");
    expect((await fetch(`${base}/config/notify/test`, { method: "POST", headers })).status).toBe(200);
    expect(sent).toEqual(["https://hooks.example.com/tok-secret"]);
  });
});
