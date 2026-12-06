import { describe, expect, test } from "bun:test";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { makeTools, type KernelApi } from "../src/tools.ts";

// 工具面不变量（T 组）：模型看到的契约就是这些名字与行为，改了要同步 runbook 与 AGENTS.md。

/** pi 的 execute 后两个参数（onUpdate / ctx）与测试无关，补 undefined。 */
const exec = (tool: ToolDefinition, params: unknown, signal?: AbortSignal): Promise<ExecResult> =>
  tool.execute("c-test", params as never, signal, undefined, undefined as never) as Promise<ExecResult>;

/** 记录调用的假内核：工具测试只关心参数原样到达、错误如实变成 isError。 */
function fakeApi(over: Partial<KernelApi> = {}): { api: KernelApi; calls: Record<string, unknown[]> } {
  const calls: Record<string, unknown[]> = {};
  const record = (name: string) => (calls[name] ??= []);
  const api: KernelApi = {
    async createTaskForModel(input) {
      record("createTaskForModel").push([input]);
      return { id: "T-20261206-01", status: input.status ?? "candidate", created: true };
    },
    async setTask(id, patch) {
      record("setTask").push([id, patch]);
      return { id, ...patch };
    },
    async dispatch(id, opts) {
      record("dispatch").push([id, opts]);
      return { status: "queued", assignmentId: "A-test" };
    },
    async manageSchedule(req, actor) {
      record("manageSchedule").push([req, actor]);
      return { ok: true, id: req.id };
    },
    ask(req, owner) {
      record("ask").push([req, owner]);
      return Promise.resolve({ pending: true, decisionId: "D-test" });
    },
    notify(req) {
      record("notify").push([req]);
    },
    async status() {
      record("status").push([]);
      return { ok: true };
    },
    ...over,
  };
  return { api, calls };
}

type ExecResult = { content: { type: string; text: string }[]; details: unknown; isError?: boolean };

describe("工具面 · Router", () => {
  test("T-1 Router 恒带七个工具，create_task / status / dispatch / schedule 仅 Router 有", () => {
    const { api } = fakeApi();
    expect(makeTools(api).map((t) => t.name)).toEqual(["create_task", "set_task", "status", "dispatch", "schedule", "ask", "notify"]);
  });

  test("Router 的 create_task 支持父任务、角色与去重键，不暴露 allow_worker_done", async () => {
    const { api, calls } = fakeApi();
    const createTask = makeTools(api).find((t) => t.name === "create_task")!;
    expect(JSON.stringify(createTask.parameters)).not.toContain("allow_worker_done");
    const r = await exec(createTask, {
      title: "BTC 采样 03:00",
      status: "ready",
      parent: "T-20261206-00",
      role: "finance",
      source: "btc",
      source_id: "20261207-03",
    });
    expect(r.isError).toBeUndefined();
    expect(calls.createTaskForModel).toEqual([[{
      title: "BTC 采样 03:00",
      status: "ready",
      priority: undefined,
      planned: undefined,
      role: "finance",
      tags: undefined,
      parent: "T-20261206-00",
      blockedBy: undefined,
      body: undefined,
      source: "btc",
      sourceId: "20261207-03",
    }]]);
  });

  test("Router 的 schedule 工具透传起止时间与关联父任务", async () => {
    const { api, calls } = fakeApi();
    const sched = makeTools(api).find((t) => t.name === "schedule")!;
    const r = await exec(sched, {
      action: "upsert",
      id: "btc-monitor",
      kind: "cron",
      cron: "0 * * * *",
      start_at: "2026-12-07T03:00:00",
      end_at: "2026-12-07T10:00:00",
      task_id: "T-20261206-01",
      wake: "[监控] 采集 BTC 价格",
    });
    expect(r.isError).toBeUndefined();
    expect(calls.manageSchedule[0]).toEqual([
      expect.objectContaining({
        action: "upsert",
        id: "btc-monitor",
        kind: "cron",
        cron: "0 * * * *",
        startAt: "2026-12-07T03:00:00",
        endAt: "2026-12-07T10:00:00",
        taskId: "T-20261206-01",
        wake: "[监控] 采集 BTC 价格",
      }),
      "router",
    ]);
  });

  test("Router 的 set_task 原样传到内核，不暴露 parent 或 allow_worker_done", async () => {
    const { api, calls } = fakeApi();
    const setTask = makeTools(api).find((t) => t.name === "set_task")!;
    expect(JSON.stringify(setTask.parameters)).not.toContain("allow_worker_done");
    expect(JSON.stringify(setTask.parameters)).not.toContain("\"parent\"");
    const r = await exec(setTask, { id: "T-20261125-01", status: "done" });
    expect(r.isError).toBeUndefined();
    expect(calls.setTask).toEqual([["T-20261125-01", { status: "done" }]]);
  });

  test("set_task 的 blocked_by 原样传到内核，[] 表示取消；取值合不合法由内核校验", async () => {
    const { api, calls } = fakeApi();
    const setTask = makeTools(api).find((t) => t.name === "set_task")!;
    expect(JSON.stringify(setTask.parameters)).toContain("blocked_by");
    await exec(setTask, { id: "T-20261125-01", status: "blocked", blocked_by: ["T-20261125-02"] });
    await exec(setTask, { id: "T-20261125-01", blocked_by: [] });
    expect(calls.setTask).toEqual([
      ["T-20261125-01", { status: "blocked", blocked_by: ["T-20261125-02"] }],
      ["T-20261125-01", { blocked_by: [] }],
    ]);
  });
});

