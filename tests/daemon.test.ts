import { chmodSync, existsSync, readFileSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { startDaemon, type PipaDaemon } from "../src/daemon/server.ts";
import { DaemonClientError, PipaDaemonClient } from "../src/daemon/client.ts";
import { connectOrStartDaemon } from "../src/daemon/launch.ts";
import { makeFakeHost } from "./fixtures/fake-daemon-host.ts";
import { acquireVaultLock, DaemonAlreadyRunningError, ensurePrivateRunDir, resolveSocketPath, VaultLockError } from "../src/daemon/lock.ts";
import { encodeFrame, parseClientFrame, parseServerFrame, PROTOCOL_VERSION } from "../src/daemon/protocol.ts";
import samples from "./fixtures/protocol-samples.json";
import type { ReviewInfo, AuditEvent, ManagementInfo, NotifySettings, TaskArchivePreview } from "../src/contract.ts";
import { createNote, taskPath, ARCHIVE_DIR } from "../src/vault.ts";

const roots: string[] = [];
const daemons: PipaDaemon[] = [];
const clients: PipaDaemonClient[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) c.disconnect();
  for (const d of daemons.splice(0)) await d.stop();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

async function waitFor(fn: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error("等待条件超时");
    await Bun.sleep(10);
  }
}

describe("NDJSON 协议与后台 Unix Socket Daemon", () => {
  test("协议样本文件全部通过编码与解析验证", () => {
    for (const f of samples.clientFrames) {
      const encoded = encodeFrame(f as never);
      expect(encoded.endsWith("\n")).toBe(true);
      expect(parseClientFrame(encoded)).toEqual(f as never);
    }
    for (const f of samples.serverFrames) {
      const encoded = encodeFrame(f as never);
      expect(encoded.endsWith("\n")).toBe(true);
      expect(parseServerFrame(encoded)).toEqual(f as never);
    }
  });

  test("自定义 socket 要求私有目录；拒绝后仍能正常启动", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-daemon-perms-"));
    roots.push(root);
    const globalHome = join(root, "home");
    const dir = join(root, "socket-dir");
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    const socketPath = join(dir, "svc.sock");
    const opts = { globalHome, socketPath, discoverLastVault: false, startScheduler: false };
    await expect(startDaemon(opts)).rejects.toThrow("0700");
    chmodSync(dir, 0o700);
    const daemon = await startDaemon(opts);
    daemons.push(daemon);
    expect(lstatSync(socketPath).mode & 0o777).toBe(0o600);
    const client = new PipaDaemonClient({ socketPath, autoReconnect: false });
    clients.push(client);
    await client.connect();
    expect((await client.systemStatus()).instanceId).toBe(daemon.instanceId);
  });

  test("同一 Vault 并发启动 Daemon 只有一个内核，且未选 Vault 时支持 setup -> vault.select", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-daemon-setup-"));
    roots.push(root);
    const globalHome = join(root, "home");
    const vault = join(root, "vault");
    mkdirSync(vault, { recursive: true });

    const d1 = await startDaemon({
      globalHome,
      host: makeFakeHost(),
      startScheduler: false,
      discoverLastVault: false,
    });
    daemons.push(d1);
    expect(d1.status().setup).toBe(true);

    const client = new PipaDaemonClient({ socketPath: d1.socketPath, autoReconnect: false });
    clients.push(client);
    const hello = await client.connect();
    expect(hello.snapshot?.setup).toBe(true);

    await expect(startDaemon({ globalHome, discoverLastVault: false })).rejects.toThrow(DaemonAlreadyRunningError);
    expect((await client.systemStatus()).instanceId).toBe(d1.instanceId);
    const statusAfter = await client.selectVault(vault);
    expect(statusAfter.setup).toBe(false);
    expect(statusAfter.vault).toBe(vault);

    expect(() => acquireVaultLock(vault, { globalHome })).toThrow(VaultLockError);
    // 即便指定另一个 socket，也不能绕过用户级单例。
    await expect(
      startDaemon({
        vault,
        globalHome,
        socketPath: join(root, "second.sock"),
        host: makeFakeHost(),
        startScheduler: false,
      }),
    ).rejects.toThrow(DaemonAlreadyRunningError);
  });

  test("规则审阅绑定 Vault 和文档修订，审计只返回事实", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-review-"));
    roots.push(root);
    const vault = join(root, "first");
    const second = join(root, "second");
    mkdirSync(vault); mkdirSync(second);
    const d = await startDaemon({ vault, globalHome: join(root, "home"), host: makeFakeHost(), startScheduler: false });
    daemons.push(d);
    const client = new PipaDaemonClient({ socketPath: d.socketPath, autoReconnect: false });
    clients.push(client); await client.connect();
    const vaultId = d.status().vaultId!;
    const opts = { vaultId };
    const file = join(vault, "90-Meta", "memory.md");
    const dir = join(vault, "90-Meta", "proposals");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "test.md"), "# 提案\n");
    await expect(client.call("review.get")).rejects.toMatchObject({ code: "INVALID_PARAMS" });
    const initial = await client.call<ReviewInfo>("review.get", undefined, opts);
    writeFileSync(file, "外部修改");
    await expect(client.call("review.save", { target: "memory", content: "旧草稿", revision: initial.revisions.memory }, opts)).rejects.toMatchObject({ code: "REVIEW_CONFLICT" });
    expect(readFileSync(file, "utf8")).toBe("外部修改");
    const current = await client.call<ReviewInfo>("review.get", undefined, opts);
    await client.call("review.save", { target: "runbook", content: "# 审阅后的规则\n", revision: current.revisions.runbook }, opts);
    expect(readFileSync(join(vault, "90-Meta", "runbook.md"), "utf8")).toBe("# 审阅后的规则\n");
    const document = { target: "memory", content: "人工审阅后的内容", revision: current.revisions.memory };
    writeFileSync(join(dir, "test.md"), "更新后的提案");
    await expect(client.call("review.resolve", { name: "test.md", revision: current.proposalRevisions["test.md"], action: "apply", document }, opts)).rejects.toMatchObject({ code: "REVIEW_CONFLICT" });
    expect(readFileSync(file, "utf8")).toBe("外部修改");
    const latest = await client.call<ReviewInfo>("review.get", undefined, opts);
    const resolve = { name: "test.md", revision: latest.proposalRevisions["test.md"], action: "apply", document };
    await client.call("review.resolve", resolve, { ...opts, requestId: "review-once" });
    await client.call("review.resolve", resolve, { ...opts, requestId: "review-once" });
    expect(readFileSync(file, "utf8")).toBe(document.content);
    expect(existsSync(join(dir, "archived", "test.md"))).toBe(true);
    writeFileSync(join(dir, "dismiss.md"), "# 不采用\n");
    const pending = await client.call<ReviewInfo>("review.get", undefined, opts);
    await client.call("review.resolve", { name: "dismiss.md", action: "dismiss", revision: pending.proposalRevisions["dismiss.md"] }, opts);
    expect(existsSync(join(dir, "archived", "dismiss.md"))).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(document.content);
    const events = await client.call<AuditEvent[]>("audit.tail", { limit: 500 }, opts);
    expect(events.filter(e => e.action === "proposal.apply")).toHaveLength(1);
    expect(events.filter(e => e.action === "proposal.dismiss")).toHaveLength(1);
    expect(events.filter(e => e.action === "meta.save")).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(document.content);
    await expect(client.call("audit.tail", { limit: 501 }, opts)).rejects.toMatchObject({ code: "INVALID_PARAMS" });
    await client.selectVault(second);
    await expect(client.call("review.save", document, opts)).rejects.toMatchObject({ code: "VAULT_CHANGED" });
    expect(readFileSync(join(second, "90-Meta", "memory.md"), "utf8")).not.toBe(document.content);
  });

  test("完整角色管理支持能力配置、本机受信授权与修订冲突检测，tasks.setOptions 读写 allow_worker_done", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-management-"));
    roots.push(root);
    const vault = join(root, "vault");
    mkdirSync(vault);
    const d = await startDaemon({ vault, globalHome: join(root, "home"), host: makeFakeHost(), startScheduler: false });
    daemons.push(d);
    const client = new PipaDaemonClient({ socketPath: d.socketPath, autoReconnect: false });
    clients.push(client); await client.connect();
    const opts = { vaultId: d.status().vaultId! };
    const get = () => client.call<ManagementInfo>("management.get", undefined, opts);
    const change = (input: unknown) => client.call("management.change", input, opts);
    await change({
      kind: "role.save",
      input: { name: "finance", extends: "base", description: "金融数据监控", tools: ["read", "ls", "write", "edit", "bash"], allowDone: true, body: "查询行情并汇报" },
    });
    const role = (await get()).roles.find((r) => r.name === "finance")!;
    expect(role.trusted).toBe(false);
    expect(role.allowDone).toBe(true);
    expect(role.effective.tools).toContain("bash");
    const file = join(vault, "90-Meta", "roles", "finance.md");
    const original = readFileSync(file, "utf8");
    await change({ kind: "role.trust", name: "finance", trusted: true });
    const trusted = (await get()).roles.find((r) => r.name === "finance")!;
    expect(trusted.trusted).toBe(true);
    expect(d.runtime()!.config.trustedRoles).toContain("finance");
    await change({
      kind: "role.save",
      revision: trusted.revision,
      input: { name: "finance", extends: "base", description: "金融行情分析", tools: ["read", "ls", "write", "edit", "bash"], allowDone: true, body: "新正文" },
    });
    const updated = (await get()).roles.find((r) => r.name === "finance")!;
    expect(updated.body).toBe("新正文");
    expect(readFileSync(file, "utf8")).not.toBe(original);
    await expect(change({ kind: "role.delete", name: "finance", revision: role.revision })).rejects.toMatchObject({ code: "REVIEW_CONFLICT" });
    await change({ kind: "role.delete", name: "finance", revision: updated.revision });
    expect(existsSync(file)).toBe(false);
    expect(d.runtime()!.config.trustedRoles).not.toContain("finance");

    // 父子任务创建与 tasks.setOptions
    const parent = await client.tasks.create({ title: "BTC 监控父任务", allowWorkerDone: false });
    const child = await client.tasks.create({ title: "BTC 采样 03:00", parent: parent.id });
    expect((await client.tasks.get(child.id)).effectiveAllowWorkerDone).toBeUndefined();
    await client.tasks.setOptions(parent.id, true);
    const parentDetail = await client.tasks.get(parent.id);
    expect(parentDetail.meta.allow_worker_done).toBe(true);
    expect(parentDetail.children?.map((c) => c.id)).toEqual([child.id]);
    const childDetail = await client.tasks.get(child.id);
    expect(childDetail.parent?.id).toBe(parent.id);
    expect(childDetail.effectiveAllowWorkerDone).toBe(true);
  });

  test("归档预览只读，确认绑定候选和 Vault，重复回执不重复归档", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-archive-"));
    roots.push(root);
    const vault = join(root, "vault");
    mkdirSync(vault);
    const d = await startDaemon({ vault, globalHome: join(root, "home"), host: makeFakeHost(), startScheduler: false });
    daemons.push(d);
    const client = new PipaDaemonClient({ socketPath: d.socketPath, autoReconnect: false });
    clients.push(client); await client.connect();
    const opts = { vaultId: d.status().vaultId! };
    const id = "T-20200101-01";
    const file = taskPath(vault, id);
    const write = (status: string) => createNote(file, { id, status, title: "归档样例", updated: "2020-01-01T12:00:00" }, "# 保留正文");
    const preview = () => client.call<TaskArchivePreview>("tasks.archivePreview", undefined, opts);
    write("done");
    const { ids, revision } = await preview();
    expect(ids).toEqual([id]);
    expect(existsSync(file)).toBe(true);
    write("ready");
    await expect(client.call("tasks.archive", { revision }, opts)).rejects.toMatchObject({ code: "REVIEW_CONFLICT" });
    write("done");
    await expect(client.call("tasks.archive", { revision }, { vaultId: "old-vault" })).rejects.toMatchObject({ code: "VAULT_CHANGED" });
    const apply = () => client.call("tasks.archive", { revision }, { ...opts, requestId: "archive-once" });
    expect(await apply()).toEqual({ archived: [id], count: 1 });
    expect(await apply()).toEqual({ archived: [id], count: 1 });
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(join(vault, ARCHIVE_DIR, id + ".md"), "utf8")).toContain("# 保留正文");
  });

  test("Webhook 地址只保存于本机配置，测试发送按修订校验且不重放", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-notify-rpc-"));
    roots.push(root);
    const vault = join(root, "vault");
    mkdirSync(vault);
    const url = "https://example.invalid/private-fixture?token=not-a-key";
    const sent: string[] = [];
    const notifyTestFetch = (async (input: string) => {
      sent.push(input);
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const d = await startDaemon({ vault, globalHome: join(root, "home"), host: makeFakeHost(), startScheduler: false, notifyTestFetch });
    daemons.push(d);
    const client = new PipaDaemonClient({ socketPath: d.socketPath, autoReconnect: false });
    clients.push(client); await client.connect();
    const opts = { vaultId: d.status().vaultId! };
    const previous = await client.call<NotifySettings>("notify.get", undefined, opts);
    const saved = await client.call<NotifySettings>("notify.save", { revision: previous.revision, enabled: false, levels: ["urgent"], webhookUrl: url }, opts);
    expect(saved).toMatchObject({ webhookConfigured: true, webhookHost: "example.invalid", enabled: false });
    expect(JSON.stringify(saved)).not.toContain("private-fixture");
    expect(readFileSync(join(vault, ".pipa", "local.json"), "utf8")).toContain(url);
    await expect(client.call("notify.test", { revision: previous.revision }, opts)).rejects.toMatchObject({ code: "REVIEW_CONFLICT" });
    const send = () => client.call("notify.test", { revision: saved.revision }, { ...opts, requestId: "notify-test-once" });
    await send(); await send();
    expect(sent).toEqual([url]);
    const kept = await client.call<NotifySettings>("notify.save", { revision: saved.revision, enabled: false, levels: ["ask"] }, opts);
    expect(kept.webhookConfigured).toBe(true);
    const cleared = await client.call<NotifySettings>("notify.save", { revision: kept.revision, enabled: false, levels: ["ask"], webhookUrl: null }, opts);
    expect(cleared.webhookConfigured).toBe(false);
    expect(readFileSync(join(vault, ".pipa", "requests.json"), "utf8")).not.toContain("private-fixture");
    expect(JSON.stringify(await client.call("audit.tail", {}, opts))).not.toContain("private-fixture");
  });

  test("切换 Vault 后只广播当前内核的事件", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-daemon-vault-"));
    roots.push(root);
    const first = join(root, "first");
    const second = join(root, "second");
    mkdirSync(first);
    mkdirSync(second);
    const daemon = await startDaemon({
      vault: first, globalHome: join(root, "home"), host: makeFakeHost(), startScheduler: false,
    });
    daemons.push(daemon);
    const oldBus = daemon.runtime()!.bus;
    const client = new PipaDaemonClient({ socketPath: daemon.socketPath, autoReconnect: false });
    clients.push(client);
    await client.connect();
    const events: string[] = [];
    client.on("state", (data) => {
      if ((data as { vaultChanged?: boolean } | undefined)?.vaultChanged) events.push("switch");
    });
    client.on("router_delta", (data) => events.push(data.delta));
    await client.selectVault(second);
    oldBus.emit("router_delta", { delta: "old" });
    daemon.runtime()!.bus.emit("router_delta", { delta: "current" });
    await waitFor(() => events.includes("current"));
    expect(events).toEqual(["switch", "current"]);
  });

  test("在途写入的回执留在原 Vault，切换后拒绝旧 Vault 的写入与查询", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-receipt-"));
    roots.push(root);
    const first = join(root, "first");
    const second = join(root, "second");
    mkdirSync(first);
    mkdirSync(second);
    const daemon = await startDaemon({
      vault: first, globalHome: join(root, "home"), host: makeFakeHost(), startScheduler: false,
    });
    daemons.push(daemon);
    const client = new PipaDaemonClient({ socketPath: daemon.socketPath, autoReconnect: false });
    clients.push(client);
    await client.connect();
    const { vaultId } = await client.systemStatus();
    expect(vaultId).toBeDefined();
    const kernel = daemon.runtime()!.kernel;
    const create = kernel.createTask.bind(kernel);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    kernel.createTask = async (input) => {
      const result = await create(input);
      started.resolve();
      await release.promise;
      return result;
    };
    const requestId = "task-in-first-vault";
    const write = client.call<{ id: string }>("tasks.create", { title: "Only in first Vault" }, { requestId, vaultId });
    try {
      await started.promise;
      await client.selectVault(second);
      expect(await client.getRequestResult(requestId)).toBeNull();
      await expect(client.call("requests.get", { requestId }, { vaultId })).rejects.toMatchObject({ code: "VAULT_CHANGED" });
      await expect(client.call("tasks.create", { title: "Wrong Vault" }, { requestId: "stale", vaultId }))
        .rejects.toMatchObject({ code: "VAULT_CHANGED" });
    } finally {
      release.resolve();
      await write;
    }
    expect(await client.getRequestResult(requestId)).toBeNull();
    expect((await client.snapshot()).tasks.some((task) => task.title === "Wrong Vault")).toBe(false);
    await client.selectVault(first);
    expect(await client.getRequestResult(requestId)).toMatchObject({ ok: true, result: await write });
  });

  test("Router 对话流式事件、requestId 幂等去重、并发答同一待决、产物安全边界与断线重连", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-daemon-full-"));
    roots.push(root);
    const globalHome = join(root, "home");
    const vault = join(root, "vault");
    mkdirSync(vault, { recursive: true });

    let daemon = await startDaemon({
      vault,
      globalHome,
      host: makeFakeHost(),
      startScheduler: true,
    });
    daemons.push(daemon);

    const c1 = new PipaDaemonClient({ socketPath: daemon.socketPath, autoReconnect: false });
    const c2 = new PipaDaemonClient({ socketPath: daemon.socketPath, autoReconnect: false });
    clients.push(c1, c2);

    await c1.connect();
    await c2.connect();

    // 1. Router 发消息与流式增量
    const deltas: string[] = [];
    c1.on("router_delta", (d) => deltas.push(d.delta));
    await c1.router.message("你好 pipa");
    await waitFor(() => deltas.some((d) => d.includes("收到：你好 pipa")));
    const rInfo = await c1.router.info();
    expect(rInfo.transcript.some((item) => item.text.includes("收到：你好 pipa"))).toBe(true);

    // 2. requestId 幂等去重（重复提交 tasks.create 只生成一个任务）
    const reqId = "create-task-once";
    const t1 = await c1.tasks.create({ title: "幂等任务" }, { requestId: reqId });
    const t2 = await c2.tasks.create({ title: "幂等任务" }, { requestId: reqId });
    expect(t2.id).toBe(t1.id);
    const snapAfterCreate = await c1.snapshot();
    expect(snapAfterCreate.tasks.filter((t) => t.title === "幂等任务").length).toBe(1);

    // requests.get 可查回原结果
    const journalEntry = await c1.getRequestResult(reqId);
    expect(journalEntry?.ok).toBe(true);
    expect((journalEntry?.result as { id: string }).id).toBe(t1.id);

    // 3. 两个客户端并发回答同一待决：第一个成功，第二个拿到 DECISION_ALREADY_RESOLVED + 最新已答状态
    const askRes = await daemon.runtime()!.kernel.ask({ question: "合并 PR？", options: ["同意", "暂缓"], taskId: t1.id });
    if (!("decisionId" in askRes)) throw new Error("expected pending askResult");
    const [r1, r2] = await Promise.allSettled([
      c1.decisions.answer(askRes.decisionId, "同意"),
      c2.decisions.answer(askRes.decisionId, "暂缓"),
    ]);
    const okCount = [r1, r2].filter((r) => r.status === "fulfilled").length;
    const errRes = [r1, r2].find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    expect(okCount).toBe(1);
    expect(errRes?.reason).toBeInstanceOf(DaemonClientError);
    const err = errRes!.reason as DaemonClientError;
    expect(err.code).toBe("DECISION_ALREADY_RESOLVED");
    expect((err.details as { decision?: { status: string } })?.decision?.status).toBe("answered");

    // 4. 日程预览与创建一次性日程
    const preview = await c1.schedules.preview({ kind: "at", afterMinutes: 30 });
    expect(preview.valid).toBe(true);
    const schedList = await c1.schedules.upsert({
      id: "once-test",
      label: "半小时后检查",
      kind: "at",
      at: preview.resolvedAt,
      wake: "检查任务",
    }, { requestId: "sched-once-1" });
    expect(schedList.some((s) => s.def.id === "once-test")).toBe(true);

    // 5. 产物预览/导出与路径安全边界
    const artDir = join(vault, "50-Tasks", "artifacts", t1.id);
    mkdirSync(artDir, { recursive: true });
    writeFileSync(join(artDir, "report.md"), "# 完成报告\n一切正常");
    const secretFile = join(root, "secret.txt");
    writeFileSync(secretFile, "top-secret");
    symlinkSync(secretFile, join(artDir, "evil-link.txt"));

    const artPrev = await c1.tasks.artifact(t1.id, "report.md");
    expect(artPrev.kind).toBe("text");
    if (artPrev.kind === "text") expect(artPrev.text).toContain("完成报告");

    const artExp = await c1.tasks.artifactExport(t1.id, "report.md");
    expect(Buffer.from(artExp.bytesBase64, "base64").toString("utf8")).toContain("完成报告");

    await expect(c1.tasks.artifact(t1.id, "../secret.txt")).rejects.toThrow();
    await expect(c1.tasks.artifact(t1.id, "evil-link.txt")).rejects.toThrow();

    // 6. Daemon 重启（instanceId 变化）：新连接与断线重连都能拿回完整待决与请求幂等记录
    const oldInstance = daemon.instanceId;
    const sockPath = daemon.socketPath;
    await daemon.stop();
    daemons.pop();

    daemon = await startDaemon({
      vault,
      globalHome,
      socketPath: sockPath,
      host: makeFakeHost(),
      startScheduler: false,
    });
    daemons.push(daemon);
    expect(daemon.instanceId).not.toBe(oldInstance);

    const c3 = new PipaDaemonClient({ socketPath: sockPath, autoReconnect: false });
    clients.push(c3);
    const reconnected = await c3.connect();
    expect(reconnected.instanceId).toBe(daemon.instanceId);
    expect(reconnected.snapshot?.decisions.some((d) => d.id === askRes.decisionId && d.status === "answered")).toBe(true);

    // 重启后重复请求同一个 requestId 仍命中持久化去重日志
    const t3 = await c3.tasks.create({ title: "幂等任务" }, { requestId: reqId });
    expect(t3.id).toBe(t1.id);
  });

  test("升级兼容：旧 v1 客户端连新 v2 后台在握手阶段被拒且不伤后台，未知方法按原 id 返回 UNKNOWN_METHOD", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-compat-old-client-"));
    roots.push(root);
    const vault = join(root, "vault");
    mkdirSync(vault);
    const daemon = await startDaemon({
      vault,
      globalHome: join(root, "home"),
      host: makeFakeHost(),
      startScheduler: false,
    });
    daemons.push(daemon);

    const sendRawFrames = (frames: Record<string, unknown>[], expectCount: number): Promise<Record<string, unknown>[]> =>
      new Promise((resolve, reject) => {
        const sock = createConnection(daemon.socketPath);
        const received: Record<string, unknown>[] = [];
        let buf = "";
        const timer = setTimeout(() => {
          sock.destroy();
          reject(new Error(`等待响应超时（已收 ${received.length}/${expectCount}）`));
        }, 3_000);
        sock.setEncoding("utf8");
        sock.on("connect", () => {
          for (const frame of frames) sock.write(`${JSON.stringify(frame)}\n`);
        });
        sock.on("data", (chunk: string) => {
          buf += chunk;
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            received.push(JSON.parse(line) as Record<string, unknown>);
            if (received.length >= expectCount) {
              clearTimeout(timer);
              sock.destroy();
              resolve(received);
              return;
            }
          }
        });
        sock.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

    // 1. 模拟旧版 v1 TUI 握手：在 hello 阶段直接返回 UNSUPPORTED_VERSION 与可操作升级提示，不等到调用 terminal.open。
    const [mismatch] = await sendRawFrames([
      { type: "hello", id: "legacy-hello", protocolVersion: 1, client: { name: "pipa-tui", version: "0.1.4" } },
    ], 1);
    expect(mismatch).toMatchObject({
      type: "res",
      id: "legacy-hello",
      ok: false,
      error: {
        code: "UNSUPPORTED_VERSION",
        details: { serverProtocolVersion: PROTOCOL_VERSION, clientProtocolVersion: 1, pid: process.pid },
      },
    });
    expect(String((mismatch.error as { message: string }).message)).toContain("请升级客户端");
    expect(String((mismatch.error as { message: string }).message)).toContain(`PID ${process.pid}`);

    // 2. 握手通过后若仍发送已删除方法（如 terminal.open），应带原请求 id 立刻返回 UNKNOWN_METHOD，不让调用方干等超时。
    const [, unknownRes] = await sendRawFrames([
      { type: "hello", id: "v2-hello", protocolVersion: PROTOCOL_VERSION, client: { name: "test", version: "0.1.5" } },
      { type: "req", id: "legacy-term-open", method: "terminal.open" },
    ], 2);
    expect(unknownRes).toMatchObject({
      type: "res",
      id: "legacy-term-open",
      ok: false,
      error: { code: "UNKNOWN_METHOD" },
    });

    // 3. 新版 v2 后台保持正常运行，未受不兼容客户端影响。
    const healthy = new PipaDaemonClient({ socketPath: daemon.socketPath, autoReconnect: false });
    clients.push(healthy);
    await healthy.connect();
    expect((await healthy.systemStatus()).instanceId).toBe(daemon.instanceId);
  });

  test("升级兼容：新 v2 客户端与启动器连旧 v1 后台给出带 PID 的重启提示，绝不自动停止旧后台", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-compat-old-daemon-"));
    roots.push(root);
    const globalHome = join(root, "home");
    const runDir = ensurePrivateRunDir(globalHome);
    const socketPath = resolveSocketPath("pipa", globalHome);
    const fakeOldPid = 54321;
    let handshakes = 0;

    // 模拟旧版 v0.1.4 daemon：仅接受 protocolVersion === 1，拒绝 v2 时只返回旧格式错误文本（无 details）。
    const legacyServer: Server = createServer((socket) => {
      let buf = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const frame = JSON.parse(line) as { type: string; id: string; protocolVersion?: number };
          if (frame.type === "hello") {
            handshakes++;
            socket.write(`${JSON.stringify({
              type: "res",
              id: frame.id,
              ok: false,
              error: {
                code: "UNSUPPORTED_VERSION",
                message: `协议版本不匹配：期望 v1，收到 v${frame.protocolVersion}`,
              },
              watermark: 0,
            })}\n`);
            socket.end();
          }
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      legacyServer.once("error", reject);
      legacyServer.listen(socketPath, () => resolve());
    });
    writeFileSync(
      join(runDir, "daemon.json"),
      JSON.stringify({ socketPath, pid: fakeOldPid, protocolVersion: 1, instanceId: "legacy-inst", setup: false }),
      { mode: 0o600 },
    );

    try {
      // 1. PipaDaemonClient 直连旧 v1 后台：返回可操作的中文提示。
      const direct = new PipaDaemonClient({ socketPath, autoReconnect: false });
      clients.push(direct);
      let directErr: unknown;
      try {
        await direct.connect(1_000, false);
      } catch (error) {
        directErr = error;
      }
      expect(directErr).toBeInstanceOf(DaemonClientError);
      expect((directErr as DaemonClientError).code).toBe("UNSUPPORTED_VERSION");
      expect((directErr as DaemonClientError).message).toContain("协议版本较旧（v1）");
      expect((directErr as DaemonClientError).message).toContain(`需要 v${PROTOCOL_VERSION}`);
      expect((directErr as DaemonClientError).message).toContain("未自动停止后台");

      // 2. connectOrStartDaemon 连旧 v1 后台：从 daemon.json 补齐旧后台 PID，不覆盖 socket、不强杀也不拉起第二个后台。
      let launchErr: unknown;
      try {
        await connectOrStartDaemon({ globalHome });
      } catch (error) {
        launchErr = error;
      }
      expect(launchErr).toBeInstanceOf(DaemonClientError);
      expect((launchErr as DaemonClientError).code).toBe("UNSUPPORTED_VERSION");
      expect((launchErr as DaemonClientError).message).toContain(`PID ${fakeOldPid}`);
      expect((launchErr as DaemonClientError).message).toContain("未自动停止后台");
      expect(handshakes).toBe(2);
      expect(legacyServer.listening).toBe(true);
    } finally {
      await new Promise<void>((resolve) => legacyServer.close(() => resolve()));
    }
  });
});
