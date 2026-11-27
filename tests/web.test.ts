import http from "node:http";
import { mkdirSync, rmSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { Audit } from "../src/audit.ts";
import { Bus } from "../src/bus.ts";
import { Clock } from "../src/clock.ts";
import type { Config } from "../src/config.ts";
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
function serve(o: { noVault?: boolean; webDist?: string; seed?: (vault: string) => void } = {}): number {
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
    openBrowser: false,
  };
  const deps: ServerDeps = {
    config,
    clock,
    bus,
    store: new Store(join(dir, "state.json"), bus),
    audit: lastAudit,
    kernel: () => undefined,
    scheduler: () => undefined,
    connectors: () => ({ list: [] }),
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
});