describe("工具面 · Worker", () => {
  test("T-2 Worker 只有 set_task / ask / notify，没有 create_task / dispatch / schedule / status", () => {
    const { api } = fakeApi();
    const names = makeTools(api, { taskId: "T-20261125-01" }).map((t) => t.name);
    expect(names).toEqual(["set_task", "ask", "notify"]);
  });

  test("T-3 Worker set_task 自己的任务正常到达且仅允许 status 与 tags", async () => {
    const { api, calls } = fakeApi();
    const setTask = makeTools(api, { taskId: "T-20261125-01" }).find((t) => t.name === "set_task")!;
    expect(JSON.stringify(setTask.parameters)).not.toContain("\"role\"");
    expect(JSON.stringify(setTask.parameters)).not.toContain("allow_worker_done");
    const r = await exec(setTask, { id: "T-20261125-01", status: "review", tags: ["btc"] });
    expect(r.isError).toBeUndefined();
    expect(calls.setTask).toEqual([["T-20261125-01", { status: "review", tags: ["btc"] }]]);
  });

  test("T-4 Worker set_task 别的任务报错，且不碰内核", async () => {
    const { api, calls } = fakeApi();
    const setTask = makeTools(api, { taskId: "T-20261125-01" }).find((t) => t.name === "set_task")!;
    const r = await exec(setTask, { id: "T-20261125-02", status: "done" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("出错：");
    expect(r.content[0].text).toContain("只能改自己的任务");
    expect(calls.setTask).toBeUndefined();
  });

  test("T-5 ask 非阻塞立即登记并返回 pending；运行已中止时返回 cancelled 不调用内核", async () => {
    const { api, calls } = fakeApi();
    const ask = makeTools(api, { taskId: "T-20261125-01" }).find((t) => t.name === "ask")!;
    const ok = await exec(ask, { question: "在吗？" });
    expect(JSON.parse(ok.content[0].text)).toEqual({ pending: true, decisionId: "D-test" });
    expect(calls.ask[0]).toEqual([{ question: "在吗？", multi: undefined, kind: undefined, taskId: "T-20261125-01", level: undefined, timeoutMinutes: undefined }, "T-20261125-01"]);

    const ac = new AbortController();
    ac.abort();
    const cancelled = await exec(ask, { question: "已中止" }, ac.signal);
    expect(JSON.parse(cancelled.content[0].text)).toEqual({ answered: false, reason: "cancelled" });
    expect(calls.ask.length).toBe(1);
  });

  test("T-6 工具内部抛错如实变成 isError，模型能看到中文错误", async () => {
    const { api } = fakeApi({
      async setTask() {
        throw new Error("status 只能是：candidate / ready / …");
      },
    });
    const setTask = makeTools(api).find((t) => t.name === "set_task")!;
    const r = await exec(setTask, { id: "T-20261125-01", status: "bogus" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("出错：status 只能是");
  });
});
