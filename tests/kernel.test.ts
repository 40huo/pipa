import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager, type AgentSession, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Audit, type AuditEvent } from "../src/audit.ts";
import { Bus } from "../src/bus.ts";
import { Clock } from "../src/clock.ts";
import { Kernel, taskRevision, type HostApi } from "../src/kernel.ts";
import { listOutboxEntries, writeOutboxEntry } from "../src/outbox.ts";
import { Store } from "../src/state.ts";
import { makeTools } from "../src/tools.ts";
import { createNote, findNote, taskPath, writeMeta } from "../src/vault.ts";

// 内核编排（K 组）。注入假 Host：不碰真实 pi 目录、网络与 key，
// 只验证编排事实——状态流转、排队、超时、恢复、唤醒消息。

const clock = new Clock("UTC");
const rolesTemplate = join(dirname(fileURLToPath(import.meta.url)), "..", "template", "meta", "roles");

let vault = "";
let home = "";
let bus = new Bus();
let store = new Store("", new Bus());
let audit: Audit;
let kernel: Kernel | undefined;
let lastFake: FakeHost;
/** 本地日期（UTC，与审计里的时间戳同一个时钟）。 */
const today = () => clock.date();

beforeEach(() => {
  vault = `/tmp/pipa-kernel-test-${crypto.randomUUID().slice(0, 8)}`;
  mkdirSync(join(vault, "50-Tasks"), { recursive: true });
  vault = realpathSync(vault);
  home = `${vault}-home`;
  cpSync(rolesTemplate, join(vault, "90-Meta", "roles"), { recursive: true });
  bus = new Bus();
  store = new Store(join(home, "state.json"), bus);
  store.load();
  audit = new Audit(home, clock);
});

