// PiPa v3.3 Phase 4A 离线验收测试：
// 1. url-safety SSRF / IPv6 / IPv4-mapped / userinfo / allowlist / display_target / 256KB 流式上限
// 2. UrlWatchService：DNS Rebinding / 302 拦截 / 10s 超时 / 禁明文鉴权头 + 加密头 + SecretProxy / 配额 / 5 种条件 / 指数退避熔断 / 到期 / 任务终态自动退订
// 3. 端到端持久化：watch_url (pi-durable + McpBridge, Worker 锁 task_id) -> Turn 结束仍保持 waiting('watch_url') -> 命中写 Outbox -> 重启后原 task_id 续跑且保留 origin_message_id
// 4. Now 精确收窄、ActionGate focus_id 去重与 taskTitle 回填、backgroundSummary、tasks.list/get 聚合、watches.list / watches.cancel 幂等 RPC
// 5. progressive_strict Phase 4 收口：工具层 bb_write/bb_append/bb_patch 全强制 if_version（拒旧 expected_rev），Blackboard.write({ expectedRev }) 保留兼容
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NowSnapshot, Task, TaskDetail, UrlWatchSummary } from "@pipa/protocol";
import {
  AllowlistedSecretProxy,
  evaluateWatchCondition,
  isBlockedIp,
  parseAllowedHosts,
  readBodyWithLimit,
  sanitizeDisplayTarget,
  validateWatchUrl,
  WATCH_MAX_BODY_BYTES,
} from "@pipa/core";
import { createScriptedTestModels, RoleCompiler } from "@pipa/runtime";
import { createBunDaemonApp } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

const SECRET = "phase4a-test-master-secret";
const PUBLIC_DNS = async (_host: string) => ["93.184.216.34"];

