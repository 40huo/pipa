// PiPa v3.6 全局 SSE（GET /api/events）与 presence.update RPC 回归测试
import { describe, expect, test } from "bun:test";
import type { ServerFrame } from "@pipa/protocol";
import { createBunDaemonServer, type RunnerWsData } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";
import { openSseStream } from "./helpers/sse.ts";

const SECRET = "v36-sse-secret";

describe("PiPa v3.6: 全局 SSE (/api/events) 权威对账、补帧与心跳", () => {
  test("鉴权校验、SSE 响应头、: keepalive 心跳与旧 /ws 404", async () => {
    const orch = await PipaLocalOrchestrator.open({ dbPath: ":memory:", masterSecret: SECRET });
    const daemon = createBunDaemonServer(orch, { masterSecret: SECRET, heartbeatIntervalMs: 40 });
    const server = Bun.serve<RunnerWsData>({
      hostname: "127.0.0.1",
      port: 0,
      fetch: daemon.fetch,
      websocket: daemon.websocket,
    });
    const base = `http://127.0.0.1:${server.port}`;

    try {
      // 未授权与错误令牌均返回 401
      expect((await fetch(`${base}/api/events`)).status).toBe(401);
      expect(
        (await fetch(`${base}/api/events`, { headers: { authorization: "Bearer wrong" } })).status,
      ).toBe(401);
      expect((await fetch(`${base}/api/events?token=wrong`)).status).toBe(401);

      // 浏览器旧 /ws 已彻底移除
      expect((await fetch(`${base}/ws`)).status).toBe(404);
      expect((await fetch(`${base}/ws?token=${SECRET}`)).status).toBe(404);

      // 主路径 Authorization: Bearer 鉴权 + 标准 SSE 响应头
      const ac = new AbortController();
      const res = await fetch(`${base}/api/events`, {
        headers: { authorization: `Bearer ${SECRET}` },
        signal: ac.signal,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      expect(res.headers.get("cache-control")).toContain("no-cache");
      expect(res.headers.get("cache-control")).toContain("no-transform");
      expect(res.headers.get("x-accel-buffering")).toBe("no");

      const sse = await openSseStream(res, ac);
      try {
        const sync = sse.frames[0]!;
        expect(sync.type).toBe("sync");
        if (sync.type === "sync") {
          expect(sync.clientId.length).toBeGreaterThan(0);
          expect(sync.activeChats).toEqual([]);
          expect(sync.activeTasks).toEqual([]);
          expect(typeof sync.headBbSeq).toBe("number");
          expect(typeof sync.headEventSeq).toBe("number");
          expect(sync.conciergeState).toMatchObject({ presenceState: "away", holdingUpdatesCount: 0 });
        }

        // 心跳注释帧（: keepalive）
        const hb = await sse.waitForRaw((chunk) => chunk.includes(": keepalive"), 500);
        expect(hb).toContain(": keepalive");
      } finally {
        await sse.close();
      }

      // 兼容 ?token= 查询参数鉴权
      const ac2 = new AbortController();
      const sse2 = await openSseStream(
        await fetch(`${base}/api/events?token=${SECRET}`, { signal: ac2.signal }),
        ac2,
      );
      expect(sse2.clientId.length).toBeGreaterThan(0);
      await sse2.close();
    } finally {
      daemon.hub.close();
      server.stop(true);
      await orch.close();
    }
  });

  test("建连 sync 快照与 Last-Event-ID / afterTraceSeq 活跃轮次补帧（已完成轮次不回放）", async () => {
    const orch = await PipaLocalOrchestrator.open({ dbPath: ":memory:", masterSecret: SECRET });
    const daemon = createBunDaemonServer(orch, { masterSecret: SECRET });
    const server = Bun.serve<RunnerWsData>({
      hostname: "127.0.0.1",
      port: 0,
      fetch: daemon.fetch,
      websocket: daemon.websocket,
    });
    const base = `http://127.0.0.1:${server.port}`;

    try {
      // 创建真实任务与执行记录，满足 execution_traces 外键约束
      const liveTask = await orch.workspace.createTask({
        projectId: "personal-ops",
        title: "活跃任务",
        dispatchMode: "backlog_only",
      });
      const liveRun = await orch.taskRuns.startRun({
        taskId: liveTask.id,
        projectId: "personal-ops",
        roleId: "writer",
        runtimeId: "pi-durable",
        focusId: "f1",
        requestText: "执行中",
      });
      const doneThread = await orch.chat.create("global", "已结束会话");

      // 模拟一个进行中的对话轮次与一个进行中的任务执行
      const chatRec = orch.traces.recorder({ threadId: "concierge", turnId: "turn-live-1" });
      chatRec.record({ kind: "state", state: "running" });
      chatRec.record({ kind: "thinking_delta", text: "第一步" });
      chatRec.record({ kind: "text_delta", text: "半截回复" });
      await chatRec.flush();

      const taskRec = orch.traces.recorder({ taskId: liveTask.id, runId: liveRun.id });
      taskRec.record({ kind: "state", state: "running" });
      taskRec.record({ kind: "tool_start", callId: "c1", tool: "bb_read", argsJson: "{}", summary: "读文档" });
      await taskRec.flush();

      // 模拟一个已完成的轮次（不应出现在 activeChats 也不应回放）
      const doneRec = orch.traces.recorder({ threadId: doneThread.id, turnId: "turn-done-1" });
      doneRec.record({ kind: "state", state: "running" });
      doneRec.record({ kind: "finished", status: "done", text: "已完成" });
      await doneRec.flush();

      const chatSteps = await orch.traces.byTurn("concierge", "turn-live-1");
      const taskSteps = await orch.traces.byRun(liveRun.id);
      expect(chatSteps.length).toBe(3);
      expect(taskSteps.length).toBe(2);

      // 1) 首次建连：sync 包含两个活跃对象，且回放全部已有分片
      const ac1 = new AbortController();
      const sse1 = await openSseStream(
        await fetch(`${base}/api/events`, {
          headers: { authorization: `Bearer ${SECRET}` },
          signal: ac1.signal,
        }),
        ac1,
      );
      try {
        const sync1 = sse1.frames[0] as Extract<ServerFrame, { type: "sync" }>;
        expect(sync1.activeChats).toEqual([{ threadId: "concierge", turnId: "turn-live-1" }]);
        expect(sync1.activeTasks).toEqual([{ taskId: liveTask.id, runId: liveRun.id }]);

        await sse1.waitForMatch(
          (f) => f.type === "task.stream" && f.runId === liveRun.id && f.chunk.kind === "tool_start",
        );
        const replayedChatSeqs = sse1.frames
          .filter((f): f is Extract<ServerFrame, { type: "chat.stream" }> => f.type === "chat.stream")
          .map((f) => f.seq);
        expect(replayedChatSeqs).toEqual(chatSteps.map((s) => s.seq));
        expect(
          sse1.frames.some((f) => f.type === "chat.stream" && f.threadId === doneThread.id),
        ).toBe(false);
      } finally {
        await sse1.close();
      }

      // 2) 断线重连携带 Last-Event-ID = chatSteps[1].seq：仅补发 seq > cursor 的缺失分片
      const cursor = chatSteps[1]!.seq;
      const ac2 = new AbortController();
      const sse2 = await openSseStream(
        await fetch(`${base}/api/events`, {
          headers: {
            authorization: `Bearer ${SECRET}`,
            "last-event-id": String(cursor),
          },
          signal: ac2.signal,
        }),
        ac2,
      );
      try {
        await sse2.waitForMatch(
          (f) => f.type === "task.stream" && f.runId === liveRun.id && f.chunk.kind === "tool_start",
        );
        const replayedSeqs = sse2.frames
          .filter(
            (f): f is Extract<ServerFrame, { type: "chat.stream" | "task.stream" }> =>
              f.type === "chat.stream" || f.type === "task.stream",
          )
          .map((f) => f.seq);
        const expected = [...chatSteps, ...taskSteps]
          .map((s) => s.seq)
          .filter((s) => s > cursor)
          .sort((a, b) => a - b);
        expect(replayedSeqs).toEqual(expected);
      } finally {
        await sse2.close();
      }

      // 3) 兼容 afterTraceSeq query 参数；轮次完成后再连，sync 中 activeChats 为空
      chatRec.record({ kind: "finished", status: "done", text: "最终回复" });
      await chatRec.flush();
      const ac3 = new AbortController();
      const sse3 = await openSseStream(
        await fetch(`${base}/api/events?afterTraceSeq=${cursor}`, {
          headers: { authorization: `Bearer ${SECRET}` },
          signal: ac3.signal,
        }),
        ac3,
      );
      try {
        const sync3 = sse3.frames[0] as Extract<ServerFrame, { type: "sync" }>;
        expect(sync3.activeChats).toEqual([]);
        expect(sync3.activeTasks).toEqual([{ taskId: liveTask.id, runId: liveRun.id }]);
        // taskSteps 全部 seq > cursor，应完整补发
        await sse3.waitForMatch(
          (f) => f.type === "task.stream" && f.runId === liveRun.id && f.chunk.kind === "tool_start",
        );
        expect(
          sse3.frames.some((f) => f.type === "chat.stream" && f.threadId === "concierge"),
        ).toBe(false);
      } finally {
        await sse3.close();
      }

      // 4) 未知 clientId 的 presence.update 安全返回 applied: false
      const res = await fetch(`${base}/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
        body: JSON.stringify({
          id: "p-ghost",
          method: "presence.update",
          params: {
            clientId: "non-existent",
            activeView: "chat",
            conciergeOpen: true,
            visible: true,
          },
        }),
      });
      expect(await res.json()).toMatchObject({ ok: true, result: { applied: false } });
    } finally {
      daemon.hub.close();
      server.stop(true);
      await orch.close();
    }
  });
});
