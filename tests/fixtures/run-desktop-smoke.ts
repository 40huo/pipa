import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startDaemon, type PipaDaemon } from "../../src/daemon/server.ts";
import { PipaDaemonClient } from "../../src/daemon/client.ts";
import { saveSchedules } from "../../src/scheduler.ts";
import { makeFakeHost } from "./fake-daemon-host.ts";

const desktop = resolve(import.meta.dir, "../../src/desktop");
const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-ui-"));
const desktopSocket = join(root, "desktop.sock");
const daemonSocket = join(root, "daemon.sock");
const firstVault = join(root, "vault-a");
const nextVault = join(root, "vault-b");
const entry = join(desktop, `generated-daemon-${crypto.randomUUID()}.test.ts`);
const sockets = new Set<Socket>();
const released = Promise.withResolvers<void>();
let dropped = false;
let reconnected = false;
let sawStreamingDelta = false;
const lostWrites = new Map<string, string>();
const recovered = new Set<string>();
const attempts = new Map<string, number>();
const prompts = new Map<string, number>();
const missingReceipt = "unknown receipt check";
let firstTaskPath: string | undefined;
let readOldTask = 0;
let delayedDetailDelivered = false;
let daemon: PipaDaemon | undefined;
let client: PipaDaemonClient | undefined;

// 仅测试链路：让模型继续运行，但在第一个流式增量后切断桌面端连接。
const relay = createServer((app) => {
  if (dropped) reconnected = true;
  const upstream = createConnection(daemonSocket);
  sockets.add(app).add(upstream);
  const requests = new Map<string, { key: string; requestId: string }>();
  const lookups = new Map<string, string>();
  let outbound = "";
  app.setEncoding("utf8");
  app.on("data", (chunk: string) => {
    outbound += chunk;
    let newline: number;
    while ((newline = outbound.indexOf("\n")) >= 0) {
      const line = outbound.slice(0, newline);
      outbound = outbound.slice(newline + 1);
      const frame = JSON.parse(line);
      const key = frame.method === "router.message" ? frame.params.text
        : frame.method === "tasks.create" && frame.params.title === "Receipt task" ? "tasks.create"
        : frame.method === "schedules.runNow" ? "schedules.runNow" : undefined;
      if (key) {
        attempts.set(key, (attempts.get(key) ?? 0) + 1);
        if (key !== "desktop ipc check") requests.set(frame.id, { key, requestId: frame.requestId });
      }
      if (frame.method === "requests.get") lookups.set(frame.id, frame.params.requestId);
      upstream.write(line + "\n");
    }
  });
  let buffer = "";
  let delayedDetail: string | undefined;
  upstream.setEncoding("utf8");
  upstream.on("data", (chunk: string) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const frame = JSON.parse(line);
      if (firstTaskPath && frame.type === "res" && frame.ok && frame.result?.path === firstTaskPath && ++readOldTask === 2) {
        delayedDetail = line;
        continue;
      }
      if (frame.type === "res") {
        const write = requests.get(frame.id);
        const lookup = lookups.get(frame.id);
        requests.delete(frame.id);
        lookups.delete(frame.id);
        if (write && frame.ok && !lostWrites.has(write.key)) {
          lostWrites.set(write.key, write.requestId);
          app.end();
          upstream.destroy();
          break;
        }
        if (lookup && lookup === lostWrites.get(missingReceipt)) {
          app.write(JSON.stringify({ ...frame, ok: true, result: null }) + "\n");
          continue;
        }
        if (lookup && frame.result?.requestId === lookup) recovered.add(lookup);
      }
      app.write(line + "\n");
      if (delayedDetail && frame.type === "subscribed" && frame.snapshot?.vault === nextVault) {
        delayedDetailDelivered = true;
        app.write(delayedDetail + "\n");
        delayedDetail = undefined;
      }
      if (frame.event === "router_delta") sawStreamingDelta = true;
      // 先让发消息的回执到达，再断线；回执丢失是另一条用例。
      if (!dropped && sawStreamingDelta && frame.type === "res" && frame.ok) {
        dropped = true;
        app.end();
        upstream.destroy();
        released.resolve();
        break;
      }
    }
  });
  for (const [socket, peer] of [[app, upstream], [upstream, app]] as const) {
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      sockets.delete(socket);
      peer.destroy();
    });
  }
});

