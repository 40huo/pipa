import { describe, expect, test } from "bun:test";
import type { ConciergeMessageItem, TaskRun } from "@pipa/protocol";
import {
  consumeSseBuffer,
  inspectLiveChatStream,
  inspectLiveTaskStream,
  reconcileStreamsOnSync,
} from "../src/lib/stream-reconcile.ts";
import { appendStreamChunk, createEmptyStreamTrace } from "../src/lib/trace-adapter.ts";

function makeLive(opts: {
  key: string;
  turnId?: string;
  taskId?: string;
  runId?: string;
  active: boolean;
  seq?: number;
  text?: string;
}) {
  let trace = createEmptyStreamTrace();
  trace = appendStreamChunk(trace, opts.seq ?? 1, { kind: "state", state: "running" });
  if (opts.text) {
    trace = appendStreamChunk(trace, (opts.seq ?? 1) + 1, { kind: "text_delta", text: opts.text });
  }
  return {
    key: opts.key,
    turnId: opts.turnId,
    taskId: opts.taskId,
    runId: opts.runId,
    trace,
    active: opts.active,
  };
}

describe("v3.6 SSE parser (consumeSseBuffer)", () => {
  test("解析跨 chunk 截断、CRLF、心跳注释、多行 data 与 id 游标", () => {
    const step1 = consumeSseBuffer("", ": keepalive\r\n\r\nid: 42\r\ndata: {\"type\":\"chat");
    expect(step1.events).toEqual([]);

    const step2 = consumeSseBuffer(step1.rest, ".stream\",\"seq\":42}\r\n\r\ndata: line1\ndata: line2\n\n");
    expect(step2.events).toEqual([
      { id: 42, data: '{"type":"chat.stream","seq":42}' },
      { id: null, data: "line1\nline2" },
    ]);
    expect(step2.rest).toBe("");
  });
});

describe("v3.6 sync 权威对账 (reconcileStreamsOnSync)", () => {
  test("收敛服务端已结束的僵尸流并切换已更新的 turnId/runId", () => {
    const prevChats = {
      "thread-zombie": makeLive({ key: "thread-zombie", turnId: "t1", active: true }),
      "thread-still-live": makeLive({ key: "thread-still-live", turnId: "t2", active: true }),
      "thread-replaced": makeLive({ key: "thread-replaced", turnId: "t3-old", active: true }),
      "thread-idle-old": makeLive({ key: "thread-idle-old", turnId: "t0", active: false }),
    };
    const prevTasks = {
      "task-zombie": makeLive({ key: "task-zombie", taskId: "task-zombie", runId: "r1", active: true }),
      "task-live": makeLive({ key: "task-live", taskId: "task-live", runId: "r2", active: true }),
    };

    const res = reconcileStreamsOnSync(
      prevChats,
      prevTasks,
      [
        { threadId: "thread-still-live", turnId: "t2" },
        { threadId: "thread-replaced", turnId: "t3-new" },
      ],
      [{ taskId: "task-live", runId: "r2" }],
    );

    expect(Object.keys(res.nextChats)).toEqual(["thread-still-live"]);
    expect(res.staleChatThreadIds.sort()).toEqual(["thread-replaced", "thread-zombie"]);
    expect(Object.keys(res.nextTasks)).toEqual(["task-live"]);
    expect(res.staleTaskIds).toEqual(["task-zombie"]);
    expect(res.staleRunIds).toEqual(["r1"]);
  });
});

