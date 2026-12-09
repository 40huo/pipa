import { mount, signal, Text } from "nsh";
import { createAppStore } from "./client/create-store";
import { FakeTransport } from "./client/fake-transport";
import { PROTOCOL_VERSION, RealTransport, type SocketClient } from "./client/transport";
import type { RouterInfo, TaskDetail, ServerFrame } from "./client/types";

function check(value: unknown, message: string): void {
  if (!value) throw new Error(message);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const pause = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, ms));
class ControlledTransport extends FakeTransport {
  detail?: Promise<TaskDetail>;
  info?: Promise<RouterInfo>;
  sent: { text: string; id?: string }[] = [];
  override async routerMessage(text: string, _mode?: "steer" | "auto", id?: string) { this.sent.push({ text, id }); }
  override async tasksGet(id: string) { return this.detail ?? super.tasksGet(id); }
  override async routerInfo() { return this.info ?? super.routerInfo(); }
  event(name: string, data: unknown) { this.emit(name, data); }
}

async function storeCases() {
  const a = new ControlledTransport({ vaultPath: "/tmp/test-a" });
  const b = new ControlledTransport({ vaultPath: "/tmp/test-b" });
  const one = createAppStore(a);
  const two = createAppStore(b);
  try {
    await a.connect(); await b.connect();
    await one.refreshAuxState(); await two.refreshAuxState();
    check(one.snapshot()?.vault !== two.snapshot()?.vault, "stores share baseline");
    const old = await a.tasksGet("task-101");
    const delayed = deferred<TaskDetail>();
    a.detail = delayed.promise;
    const reading = one.selectTask("task-101");
    await a.vaultSelect("/tmp/test-c");
    await a.connect();
    a.detail = undefined;
    delayed.resolve(old);
    await reading;
    check(one.selectedTaskId() === null && one.taskDetail() === null, "stale task survived vault switch");
    check(two.snapshot()?.vault === "/tmp/test-b", "second store changed");
    a.simulateConnection("reconnecting");
    await one.sendRouterMessage("queued in C");
    const queuedId = one.offlineQueue()[0]?.id;
    check(queuedId && a.sent.length === 0, "offline message sent early");
    await a.connect();
    await pause();
    check(a.sent[0]?.id === queuedId && one.offlineQueue().length === 0, "same-vault reconnect lost queue identity");
    a.simulateConnection("reconnecting");
    await one.sendRouterMessage("do not send in D");
    await a.vaultSelect("/tmp/test-d");
    await a.connect();
    check(one.offlineQueue().length === 0 && a.sent.length === 1, "offline queue leaked across vaults");
    await two.openDecisionById("dec-conflict-1");
    const outcome = await two.answerDecision("dec-conflict-1", "choose");
    check(outcome.conflict && two.focusedDecisionRecord()?.status === "answered", "conflict not reconciled");
    // Failed transcript read must not erase completed streaming text.
    b.event("router", { busy: true });
    b.event("router_delta", { delta: "temporary reply" });
    const unavailable = deferred<RouterInfo>();
    b.info = unavailable.promise;
    b.event("router", { busy: false });
    unavailable.reject(new Error("transcript unavailable"));
    await pause();
    check(two.routerLive().steps[0]?.text === "temporary reply", "failed read erased live reply");
    b.info = Promise.resolve({ busy: false, transcript: [{ role: "assistant", text: "temporary reply" }] });
    await two.refreshAuxState();
    check(!two.routerLive().active && two.routerInfo()?.transcript.at(-1)?.text === "temporary reply", "transcript handoff failed");
  } finally { one.dispose(); two.dispose(); }
}