afterEach(async () => {
  await kernel?.stop();
  kernel = undefined;
  rmSync(vault, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function task(id: string, status = "ready") {
  createNote(taskPath(vault, id), { type: "task", id, title: `任务 ${id}`, status }, "## 摘要\n");
}

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("等待条件超时");
    await new Promise((r) => setTimeout(r, 10));
  }
}

interface FakeHost {
  host: HostApi;
  routerPrompted: string[];
  /** 每个 Worker 会话一个；挂起式 prompt 的释放函数放在最后，emit 用来回放会话事件（如用量）。 */
  workers: { prompted: string[]; release: () => void; emit: (event: unknown) => void }[];
  /** 每次开会的规格：角色、会话文件、注入的系统提示词（S 组看这些）、守卫回调（A 组直接调它）。 */
  specs: { role: string; tools: ToolDefinition[]; builtins: string[]; sessionFile?: string; extraSystem?: string[]; guard: (event: { toolName: string; input: Record<string, unknown> }) => Promise<unknown> }[];
  /** Router 会话的事件回调：回放 message_end 就能让内核看到 Router 的用量。 */
  routerEmit: (event: unknown) => void;
}

/** 假宿主：Router 会话记录唤醒；Worker 会话的 prompt 行为由用例决定。 */
function makeFakeHost(o: {
  workerPrompt?: () => Promise<unknown>;
  workerLastText?: string;
  routerPrompt?: (text: string) => Promise<unknown>;
  routerContextUsage?: () => { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
} = {}): FakeHost {
  const routerPrompted: string[] = [];
  const workers: FakeHost["workers"] = [];
  const specs: FakeHost["specs"] = [];
  let routerEmit: (event: unknown) => void = () => {};
  const settled = () => ({ role: "assistant", stopReason: "stop", content: [] } as const);
  const mkSession = (log: string[], sessionFile?: string): AgentSession => {
    const messages: unknown[] = [];
    return ({
      sessionFile: sessionFile ?? join(home, `fake-${crypto.randomUUID().slice(0, 8)}.jsonl`),
      isStreaming: false,
      messages,
      model: undefined,
      getContextUsage: log === routerPrompted ? () => o.routerContextUsage?.() : undefined,
      async prompt(text: string) {
        log.push(text);
        if (log === routerPrompted) await o.routerPrompt?.(text);
        messages.push(settled());
        return undefined;
      },
      async steer(text: string) {
        log.push(text);
        return undefined;
      },
      async followUp(text: string) {
        log.push(text);
        return undefined;
      },
      async abort() {
        return undefined;
      },
      dispose() {},
      getLastAssistantText: () => (log === routerPrompted ? "Router 回复" : o.workerLastText),
      async setModel() {},
      subscribe() {},
    }) as unknown as AgentSession;
  };

  // 假宿主只实现 Kernel 用到的成员；ModelRuntime 之类的完整类型不伪造，整体断言。
  const host = {
    open: async (spec: { role: { name: string; tools: string[] }; tools: ToolDefinition[]; sessionManager: { sessionFile?: string }; extraSystem?: string[]; onEvent: (event: unknown) => void; guard: never }) => {
      specs.push({ role: spec.role.name, tools: spec.tools, builtins: spec.role.tools, sessionFile: spec.sessionManager?.sessionFile, extraSystem: spec.extraSystem, guard: spec.guard });
      if (spec.role.name === "router") {
        routerEmit = spec.onEvent;
        return mkSession(routerPrompted, spec.sessionManager?.sessionFile);
      }
      const entry = { prompted: [] as string[], release: () => {}, emit: spec.onEvent };
      workers.push(entry);
      const session = mkSession(entry.prompted);
      return {
        ...session,
        async prompt(text: string) {
          entry.prompted.push(text);
          // 用例给了行为就用行为（如立即返回），否则挂到用例释放为止。
          if (o.workerPrompt) await o.workerPrompt();
          else await new Promise<void>((r) => (entry.release = r));
          if (session.messages.at(-1)?.role !== "assistant") session.messages.push(settled() as never);
        },
      } as AgentSession;
    },
    resolveModel: async () => ({}) as never,
    modelLabel: async () => "fake/model",
    modelRuntime: { getAvailable: async () => [] },
  } as unknown as HostApi;
  return { host, routerPrompted, workers, specs, routerEmit: (event) => routerEmit(event) };
}

/** 最近一次 start() 开出来的某个角色的守卫回调：审计用例直接调它，看它怎么记账。 */
const fakeGuard = (role: string) => lastFake.specs.find((s) => s.role === role)!.guard;

/** 收集本用例期间的通知标题。 */
function noteTitles(): () => string[] {
  const out: string[] = [];
  bus.on((e) => {
    if (e.type === "notification") out.push(String((e.data as { title?: string }).title));
  });
  return () => out;
}

async function start(o: {
  trustedRoles?: string[];
  maxWorkers?: number;
  workerPrompt?: () => Promise<unknown>;
  workerLastText?: string;
  routerPrompt?: (text: string) => Promise<unknown>;
  routerContextUsage?: () => { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
  routerRotatePercent?: number;
  routerRotateDays?: number;
  onTaskResolved?: (taskId: string, status: "done" | "dropped", actor: string) => void;
} = {}): Promise<FakeHost> {
  const fake = makeFakeHost(o);
  lastFake = fake;
  kernel = new Kernel({
    vault,
    home,
    clock,
    state: store,
    bus,
    audit,
    maxWorkers: o.maxWorkers ?? 3,
    host: fake.host,
    trustedRoles: o.trustedRoles,
    routerRotatePercent: o.routerRotatePercent,
    routerRotateDays: o.routerRotateDays,
    onTaskResolved: o.onTaskResolved,
  });
  await kernel.start(); // 生产里 main 也是 await 完 start 才派工；不 await 会与 recover 竞态
  return fake;
}

describe("内核编排 · set_task 与问人", () => {
  test("K-1 非法 status 抛错且文件不动", async () => {
    kernel = new Kernel({ vault, home, clock, state: store, bus, audit, maxWorkers: 1 });
    task("T-20261125-01");
    await expect(kernel.setTask("T-20261125-01", { status: "bogus" })).rejects.toThrow("status 只能是");
    expect(findNote(vault, "T-20261125-01")!.meta.status).toBe("ready");
  });

  test("K-2 同一问题回答两次，第二次抛错", async () => {
    kernel = new Kernel({ vault, home, clock, state: store, bus, audit, maxWorkers: 1 });
    const asked = await kernel.ask({ question: "做吗？", timeoutMinutes: 5 }, "router");
    expect(asked).toMatchObject({ pending: true, decisionId: expect.any(String) });
    const d = store.get().decisions.at(-1)!;
    const answered = kernel.answer(d.id, "做");
    expect(answered.status).toBe("answered");
    expect(answered.answer).toBe("做");
    expect(() => kernel!.answer(d.id, "再做一遍")).toThrow("已经回答过了");
  });

  test("K-3 triage 回答：选中置 ready，dropRest 置 dropped", async () => {
    kernel = new Kernel({ vault, home, clock, state: store, bus, audit, maxWorkers: 1 });
    task("T-20261125-01", "candidate");
    task("T-20261125-02", "candidate");
    task("T-20261125-03", "candidate");
    const asked = await kernel.ask(
      { question: "今天做哪些？", kind: "triage", multi: true, options: ["T-20261125-01", "T-20261125-02", "T-20261125-03"], timeoutMinutes: 5 },
      "router",
    );
    expect(asked).toMatchObject({ pending: true });
    const d = store.get().decisions.at(-1)!;
    kernel.answer(d.id, { selected: ["T-20261125-02"], dropRest: true });
    expect(findNote(vault, "T-20261125-01")!.meta.status).toBe("dropped");
    expect(findNote(vault, "T-20261125-02")!.meta.status).toBe("ready");
    expect(findNote(vault, "T-20261125-03")!.meta.status).toBe("dropped");
  });

  test("K-7 ask 非阻塞返回 pending，到期后问题置 expired，不再挂成待决", async () => {
    kernel = new Kernel({ vault, home, clock, state: store, bus, audit, maxWorkers: 1 });
    const d0 = store.get().decisions.length;
    const result = await kernel.ask({ question: "在吗？", timeoutMinutes: 0.001 }, "router");
    expect("pending" in result && result.pending).toBe(true);
    const id = (result as { decisionId: string }).decisionId;
    expect(typeof id).toBe("string");
    await until(() => store.get().decisions.find((x) => x.id === id)?.status === "expired");
    const d = store.get().decisions.find((x) => x.id === id)!;
    expect(d.status).toBe("expired");
    expect(store.get().decisions.filter((x) => x.status === "pending").length).toBe(d0);
    expect(() => kernel!.answer(d.id, "补答")).toThrow("已经关闭");
  });
});

describe("内核编排 · 恢复与派工", () => {
  test("K-4 重启时在跑与排队的都置 failed，并发 [恢复] 唤醒", async () => {
    task("T-20261125-01");
    task("T-20261125-02");
    store.update((s) => {
      s.assignments.push(
        { id: "A-1", taskId: "T-20261125-01", role: "generalist", status: "running", createdAt: clock.stamp() },
        { id: "A-2", taskId: "T-20261125-02", role: "generalist", status: "queued", createdAt: clock.stamp() },
      );
    });
    const fake = await start();
    await until(() => store.get().assignments.every((a) => a.status === "failed"));
    for (const a of store.get().assignments) {
      expect(a.reason).toBe("内核重启时被打断");
      expect(a.failureReason).toBe("interrupted");
    }
    expect(findNote(vault, "T-20261125-01")!.meta.status).toBe("failed");
    expect(findNote(vault, "T-20261125-01")!.meta.failure_reason).toBe("interrupted");
    expect(findNote(vault, "T-20261125-02")!.meta.status).toBe("failed");
    expect(fake.routerPrompted.join("\n")).toContain("[恢复]");
    expect(fake.routerPrompted.join("\n")).toContain("T-20261125-01");
  });

  test("K-5 重复派工返回同一次运行，不重复排队", async () => {
    task("T-20261125-01");
    await start(); // worker prompt 默认挂起
    const first = await kernel!.dispatch("T-20261125-01", { instructions: "干活" });
    const second = await kernel!.dispatch("T-20261125-01", { instructions: "再干" });
    expect(first.status).toBe("running");
    expect(second.assignmentId).toBe(first.assignmentId);
    const active = store.get().assignments.filter((a) => a.status === "running" || a.status === "queued");
    expect(active.length).toBe(1);
    expect(active.filter((a) => a.status === "running").length).toBe(1);
  });

  test("K-6 maxWorkers 满时不 launch，保持 queued", async () => {
    task("T-20261125-01");
    task("T-20261125-02");
    await start({ maxWorkers: 1 });
    await kernel!.dispatch("T-20261125-01", { instructions: "干活" });
    const second = await kernel!.dispatch("T-20261125-02", { instructions: "干活" });
    expect(second.status).toBe("queued");
    expect(findNote(vault, "T-20261125-02")!.meta.status).toBe("ready"); // 没 launch 就不改状态
  });

  test("U-3 Worker 正常结束：任务置 review，[完成] 带最后回复，outbox 送完即清；没上报用量就不记", async () => {
    task("T-20261125-01");
    const fake = await start({ workerPrompt: async () => "ok", workerLastText: "做完了，结论在笔记里。" });
    await kernel!.dispatch("T-20261125-01", { instructions: "干活" });
    await until(() => store.get().assignments.some((a) => a.status === "done"));
    const a = store.get().assignments.find((x) => x.status === "done")!;
    expect(a.lastText).toBe("做完了，结论在笔记里。");
    expect(a.failureReason).toBeUndefined();
    expect(a.usage).toBeUndefined(); // 没上报过用量就不记，免得留一串 0
    expect(findNote(vault, "T-20261125-01")!.meta.status).toBe("review");
    expect(findNote(vault, "T-20261125-01")!.meta.failure_reason).toBeUndefined();
    expect(findNote(vault, "T-20261125-01")!.meta.tokens).toBeUndefined();
    expect(fake.routerPrompted.join("\n")).toContain("[完成]");
    expect(fake.routerPrompted.join("\n")).toContain("做完了");
    expect(listOutboxEntries(home)).toEqual([]); // wake 已递交，条目随之删掉
  });

  test("K-9 带 abortReason 结束：即使 prompt 正常返回也一律 failed，failure_reason 是 aborted", async () => {
    task("T-20261125-01");
    const fake = await start({ workerLastText: "还没干完就被停了。" });
    await kernel!.dispatch("T-20261125-01", { instructions: "干活" });
    await until(() => !!fake.workers[0]); // 等 Worker 会话真正起来
    expect(kernel!.abortTask("T-20261125-01")).toBe(true); // 置 abortReason；假会话的 abort 是空操作
    fake.workers[0].release(); // prompt 正常返回
    await until(() => store.get().assignments.some((a) => a.status === "failed"));
    const a = store.get().assignments.find((x) => x.status === "failed")!;
    expect(a.reason).toBe("人手动停止");
    expect(a.failureReason).toBe("aborted");
    expect(findNote(vault, "T-20261125-01")!.meta.status).toBe("failed");
    expect(findNote(vault, "T-20261125-01")!.meta.failure_reason).toBe("aborted");
    expect(fake.routerPrompted.join("\n")).toContain("[失败]");
    expect(fake.routerPrompted.join("\n")).toContain("人手动停止");
    expect(fake.routerPrompted.join("\n")).toContain("aborted");
  });

  test("K-10 超时被停的失败记 failure_reason: timeout（stall 与它同构）", async () => {
    task("T-20261125-01");
    // max_minutes: 0 的角色让时限立刻触发，不用真等。
    await Bun.write(join(vault, "90-Meta", "roles", "fast.md"), "---\nname: fast\nextends: base\nmax_minutes: 0\n---\n快跑\n");
    const fake = await start({ workerLastText: "被时限掐了。" });
    await kernel!.dispatch("T-20261125-01", { instructions: "干活", role: "fast" });
    await until(() => !!fake.workers[0]);
    await new Promise((r) => setTimeout(r, 20)); // 等 0 分钟的时限先触发（abort 是空操作，只置原因）
    fake.workers[0].release();
    await until(() => store.get().assignments.some((a) => a.status === "failed"));
    const a = store.get().assignments.find((x) => x.status === "failed")!;
    expect(a.reason).toContain("超过 0 分钟");
    expect(a.failureReason).toBe("timeout");
    expect(findNote(vault, "T-20261125-01")!.meta.failure_reason).toBe("timeout");
    expect(fake.routerPrompted.join("\n")).toContain("timeout");
  });
});

describe("内核编排 · 终态 outbox", () => {
  test("O-1 崩溃补送：完成汇报不丢，recover 不误标 interrupted", async () => {
    task("T-20261125-01");
    store.update((s) => {
      s.assignments.push({ id: "A-crash", taskId: "T-20261125-01", role: "generalist", status: "running", createdAt: clock.stamp() });
    });
    // 模拟：Worker 干完了、终态落进 outbox，内核却在 wake 之前死掉。
    writeOutboxEntry(home, {
      assignmentId: "A-crash",
      taskId: "T-20261125-01",
      outcome: "done",
      lastText: "其实干完了，只是没来得及汇报。",
      endedAt: clock.stamp(),
    });
    const fake = await start(); // 重启：openRouter 里先冲刷 outbox，再 recover 对账
    await until(() => store.get().assignments.find((a) => a.id === "A-crash")?.status === "done");
    expect(findNote(vault, "T-20261125-01")!.meta.status).toBe("review");
    expect(listOutboxEntries(home)).toEqual([]);
    const joined = fake.routerPrompted.join("\n");
    expect(joined).toContain("[完成]");
    expect(joined).toContain("补送");
    expect(joined).toContain("其实干完了");
    expect(joined).not.toContain("[恢复]"); // outbox 盖到的派工不算被打断
  });

  test("O-2 崩溃补送：失败汇报带 failure_reason 落盘并叫醒 Router", async () => {
    task("T-20261125-01");
    store.update((s) => {
      s.assignments.push({ id: "A-crash", taskId: "T-20261125-01", role: "generalist", status: "running", createdAt: clock.stamp() });
    });
    writeOutboxEntry(home, {
      assignmentId: "A-crash",
      taskId: "T-20261125-01",
      outcome: "failed",
      reason: "超过 45 分钟",
      failureReason: "timeout",
      endedAt: clock.stamp(),
    });
    const fake = await start();
    await until(() => store.get().assignments.find((a) => a.id === "A-crash")?.status === "failed");
    expect(findNote(vault, "T-20261125-01")!.meta.status).toBe("failed");
    expect(findNote(vault, "T-20261125-01")!.meta.failure_reason).toBe("timeout");
    const joined = fake.routerPrompted.join("\n");
    expect(joined).toContain("[失败]");
    expect(joined).toContain("timeout");
    expect(listOutboxEntries(home)).toEqual([]);
  });

  test("O-3 Router 不在时 wake 递不出去（返回 false，消息留给 outbox / 下次冲刷）", () => {
    kernel = new Kernel({ vault, home, clock, state: store, bus, audit, maxWorkers: 1 });
    expect(kernel.wake("[完成] 测试")).toBe(false);
  });
});

describe("可信执行 · 修订与终态", () => {
  const a = "T-20261125-01";
  const b = "T-20261125-02";

  test("只有本机信任的角色才保留角色声明的 bash", async () => {
    task(a);
    writeFileSync(join(vault, "90-Meta", "roles", "fixture.md"), "---\nname: fixture\nextends: base\ntools: [read, bash]\n---\nfixture\n");
    const fake = await start();
    await kernel!.dispatch(a, { role: "fixture", instructions: "测试权限" });
    expect(fake.specs.find((s) => s.role === "fixture")?.builtins).toEqual(["read"]);
  });

  test("默认 Worker 没有 bash；人的改动优先于 Worker 的状态写入和收尾", async () => {
    task(a);
    const fake = await start();
    const dispatch = await kernel!.dispatch(a, { instructions: "写产物" });
    await until(() => !!fake.workers[0]?.prompted.length);
    const worker = fake.specs.find((s) => s.role === "generalist")!;
    expect(worker.builtins).not.toContain("bash");
    // 模拟在 Obsidian 直接取消。
    writeMeta(taskPath(vault, a), { status: "dropped" });
    const setTask = worker.tools.find((t) => t.name === "set_task")!;
    const result = await setTask.execute("fixture", { id: a, status: "done" } as never, undefined, undefined, undefined as never);
    expect(result.isError).toBe(true);
    fake.workers[0].release();
    await until(() => store.get().assignments.find((r) => r.id === dispatch.assignmentId)?.status === "done");
    expect(findNote(vault, a)?.meta.status).toBe("dropped");
    expect(fake.routerPrompted.at(-1)).toContain("历史汇报");
  });

  test("排队期间被改动的任务不启动；重复派工不新增运行", async () => {
    task(a);
    task(b);
    const fake = await start({ maxWorkers: 1 });
    await kernel!.dispatch(a, { instructions: "第一件" });
    await until(() => !!fake.workers[0]?.prompted.length);
    const queued = await kernel!.dispatch(b, { instructions: "第二件" });
    expect(queued.status).toBe("queued");
    await kernel!.setTask(b, { status: "dropped" }, "human");
    fake.workers[0].release();
    await until(() => store.get().assignments.some((r) => r.id === queued.assignmentId && r.status === "aborted"));
    expect(fake.workers).toHaveLength(1);
    expect(findNote(vault, b)?.meta.status).toBe("dropped");
  });

  test("过期的晨报不覆盖新的人工改动，回答明确返回冲突并唤醒 Router", async () => {
    task(a, "candidate");
    task(b, "candidate");
    const fake = await start();
    const pending = await kernel!.ask({ kind: "triage", options: [a, b], multi: true, question: "选什么？" });
    expect(pending).toMatchObject({ pending: true });
    await kernel!.setTask(a, { status: "dropped" }, "human");
    const answered = kernel!.answer(store.get().decisions[0].id, { selected: [a, b] });
    expect(answered.answer).toEqual({ selected: [b], dropRest: false, conflicts: [a] });
    expect(findNote(vault, a)?.meta.status).toBe("dropped");
    expect(findNote(vault, b)?.meta.status).toBe("ready");
    expect(fake.routerPrompted.at(-1)).toContain("[回答]");
    expect(fake.routerPrompted.at(-1)).toContain("conflicts");
  });

  test("Router 拒绝本轮时终态不被删除，下一次确认后清理", async () => {
    task(a);
    let reject = true;
    const fake = await start({ workerPrompt: async () => {}, routerPrompt: async () => {
      if (reject) throw new Error("fixture: router unavailable");
    } });
    await kernel!.dispatch(a, { instructions: "写产物" });
    await until(() => fake.routerPrompted.length === 1);
    expect(listOutboxEntries(home)).toHaveLength(1);
    reject = false;
    await (kernel as unknown as { deliverOutbox: () => Promise<void> }).deliverOutbox();
    expect(fake.routerPrompted).toHaveLength(2);
    expect(listOutboxEntries(home)).toEqual([]);
  });

  test("Router 未确认时 outbox 保留；重启补送不覆盖人或重记用量", async () => {
    task(a, "running");
    const run = "A-pending-ack";
    const usage = { input: 17, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01 };
    const revision = taskRevision(findNote(vault, a)!.meta);
    store.update((s) => { s.assignments.push({ id: run, taskId: a, role: "generalist", status: "running", createdAt: clock.stamp(), taskRevision: revision }); });
    writeOutboxEntry(home, { assignmentId: run, taskId: a, outcome: "done", usage, taskRevision: revision, version: 1, endedAt: clock.stamp() });
    let release: () => void = () => {};
    const held = new Promise<void>((r) => { release = r; });
    const first = await start({ routerPrompt: async () => held });
    expect(first.routerPrompted.at(-1)).toContain(run);
    expect(listOutboxEntries(home)).toHaveLength(1);
    expect(findNote(vault, a)?.meta.tokens).toMatchObject({ input: 17 });
    await kernel!.stop();
    release();
    // 模拟账本写前被杀：Vault 有投影标识，旧账本不知道这次用量已计入。
    store.update((s) => { const r = s.assignments.find((x) => x.id === run)!; r.status = "running"; r.terminalProjected = undefined; r.terminalRevision = undefined; });
    writeMeta(taskPath(vault, a), { status: "dropped" });
    store = new Store(join(home, "state.json"), bus);
    store.load();
    const next = await start();
    await until(() => listOutboxEntries(home).length === 0);
    expect(next.routerPrompted.at(-1)).toContain("历史汇报");
    expect(findNote(vault, a)?.meta.status).toBe("dropped");
    expect(findNote(vault, a)?.meta.tokens).toMatchObject({ input: 17 });
    expect(store.get().assignments.find((r) => r.id === run)?.usage?.input).toBe(17);
  });
});

describe("内核编排 · 会话恢复门控", () => {
  test("S-1 上次会话文件坏了：不炸、换新会话、明说连续性中断、进毒名单", async () => {
    task("T-20261125-01");
    const corrupt = join(home, "corrupt.jsonl");
    await Bun.write(corrupt, "这不是会话文件，就是乱码");
    store.update((s) => {
      s.assignments.push({ id: "A-old", taskId: "T-20261125-01", role: "generalist", status: "failed", createdAt: clock.stamp(), sessionFile: corrupt, permissionProfile: "restricted" });
    });
    const notes = noteTitles();
    const fake = await start();
    await kernel!.dispatch("T-20261125-01", { instructions: "干活" });
    await until(() => (fake.workers[0]?.prompted.length ?? 0) > 0);
    expect(fake.specs.at(-1)!.role).toBe("generalist");
    expect(fake.specs.at(-1)!.sessionFile).not.toBe(corrupt); // 换了新会话，派工没有失败
    expect(fake.workers[0].prompted[0]).toContain("全新会话"); // 提示词明说连续性中断
    expect(notes().some((t) => t.includes("无法恢复"))).toBe(true);
    expect(store.get().poisonedSessions).toContain(corrupt);
  });

  test("S-2 毒名单里的文件不再重试，也不再重复报", async () => {
    task("T-20261125-01");
    const corrupt = join(home, "corrupt.jsonl");
    await Bun.write(corrupt, "乱码");
    store.update((s) => {
      s.poisonedSessions = [corrupt];
      s.assignments.push({ id: "A-old", taskId: "T-20261125-01", role: "generalist", status: "failed", createdAt: clock.stamp(), sessionFile: corrupt, permissionProfile: "restricted" });
    });
    const notes = noteTitles();
    const fake = await start();
    await kernel!.dispatch("T-20261125-01", { instructions: "干活" });
    await until(() => (fake.workers[0]?.prompted.length ?? 0) > 0);
    expect(fake.workers[0].prompted[0]).toContain("全新会话");
    expect(notes().filter((t) => t.includes("无法恢复")).length).toBe(0); // 上次报过，这次静默换新
  });

  test("S-3 Router 自己的会话文件坏了：内核照常起来，向人明说记忆丢失", async () => {
    const corrupt = join(home, "router-broken.jsonl");
    await Bun.write(corrupt, "乱码");
    store.update((s) => {
      s.router = { sessionFile: corrupt };
    });
    const notes = noteTitles();
    const fake = await start(); // start 不抛错就算起来了
    expect(notes().some((t) => t.includes("Router"))).toBe(true);
    expect(store.get().router.sessionFile).not.toBe(corrupt);
    expect((fake.specs[0].extraSystem ?? []).join("\n")).toContain("全新会话"); // 系统提示词声明连续性中断
  });

  test("S-4 上次会话能打开就续用，不加连续性中断提示", async () => {
    task("T-20261125-01");
    const good = join(home, "good.jsonl");
    await Bun.write(good, "");
    SessionManager.open(good, undefined, join(vault, "50-Tasks", "artifacts", "T-20261125-01")); // 空文件被初始化成合法会话
    store.update((s) => {
      s.assignments.push({ id: "A-old", taskId: "T-20261125-01", role: "generalist", status: "done", createdAt: clock.stamp(), sessionFile: good, permissionProfile: "restricted" });
    });
    const fake = await start();
    await kernel!.dispatch("T-20261125-01", { instructions: "继续上次的" });
    await until(() => (fake.workers[0]?.prompted.length ?? 0) > 0);
    expect(fake.specs.at(-1)!.sessionFile).toBe(good); // 续用，不是新开
    expect(fake.workers[0].prompted[0]).not.toContain("全新会话");
  });
});

describe("内核编排 · 任务之间的阻塞", () => {
  const A = "T-20261125-01";
  const T = "T-20261125-02";
  const B = "T-20261125-03";
  const released = (fake: FakeHost) => fake.routerPrompted.filter((text) => text.includes("[解除]"));

  test("B-1 blocked_by 只校验取值：不能等自己、等的任务必须存在；被拒时文件不动", async () => {
    kernel = new Kernel({ vault, home, clock, state: store, bus, audit, maxWorkers: 1 });
    task(A);
    task(T);
    await expect(kernel.setTask(T, { blocked_by: [T] })).rejects.toThrow("不能等它自己");
    await expect(kernel.setTask(T, { blocked_by: ["T-20261125-99"] })).rejects.toThrow("找不到任务 T-20261125-99");
    await expect(kernel.setTask(T, { blocked_by: ["../etc"] })).rejects.toThrow("不合法");
    expect(findNote(vault, T)!.meta.blocked_by).toBeUndefined();
    await kernel.setTask(T, { status: "blocked", blocked_by: [A] });
    expect(findNote(vault, T)!.meta.blocked_by).toEqual([A]); // frontmatter 里是块状的 YAML 列表
    expect(findNote(vault, T)!.meta.status).toBe("blocked");
  });

  test("B-2 等的任务都结束了才叫：[解除] 一次，带上各自的状态，清掉 blocked_by，状态不动", async () => {
    task(A, "running");
    task(T, "blocked");
    task(B, "running");
    const fake = await start();
    await kernel!.setTask(T, { blocked_by: [A, B] });
    await kernel!.setTask(A, { status: "done" });
    expect(released(fake).length).toBe(0); // 还有一个没结束
    expect(findNote(vault, T)!.meta.blocked_by).toEqual([A, B]);
    await kernel!.setTask(B, { status: "done" });
    expect(released(fake).length).toBe(1);
    expect(released(fake)[0]).toContain(`任务 ${T} 等的任务都结束了`);
    expect(released(fake)[0]).toContain(`${A}（done）`);
    expect(released(fake)[0]).toContain(`${B}（done）`);
    expect(findNote(vault, T)!.meta.blocked_by).toBeUndefined();
    expect(findNote(vault, T)!.meta.status).toBe("blocked"); // 接不接着做是 Router 的事，内核不改
  });

  test("B-3 failed 不算结束；dropped 算；叫过一次之后不再重复叫", async () => {
    task(A, "failed");
    task(T, "blocked");
    const fake = await start();
    await kernel!.setTask(T, { blocked_by: [A] });
    expect(released(fake).length).toBe(0); // failed 可能还会重做
    await kernel!.setTask(A, { status: "ready" });
    expect(released(fake).length).toBe(0);
    await kernel!.setTask(A, { status: "dropped" }); // 人决定不做了：T 不必再等
    expect(released(fake).length).toBe(1);
    expect(released(fake)[0]).toContain("（dropped）");
    // 清掉之后，A 再怎么改也不会再叫。
    await kernel!.setTask(A, { status: "done" });
    await kernel!.setTask(A, { title: "改个标题" });
    expect(released(fake).length).toBe(1);
  });

  test("B-4 等的任务里有一个找不到了（人在 Obsidian 里手写错的 ID）：不放开，也不叫", async () => {
    task(A, "done");
    createNote(taskPath(vault, T), { type: "task", id: T, title: "等 A 和一个不存在的", status: "blocked", blocked_by: [A, "T-20261125-77"] }, "## 摘要\n");
    const fake = await start();
    await kernel!.setTask(T, { status: "blocked" }); // 之后再碰它，结论也一样
    expect(released(fake).length).toBe(0); // 内核不替人决定这个任务该怎么办
    expect(findNote(vault, T)!.meta.blocked_by).toEqual([A, "T-20261125-77"]);
  });

  test("B-5 启动时扫一遍：内核不在的时候，等的任务已经结束了", async () => {
    task(A, "done");
    createNote(taskPath(vault, T), { type: "task", id: T, title: "等 A", status: "blocked", blocked_by: [A] }, "## 摘要\n");
    const fake = await start();
    expect(released(fake).length).toBe(1);
    expect(released(fake)[0]).toContain(`任务 ${T}`);
    expect(findNote(vault, T)!.meta.blocked_by).toBeUndefined();
  });

  test("B-6 任务已经做完，或在跑：不叫", async () => {
    task(A, "done");
    createNote(taskPath(vault, T), { type: "task", id: T, title: "做完的", status: "done", blocked_by: [A] }, "## 摘要\n");
    const fake = await start();
    expect(released(fake).length).toBe(0);
    // 在跑的任务：Router 显然没打算等，也不叫，blocked_by 留着不动。
    task(B, "ready");
    await kernel!.dispatch(B, { instructions: "干活" });
    await until(() => !!fake.workers[0]);
    await kernel!.setTask(B, { blocked_by: [A] });
    expect(released(fake).length).toBe(0);
    expect(findNote(vault, B)!.meta.blocked_by).toEqual([A]);
  });

  test("B-7 人在 Obsidian 里直接改文件（不经 set_task）：文件监听也会叫", async () => {
    task(A, "running");
    task(T, "blocked");
    const fake = await start();
    await kernel!.setTask(T, { blocked_by: [A] });
    const note = findNote(vault, A)!;
    writeFileSync(note.path, readFileSync(note.path, "utf8").replace("status: running", "status: done"));
    await until(() => released(fake).length > 0, 5000);
    expect(released(fake).length).toBe(1);
    expect(findNote(vault, T)!.meta.blocked_by).toBeUndefined();
  });
});

describe("内核编排 · 用量", () => {
  const T = "T-20261125-01";
  /** 模型的一条回复上报的用量（形状同 pi 的 message_end）。 */
  const reply = (input: number, output: number, cost = 0) => ({
    type: "message_end",
    message: { role: "assistant", usage: { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { total: cost } } },
  });
  type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };

  test("U-1 Worker 的用量记进派工账本与任务笔记；Router 的进 status()", async () => {
    task(T);
    const fake = await start({
      workerLastText: "做完了",
      workerPrompt: async () => {
        const emit = fake.workers.at(-1)!.emit;
        emit(reply(1000, 200, 0.01));
        emit(reply(500, 100, 0.005));
        // 不是模型回复的消息（比如工具结果）没有用量，不记。
        emit({ type: "message_end", message: { role: "toolResult", content: "ok" } });
        return "ok";
      },
    });
    await kernel!.dispatch(T, { instructions: "干活" });
    await until(() => store.get().assignments.some((a) => a.status === "done"));
    expect(store.get().assignments.find((a) => a.status === "done")!.usage).toEqual({ input: 1500, output: 300, cacheRead: 0, cacheWrite: 0, cost: 0.015 });
    expect(findNote(vault, T)!.meta.tokens).toEqual({ input: 1500, output: 300, cache_read: 0, cache_write: 0, cost: 0.015 });

    fake.routerEmit(reply(300, 50));
    const usage = (await kernel!.status()).usage as { router: Usage; workers: Usage; total: Usage; workerRuns: number };
    expect(usage.router).toEqual({ input: 300, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0 });
    expect(usage.workers.input).toBe(1500);
    expect(usage.total.input).toBe(1800);
    expect(usage.workerRuns).toBe(1);
  });

  test("U-2 退回重做再跑一次：用量是累加，不是覆盖", async () => {
    task(T);
    const fake = await start({
      workerPrompt: async () => {
        fake.workers.at(-1)!.emit(reply(1000, 200));
        return "ok";
      },
    });
    await kernel!.dispatch(T, { instructions: "第一次" });
    await until(() => store.get().assignments.some((a) => a.status === "done"));
    await kernel!.dispatch(T, { instructions: "重做" });
    await until(() => store.get().assignments.filter((a) => a.status === "done").length === 2);
    expect(findNote(vault, T)!.meta.tokens).toMatchObject({ input: 2000, output: 400 });
    expect(store.get().assignments.filter((a) => a.status === "done").map((a) => a.usage!.input)).toEqual([1000, 1000]);
  });

  test("U-4 崩溃补送的终态也带用量：账本与任务笔记都补上，且只补一次", async () => {
    task(T);
    store.update((s) => {
      s.assignments.push({ id: "A-crash", taskId: T, role: "generalist", status: "running", createdAt: clock.stamp() });
    });
    writeOutboxEntry(home, {
      assignmentId: "A-crash",
      taskId: T,
      outcome: "done",
      usage: { input: 800, output: 120, cacheRead: 0, cacheWrite: 0, cost: 0.002 },
      endedAt: clock.stamp(),
    });
    await start();
    await until(() => store.get().assignments.find((a) => a.id === "A-crash")?.status === "done");
    expect(store.get().assignments.find((a) => a.id === "A-crash")!.usage!.input).toBe(800);
    expect(findNote(vault, T)!.meta.tokens).toMatchObject({ input: 800, output: 120 });
    expect(audit.on(today()).filter((e) => e.action === "outbox.replay").length).toBe(1);
    // 再模拟崩在「账本已落定、outbox 条目还没删」之间：Router 重开冲刷时不重记用量。
    writeOutboxEntry(home, {
      assignmentId: "A-crash",
      taskId: T,
      outcome: "done",
      usage: { input: 800, output: 120, cacheRead: 0, cacheWrite: 0, cost: 0.002 },
      endedAt: clock.stamp(),
    });
    await (kernel as unknown as { deliverOutbox: () => Promise<void> }).deliverOutbox();
    expect(findNote(vault, T)!.meta.tokens).toMatchObject({ input: 800, output: 120 });
    expect(audit.on(today()).filter((e) => e.action === "outbox.replay").length).toBe(2);
  });
});

describe("审计日志", () => {
  const A = "T-20261125-01";
  const B = "T-20261125-02";
  const C = "T-20261125-03";
  const actions = (name: string): AuditEvent[] => audit.on(today()).filter((e) => e.action === name);
  /** 本月审计文件的原文：用来断言「某些东西绝对不在里面」。 */
  const auditText = () => {
    const file = join(home, "audit", `${clock.stamp().slice(0, 7)}.jsonl`);
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  };
  /** pi 的 execute 后两个参数与测试无关，补 undefined。 */
  const exec = (tool: ToolDefinition, params: unknown): Promise<unknown> => tool.execute("c-audit", params as never, undefined, undefined, undefined as never);

  test("A-1 改任务状态：记下是谁改的、从什么改成什么；其余字段只记名字，记账字段不记", async () => {
    kernel = new Kernel({ vault, home, clock, state: store, bus, audit, maxWorkers: 1 });
    task(A);
    await kernel.setTask(A, { status: "review", priority: "high" }); // 内核
    await kernel.setTask(A, { status: "done" }, "router"); // 模型
    await kernel.setTask(A, { title: "换个标题" }, "human"); // 人
    await kernel.setTask(A, { failure_reason: "timeout", tokens: { input: 1 } }, "kernel"); // 记账字段
    expect(actions("task.status").map((e) => [e.actor, e.from, e.to])).toEqual([
      ["kernel", "ready", "review"],
      ["router", "review", "done"],
    ]);
    expect(actions("task.update").map((e) => [e.actor, e.keys])).toEqual([
      ["kernel", ["priority"]],
      ["human", ["title"]],
    ]);
    expect(actions("task.status").every((e) => e.taskId === A)).toBe(true);
  });

  test("A-2 模型经工具做的：Router 的记在 router 名下，Worker 的记在 worker 名下", async () => {
    kernel = new Kernel({ vault, home, clock, state: store, bus, audit, maxWorkers: 1 });
    task(A);
    await exec(makeTools(kernel).find((t) => t.name === "set_task")!, { id: A, status: "blocked" });
    await exec(makeTools(kernel, { taskId: A }).find((t) => t.name === "set_task")!, { id: A, tags: ["btc"] });
    expect(actions("task.status").map((e) => e.actor)).toEqual(["router"]);
    expect(actions("task.update").map((e) => [e.actor, e.keys])).toEqual([["worker", ["tags"]]]);
  });

  test("A-3 派工记派给了谁；派工指令是 prompt，不进日志", async () => {
    task(A);
    await start();
    const r = await kernel!.dispatch(A, { instructions: "这是给 Worker 的完整派工指令 DO-NOT-LOG-7f3a", role: "generalist", fresh: true }, "human");
    expect(actions("task.dispatch")).toEqual([
      { taskId: A, role: "generalist", fresh: true, assignmentId: r.assignmentId, t: expect.any(String), actor: "human", action: "task.dispatch" },
    ]);
    expect(auditText()).not.toContain("DO-NOT-LOG-7f3a");
  });

  test("A-4 Router 侧的守卫：拦下的记规则，改了哪个文件留痕，只读工具不记，绝对路径不进日志", async () => {
    await start();
    const router = fakeGuard("router");
    await router({ toolName: "bash", input: { command: "ls" } });
    writeFileSync(join(vault, "90-Meta", "runbook.md"), "规则");
    await router({ toolName: "read", input: { path: "90-Meta/runbook.md" } });
    await router({ toolName: "edit", input: { path: "90-Meta/runbook.md", oldText: "a", newText: "b" } });
    await router({ toolName: "edit", input: { path: "40-Journal/today.md", oldText: "a", newText: "b" } });
    await router({ toolName: "write", input: { path: join(home, "outside.md"), content: "x" } });
    expect(actions("guard.block").map((e) => [e.actor, e.tool, e.rule])).toEqual([
      ["router", "bash", "router_bash"],
      ["router", "edit", "capability_file"],
      ["router", "write", "router_outside_vault"],
    ]);
    expect(actions("edit").map((e) => [e.actor, e.path])).toEqual([["router", "40-Journal/today.md"]]);
    expect(actions("read")).toEqual([]);
    expect(auditText()).not.toContain(home);
  });

  test("A-5 Worker 侧的守卫：放行的 bash 记命令并脱敏，DENY 拦下的记规则，vault 之外的目标只记文件名，MCP 工具只记名字", async () => {
    task(A);
    const fake = await start({ trustedRoles: ["generalist"] });
    await kernel!.dispatch(A, { instructions: "干活" });
    await until(() => fake.specs.some((s) => s.role === "generalist"));
    const worker = fakeGuard("generalist");
    await worker({ toolName: "bash", input: { command: "curl -H 'Authorization: Bearer abcdef1234567890' https://x.test" } });
    await worker({ toolName: "bash", input: { command: "git push origin main" } });
    await worker({ toolName: "write", input: { path: join(home, "secret.md"), content: "笔记正文 DO-NOT-LOG" } });
    await worker({ toolName: "write", input: { path: "result.md", content: "笔记正文 DO-NOT-LOG" } });
    await worker({ toolName: "yunxiao.create_task", input: { name: "x", token: "abcd1234efgh" } });
    expect(actions("bash").map((e) => e.command)).toEqual(["curl -H 'Authorization: *** ***' https://x.test"]);
    expect(actions("guard.block").map((e) => [e.actor, e.rule, e.taskId, e.path ?? e.command])).toEqual([
      ["worker", "deny_bash", A, "git push origin main"],
      ["worker", "worker_scope", A, "(vault 外)secret.md"],
    ]);
    expect(actions("write").map((e) => e.path)).toEqual([`50-Tasks/artifacts/${A}/result.md`]);
    expect(actions("tool.call").map((e) => [e.taskId, e.tool])).toEqual([[A, "yunxiao.create_task"]]);
    expect(auditText()).not.toContain("DO-NOT-LOG");
    expect(auditText()).not.toContain("abcd1234efgh");
    expect(auditText()).not.toContain(home);
  });

  test("A-6 问人与回答：问题与回答只留脱敏后的短片段；超时也记", async () => {
    kernel = new Kernel({ vault, home, clock, state: store, bus, audit, maxWorkers: 1 });
    await kernel.ask({ question: "要做吗？password=hunter2", kind: "question", taskId: A, level: "ask", timeoutMinutes: 5 }, "router");
    const d = store.get().decisions.at(-1)!;
    expect(actions("decision.ask")).toEqual([
      { decisionId: d.id, kind: "question", level: "ask", taskId: A, question: "要做吗？password=***", t: expect.any(String), actor: "router", action: "decision.ask" },
    ]);
    kernel.answer(d.id, "做吧，token=abcd1234efgh");
    expect(actions("decision.answer")).toEqual([{ decisionId: d.id, taskId: A, answer: "做吧，token=***", t: expect.any(String), actor: "human", action: "decision.answer" }]);
    const second = await kernel.ask({ question: "在吗？", timeoutMinutes: 0.001 }, "router");
    const d2Id = (second as { decisionId: string }).decisionId;
    await until(() => store.get().decisions.find((x) => x.id === d2Id)?.status === "expired");
    expect(actions("decision.expired").map((e) => e.decisionId)).toEqual([d2Id]);
  });

  test("A-7 内核叫 Router 只记标签与关联的任务，Worker 结束记结果；最后回复不进日志", async () => {
    task(A);
    await start({ workerPrompt: async () => "ok", workerLastText: "Worker 的最后回复 DO-NOT-LOG" });
    await kernel!.dispatch(A, { instructions: "干活" }, "router");
    await until(() => store.get().assignments.some((a) => a.status === "done"));
    expect(actions("kernel.start").length).toBe(1);
    expect(actions("router.wake").map((e) => [e.tag, e.taskId])).toEqual([["[完成]", A]]);
    expect(actions("worker.end")).toEqual([{ taskId: A, assignmentId: expect.any(String), outcome: "done", t: expect.any(String), actor: "kernel", action: "worker.end" }]);
    expect(auditText()).not.toContain("DO-NOT-LOG");
  });

  test("A-8 人在 Obsidian 里改任务笔记：记一笔与改完后的状态；内核自己写的不算人改的", async () => {
    task(A, "ready"); // 内核会写它
    task(B, "done"); // 只有「人」会写它
    await start();
    await kernel!.setTask(A, { status: "done" });
    await new Promise((r) => setTimeout(r, 900)); // 等文件监听（400ms 折叠）过去
    expect(actions("task.edit")).toEqual([]);
    // 模拟人在 Obsidian 里保存：直接改文件，不经内核。
    const note = findNote(vault, B)!;
    writeFileSync(note.path, readFileSync(note.path, "utf8").replace("status: done", "status: ready"));
    await until(() => actions("task.edit").length > 0, 5000);
    expect(actions("task.edit")).toEqual([{ taskId: B, status: "ready", t: expect.any(String), actor: "human", action: "task.edit" }]);
  });

  test("A-9 status() 把今天撞守卫的次数给巡检看", async () => {
    await start();
    const router = fakeGuard("router");
    await router({ toolName: "bash", input: { command: "ls" } });
    await router({ toolName: "bash", input: { command: "ls" } });
    await router({ toolName: "write", input: { path: "/etc/passwd", content: "x" } });
    const status = (await kernel!.status()) as { guardBlocks: { today: number; byRule: Record<string, number>; last: { rule: string; actor: string }[] } };
    expect(status.guardBlocks.today).toBe(3);
    expect(status.guardBlocks.byRule).toEqual({ router_bash: 2, router_outside_vault: 1 });
    expect(status.guardBlocks.last.map((b) => [b.actor, b.rule])).toEqual([
      ["router", "router_bash"],
      ["router", "router_bash"],
      ["router", "router_outside_vault"],
    ]);
  });

  test("A-10 人在页面上的操作：中止、发消息只记事实不记内容；人发的消息不算内核唤醒", async () => {
    task(A);
    const fake = await start();
    await kernel!.dispatch(A, { instructions: "干活" });
    await until(() => !!fake.workers[0]);
    kernel!.workerMessage(A, "这是人说的一句话 DO-NOT-LOG");
    expect(kernel!.abortTask(A)).toBe(true);
    kernel!.routerMessage("人问 Router 的一句话 DO-NOT-LOG", "steer");
    expect(actions("worker.message").map((e) => [e.taskId, e.chars, e.steer])).toEqual([[A, "这是人说的一句话 DO-NOT-LOG".length, false]]);
    expect(actions("worker.abort").map((e) => e.taskId)).toEqual([A]);
    expect(actions("router.message").map((e) => [e.mode, e.chars])).toEqual([["steer", "人问 Router 的一句话 DO-NOT-LOG".length]]);
    expect(actions("router.wake")).toEqual([]);
    expect(auditText()).not.toContain("DO-NOT-LOG");
  });

  test("A-11 重启对账与解除阻塞都留痕", async () => {
    task(A);
    task(B, "done");
    createNote(taskPath(vault, C), { type: "task", id: C, title: "等 B", status: "blocked", blocked_by: [B] }, "## 摘要\n");
    store.update((s) => {
      s.assignments.push({ id: "A-old", taskId: A, role: "generalist", status: "running", createdAt: clock.stamp() });
    });
    await start();
    expect(actions("kernel.recover")).toEqual([{ tasks: [A], t: expect.any(String), actor: "kernel", action: "kernel.recover" }]);
    expect(actions("task.unblocked").map((e) => [e.taskId, e.blockers])).toEqual([[C, [`${B}:done`]]]);
    expect(actions("router.wake").map((e) => e.tag)).toEqual(["[恢复]", "[解除]"]);
  });
});

describe("长跑止血不变量", () => {
  const A = "T-20261125-01";
  const B = "T-20261125-02";

  test("Router 保留 grep 与 find（仍无 bash）；非受信 Worker 仍收窄掉 grep / find / bash", async () => {
    task(A);
    writeFileSync(join(vault, "90-Meta", "roles", "searcher.md"), "---\nname: searcher\nextends: base\ntools: [read, grep, find, bash, write]\n---\nsearcher\n");
    const fake = await start();
    const routerSpec = fake.specs.find((s) => s.role === "router")!;
    expect(routerSpec.builtins).toEqual(["read", "grep", "find", "write", "edit"]);
    await kernel!.dispatch(A, { role: "searcher", instructions: "查资料" });
    await until(() => fake.specs.some((s) => s.role === "searcher"));
    expect(fake.specs.find((s) => s.role === "searcher")!.builtins).toEqual(["read", "write"]);
  });

  test("重启恢复孤儿 pending 决策：已过期的立刻置 expired，未过期的重挂定时器到期关闭", async () => {
    const past = clock.stamp(new Date(Date.now() - 60_000));
    const soonMs = Date.now() + 80;
    store.update((s) => {
      // 模拟旧版 state.json：只有 timeoutAt 字符串，没有 timeoutAtMs。
      s.decisions.push({
        id: "D-overdue",
        kind: "question",
        question: "过期问题",
        level: "ask",
        createdAt: clock.stamp(new Date(Date.now() - 120_000)),
        timeoutAt: past,
        status: "pending",
      });
      s.decisions.push({
        id: "D-soon",
        kind: "question",
        question: "即将过期的问题",
        level: "ask",
        createdAt: clock.stamp(),
        timeoutAt: clock.stamp(new Date(soonMs)),
        timeoutAtMs: soonMs,
        status: "pending",
      });
    });
    await start();
    expect(store.get().decisions.find((d) => d.id === "D-overdue")?.status).toBe("expired");
    expect(store.get().decisions.find((d) => d.id === "D-soon")?.status).toBe("pending");
    await until(() => store.get().decisions.find((d) => d.id === "D-soon")?.status === "expired");
    expect(audit.tail(20).filter((e) => e.action === "decision.expired").map((e) => e.decisionId)).toEqual(["D-overdue", "D-soon"]);
  });

  test("Outbox 毒消息不阻塞后续终态；连续失败 3 次后退避并告警一次", async () => {
    task(A, "running");
    task(B, "running");
    const revA = taskRevision(findNote(vault, A)!.meta);
    const revB = taskRevision(findNote(vault, B)!.meta);
    store.update((s) => {
      s.assignments.push(
        { id: "A-1-poison", taskId: A, role: "generalist", status: "running", createdAt: clock.stamp(), taskRevision: revA },
        { id: "A-2-good", taskId: B, role: "generalist", status: "running", createdAt: clock.stamp(), taskRevision: revB },
      );
    });
    writeOutboxEntry(home, { assignmentId: "A-1-poison", taskId: A, outcome: "done", taskRevision: revA, version: 1, endedAt: clock.stamp() });
    writeOutboxEntry(home, { assignmentId: "A-2-good", taskId: B, outcome: "done", taskRevision: revB, version: 1, endedAt: clock.stamp() });

    const notes = noteTitles();
    const fake = await start({
      routerPrompt: async (text) => {
        if (text.includes("A-1-poison")) throw new Error("fixture: poison entry");
      },
    });
    // 第一轮里 A-1-poison 失败，但 A-2-good 立刻被放行并清理。
    await until(() => listOutboxEntries(home).length === 1);
    expect(listOutboxEntries(home).map((e) => e.assignmentId)).toEqual(["A-1-poison"]);
    expect(fake.routerPrompted.some((m) => m.includes("A-2-good"))).toBe(true);

    // 再失败两次（累计 3 次）后进入退避并仅告警一次；第 4 次冲刷直接跳过不再打 Router。
    const deliver = () => (kernel as unknown as { deliverOutbox: () => Promise<void> }).deliverOutbox();
    await deliver();
    await deliver();
    const promptsAfterThird = fake.routerPrompted.filter((m) => m.includes("A-1-poison")).length;
    expect(promptsAfterThird).toBe(3);
    expect(notes().filter((t) => t.includes(A)).length).toBe(1);
    expect(audit.tail(20).some((e) => e.action === "outbox.deferred" && e.assignmentId === "A-1-poison")).toBe(true);

    await deliver();
    expect(fake.routerPrompted.filter((m) => m.includes("A-1-poison")).length).toBe(3);
  });

  test("Worker 超时按墙钟判定：休眠导致单调时钟滞后时仍立即超时中止", async () => {
    task(A);
    const fake = await start({ workerLastText: "休眠前还没干完。" });
    await kernel!.dispatch(A, { instructions: "干活" });
    await until(() => !!fake.workers[0]);
    const internal = kernel as unknown as {
      workers: Map<string, { startedAt: number; lastEvent: number }>;
      checkWorkerTimers: (run: unknown, role: unknown, now?: number) => void;
    };
    const [run] = [...internal.workers.values()];
    const role = { maxMinutes: 45 };
    // 模拟系统休眠 60 分钟后醒来：now 远超 startedAt + 45m。
    internal.checkWorkerTimers(run, role, run.startedAt + 60 * 60_000);
    fake.workers[0].release();
    await until(() => store.get().assignments.some((a) => a.status === "failed"));
    const failed = store.get().assignments.find((a) => a.status === "failed")!;
    expect(failed.failureReason).toBe("timeout");
    expect(findNote(vault, A)!.meta.failure_reason).toBe("timeout");
  });
});

describe("非阻塞 ask、Worker done 授权与 Router 自动轮换", () => {
  const A = "T-20261125-01";
  const B = "T-20261125-02";

  test("Router 提问立即返回，不阻塞后续 Worker 终态验收投递", async () => {
    task(A);
    const fake = await start({ workerPrompt: async () => "ok", workerLastText: "产物已就绪。" });
    const asked = await kernel!.ask({ question: "今天优先做哪个？", kind: "question" }, "router");
    expect("pending" in asked && asked.pending).toBe(true);
    const decisionId = (asked as { decisionId: string }).decisionId;
    expect(typeof decisionId).toBe("string");
    expect(kernel!.isRouterBusy()).toBe(false);

    // 问题尚未回答期间，Worker 正常完成并立刻通过 outbox 投递给 Router 验收。
    await kernel!.dispatch(A, { instructions: "执行任务" });
    await until(() => fake.routerPrompted.some((m) => m.includes("[完成]") && m.includes(A)));
    expect(listOutboxEntries(home)).toEqual([]);

    // 人稍后回答，Router 收到 [回答] 唤醒。
    kernel!.answer(decisionId, "先做 A");
    expect(fake.routerPrompted.at(-1)).toContain("[回答]");
    expect(fake.routerPrompted.at(-1)).toContain("先做 A");
  });

  test("Worker 提问非阻塞：任务转入 blocked 并释放并发槽位，不误发 [完成]；人回答后提醒 Router 续跑", async () => {
    task(A);
    task(B);
    const fake = await start({ maxWorkers: 1 });
    await kernel!.dispatch(A, { instructions: "先问清楚再做" });
    await until(() => !!fake.workers[0]);
    const workerAsk = fake.specs.find((s) => s.role === "generalist")!.tools.find((t) => t.name === "ask")!;
    const askRes = await workerAsk.execute("c-ask", { question: "输出要 PDF 还是 Markdown？" } as never, undefined, undefined, undefined as never) as { content: { text: string }[] };
    const { decisionId } = JSON.parse(askRes.content[0].text) as { pending: true; decisionId: string };
    expect(decisionId).toBeTruthy();

    // Worker 结束当前轮，释放唯一的并发槽位。
    fake.workers[0].release();
    await until(() => store.get().assignments.some((a) => a.taskId === A && a.status === "done"));
    expect(findNote(vault, A)!.meta.status).toBe("blocked");
    expect(listOutboxEntries(home)).toEqual([]);
    // 没有误当作待验收唤醒 Router。
    expect(fake.routerPrompted.some((m) => m.includes("[完成]"))).toBe(false);

    // 槽位已释放：任务 B 可以立刻启动。
    const dB = await kernel!.dispatch(B, { instructions: "做另一个任务" });
    expect(dB.status).toBe("running");

    // 人回答任务 A 的提问：Router 收到 [回答] 并附带受阻续跑提示。
    kernel!.answer(decisionId, "用 Markdown");
    expect(fake.routerPrompted.at(-1)).toContain("[回答]");
    expect(fake.routerPrompted.at(-1)).toContain("用 Markdown");
    expect(fake.routerPrompted.at(-1)).toContain("受阻状态");
  });

  test("Worker 默认禁止 set_task 写入 done / dropped；角色或任务显式授权后可写 done 且收尾保留 done", async () => {
    task(A);
    const fake = await start();
    await kernel!.dispatch(A, { instructions: "默认角色测试" });
    await until(() => !!fake.workers[0]);
    const defaultSetTask = fake.specs.find((s) => s.role === "generalist")!.tools.find((t) => t.name === "set_task")!;
    const denyDone = await defaultSetTask.execute("c-1", { id: A, status: "done" } as never, undefined, undefined, undefined as never) as { isError?: boolean; content: { text: string }[] };
    expect(denyDone.isError).toBe(true);
    expect(denyDone.content[0].text).toContain("默认禁止 Worker");
    const denyDrop = await defaultSetTask.execute("c-2", { id: A, status: "dropped" } as never, undefined, undefined, undefined as never) as { isError?: boolean; content: { text: string }[] };
    expect(denyDrop.isError).toBe(true);
    expect(denyDrop.content[0].text).toContain("不能直接取消");
    expect(findNote(vault, A)!.meta.status).toBe("running");
    fake.workers[0].release();
    await until(() => findNote(vault, A)!.meta.status === "review");

    // 角色级显式授权 allow_done: true
    writeFileSync(join(vault, "90-Meta", "roles", "auto.md"), "---\nname: auto\nextends: base\ntools: [read, write]\nallow_done: true\n---\n确定性任务角色\n");
    // 手动触发角色重载
    await kernel!.setTask(A, { status: "ready" }, "human");
    (kernel as unknown as { roles: { load: () => void } }).roles.load();
    await kernel!.dispatch(A, { role: "auto", instructions: "完成后直接标 done" });
    await until(() => fake.workers.length === 2);
    const autoSetTask = fake.specs.find((s) => s.role === "auto")!.tools.find((t) => t.name === "set_task")!;
    const okRoleDone = await autoSetTask.execute("c-3", { id: A, status: "done" } as never, undefined, undefined, undefined as never) as { isError?: boolean };
    expect(okRoleDone.isError).toBeUndefined();
    fake.workers[1].release();
    await until(() => fake.routerPrompted.some((m) => m.includes("已由授权 Worker 直接标记完成")));
    expect(findNote(vault, A)!.meta.status).toBe("done");

    // 任务级显式授权 allowWorkerDone: true（即使派给默认 generalist 也允许直接 done）
    const created = await kernel!.createTask({ title: "确定性导出任务", allowWorkerDone: true }, "human");
    const idC = String(created.meta.id);
    expect(created.meta.allow_worker_done).toBe(true);
    await kernel!.dispatch(idC, { instructions: "直接完成" });
    await until(() => fake.workers.length === 3);
    const taskSetTask = fake.specs.at(-1)!.tools.find((t) => t.name === "set_task")!;
    const okTaskDone = await taskSetTask.execute("c-4", { id: idC, status: "done" } as never, undefined, undefined, undefined as never) as { isError?: boolean };
    expect(okTaskDone.isError).toBeUndefined();
    fake.workers[2].release();
    await until(() => store.get().assignments.some((a) => a.taskId === idC && a.status === "done"));
    expect(findNote(vault, idC)!.meta.status).toBe("done");
  });

  test("Router 上下文达到阈值时自动交接轮换，开启新会话文件并重置 createdAt", async () => {
    let pct = 10;
    const fake = await start({
      routerRotatePercent: 65,
      routerContextUsage: () => ({ tokens: 90_000, contextWindow: 128_000, percent: pct }),
    });
    const firstFile = store.get().router.sessionFile;
    // 先跑一轮让会话有消息，再把上下文抬过阈值触发自动轮换。
    kernel!.wake("[巡检]");
    await until(() => fake.routerPrompted.length === 1);
    pct = 72;
    fake.routerEmit({ type: "agent_settled" });
    await until(() => store.get().router.sessionFile !== firstFile);
    expect(fake.routerPrompted.some((m) => m.includes("[轮换交接]"))).toBe(true);
    const latestSpec = fake.specs.filter((s) => s.role === "router").at(-1)!;
    expect(latestSpec.extraSystem?.join("\n")).toContain("会话轮换");
    expect(audit.tail(20).some((e) => e.action === "router.rotate" && e.percent === 72)).toBe(true);
  });

  test("Router 会话存活超过设定天数时自动轮换，且交接失败仍能切换新会话", async () => {
    const oldStamp = clock.stamp(new Date(Date.now() - 20 * 86_400_000));
    store.update((s) => {
      s.router.createdAt = oldStamp;
    });
    const fake = await start({
      routerRotateDays: 14,
      routerPrompt: async (text) => {
        if (text.includes("[轮换交接]")) throw new Error("context full");
      },
    });
    const firstFile = store.get().router.sessionFile;
    fake.routerEmit({ type: "agent_settled" });
    await until(() => store.get().router.sessionFile !== firstFile);
    expect(store.get().router.createdAt).not.toBe(oldStamp);
    expect(audit.tail(20).some((e) => e.action === "router.rotate" && Number(e.ageDays) >= 19)).toBe(true);
  });

  test("重启恢复时取消被打断 Worker 的孤儿 pending 提问，保留已正常进入 blocked 的提问", async () => {
    task(A, "running");
    task(B, "blocked");
    const future = Date.now() + 60_000;
    store.update((s) => {
      s.assignments.push({ id: "A-dead", taskId: A, role: "generalist", status: "running", createdAt: clock.stamp() });
      s.decisions.push(
        { id: "D-orphan", kind: "question", question: "生前提问", level: "ask", taskId: A, createdAt: clock.stamp(), timeoutAtMs: future, status: "pending" },
        { id: "D-blocked", kind: "question", question: "已受阻提问", level: "ask", taskId: B, createdAt: clock.stamp(), timeoutAtMs: future, status: "pending" },
      );
    });
    await start();
    expect(store.get().decisions.find((d) => d.id === "D-orphan")?.status).toBe("cancelled");
    expect(store.get().decisions.find((d) => d.id === "D-blocked")?.status).toBe("pending");
  });
});

describe("AI-Native 父子任务、自动去重与状态驱动中止", () => {
  test("Router createTaskForModel 支持父子任务、指定角色与 (source, source_id) 幂等去重", async () => {
    writeFileSync(join(vault, "90-Meta", "roles", "finance.md"), "---\nname: finance\nextends: base\ndescription: 金融数据监控\n---\n查询行情\n");
    await start();
    const parent = await kernel!.createTaskForModel({ title: "BTC 价格小时监控", status: "ready" });
    expect(parent.created).toBe(true);
    const child1 = await kernel!.createTaskForModel({
      title: "BTC 采样 03:00",
      status: "ready",
      parent: parent.id,
      role: "finance",
      source: "btc-monitor",
      sourceId: "2026-12-07T03:00",
    });
    expect(child1.created).toBe(true);
    const dup = await kernel!.createTaskForModel({
      title: "BTC 采样 03:00 重复",
      status: "ready",
      parent: parent.id,
      role: "finance",
      source: "btc-monitor",
      sourceId: "2026-12-07T03:00",
    });
    expect(dup).toEqual({ id: child1.id, status: "ready", created: false });
    const note = findNote(vault, child1.id)!;
    expect(note.meta.parent).toBe(parent.id);
    expect(note.meta.role).toBe("finance");
    const st = await kernel!.status() as { openTasks: { id: string; subtasks?: { total: number } }[] };
    expect(st.openTasks.find((t) => t.id === parent.id)?.subtasks?.total).toBe(1);
  });

  test("子任务默认禁止 Worker 直接标 done；父任务经人开启 allow_worker_done 后子任务自动继承授权", async () => {
    await start();
    const parent = await kernel!.createTask({ title: "BTC 监控父任务", allowWorkerDone: false }, "human");
    const parentId = String(parent.meta.id);
    const child = await kernel!.createTaskForModel({ title: "BTC 采样 03:00", status: "ready", parent: parentId });
    await expect(kernel!.setTask(child.id, { status: "done" }, "worker")).rejects.toThrow("默认禁止 Worker 直接将任务置为 done");
    await kernel!.setTask(parentId, { allow_worker_done: true }, "human");
    const next = await kernel!.setTask(child.id, { status: "done" }, "worker");
    expect(next.status).toBe("done");
  });

  test("Router 把运行中任务置为 blocked 会自动中止活跃 Worker 并保留 blocked 状态", async () => {
    const id = "T-20261125-01";
    task(id);
    const fake = await start({ workerLastText: "半途而废" });
    await kernel!.dispatch(id, { instructions: "监控中" });
    await until(() => !!fake.workers[0]);
    await kernel!.setTask(id, { status: "blocked" }, "router");
    fake.workers[0].release();
    await until(() => store.get().assignments.some((a) => a.taskId === id && a.status === "failed"));
    // 任务状态保持 blocked，不被 Worker 终态投影覆盖为 failed。
    expect(findNote(vault, id)?.meta.status).toBe("blocked");
    expect(store.get().assignments.find((a) => a.taskId === id)?.failureReason).toBe("aborted");
  });

  test("Router 禁止将新子任务挂到已结束的父任务下（防止借旧父任务继承 allow_worker_done）", async () => {
    await start();
    const parent = await kernel!.createTask({ title: "已完成父任务", status: "done", allowWorkerDone: true }, "human");
    const parentId = String(parent.meta.id);
    await expect(
      kernel!.createTaskForModel({ title: "试图挂靠的新任务", status: "ready", parent: parentId }),
    ).rejects.toThrow("已结束");

    const droppedParent = await kernel!.createTask({ title: "已放弃父任务", status: "dropped" }, "human");
    await expect(
      kernel!.createTaskForModel({ title: "挂靠到放弃任务", status: "ready", parent: String(droppedParent.meta.id) }),
    ).rejects.toThrow("已结束");
  });

  test("父任务置为 dropped 会联动中止运行中的子任务 Worker，并触发 onTaskResolved 回调；done 也会触发回调", async () => {
    const resolvedCalls: { taskId: string; status: string; actor: string }[] = [];
    const fake = await start({
      workerLastText: "运行中",
      onTaskResolved: (taskId, status, actor) => {
        resolvedCalls.push({ taskId, status, actor });
      },
    });
    const parent = await kernel!.createTask({ title: "BTC 周期监控", status: "ready" }, "human");
    const parentId = String(parent.meta.id);
    const child = await kernel!.createTaskForModel({ title: "BTC 采样 03:00", status: "ready", parent: parentId });
    await kernel!.dispatch(child.id, { instructions: "采样中" });
    await until(() => !!fake.workers[0]);

    await kernel!.setTask(parentId, { status: "dropped" }, "human");
    fake.workers[0].release();
    await until(() => store.get().assignments.some((a) => a.taskId === child.id && a.status === "failed"));
    expect(store.get().assignments.find((a) => a.taskId === child.id)?.failureReason).toBe("aborted");
    expect(resolvedCalls).toEqual([{ taskId: parentId, status: "dropped", actor: "human" }]);

    const parent2 = await kernel!.createTask({ title: "另一个父任务", status: "ready" }, "human");
    const parent2Id = String(parent2.meta.id);
    await kernel!.setTask(parent2Id, { status: "done" }, "router");
    expect(resolvedCalls).toContainEqual({ taskId: parent2Id, status: "done", actor: "router" });
  });
});
