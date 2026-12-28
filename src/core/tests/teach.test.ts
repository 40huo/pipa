import { describe, expect, test } from "bun:test";
import { BunSqliteDB, MemoryAlarmHost, MemoryBlobStore } from "@pipa/platform/bun";
import {
  ActionGateService,
  AlarmMultiplexer,
  applyCoreMigrations,
  TeachRecorderService,
  UnifiedBlackboard,
  WorkspaceService,
} from "../src/index.ts";

describe("AI-Native Teach-a-Task 示教轨迹与技能提炼", () => {
  test("录制操作步骤落盘 bb://scratch/demo-* 并生成 LLM 提炼指令", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const bb = new UnifiedBlackboard(db);
    const teach = new TeachRecorderService(db ? bb : bb);

    const session = await teach.start({
      title: "报销系统月度发票导出",
      projectId: "personal-ops",
    });
    expect(session.traceUri).toMatch(/^bb:\/\/scratch\/demo-/);

    await teach.appendStep(session.traceUri, {
      kind: "navigate",
      target: "https://expense.internal/invoices",
    });
    await teach.appendStep(session.traceUri, {
      kind: "api_call",
      target: "GET /api/v1/invoices?month=current",
      detail: "捕获到直接下载 CSV 的接口",
    });

    const saved = await bb.read(session.traceUri);
    expect(saved?.entry.body).toContain("https://expense.internal/invoices");
    expect(saved?.entry.body).toContain("GET /api/v1/invoices?month=current");

    const plan = teach.buildDistillPrompt({
      traceUri: session.traceUri,
      title: session.title,
      skillSlug: session.skillSlug,
    });
    expect(plan.skillUri).toBe(`bb://skills/${session.skillSlug}.md`);
    expect(plan.prompt).toContain(session.traceUri);
    expect(plan.prompt).toContain(plan.skillUri);

    // 验证空依赖模块可用
    expect(new ActionGateService(db)).toBeTruthy();
    expect(new WorkspaceService(db, bb)).toBeTruthy();
    expect(
      new AlarmMultiplexer({
        target: "project:personal-ops",
        db,
        alarmHost: new MemoryAlarmHost(),
        onFire: async () => {},
      }),
    ).toBeTruthy();
    expect(new MemoryBlobStore()).toBeTruthy();

    db.close();
  });
});