function makeRpc(app: ReturnType<typeof createBunDaemonApp>) {
  let seq = 1;
  return async <T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    clientMutationId?: string,
  ): Promise<{ ok: boolean; result: T; error?: { code: string; message: string } }> => {
    const res = await app.request("/rpc", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${SECRET}`,
      },
      body: JSON.stringify({
        id: `rpc-${seq++}`,
        method,
        params,
        ...(clientMutationId ? { clientMutationId } : {}),
      }),
    });
    return (await res.json()) as {
      ok: boolean;
      result: T;
      error?: { code: string; message: string };
    };
  };
}

describe("Phase 4A: url-safety SSRF 与响应体安全边界", () => {
  test("拦截私网/环回/云元数据/CGNAT/IPv6 非公网及 IPv4-mapped 地址，放行公网 IP", () => {
    for (const ip of [
      "127.0.0.1",
      "127.255.255.1",
      "0.0.0.0",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "224.0.0.1",
      "::1",
      "::",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:7f00:1",
      "2001:db8::1",
    ]) {
      expect(isBlockedIp(ip)).toBe(true);
    }
    expect(isBlockedIp("93.184.216.34")).toBe(false);
    expect(isBlockedIp("1.1.1.1")).toBe(false);
    expect(isBlockedIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
  });

  test("validateWatchUrl 拦截非 http(s)、userinfo、localhost 与白名单外域名，展示目标保留原始 URL", async () => {
    await expect(validateWatchUrl("file:///etc/passwd", { dnsLookup: PUBLIC_DNS })).rejects.toThrow("INVALID_URL_PROTOCOL");
    await expect(validateWatchUrl("ftp://example.com/a", { dnsLookup: PUBLIC_DNS })).rejects.toThrow("INVALID_URL_PROTOCOL");
    await expect(
      validateWatchUrl("https://user:pass@example.com/status?token=secret#frag", { dnsLookup: PUBLIC_DNS }),
    ).rejects.toThrow("URL_USERINFO_FORBIDDEN");
    await expect(
      validateWatchUrl("http://localhost:8080/health", { dnsLookup: async () => ["127.0.0.1"] }),
    ).rejects.toThrow("SSRF_BLOCKED");
    await expect(
      validateWatchUrl("http://metadata.google.internal/computeMetadata/v1/", { dnsLookup: PUBLIC_DNS }),
    ).rejects.toThrow("SSRF_BLOCKED");

    const allowed = parseAllowedHosts("api.example.com, *.trusted.org");
    await expect(
      validateWatchUrl("https://evil.example.net/hook", { allowedHosts: allowed, dnsLookup: PUBLIC_DNS }),
    ).rejects.toThrow("URL_HOST_NOT_ALLOWLISTED");
    const rawUrl = "https://API.example.com:443/v1/jobs?api_key=abc#top";
    const ok1 = await validateWatchUrl(rawUrl, {
      allowedHosts: allowed,
      dnsLookup: PUBLIC_DNS,
    });
    expect(ok1.displayTarget).toBe(rawUrl);
    expect(ok1.url.href).toBe("https://api.example.com/v1/jobs?api_key=abc#top");
    const ok2 = await validateWatchUrl("https://sub.trusted.org/status?x=1", {
      allowedHosts: allowed,
      dnsLookup: PUBLIC_DNS,
    });
    expect(ok2.displayTarget).toBe("https://sub.trusted.org/status?x=1");
    expect(sanitizeDisplayTarget(ok2.url)).toBe(ok2.displayTarget);
    expect(sanitizeDisplayTarget("https://user:pw@example.com/path?secret=1#hash")).toBe(
      "https://user:pw@example.com/path?secret=1#hash",
    );
  });

  test("readBodyWithLimit 流式执行 256KB 响应体硬上限", async () => {
    const okBody = "a".repeat(WATCH_MAX_BODY_BYTES);
    expect(await readBodyWithLimit(new Response(okBody), WATCH_MAX_BODY_BYTES)).toHaveLength(
      WATCH_MAX_BODY_BYTES,
    );
    const overStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(150_000));
        controller.enqueue(new Uint8Array(150_000));
        controller.close();
      },
    });
    await expect(readBodyWithLimit(new Response(overStream), WATCH_MAX_BODY_BYTES)).rejects.toThrow(
      "WATCH_BODY_TOO_LARGE",
    );
  });
});

describe("Phase 4A: UrlWatchService 调度、条件、退避、配额与安全边界", () => {
  test("5 种 0-Token 确定性条件求值（含 body_hash_changed 首次基线不误触发）", () => {
    expect(
      evaluateWatchCondition({ kind: "status_in", statuses: [200, 204] }, { status: 204, body: "", bodyHash: "h1" }, null),
    ).toBe(true);
    expect(
      evaluateWatchCondition({ kind: "status_in", statuses: [200] }, { status: 404, body: "", bodyHash: "h1" }, null),
    ).toBe(false);
    expect(
      evaluateWatchCondition(
        { kind: "json_path_eq", path: "data.state", equals: "ready" },
        { status: 200, body: JSON.stringify({ data: { state: "ready" } }), bodyHash: "h1" },
        null,
      ),
    ).toBe(true);
    expect(
      evaluateWatchCondition(
        { kind: "json_path_exists", path: "items.0.url" },
        { status: 200, body: JSON.stringify({ items: [{ url: "https://a" }] }), bodyHash: "h1" },
        null,
      ),
    ).toBe(true);
    expect(
      evaluateWatchCondition({ kind: "contains_text", text: "DEPLOY_OK" }, { status: 200, body: "log DEPLOY_OK!", bodyHash: "h1" }, null),
    ).toBe(true);
    expect(
      evaluateWatchCondition({ kind: "body_hash_changed" }, { status: 200, body: "v1", bodyHash: "hash-1" }, null),
    ).toBe(false);
    expect(
      evaluateWatchCondition({ kind: "body_hash_changed" }, { status: 200, body: "v1", bodyHash: "hash-1" }, "hash-1"),
    ).toBe(false);
    expect(
      evaluateWatchCondition({ kind: "body_hash_changed" }, { status: 200, body: "v2", bodyHash: "hash-2" }, "hash-1"),
    ).toBe(true);
  });

  test("DNS Rebinding、302 重定向、10s 超时、头加密、SecretProxy 域锁、配额与任务终态自动退订", async () => {
    let nowMs = 1_700_000_000_000;
    let dnsIp = "93.184.216.34";
    const seenHeaders: Array<Record<string, string>> = [];
    const seenRedirects: Array<RequestRedirect | undefined> = [];
    let fetchMode: "pending" | "redirect" | "timeout" | "error" | "ok" = "pending";

    const secrets = new AllowlistedSecretProxy([
      {
        alias: "ci_token",
        allowedDomains: ["ci.example.com"],
        headerName: "Authorization",
        headerPrefix: "Bearer ",
        secret: "super-secret-token",
      },
    ]);

    const orch = await PipaLocalOrchestrator.open({
      dbPath: ":memory:",
      masterSecret: SECRET,
      now: () => nowMs,
      secrets,
      watchOptions: {
        dnsLookup: async () => [dnsIp],
        timeoutMs: 80,
      },
      fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
        seenRedirects.push(init?.redirect);
        if (fetchMode === "redirect") {
          throw new TypeError("Redirect blocked (redirect: error)");
        }
        if (fetchMode === "timeout") {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("WATCH_TIMEOUT")));
          });
        }
        if (fetchMode === "error") {
          throw new Error("connection reset");
        }
        if (fetchMode === "ok") {
          return new Response(JSON.stringify({ status: "done" }), { status: 200 });
        }
        return new Response(JSON.stringify({ status: "pending" }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    try {
      const t1 = await orch.workspace.createTask({ projectId: "personal-ops", title: "监听 CI 构建", roleId: "researcher" });

      // 禁明文鉴权头、禁 POST、间隔 >= 60s、时长 <= 7d
      await expect(
        orch.urlWatches.create({
          taskId: t1.id,
          projectId: "personal-ops",
          url: "https://ci.example.com/builds/1",
          method: "POST" as "GET",
          condition: { kind: "status_in", statuses: [200] },
        }),
      ).rejects.toThrow("INVALID_WATCH_METHOD");
      await expect(
        orch.urlWatches.create({
          taskId: t1.id,
          projectId: "personal-ops",
          url: "https://ci.example.com/builds/1",
          headers: { Authorization: "Bearer plain" },
          condition: { kind: "status_in", statuses: [200] },
        }),
      ).rejects.toThrow("FORBIDDEN_WATCH_HEADER");
      await expect(
        orch.urlWatches.create({
          taskId: t1.id,
          projectId: "personal-ops",
          url: "https://ci.example.com/builds/1",
          intervalSec: 30,
          condition: { kind: "status_in", statuses: [200] },
        }),
      ).rejects.toThrow("INVALID_WATCH_INTERVAL");
      await expect(
        orch.urlWatches.create({
          taskId: t1.id,
          projectId: "personal-ops",
          url: "https://ci.example.com/builds/1",
          maxDurationSec: 7 * 86_400 + 1,
          condition: { kind: "status_in", statuses: [200] },
        }),
      ).rejects.toThrow("INVALID_WATCH_DURATION");

      // 创建携带非鉴权自定义头（加密存储）与 secret_alias 的订阅
      const w1 = await orch.urlWatches.create({
        taskId: t1.id,
        projectId: "personal-ops",
        url: "https://ci.example.com/builds/1?token=mock-query#job",
        headers: { "X-Custom-Trace": "custom-trace-val" },
        secretAlias: "ci_token",
        intervalSec: 60,
        condition: { kind: "json_path_eq", path: "status", equals: "done" },
      });
      expect(w1.displayTarget).toBe("https://ci.example.com/builds/1?token=mock-query#job");
      expect(JSON.stringify(w1)).not.toMatch(/custom-trace-val|super-secret-token/);

      const rawRow = await orch.db.first<{ headers_enc: string }>(
        `SELECT headers_enc FROM url_watches WHERE id = ?`,
        [w1.id],
      );
      expect(rawRow!.headers_enc.length).toBeGreaterThan(0);
      expect(rawRow!.headers_enc).not.toContain("custom-trace-val");

      // 首次创建后任务进入 waiting('watch_url')
      const afterCreateTask = await orch.workspace.getTask(t1.id);
      expect(afterCreateTask?.status).toBe("waiting");
      expect(afterCreateTask?.waitReason).toBe("watch_url");

      // 正常未命中：核验 redirect: "error" + 自定义头解密 + SecretProxy 注入
      nowMs += 60_000;
      await orch.urlWatches.tickDue(nowMs);
      expect(seenRedirects[0]).toBe("error");
      expect(seenHeaders[0]?.["X-Custom-Trace"]).toBe("custom-trace-val");
      expect(seenHeaders[0]?.Authorization).toBe("Bearer super-secret-token");

      // 302 拦截 -> 指数退避第 1 次 (60s -> 120s)
      fetchMode = "redirect";
      nowMs += 60_000;
      await orch.urlWatches.tickDue(nowMs);
      let cur = (await orch.urlWatches.list({ taskId: t1.id }))[0]!;
      expect(cur.lastCheckOutcome).toBe("redirect_blocked");
      expect(cur.consecutiveFailures).toBe(1);
      expect(cur.nextCheckAt).toBe(nowMs + 120_000);

      // 超时拦截 -> 指数退避第 2 次 (240s)
      fetchMode = "timeout";
      nowMs = cur.nextCheckAt!;
      await orch.urlWatches.tickDue(nowMs);
      cur = (await orch.urlWatches.list({ taskId: t1.id }))[0]!;
      expect(cur.lastCheckOutcome).toBe("timeout");
      expect(cur.consecutiveFailures).toBe(2);
      expect(cur.nextCheckAt).toBe(nowMs + 240_000);

      // 连续失败 5 次触发熔断 -> status='failed' & task wait_reason='failed'
      fetchMode = "error";
      for (let step = 3; step <= 5; step++) {
        nowMs = cur.nextCheckAt!;
        await orch.urlWatches.tickDue(nowMs);
        cur = (await orch.urlWatches.list({ taskId: t1.id }))[0]!;
      }
      expect(cur.status).toBe("failed");
      expect(cur.consecutiveFailures).toBe(5);
      const failedTask = await orch.workspace.getTask(t1.id);
      expect(failedTask?.waitReason).toBe("failed");

      // DNS Rebinding：创建时公网 IP，轮询前切私网 -> 永久拦截 ssrf_blocked
      const t2 = await orch.workspace.createTask({ projectId: "personal-ops", title: "DNS 重绑定" });
      const w2 = await orch.urlWatches.create({
        taskId: t2.id,
        projectId: "personal-ops",
        url: "https://rebind.example.com/status",
        intervalSec: 60,
        condition: { kind: "status_in", statuses: [200] },
      });
      dnsIp = "10.0.0.5";
      nowMs += 60_000;
      await orch.urlWatches.tickDue(nowMs);
      const w2After = (await orch.urlWatches.list({ taskId: t2.id })).find((x) => x.id === w2.id)!;
      expect(w2After.status).toBe("failed");
      expect(w2After.lastCheckOutcome).toBe("ssrf_blocked");
      expect((await orch.workspace.getTask(t2.id))?.waitReason).toBe("failed");

      // 到期 / 达 max_checks -> expired + needs_human
      dnsIp = "93.184.216.34";
      fetchMode = "pending";
      const tSecretDeny = await orch.workspace.createTask({ projectId: "personal-ops", title: "凭证域锁拦截" });
      const wSecretDeny = await orch.urlWatches.create({
        taskId: tSecretDeny.id,
        projectId: "personal-ops",
        url: "https://other.example.com/hook",
        secretAlias: "ci_token",
        intervalSec: 60,
        condition: { kind: "status_in", statuses: [200] },
      });
      nowMs += 60_000;
      await orch.urlWatches.tickDue(nowMs);
      const wSecretDenyAfter = (await orch.urlWatches.list({ taskId: tSecretDeny.id })).find(
        (x) => x.id === wSecretDeny.id,
      )!;
      expect(wSecretDenyAfter.status).toBe("failed");
      expect(wSecretDenyAfter.lastCheckOutcome).toBe("secret_domain_denied");

      const t3 = await orch.workspace.createTask({ projectId: "personal-ops", title: "到期监听" });
      const w3 = await orch.urlWatches.create({
        taskId: t3.id,
        projectId: "personal-ops",
        url: "https://ci.example.com/slow",
        intervalSec: 60,
        maxDurationSec: 120,
        condition: { kind: "json_path_eq", path: "status", equals: "done" },
      });
      nowMs += 130_000;
      await orch.urlWatches.tickDue(nowMs);
      const w3After = (await orch.urlWatches.list({ taskId: t3.id })).find((x) => x.id === w3.id)!;
      expect(w3After.status).toBe("expired");
      expect((await orch.workspace.getTask(t3.id))?.waitReason).toBe("needs_human");

      // 单任务配额 <= 5 与任务 done/cancelled 自动退订
      const t4 = await orch.workspace.createTask({ projectId: "personal-ops", title: "配额与自动退订" });
      for (let i = 0; i < 5; i++) {
        await orch.urlWatches.create({
          taskId: t4.id,
          projectId: "personal-ops",
          url: `https://ci.example.com/job/${i}`,
          intervalSec: 60,
          condition: { kind: "status_in", statuses: [200] },
        });
      }
      await expect(
        orch.urlWatches.create({
          taskId: t4.id,
          projectId: "personal-ops",
          url: "https://ci.example.com/job/overflow",
          intervalSec: 60,
          condition: { kind: "status_in", statuses: [200] },
        }),
      ).rejects.toThrow("WATCH_QUOTA_EXCEEDED");

      await orch.workspace.updateTask(t4.id, { status: "done" }, "human");
      const cancelledWatches = await orch.urlWatches.list({ taskId: t4.id });
      expect(cancelledWatches).toHaveLength(5);
      expect(cancelledWatches.every((w) => w.status === "cancelled" && w.lastCheckOutcome === "task_closed")).toBe(true);
    } finally {
      await orch.close();
    }
  });
});

