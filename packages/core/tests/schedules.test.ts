import { describe, expect, test } from "bun:test";
import type { ScheduleFireMeta } from "@pipa/protocol";
import { BunSqliteDB, MemoryAlarmHost } from "@pipa/platform/bun";
import {
  AlarmMultiplexer,
  applyCoreMigrations,
  formatLocalWallClock,
  UnifiedBlackboard,
} from "../src/index.ts";

describe("时间引擎与 DO Alarm 多路复用器（活人感核心）", () => {
  test("典型场景：今晚 3 点开始到明早 10 点，每小时监控 BTC 走势并汇报（8 次整点零漂移 + 自动收官）", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);

    // 模拟当前时间：2026-12-11 22:10:00 +08:00
    let fakeNow = Date.parse("2026-12-11T22:10:00+08:00");
    const alarmHost = new MemoryAlarmHost();
    const firedMetas: ScheduleFireMeta[] = [];

    const mux = new AlarmMultiplexer({
      target: "project:personal-ops",
      db,
      alarmHost,
      now: () => fakeNow,
      onFire: async (meta) => {
        firedMetas.push(meta);
      },
    });

    const sched = await mux.create(
      {
        title: "夜间每小时监控 BTC 走势",
        kind: "every",
        expr: "1h",
        timezone: "Asia/Shanghai",
        startAt: "2026-12-12T03:00:00+08:00",
        endAt: "2026-12-12T10:00:00+08:00",
        wakePrompt: "拉取最新 BTC 走势写入黑板；夜间常规波动静默记录，暴跌超 5% 强推，10:00 做整晚复盘。",
      },
      "focus:lead",
    );

    const startMs = Date.parse("2026-12-12T03:00:00+08:00");
    expect(sched.status).toBe("active");
    expect(sched.nextFireAt).toBe(startMs);
    expect(alarmHost.armedAt).toBe(startMs);

    // 02:59:59 尚未到点，绝不提前触发
    fakeNow = startMs - 1000;
    expect(await mux.onAlarm(fakeNow)).toHaveLength(0);

    // 依次模拟 03:00..10:00 共 8 次触发，故意在每次加入 17 秒执行延迟验证“网格锚定绝不漂移”
    for (let i = 0; i < 8; i++) {
      const expectedGrid = startMs + i * 3_600_000;
      expect(alarmHost.armedAt).toBe(expectedGrid);

      // 模拟延迟 17 秒才触发 alarm
      fakeNow = expectedGrid + 17_000;
      const batch = await mux.onAlarm(fakeNow);
      expect(batch).toHaveLength(1);
      expect(batch[0]?.scheduledFor).toBe(expectedGrid);
      expect(batch[0]?.runIndex).toBe(i + 1);
      expect(batch[0]?.estimatedTotal).toBe(8);
      expect(batch[0]?.isFinal).toBe(i === 7);

      // 幂等性校验：同一时刻重复调用 onAlarm 绝不重复触发
      expect(await mux.onAlarm(fakeNow)).toHaveLength(0);
    }

    // 10:00 第 8 次跑完后，日程自动置 completed，DO Alarm 自动清空（休眠 0 费用）
    expect(firedMetas).toHaveLength(8);
    expect(
      firedMetas.map((m) => formatLocalWallClock(m.scheduledFor, "Asia/Shanghai").slice(11, 16)),
    ).toEqual(["03:00", "04:00", "05:00", "06:00", "07:00", "08:00", "09:00", "10:00"]);
    expect(alarmHost.armedAt).toBeNull();

    const list = await mux.list();
    expect(list[0]?.status).toBe("completed");
    expect(list[0]?.runsCount).toBe(8);

    db.close();
  });

  test("单 DO 多路复用器：多个不同日程始终武装最近时刻 + 可选 0-Token 预检脚本节流", async () => {
    const db = new BunSqliteDB(":memory:");
    await applyCoreMigrations(db);
    const bb = new UnifiedBlackboard(db);
    await bb.write({
      uri: "bb://skills/btc-filter.ts",
      body: "check_btc_volatility",
      updatedBy: "focus:lead",
    });

    let fakeNow = Date.parse("2026-12-12T08:00:00+08:00");
    const alarmHost = new MemoryAlarmHost();
    const wakes: ScheduleFireMeta[] = [];
    let scriptCallCount = 0;

    const mux = new AlarmMultiplexer({
      target: "project:ops",
      db,
      alarmHost,
      now: () => fakeNow,
      readBlackboardScript: async (uri) => (await bb.read(uri))?.entry.body ?? null,
      sandbox: {
        async runScript(_code, input) {
          scriptCallCount++;
          const idx = (input as { runIndex: number }).runIndex;
          // 第 1 次波动小 -> 0-Token 静默跳过 LLM；第 2 次大跌 -> 唤醒 LLM
          return {
            ok: true,
            output: idx === 1 ? { wakeLlm: false } : { wakeLlm: true, summary: "BTC 15m 暴跌 6%" },
          };
        },
        async execContainer() {
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      onFire: async (meta) => {
        wakes.push(meta);
      },
    });

    // 日程 1：09:00 一次性提醒
    await mux.create(
      {
        title: "09:00 开会提醒",
        kind: "at",
        expr: "2026-12-12T09:00:00+08:00",
        timezone: "Asia/Shanghai",
        wakePrompt: "提醒用户开会",
      },
      "human",
    );
    expect(alarmHost.armedAt).toBe(Date.parse("2026-12-12T09:00:00+08:00"));

    // 日程 2：更早的 08:15 每 15 分钟预检监控（应抢占 DO Alarm 到 08:15！）
    await mux.create(
      {
        title: "BTC 15m 异动预检",
        kind: "every",
        expr: "15m",
        timezone: "Asia/Shanghai",
        startAt: "2026-12-12T08:15:00+08:00",
        endAt: "2026-12-12T08:30:00+08:00",
        scriptUri: "bb://skills/btc-filter.ts",
        wakePrompt: "分析 BTC 异动并推送",
      },
      "focus:lead",
    );
    expect(alarmHost.armedAt).toBe(Date.parse("2026-12-12T08:15:00+08:00"));

    // 08:15 第 1 次：脚本拦截，0 LLM 唤醒，Alarm 自动推进至 08:30
    fakeNow = Date.parse("2026-12-12T08:15:00+08:00");
    await mux.onAlarm(fakeNow);
    expect(scriptCallCount).toBe(1);
    expect(wakes).toHaveLength(0);
    expect(alarmHost.armedAt).toBe(Date.parse("2026-12-12T08:30:00+08:00"));

    // 08:30 第 2 次：脚本发现暴跌 -> 唤醒 LLM 并携带 precheckSummary，Alarm 切回 09:00 开会提醒
    fakeNow = Date.parse("2026-12-12T08:30:00+08:00");
    await mux.onAlarm(fakeNow);
    expect(scriptCallCount).toBe(2);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.precheckSummary).toBe("BTC 15m 暴跌 6%");
    expect(alarmHost.armedAt).toBe(Date.parse("2026-12-12T09:00:00+08:00"));

    // 09:00 一次性提醒触发后全部日程清空
    fakeNow = Date.parse("2026-12-12T09:00:00+08:00");
    await mux.onAlarm(fakeNow);
    expect(wakes).toHaveLength(2);
    expect(alarmHost.armedAt).toBeNull();

    db.close();
  });
});