describe("v3.6 ChatPage & TaskDetailView 去重守卫", () => {
  test("同 turnId 已落盘 finished 终态时绝不渲染僵尸实时块并触发清理", () => {
    const live = makeLive({ key: "concierge", turnId: "turn-1", active: true, text: "旧分片" });
    const msgs: ConciergeMessageItem[] = [
      {
        id: "m1",
        role: "assistant",
        kind: "message",
        text: "完整回复",
        createdAt: 1000,
        turnId: "turn-1",
        traceSteps: [
          { seq: 1, createdAt: 1000, kind: "status", state: "running" },
          { seq: 2, createdAt: 1200, kind: "finished", status: "done", text: "完整回复" },
        ],
      },
    ];

    const insp = inspectLiveChatStream(live, msgs, "旧分片");
    expect(insp.showLiveBlock).toBe(false);
    expect(insp.isTurnRunning).toBe(false);
    expect(insp.shouldClear).toBe(true);
    expect(insp.turnFinishedPersisted).toBe(true);
  });

  test("post_message 提前落盘到 finished 之间的重叠窗口不重复正文与时间线", () => {
    const live = makeLive({ key: "concierge", turnId: "turn-2", active: true, text: "先发一条汇报" });
    const msgs: ConciergeMessageItem[] = [
      {
        id: "m2",
        role: "assistant",
        kind: "message",
        text: "先发一条汇报",
        createdAt: 2000,
        turnId: "turn-2",
        traceSteps: [{ seq: 10, createdAt: 2000, kind: "status", state: "running" }],
      },
    ];

    const insp = inspectLiveChatStream(live, msgs, "先发一条汇报");
    expect(insp.showLiveBlock).toBe(true);
    expect(insp.isTurnRunning).toBe(true);
    expect(insp.suppressLiveText).toBe(true);
    expect(insp.dedupePersistedTraceForTurnId).toBe("turn-2");
    expect(insp.shouldClear).toBe(false);
  });

  test("TaskDetailView 在运行已结束时隐藏僵尸实时块并触发清理", () => {
    const live = makeLive({ key: "task-1", taskId: "task-1", runId: "run-1", active: true });
    const runs = [
      { id: "run-1", status: "done", traceSteps: [] } as unknown as TaskRun,
    ];
    expect(inspectLiveTaskStream(live, runs)).toEqual({
      showLiveBlock: false,
      shouldClear: true,
      activeRunId: null,
    });

    const runningRuns = [
      { id: "run-1", status: "running", traceSteps: [] } as unknown as TaskRun,
    ];
    expect(inspectLiveTaskStream(live, runningRuns)).toEqual({
      showLiveBlock: true,
      shouldClear: false,
      activeRunId: "run-1",
    });
  });

  test("同一任务多 Run 按 runId 独立对账：互不覆盖、各自清理", () => {
    const { inspectLiveTaskRuns } = require("../src/lib/stream-reconcile.ts") as typeof import("../src/lib/stream-reconcile.ts");
    const prevTasks = {
      "run-a": makeLive({ key: "run-a", taskId: "task-shared", runId: "run-a", active: true, seq: 10, text: "A" }),
      "run-b": makeLive({ key: "run-b", taskId: "task-shared", runId: "run-b", active: true, seq: 11, text: "B" }),
      "run-c": makeLive({ key: "run-c", taskId: "task-shared", runId: "run-c", active: true, seq: 12, text: "C" }),
    };

    const synced = reconcileStreamsOnSync(
      {},
      prevTasks,
      [],
      [
        { taskId: "task-shared", runId: "run-a" },
        { taskId: "task-shared", runId: "run-b" },
      ],
    );
    expect(Object.keys(synced.nextTasks).sort()).toEqual(["run-a", "run-b"]);
    expect(synced.staleRunIds).toEqual(["run-c"]);
    expect(synced.staleTaskIds).toEqual(["task-shared"]);

    const inspected = inspectLiveTaskRuns(synced.nextTasks, "task-shared", [
      { id: "run-a", status: "done", traceSteps: [] } as unknown as TaskRun,
      { id: "run-b", status: "running", traceSteps: [] } as unknown as TaskRun,
    ]);
    expect(inspected.staleRunIds).toEqual(["run-a"]);
    expect(inspected.activeRunIds).toEqual(["run-b"]);
    expect(inspected.liveEntries.map((e) => e.runId)).toEqual(["run-b"]);
  });
});