try {
  mkdirSync(firstVault);
  mkdirSync(nextVault);
  daemon = await startDaemon({
    globalHome: join(root, "home"), socketPath: daemonSocket, vault: nextVault,
    startScheduler: true, discoverLastVault: false,
    host: makeFakeHost({ onRouterPrompt: async (text, emit) => {
      prompts.set(text, (prompts.get(text) ?? 0) + 1);
      if (text === "desktop ipc check") {
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "临时流式片段" } });
        await released.promise;
      }
    } }),
  });
  client = new PipaDaemonClient({ socketPath: daemonSocket, autoReconnect: false });
  await client.connect();
  const { id: nextTaskId } = await client.call<{ id: string }>("tasks.create", { title: "Vault B task", body: "Vault B note" });
  mkdirSync(join(firstVault, "90-Meta"));
  saveSchedules(firstVault, [{ id: "receipt-test", cron: "0 0 29 2 *", wake: "receipt schedule check" }]);
  await client.selectVault(firstVault);
  const { id: firstTaskId } = await client.call<{ id: string }>("tasks.create", { title: "Vault A task", body: "Vault A note" });
  firstTaskPath = (await client.tasks.get(firstTaskId)).path;
  await new Promise<void>((done, fail) => {
    relay.once("error", fail);
    relay.listen(desktopSocket, done);
  });
  const fixture = {
    desktopSocket, daemonSocket, missingSocket: join(root, "missing.sock"),
    nextVault, firstTaskId, nextTaskId, pid: daemon.status().pid,
  };
  writeFileSync(entry, `import { testDaemon } from "./smoke/daemon-scenario";\ntestDaemon(${JSON.stringify(fixture)});\n`, { flag: "wx" });
  const nsh = Bun.spawn(["nsh", "test", entry, ...process.argv.slice(2)], {
    cwd: desktop, env: { ...process.env, PIPA_HOME: join(root, "home") }, stdout: "inherit", stderr: "inherit",
  });
  if (await nsh.exited !== 0) throw new Error("桌面 daemon 冒烟测试失败");
  if (!dropped || !reconnected) throw new Error("桌面测试没有实际覆盖断线重连");
  if (!delayedDetailDelivered) throw new Error("未注入 Vault 切换后的旧详情回执");
  for (const key of ["chat receipt check", "tasks.create", "schedules.runNow", missingReceipt]) {
    const id = lostWrites.get(key);
    if (!id || attempts.get(key) !== 1 || recovered.has(id) !== (key !== missingReceipt)) {
      throw new Error(`未按预期恢复回执或重复提交了写请求：${key}`);
    }
  }
  for (const text of ["chat receipt check", missingReceipt]) {
    if (prompts.get(text) !== 1) throw new Error("Router 消息未恰好触发一次");
  }
  if (!readFileSync(join(nextVault, "90-Meta", "memory.md"), "utf8").includes("desktop review smoke marker")) {
    throw new Error("桌面规则编辑未写入当前 Vault");
  }
  await client.selectVault(firstVault);
  const snap = await client.snapshot();
  if (snap.tasks.filter((task) => task.title === "Receipt task").length !== 1) throw new Error("建任务副作用不正确");
  if (snap.schedules.find((item) => item.def.id === "receipt-test")?.deliveries?.length !== 1) {
    throw new Error("立即触发日程副作用不正确");
  }
} finally {
  released.resolve();
  client?.disconnect();
  for (const socket of sockets) socket.destroy();
  relay.close();
  await daemon?.stop();
  rmSync(entry, { force: true });
  rmSync(root, { recursive: true, force: true });
}