describe("Phase 4A: 端到端唤醒续跑、Now 收窄去重、RPC 与 if_version 全强制", () => {
  test("Worker 注册 watch_url -> Turn 1 结束仍 waiting -> 命中写 Outbox -> 重启续跑保真 origin_message_id", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pipa-p4a-"));
    const dbPath = join(dir, "pipa.sqlite");
    let nowMs = 1_700_100_000_000;
    let ready = false;
    let workerTurn = 0;
    let wokeOriginId = "";

    const makeModels = () =>
      createScriptedTestModels((req) => {
        if (req.systemText.includes("[FOCUS] kind=worker")) {
          const isWake = req.messages.some(
            (m) =>
              m.role === "user" &&
              JSON.stringify(m.content).includes("外部事件触发"),
          );
          if (isWake) {
            const hasReadOrigin = req.messages.some(
              (m) => m.role === "toolResult" && (m as { toolName?: string }).toolName === "read_origin_intent",
            );
            if (!hasReadOrigin) {
              return { toolCalls: [{ id: "ro-1", name: "read_origin_intent", arguments: {} }] };
            }
            const lastTool = req.messages.at(-1) as { content?: Array<{ text?: string }> };
            const parsed = JSON.parse(lastTool.content?.map((c) => c.text ?? "").join("") ?? "{}");
            wokeOriginId = parsed.message_id ?? "";
            return { text: "已收到外部构建完成事件并完成后续收尾。" };
          }
          if (workerTurn === 0) {
            workerTurn++;
            return {
              toolCalls: [
                {
                  id: "w-1",
                  name: "watch_url",
                  arguments: {
                    url: "https://ci.example.com/pipeline/42?token=mock-ci#stage",
                    condition: { kind: "json_path_eq", path: "state", equals: "green" },
                    interval_sec: 60,
                  },
                },
              ],
            };
          }
          return { text: "已注册外部监听，等待 CI 完成。" };
        }
        return { text: "ok" };
      });

    const fakeFetch = (async () =>
      new Response(JSON.stringify({ state: ready ? "green" : "running" }), {
        status: 200,
      })) as unknown as typeof fetch;

    let orch = await PipaLocalOrchestrator.open({
      dbPath,
      masterSecret: SECRET,
      now: () => nowMs,
      fetchImpl: fakeFetch,
      watchOptions: { dnsLookup: PUBLIC_DNS },
      modelsForProject: makeModels,
    });

    try {
      const origin = await orch.originMessages.record({
        channel: "feishu",
        actorKind: "human",
        senderRef: "u-alice",
        projectId: "personal-ops",
        body: "帮我盯住 pipeline 42，绿灯后通知我",
        idempotencyKey: "origin-p4a-1",
      });
      const task = await orch.workspace.createTask({
        projectId: "personal-ops",
        title: "跟踪 Pipeline 42",
        roleId: "researcher",
        originMessageId: origin.id,
      });

      const run1 = await orch.runner.run({
        roleId: "researcher",
        workerOnly: true,
        projectId: "personal-ops",
        taskId: task.id,
        originMessageId: origin.id,
        inputText: "注册 CI 监听",
        idempotencyKey: "run-p4a-1",
      });
      expect(run1.status).toBe("done");

      // Turn 1 结束后任务仍保持 waiting('watch_url')，不进 Now.pendingTasks
      const app1 = createBunDaemonApp(orch, { masterSecret: SECRET });
      const rpc1 = makeRpc(app1);
      const taskList = await rpc1<Task[]>("tasks.list", { projectId: "personal-ops" });
      const listed = taskList.result.find((t) => t.id === task.id)!;
      expect(listed.status).toBe("waiting");
      expect(listed.waitReason).toBe("watch_url");
      expect(listed.activeWatchCount).toBe(1);
      expect(listed.nextWatchAt).toBe(nowMs + 60_000);

      const snap1 = await rpc1<NowSnapshot>("now.snapshot");
      expect(snap1.result.pendingTasks.some((t) => t.id === task.id)).toBe(false);
      expect(snap1.result.backgroundSummary?.watchingTasks).toBe(1);

      const detail1 = await rpc1<TaskDetail>("tasks.get", { id: task.id });
      expect(detail1.result.activeWatches).toHaveLength(1);
      expect(detail1.result.activeWatches![0]!.displayTarget).toBe("https://ci.example.com/pipeline/42?token=mock-ci#stage");

      // 模拟外部状态变为 green -> tickDue 仅写入 Outbox（先不 drain，模拟重启前崩溃）
      ready = true;
      nowMs += 60_000;
      await orch.urlWatches.tickDue(nowMs);
      const pendingOutbox = await orch.outbox.listAll("pending");
      expect(pendingOutbox.some((o) => o.eventType === "url_watch.triggered")).toBe(true);

      // 重启恢复：重新打开 SQLite，自动 drainOutbox 唤醒原 task_id 并保留 origin_message_id
      await orch.close();
      orch = await PipaLocalOrchestrator.open({
        dbPath,
        masterSecret: SECRET,
        now: () => nowMs,
        fetchImpl: fakeFetch,
        watchOptions: { dnsLookup: PUBLIC_DNS },
        modelsForProject: makeModels,
      });
      await orch.waitAllIdle();

      expect(wokeOriginId).toBe(origin.id);
      const runsAfter = await orch.taskRuns.listRuns({ taskId: task.id });
      expect(runsAfter).toHaveLength(2);
      expect(runsAfter[1]!.summary).toContain("已收到外部构建完成事件");
      const taskAfter = await orch.workspace.getTask(task.id);
      expect(taskAfter?.status).toBe("in_review");
      expect((await orch.outbox.listAll("pending")).filter((o) => o.eventType === "url_watch.triggered")).toHaveLength(0);

      // tasks.get activeWatches 保留最近 1 条终态（triggered）
      const app2 = createBunDaemonApp(orch, { masterSecret: SECRET });
      const rpc2 = makeRpc(app2);
      const detail2 = await rpc2<TaskDetail>("tasks.get", { id: task.id });
      expect(detail2.result.activeWatches).toHaveLength(1);
      expect(detail2.result.activeWatches![0]!.status).toBe("triggered");
    } finally {
      await orch.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Now ActionGate focus_id 去重与 taskTitle 回填 + backgroundSummary + watches.list/cancel 幂等", async () => {
    let nowMs = 1_700_200_000_000;
    const orch = await PipaLocalOrchestrator.open({
      dbPath: ":memory:",
      masterSecret: SECRET,
      now: () => nowMs,
      watchOptions: { dnsLookup: PUBLIC_DNS },
    });
    const app = createBunDaemonApp(orch, { masterSecret: SECRET });
    const rpc = makeRpc(app);
    try {
      const tGated = await orch.workspace.createTask({
        projectId: "personal-ops",
        title: "审批扣款任务",
        status: "waiting",
      });
      const runGated = await orch.taskRuns.startRun({
        taskId: tGated.id,
        projectId: "personal-ops",
        roleId: "researcher",
        requestText: "执行付款",
      });
      await orch.gates.create({
        projectId: "personal-ops",
        focusId: `run:${runGated.id}`,
        kind: "approve",
        title: "确认执行外部付款",
        preview: "金额 100 元",
        payload: { amount: 100 },
      });

      const tReview = await orch.workspace.createTask({
        projectId: "personal-ops",
        title: "待验收报告",
        status: "in_review",
      });
      const tWatch = await orch.workspace.createTask({
        projectId: "personal-ops",
        title: "后台轮询任务",
      });
      const watch = await orch.urlWatches.create({
        taskId: tWatch.id,
        projectId: "personal-ops",
        url: "https://api.example.com/poll",
        condition: { kind: "status_in", statuses: [200] },
      });
      const tFreshOffline = await orch.workspace.createTask({
        projectId: "personal-ops",
        title: "刚离线节点任务",
      });
      await orch.db.run(
        `UPDATE tasks SET status = 'waiting', wait_reason = 'runner_offline', updated_at = ? WHERE id = ?`,
        [nowMs, tFreshOffline.id],
      );
      await orch.conciergeState.enqueueHeldUpdate({
        sourceKind: "deferred_push",
        sourceRef: "held-p4a-1",
        summary: "暂存一条进展",
        severity: "info",
      });

      // 即刻快照：tGated 被 ActionGate 去重且回填 taskTitle；tWatch & tFreshOffline 沉入 backgroundSummary
      const snap = (await rpc<NowSnapshot>("now.snapshot")).result;
      expect(snap.pendingTasks.map((t) => t.id)).toEqual([tReview.id]);
      expect(snap.gates[0]?.taskTitle).toBe("审批扣款任务");
      expect(snap.backgroundSummary).toEqual({
        runningTasks: 0,
        watchingTasks: 1,
        runnerWaitingTasks: 1,
        holdingUpdatesCount: 1,
      });

      // 超过 30min 后 runner_offline 自动浮出 Now.pendingTasks
      nowMs += 31 * 60_000;
      const snapLater = (await rpc<NowSnapshot>("now.snapshot")).result;
      expect(snapLater.pendingTasks.map((t) => t.id)).toEqual(
        expect.arrayContaining([tReview.id, tFreshOffline.id]),
      );

      // watches.list 与幂等 watches.cancel
      const listRes = await rpc<UrlWatchSummary[]>("watches.list", { status: "active" });
      expect(listRes.ok).toBe(true);
      expect(listRes.result).toHaveLength(1);

      const cancel1 = await rpc<UrlWatchSummary>("watches.cancel", { id: watch.id }, "mut-cancel-1");
      const cancel2 = await rpc<UrlWatchSummary>("watches.cancel", { id: watch.id }, "mut-cancel-1");
      expect(cancel1.ok).toBe(true);
      expect(cancel1.result.status).toBe("cancelled");
      expect(cancel2.ok).toBe(true);
      expect(cancel2.result.status).toBe("cancelled");
    } finally {
      await orch.close();
    }
  });

  test("McpBridge：watch_url/unwatch_url Worker 锁定本 task_id + bb_write/append/patch 强制 if_version（拒旧 expected_rev）", async () => {
    const orch = await PipaLocalOrchestrator.open({
      dbPath: ":memory:",
      masterSecret: SECRET,
      watchOptions: { dnsLookup: PUBLIC_DNS },
    });
    try {
      const task = await orch.workspace.createTask({
        projectId: "personal-ops",
        title: "Bridge Phase 4A 测试",
        roleId: "researcher",
      });
      const otherTask = await orch.workspace.createTask({
        projectId: "personal-ops",
        title: "他人任务",
        roleId: "researcher",
      });
      const run = await orch.taskRuns.startRun({
        taskId: task.id,
        projectId: "personal-ops",
        roleId: "researcher",
        requestText: "Bridge Phase 4A",
      });
      const compiled = await new RoleCompiler(orch).compile("researcher", "personal-ops");
      expect(compiled.builtinTools).toEqual(expect.arrayContaining(["watch_url", "unwatch_url"]));

      const lease = orch.bridge.open(
        {
          runId: run.id,
          taskId: task.id,
          projectId: "personal-ops",
          role: compiled,
          inputText: "Bridge Phase 4A",
          idempotencyKey: "bridge-p4a",
          maxDurationMs: 10_000,
          maxCostUsd: 1,
        },
        new AbortController().signal,
        () => {},
      );
      const callTool = async (id: string, name: string, args: Record<string, unknown>) => {
        const res = (await lease.request(lease.token, {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name, arguments: args },
        })) as { result: { isError: boolean; content: Array<{ text: string }> } };
        return res.result;
      };

      try {
        // 工具层严拒 expected_rev（Phase 4 全强制 if_version）
        const legacyWrite = await callTool("1", "bb_write", {
          uri: "bb://scratch/strict.md",
          body: "hello",
          expected_rev: 0,
        });
        expect(legacyWrite.isError).toBe(true);
        expect(legacyWrite.content[0]!.text).toMatch(/工具参数越权|VERSION_REQUIRED/);

        const noVerAppend = await callTool("2", "bb_append", {
          uri: "bb://scratch/strict.md",
          content: "more",
        });
        expect(noVerAppend.isError).toBe(true);
        expect(noVerAppend.content[0]!.text).toContain("VERSION_REQUIRED");

        const noVerPatch = await callTool("3", "bb_patch", {
          uri: "bb://scratch/strict.md",
          old_text: "a",
          new_text: "b",
        });
        expect(noVerPatch.isError).toBe(true);
        expect(noVerPatch.content[0]!.text).toContain("VERSION_REQUIRED");

        // 底层 Blackboard.write({ expectedRev }) 保留兼容（供 Web / 直调使用）
        const direct1 = await orch.bb.write({
          uri: "bb://scratch/web-compat.md",
          body: "v1",
          updatedBy: "human",
        });
        expect(direct1.ok).toBe(true);
        const direct2 = await orch.bb.write({
          uri: "bb://scratch/web-compat.md",
          body: "v2",
          expectedRev: 1,
          updatedBy: "human",
        });
        expect(direct2.ok).toBe(true);

        // Worker 跨任务 watch_url 被硬拦截
        const crossWatch = await callTool("4", "watch_url", {
          url: "https://api.example.com/status",
          task_id: otherTask.id,
          condition: { kind: "status_in", statuses: [200] },
        });
        expect(crossWatch.isError).toBe(true);
        expect(crossWatch.content[0]!.text).toContain("FORBIDDEN_WATCH_SCOPE");

        // 本任务创建与取消正常
        const ownWatch = await callTool("5", "watch_url", {
          url: "https://api.example.com/status",
          condition: { kind: "status_in", statuses: [200] },
        });
        expect(ownWatch.isError).toBe(false);
        const watchData = JSON.parse(ownWatch.content[0]!.text) as { id: string; taskId: string };
        expect(watchData.taskId).toBe(task.id);

        const cancelOwn = await callTool("6", "unwatch_url", { id: watchData.id });
        expect(cancelOwn.isError).toBe(false);
        expect(JSON.parse(cancelOwn.content[0]!.text).status).toBe("cancelled");
      } finally {
        lease.close();
      }
    } finally {
      await orch.close();
    }
  });
});
