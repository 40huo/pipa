// 隔夜真实韧性端到端验收测试（PiPa v3）：
// 401 拒绝不入队 -> 客户端断网暂存重启补发 -> 冷启动自动调度隔夜唤醒 + WS 通知 + 挂起审批 -> 后台二次重启后批准并拿三段式执行回执 -> 一键数据主权导出校验
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerFrame } from "@pipa/protocol";
import { createScriptedTestModels } from "@pipa/runtime";
import { createBunDaemonServer, type DaemonWsData } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

interface QueuedMutation {
  id: string;
  method: string;
  params: Record<string, unknown>;
  createdAt: number;
}

interface OutboxStorage {
  load(): QueuedMutation[];
  save(items: QueuedMutation[]): void;
}

class RpcRejectedError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function isQueuedOfflineReceipt(v: unknown): boolean {
  return Boolean(
    v && typeof v === "object" && (v as { queuedOffline?: boolean }).queuedOffline === true,
  );
}

const MUTATING_METHODS = new Set([
  "projects.create",
  "projects.send",
  "tasks.create",
  "tasks.update",
  "gates.resolve",
  "schedules.create",
  "schedules.toggle",
  "bb.put",
]);

class HttpRpcTransport {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly storage?: OutboxStorage;
  private outbox: QueuedMutation[];
  private seq = 1;