async function transportCases() {
  const fake = new FakeTransport();
  const snap = await fake.snapshot();
  const status = await fake.systemStatus();
  let line: ((s: string) => void) | undefined;
  let close: ((reason: string) => void) | undefined;
  let subscriptions = 0;
  let connected = false;
  const send = (frame: ServerFrame) => line?.(JSON.stringify(frame));
  const event = (seq: number) => send({ type: "event", instanceId: status.instanceId, seq, event: "router_delta", data: { delta: String(seq) }, t: "" });
  const socket: SocketClient = {
    async connect() { connected = true; }, isConnected: () => connected,
    onLine(cb) { line = cb; return () => { line = undefined; }; },
    onClose(cb) { close = cb; return () => { close = undefined; }; },
    close() { connected = false; }, dispose() {},
    async sendLine(raw) {
      const req = JSON.parse(raw);
      if (req.type === "hello") send({ type: "hello_ok", id: req.id, protocolVersion: PROTOCOL_VERSION, instanceId: status.instanceId, setup: false, serverVersion: "test", watermark: 10 });
      else if (req.type === "subscribe") {
        subscriptions++;
        const watermark = subscriptions === 1 ? 10 : 14;
        send({ type: "subscribed", id: req.id, instanceId: status.instanceId, watermark, snapshot: snap, status });
        event(watermark); event(watermark + 1);
      }
    },
  };
  const transport = new RealTransport("/unused", () => socket);
  const order: string[] = [];
  transport.onResync(() => order.push("baseline"));
  transport.onEvent((frame) => order.push(String(frame.seq)));
  try {
    await transport.connect({ autoLaunchDaemon: false });
    check(order.join() === "baseline,11", "baseline/event order or duplicate handling");
    event(14); // gap: resubscribe instead of accepting incomplete sequence
    await pause();
    check(order.join() === "baseline,11,baseline,15", "gap did not trigger fresh baseline");
    close?.("test disconnect");
    for (let i = 0; i < 100 && subscriptions < 3; i++) await pause(20);
    check(subscriptions === 3, "reconnect did not resubscribe");
  } finally { transport.disconnect(); }

  // 旧版 v1 daemon 拒绝握手：桌面端直接呈现可操作的版本提示并停止无效重连。
  let mismatchLine: ((s: string) => void) | undefined;
  let mismatchConnected = false;
  let mismatchHelloCalls = 0;
  const mismatchSocket: SocketClient = {
    async connect() { mismatchConnected = true; },
    isConnected: () => mismatchConnected,
    onLine(cb) { mismatchLine = cb; return () => { mismatchLine = undefined; }; },
    onClose() { return () => {}; },
    close() { mismatchConnected = false; },
    dispose() {},
    async sendLine(raw) {
      const req = JSON.parse(raw);
      if (req.type === "hello") {
        mismatchHelloCalls += 1;
        mismatchLine?.(JSON.stringify({
          type: "res",
          id: req.id,
          ok: false,
          error: { code: "UNSUPPORTED_VERSION", message: `协议版本不匹配：期望 v1，收到 v${PROTOCOL_VERSION}` },
          watermark: 0,
        }));
      }
    },
  };
  const mismatchTransport = new RealTransport("/unused", () => mismatchSocket);
  const mismatchStates: { status: string; error?: string }[] = [];
  mismatchTransport.onConnectionChange((st, err) => mismatchStates.push({ status: st, error: err }));
  try {
    let caught: Error | undefined;
    try {
      await mismatchTransport.connect({ autoLaunchDaemon: false });
    } catch (error) {
      caught = error as Error;
    }
    check(caught && caught.message.includes("协议版本较旧（v1）") && caught.message.includes("未自动停止后台"), "desktop mismatch error missing actionable guidance");
    const lastState = mismatchStates.at(-1);
    check(lastState?.status === "error" && lastState.error?.includes("协议版本较旧（v1）"), "desktop mismatch did not settle in error state");
    await pause(50);
    check(mismatchHelloCalls === 1, "desktop mismatch kept retrying handshake");
  } finally { mismatchTransport.disconnect(); }
}

const result = signal("running");
mount(() => <Text>{result()}</Text>);
void (async () => {
  try { await storeCases(); await transportCases(); result.set("client cases passed"); }
  catch (error) { result.set(`client cases failed: ${String(error)}`); }
})();
