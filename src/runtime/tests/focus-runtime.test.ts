import { describe, expect, spyOn, test } from "bun:test";
import type { FocusStreamChunk } from "@pipa/protocol";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunSqliteDB, MemoryAlarmHost, MemoryBlobStore } from "@pipa/platform/bun";
import {
  ActionGateService,
  AlarmMultiplexer,
  applyCoreMigrations,
  UnifiedBlackboard,
  WorkspaceService,
} from "@pipa/core";
import {
  createScriptedTestModels,
  FAKE_MODEL_REF,
  MemoryStorage,
  PipaFocusRuntime,
} from "../src/index.ts";
import { openBunPiStorage } from "../src/pi-adapter/bun-sqlite.ts";

describe("@pipa/runtime（基于 pi-durable 的 Focus 运行时）", () => {
  test("watchFocus 对同轮重复快照按 attempt 和 retry.at 去重，下一轮重新计数", async () => {
    // 真正的 pi 可能合并相邻快照，此处固定喂入重复的 pi.live，覆盖快照观察器本身。
    let emit!: (value: unknown) => Promise<void>;
    const handle = {
      start(listener: typeof emit) { emit = listener; },
      async stop() {},
    };
    const runtime = {
      opts: {}, defaultTimezone: "Asia/Shanghai",
      harness: { root: async () => ({ watch: async () => handle }) },
    } as unknown as PipaFocusRuntime;
    const chunks: FocusStreamChunk[] = [];
    const log = spyOn(console, "warn").mockImplementation(() => {});
    const stop = await PipaFocusRuntime.prototype.watchFocus.call(runtime, undefined, e => chunks.push(e));
    const snapshot = (taskId: number, attempt: number, at: number) => emit({
      kind: "value", value: { entries: [], docs: { "pi.live": {
        run: { taskId }, generation: { attempt, retry: { from: at - 50, at, error: "504 timeout" } },
      } } },
    });
    try {
      await snapshot(1, 1, 100);
      await snapshot(1, 1, 100);
      await snapshot(1, 2, 100);
      await snapshot(1, 2, 200);
      await snapshot(1, 2, 200);
      await snapshot(2, 1, 100);
      const retries = chunks.filter(chunk => chunk.kind === "retry");
      expect(retries.map(e => [e.attempt, e.retryAt])).toEqual([[1, 100], [2, 100], [2, 200], [1, 100]]);
      expect(log).toHaveBeenCalledTimes(4);
    } finally {
      log.mockRestore();
      await stop();
    }
  });

  test("并行 spawn_focus 派工 + 8KB Auto-Spill + 只读策略硬拦截", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const blobs = new MemoryBlobStore();
    const bb = new UnifiedBlackboard(db);
    const workspace = new WorkspaceService(db, bb);
    await workspace.createProject({ id: "demo", slug: "demo", title: "Demo 项目" });

    // 写入一条 12KB 大文档触发 Auto-Spill
    const hugeBody = "LINE_DATA_0123456789\n".repeat(700);
    await bb.write({
      uri: "bb://knowledge/huge-log.txt",
      body: hugeBody,
      updatedBy: "human",
    });

    const schedules = new AlarmMultiplexer({
      target: "project:demo",
      db,
      alarmHost: new MemoryAlarmHost(),
      onFire: async () => {},
    });
    const gates = new ActionGateService(db);

    const models = createScriptedTestModels((ctx) => {
      const sys = ctx.systemText;
      const isWorker = sys.includes("kind=worker");
      const last = ctx.messages[ctx.messages.length - 1];

      // Worker 逻辑：各自向统一黑板写调研结果后返回结论
      if (isWorker) {
        if (last?.role === "user") {
          const text = typeof last.content === "string" ? last.content : "";
          const tag = text.includes("方向A") ? "a" : "b";
          return {
            toolCalls: [
              {
                id: `w-${tag}`,
                name: "bb_write",
                arguments: {
                  uri: `bb://knowledge/finding-${tag}.md`,
                  body: `# 调研结果 ${tag.toUpperCase()}\n\n由隔离 Worker 完成。`,
                  tags: ["research"],
                  if_version: "new",
                },
              },
            ],
          };
        }
        return { text: "已完成调研并写入统一黑板。" };
      }

      // Project Lead 逻辑：
      // 第 1 轮：同时测试只读保护 + 8KB Auto-Spill + 并行 spawn_focus x2
      if (last?.role === "user") {
        return {
          toolCalls: [
            {
              id: "c-ro",
              name: "bb_write",
              arguments: { uri: "bb://profile/policies.yaml", body: "hack: true", if_version: "new" },
            },
            {
              id: "c-spill",
              name: "bb_read",
              arguments: { uri: "bb://knowledge/huge-log.txt" },
            },
            {
              id: "c-w1",
              name: "spawn_focus",
              arguments: { objective: "调研方向A并写入黑板" },
            },
            {
              id: "c-w2",
              name: "spawn_focus",
              arguments: { objective: "调研方向B并写入黑板" },
            },
          ],
        };
      }

      // 第 2 轮：校验 4 个工具结果后汇总汇报
      const toolResults = ctx.messages.filter((m) => m.role === "toolResult");
      const texts = toolResults.map((m) =>
        m.content
          .filter((c): c is { type: "text"; text: string } => c.type === "text")
          .map((c) => c.text)
          .join(""),
      );
      const hasRoBlocked = texts.some((t) => t.includes("物理只读保护"));
      const hasAutoSpill = texts.some((t) => t.includes("[AUTO-SPILL]"));
      const workersDone = texts.filter((t) => t.includes("已完成调研并写入统一黑板")).length;
      return {
        text: `汇总完成：roBlocked=${hasRoBlocked}, spilled=${hasAutoSpill}, workers=${workersDone}`,
      };
    });

    const rt = await PipaFocusRuntime.open({
      projectId: "demo",
      target: "project:demo",
      storage: new MemoryStorage(),
      models,
      defaultModel: FAKE_MODEL_REF,
      bb,
      workspace,
      schedules,
      gates,
      blobs,
      sandbox: {
        async runScript() {
          return { ok: true, output: {} };
        },
        async execContainer() {
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      messaging: {
        async dispatchToTarget() {},
        async pushNotify() {},
      },
    });

    await rt.ensureRootFocus({
      kind: "project_lead",
      projectId: "demo",
      objective: "管理 Demo 项目",
      mountUris: ["bb://plans/demo.md"],
      allowedTools: [],
      maxCostUsd: 2,
    });

    const res = await rt.enqueue({
      idempotencyKey: "req-1",
      text: "并行调研方向A和方向B",
      wait: true,
    });

    expect(res.status).toBe("done");
    expect(res.answerText).toBe("汇总完成：roBlocked=true, spilled=true, workers=2");
    expect((await bb.read("bb://knowledge/finding-a.md"))?.entry.body).toContain("调研结果 A");
    expect((await bb.read("bb://knowledge/finding-b.md"))?.entry.body).toContain("调研结果 B");
    // policies.yaml 未被篡改
    expect(await bb.read("bb://profile/policies.yaml")).toBeNull();

    await rt.close();
    db.close();
  });

  test("Action Gate 持久化挂起 + 强杀重启崩溃续跑 + payload_hash 防篡改校验", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pipa-v2-crash-"));
    try {
      const unifiedPath = join(dir, "unified.sqlite");
      const piPath = join(dir, "pi-project.sqlite");
      const blobs = new MemoryBlobStore();
      const executedActions: Array<{ action: string; params: Record<string, unknown> }> = [];

      const openStack = async () => {
        const db = new BunSqliteDB(unifiedPath);
        await applyCoreMigrations(db);
        const bb = new UnifiedBlackboard(db);
        const workspace = new WorkspaceService(db, bb);
        if (!(await workspace.getProject("mail-proj"))) {
          await workspace.createProject({ id: "mail-proj", slug: "mail-proj", title: "邮件外发测试" });
        }
        const schedules = new AlarmMultiplexer({
          target: "project:mail-proj",
          db,
          alarmHost: new MemoryAlarmHost(),
          onFire: async () => {},
        });
        const gates = new ActionGateService(db);
        const piStorage = await openBunPiStorage(piPath, { prefix: "pi_" });

        const models = createScriptedTestModels((ctx) => {
          const last = ctx.messages[ctx.messages.length - 1];
          if (last?.role === "user") {
            return {
              toolCalls: [
                {
                  id: "call-send-mail",
                  name: "external_action",
                  arguments: {
                    action: "send_email",
                    preview: "向 alice@example.com 发送合同确认邮件",
                    params: { to: "alice@example.com", subject: "合同确认", amount: 5000 },
                  },
                },
              ],
            };
          }
          const toolText =
            last?.role === "toolResult"
              ? last.content
                  .filter((c): c is { type: "text"; text: string } => c.type === "text")
                  .map((c) => c.text)
                  .join("")
              : "";
          return { text: `外部动作已确认完成：${toolText}` };
        });

        const rt = await PipaFocusRuntime.open({
          projectId: "mail-proj",
          target: "project:mail-proj",
          storage: piStorage,
          models,
          defaultModel: FAKE_MODEL_REF,
          bb,
          workspace,
          schedules,
          gates,
          blobs,
          sandbox: {
            async runScript() {
              return { ok: true, output: {} };
            },
            async execContainer() {
              return { exitCode: 0, stdout: "", stderr: "" };
            },
          },
          messaging: {
            async dispatchToTarget() {},
            async pushNotify() {},
          },
          executeExternalAction: async (payload) => {
            executedActions.push(payload);
            return `SENT_OK(${String(payload.params.to)})`;
          },
        });

        await rt.ensureRootFocus({
          kind: "project_lead",
          projectId: "mail-proj",
          objective: "外发邮件测试",
          mountUris: [],
          allowedTools: [],
          maxCostUsd: 2,
        });

        return { db, gates, rt };
      };

      // === 进程生命期 1：触发 external_action，工具 park 休眠并落盘 Action Gate ===
      const run1 = await openStack();
      await run1.rt.enqueue({
        idempotencyKey: "send-1",
        text: "帮我给 Alice 发合同确认邮件",
        wait: false,
      });

      // 等待 Action Gate 落盘（最多轮询 1s）
      let pending = await run1.gates.listPending();
      for (let i = 0; i < 40 && pending.length === 0; i++) {
        await Bun.sleep(25);
        pending = await run1.gates.listPending();
      }
      expect(pending).toHaveLength(1);
      const gate = pending[0]!;
      expect(gate.title).toBe("send_email");
      expect(gate.taskId).toBeTruthy();
      // 未批准前外部动作绝不允许执行
      expect(executedActions).toHaveLength(0);

      // === 模拟服务器重启 / DO 驱逐：彻底关闭第一个实例 ===
      await run1.rt.close();
      run1.db.close();

      // === 进程生命期 2：在全新实例上从磁盘 SQLite 恢复并完成审批 ===
      const run2 = await openStack();

      // 篡改 payload_hash 必须被拒绝
      await expect(
        run2.gates.resolve({
          gateId: gate.id,
          payloadHash: "deadbeef_tampered",
          decision: "approved",
        }),
      ).rejects.toThrow("GATE_HASH_MISMATCH");
      expect(executedActions).toHaveLength(0);

      // 使用正确 payloadHash 批准并向挂起的 pi-durable 工具任务投递信号
      const { gate: resolved, verifiedPayload } = await run2.gates.resolve({
        gateId: gate.id,
        payloadHash: gate.payloadHash,
        decision: "approved",
      });
      const sigRes = await run2.rt.signalGate(resolved.taskId!, resolved.id, {
        decision: "approved",
        verifiedPayload,
      });
      expect(sigRes).toBe("delivered");

      // 等待恢复后的 Focus 完成收尾
      await run2.rt.waitForIdle();
      expect(executedActions).toHaveLength(1);
      expect(executedActions[0]).toEqual({
        action: "send_email",
        params: { amount: 5000, subject: "合同确认", to: "alice@example.com" },
      });

      await run2.rt.close();
      run2.db.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("watchFocus 实时输出 text_delta / thinking_delta / tool_start / tool_end 与状态迁移", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const blobs = new MemoryBlobStore();
    const bb = new UnifiedBlackboard(db);
    const workspace = new WorkspaceService(db, bb);
    await workspace.createProject({ id: "stream-demo", slug: "stream-demo", title: "流式测试" });

    const schedules = new AlarmMultiplexer({
      target: "project:stream-demo",
      db,
      alarmHost: new MemoryAlarmHost(),
      onFire: async () => {},
    });
    const gates = new ActionGateService(db);

    const models = createScriptedTestModels((ctx) => {
      const last = ctx.messages[ctx.messages.length - 1];
      if (last?.role === "user") {
        return {
          thinkingChunks: ["分析需求中...", "准备写入黑板"],
          textChunks: ["正在帮你记录", "到统一黑板。"],
          chunkDelayMs: 15,
          toolCalls: [
            {
              id: "call-bb-stream",
              name: "bb_write",
              arguments: {
                uri: "bb://knowledge/stream-note.md",
                if_version: "new",
                body: "# 流式笔记\n\n已记录。",
              },
            },
          ],
        };
      }
      return {
        textChunks: ["第一段结论：", "黑板已写入成功。"],
        chunkDelayMs: 15,
      };
    });

    const rt = await PipaFocusRuntime.open({
      projectId: "stream-demo",
      target: "project:stream-demo",
      storage: new MemoryStorage(),
      models,
      defaultModel: FAKE_MODEL_REF,
      bb,
      workspace,
      schedules,
      gates,
      blobs,
      sandbox: {
        async runScript() {
          return { ok: true, output: {} };
        },
        async execContainer() {
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      messaging: {
        async dispatchToTarget() {},
        async pushNotify() {},
      },
    });

    await rt.ensureRootFocus({
      kind: "project_lead",
      projectId: "stream-demo",
      objective: "流式验证",
      mountUris: [],
      allowedTools: [],
      maxCostUsd: 2,
    });

    const chunks: Array<import("@pipa/protocol").FocusStreamChunk> = [];
    const stopWatch = await rt.watchFocus(undefined, (chunk) => {
      chunks.push(chunk);
    });

    const res = await rt.enqueue({
      idempotencyKey: "stream-1",
      text: "请帮我写一条流式笔记",
      wait: true,
    });
    expect(res.status).toBe("done");
    // 等待 watch 微任务刷新完末帧
    await Bun.sleep(40);
    await stopWatch();

    const fullText = chunks
      .filter((c): c is Extract<typeof c, { kind: "text_delta" }> => c.kind === "text_delta")
      .map((c) => c.text)
      .join("");
    const fullThinking = chunks
      .filter((c): c is Extract<typeof c, { kind: "thinking_delta" }> => c.kind === "thinking_delta")
      .map((c) => c.text)
      .join("");
    const toolStarts = chunks.filter(
      (c): c is Extract<typeof c, { kind: "tool_start" }> => c.kind === "tool_start",
    );
    const toolEnds = chunks.filter(
      (c): c is Extract<typeof c, { kind: "tool_end" }> => c.kind === "tool_end",
    );
    const states = chunks
      .filter((c): c is Extract<typeof c, { kind: "state" }> => c.kind === "state")
      .map((c) => c.state);

    expect(fullText).toContain("正在帮你记录到统一黑板。");
    expect(fullText).toContain("第一段结论：黑板已写入成功。");
    expect(fullThinking).toContain("分析需求中...准备写入黑板");
    expect(toolStarts.some((t) => t.tool === "bb_write")).toBe(true);
    expect(toolEnds.some((t) => t.ok)).toBe(true);
    expect((await bb.read("bb://knowledge/stream-note.md"))?.entry.body).toContain("已记录。");
    expect(states).toContain("running");
    expect(states).toContain("done");

    await rt.close();
    db.close();
  });

  test("external_action 诚实边界：未配置外部执行器时批准后明确返回 executed=false 而非伪造成功", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const bb = new UnifiedBlackboard(db);
    const workspace = new WorkspaceService(db, bb);
    await workspace.createProject({ id: "honest-proj", slug: "honest-proj", title: "诚实回执测试" });
    const gates = new ActionGateService(db);

    let seenToolResult = "";
    let seenIsError = false;
    const models = createScriptedTestModels((ctx) => {
      const last = [...ctx.messages].reverse().find((m) => m.role !== "system");
      if (last?.role === "user") {
        return {
          toolCalls: [
            {
              id: "call-no-exec",
              name: "external_action",
              arguments: {
                action: "send_email",
                preview: "发送测试邮件",
                params: { to: "bob@example.com" },
              },
            },
          ],
        };
      }
      if (last?.role === "toolResult") {
        seenIsError = Boolean((last as { isError?: boolean }).isError);
        seenToolResult = last.content
          .filter((c): c is { type: "text"; text: string } => c.type === "text")
          .map((c) => c.text)
          .join("");
      }
      return { text: "已收到工具回执，将如实转告用户尚未执行。" };
    });

    const rt = await PipaFocusRuntime.open({
      projectId: "honest-proj",
      target: "project:honest-proj",
      storage: new MemoryStorage(),
      models,
      defaultModel: FAKE_MODEL_REF,
      bb,
      workspace,
      schedules: new AlarmMultiplexer({
        target: "project:honest-proj",
        db,
        alarmHost: new MemoryAlarmHost(),
        onFire: async () => {},
      }),
      gates,
      blobs: new MemoryBlobStore(),
      sandbox: {
        async runScript() {
          return { ok: true, output: {} };
        },
        async execContainer() {
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      messaging: {
        async dispatchToTarget() {},
        async pushNotify() {},
      },
      // 刻意不提供 executeExternalAction
    });

    await rt.ensureRootFocus({
      kind: "project_lead",
      projectId: "honest-proj",
      objective: "验证未接入执行器不伪造成功",
      mountUris: [],
      allowedTools: [],
      maxCostUsd: 1,
    });

    await rt.enqueue({ idempotencyKey: "honest-1", text: "帮我发邮件给 Bob", wait: false });

    let pending = await gates.listPending();
    for (let i = 0; i < 40 && pending.length === 0; i++) {
      await Bun.sleep(20);
      pending = await gates.listPending();
    }
    expect(pending).toHaveLength(1);
    const gate = pending[0]!;

    const { gate: resolved, verifiedPayload } = await gates.resolve({
      gateId: gate.id,
      payloadHash: gate.payloadHash,
      decision: "approved",
    });
    await rt.signalGate(resolved.taskId!, resolved.id, {
      decision: "approved",
      verifiedPayload,
    });
    await rt.waitForIdle();

    expect(seenIsError).toBe(true);
    expect(seenToolResult).toContain('"executed":false');
    expect(seenToolResult).toContain("尚未实际执行");

    await rt.close();
    db.close();
  });
});