  constructor(baseUrl: string, token?: string, opts?: { outboxStorage?: OutboxStorage }) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.token = token;
    this.storage = opts?.outboxStorage;
    this.outbox = this.storage ? [...this.storage.load()] : [];
  }

  getOutboxCount(): number {
    return this.outbox.length;
  }

  async flushOutbox(): Promise<number> {
    let flushed = 0;
    while (this.outbox.length > 0) {
      const head = this.outbox[0]!;
      await this.sendRpc(head.id, head.method, head.params);
      this.outbox.shift();
      this.storage?.save(this.outbox);
      flushed++;
    }
    return flushed;
  }

  private async sendRpc<T>(id: string, method: string, params: Record<string, unknown>): Promise<T> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.token) headers["authorization"] = `Bearer ${this.token}`;
    const resp = await fetch(`${this.baseUrl}/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id, method, params, clientMutationId: id }),
    });
    const json = (await resp.json()) as {
      ok: boolean;
      result?: T;
      error?: { code: string; message: string };
    };
    if (!resp.ok || !json.ok) {
      throw new RpcRejectedError(
        resp.status,
        json.error?.message ?? `RPC 失败（HTTP ${resp.status}）`,
      );
    }
    return json.result as T;
  }

  async call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = `r-${Date.now()}-${this.seq++}`;
    try {
      return await this.sendRpc<T>(id, method, params);
    } catch (err) {
      if (err instanceof RpcRejectedError) throw err;
      if (MUTATING_METHODS.has(method)) {
        this.outbox.push({ id, method, params, createdAt: Date.now() });
        this.storage?.save(this.outbox);
        return { queuedOffline: true, clientMutationId: id } as T;
      }
      throw err;
    }
  }
}

async function waitUntil(pred: () => Promise<boolean> | boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await pred()) return;
    await Bun.sleep(30);
  }
  throw new Error(`等待条件超时（${timeoutMs}ms）`);
}

describe("PiPa v3 隔夜真实韧性验收：离线补发 + 冷启动调度 + 重启续跑 + 三段式回执 + 数据主权导出", () => {
  test("全流程：401 拒绝 -> 断网暂存补发 -> 隔夜唤醒与 WS 通知 -> 二次重启后批准并拿回执 -> 一键导出包", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "pipa-v3-overnight-"));
    const dbPath = join(tmp, "pipa.sqlite");
    const piDir = join(tmp, "pi");
    await mkdir(piDir, { recursive: true });

    const secret = "overnight-secret-42";
    let virtualNow = Date.parse("2026-12-12T02:30:00+08:00");
    const executedReceipts: Array<{ action: string; params: Record<string, unknown> }> = [];

    let persistedOutbox: QueuedMutation[] = [];
    const persistentStorage: OutboxStorage = {
      load: () => [...persistedOutbox],
      save: (items) => {
        persistedOutbox = [...items];
      },
    };

    const makeModels = () =>
      createScriptedTestModels((ctx) => {
        const last = [...ctx.messages].reverse().find((m) => m.role !== "system");
        const isScheduledWake = ctx.systemText.includes("schedule.fired");

        if (last?.role === "user" && !isScheduledWake) {
          return {
            toolCalls: [
              {
                id: "call-create-overnight",
                name: "schedule",
                arguments: {
                  action: "create",
                  title: "隔夜 BTC 告警与早报",
                  kind: "every",
                  expr: "1h",
                  timezone: "Asia/Shanghai",
                  start_at: "2026-12-12T03:00:00+08:00",
                  end_at: "2026-12-12T04:00:00+08:00",
                  wake_prompt: "检查 BTC 并在异常时强推通知与请求外发邮件",
                },
              },
            ],
          };
        }

        if (last?.role === "user" && isScheduledWake) {
          return {
            toolCalls: [
              {
                id: "call-write-brief",
                name: "bb_write",
                arguments: {
                  uri: "bb://reports/morning-btc.md",
                  title: "BTC 隔夜简报",
                  body: "# BTC 隔夜简报\n\n凌晨 03:00 触发告警，已准备发送日报邮件。",
                  tags: ["btc", "overnight"],
                  if_version: "new",
                },
              },
              {
                id: "call-push-alert",
                name: "notify",
                arguments: {
                  title: "BTC 夜间异常提醒",
                  body: "03:00 波动超阈值，已生成简报并提交邮件审批。",
                  urgency: "critical",
                },
              },
              {
                id: "call-send-mail",
                name: "external_action",
                arguments: {
                  action: "send_email",
                  preview: "发送隔夜 BTC 风险日报至 owner@example.com",
                  params: { to: "owner@example.com", subject: "BTC 隔夜简报" },
                },
              },
            ],
          };
        }

        return { text: "隔夜跟进阶段已完成并留存三段式回执。" };
      });

    const bootServer = async (port = 0) => {
      const orch = await PipaLocalOrchestrator.open({
        dbPath,
        piDir,
        now: () => virtualNow,
        modelsForProject: () => makeModels(),
        executeExternalAction: async (payload) => {
          executedReceipts.push(payload);
          return `ext-mail-${executedReceipts.length}`;
        },
      });
      const daemon = createBunDaemonServer(orch, { masterSecret: secret });
      const server = Bun.serve<DaemonWsData>({
        hostname: "127.0.0.1",
        port,
        fetch: daemon.fetch,
        websocket: daemon.websocket,
      });
      return { orch, server, endpoint: `http://127.0.0.1:${server.port}` };
    };

    try {
      // === 阶段 1：401 鉴权失败绝不混入离线 Outbox ===
      const boot1 = await bootServer(0);
      const port = boot1.server.port!;
      const badClient = new HttpRpcTransport(boot1.endpoint, "wrong-token", {
        outboxStorage: persistentStorage,
      });
      await expect(
        badClient.call("projects.create", { title: "不应入队" }),
      ).rejects.toBeInstanceOf(RpcRejectedError);
      expect(badClient.getOutboxCount()).toBe(0);

      const client1 = new HttpRpcTransport(boot1.endpoint, secret, {
        outboxStorage: persistentStorage,
      });
      // 显式授权总管家使用 external_action（仍强制经过 Action Gate 审批）
      await client1.call("roles.upsert", {
        id: "concierge",
        builtinTools: [
          "bb_read",
          "bb_write",
          "bb_search",
          "dispatch_task",
          "manage_project",
          "manage_task",
          "schedule",
          "watch_bb",
          "notify",
          "external_action",
        ],
        policy: { allowExternalActions: true },
      });
      const proj = await client1.call<{ id: string }>("projects.create", {
        title: "隔夜 BTC 守护",
        slug: "btc-overnight",
      });

      // === 阶段 2：服务端宕机，客户端离线提交 -> 持久化进 Outbox ===
      boot1.server.stop(true);
      await boot1.orch.close();

      const offlineReceipt = await client1.call("projects.send", {
        projectId: proj.id,
        text: "今晚 3 点到 4 点帮我盯着 BTC，异常请提醒并请示发邮件",
        wait: true,
      });
      expect(isQueuedOfflineReceipt(offlineReceipt)).toBe(true);
      expect(persistedOutbox).toHaveLength(1);

      // === 阶段 3：后台重启补发队列 -> 隔夜 03:00 闹钟唤醒 + 实时 WS 通知 + 挂起审批 ===
      const boot2 = await bootServer(port);
      const client2 = new HttpRpcTransport(boot2.endpoint, secret, {
        outboxStorage: persistentStorage,
      });
      expect(await client2.flushOutbox()).toBe(1);

      const notifications: ServerFrame[] = [];
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${secret}`);
      ws.onmessage = (ev) => {
        if (typeof ev.data === "string") {
          const f = JSON.parse(ev.data) as ServerFrame;
          if (f.type === "notification") notifications.push(f);
        }
      };
      await new Promise<void>((resolve) => {
        ws.onopen = () => resolve();
      });

      virtualNow = Date.parse("2026-12-12T03:00:00+08:00");
      await boot2.orch.tickAlarms(virtualNow);

      await waitUntil(async () => (await boot2.orch.gates.listPending()).length === 1);
      await waitUntil(async () => Boolean(await boot2.orch.bb.read("bb://reports/morning-btc.md")));
      await waitUntil(() => notifications.length >= 1);
      await Bun.sleep(60);
      expect(executedReceipts).toHaveLength(0);
      ws.close();

      // === 阶段 4：二次重启后批准 -> 三段式外部回执落盘 ===
      boot2.server.stop(true);
      await boot2.orch.close();

      const boot3 = await bootServer(port);
      const client3 = new HttpRpcTransport(boot3.endpoint, secret, {
        outboxStorage: persistentStorage,
      });
      const pendingGates = await client3.call<Array<{ id: string; payloadHash: string }>>(
        "gates.list",
      );
      expect(pendingGates).toHaveLength(1);
      const gate = pendingGates[0]!;

      await client3.call("gates.resolve", {
        gateId: gate.id,
        payloadHash: gate.payloadHash,
        decision: "approved",
      });
      await waitUntil(() => executedReceipts.length === 1);
      expect(executedReceipts[0]).toEqual({
        action: "send_email",
        params: { subject: "BTC 隔夜简报", to: "owner@example.com" },
      });

      // 校验 execution_receipts 已留存三段式送达凭据
      const receipts = await client3.call<
        Array<{ gateId: string; deliveryStatus: string; externalRef: string }>
      >("receipts.list");
      expect(receipts.some((r) => r.gateId === gate.id && r.deliveryStatus === "delivered")).toBe(
        true,
      );

      // === 阶段 5：一键数据主权导出（JSON 与 .tar.gz 均需鉴权且含完整文档与账本） ===
      const unauthExport = await fetch(`${boot3.endpoint}/api/export?format=json`);
      expect(unauthExport.status).toBe(401);

      const jsonExport = await fetch(`${boot3.endpoint}/api/export?format=json`, {
        headers: { authorization: `Bearer ${secret}` },
      });
      expect(jsonExport.status).toBe(200);
      const exported = (await jsonExport.json()) as {
        schemaVersion: string;
        docs: Array<{ uri: string; body: string }>;
        executionReceipts: unknown[];
      };
      expect(exported.schemaVersion).toBe("pipa-v3-export-1");
      expect(exported.docs.some((d) => d.uri === "bb://reports/morning-btc.md")).toBe(true);
      expect(exported.executionReceipts.length).toBeGreaterThanOrEqual(1);

      const tarExport = await fetch(`${boot3.endpoint}/api/export?format=tar.gz`, {
        headers: { authorization: `Bearer ${secret}` },
      });
      expect(tarExport.status).toBe(200);
      expect(tarExport.headers.get("content-type")).toContain("gzip");
      const gzBytes = new Uint8Array(await tarExport.arrayBuffer());
      const gunzipped = new TextDecoder().decode(Bun.gunzipSync(gzBytes));
      expect(gunzipped).toContain("README.md");
      expect(gunzipped).toContain("data/export.json");
      expect(gunzipped).toContain("凌晨 03:00 触发告警");

      boot3.server.stop(true);
      await boot3.orch.close();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
