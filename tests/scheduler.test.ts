import { rmSync } from "node:fs";
import { afterEach, describe, expect, test } from "bun:test";
import { Bus } from "../src/bus.ts";
import { Clock } from "../src/clock.ts";
import { Scheduler, parseDuration, parseWindow } from "../src/scheduler.ts";
import { Store } from "../src/state.ts";

const clock = new Clock("UTC");

// 固定用的时刻（UTC）。
const T = (s: string) => Date.parse(s);

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function makeScheduler() {
  const dir = `/tmp/pipa-sched-test-${crypto.randomUUID().slice(0, 8)}`;
  dirs.push(dir);
  const bus = new Bus();
  const state = new Store(`${dir}/state.json`, bus);
  state.load();
  const runs: { id: string; late: boolean }[] = [];
  const scheduler = new Scheduler({
    clock,
    state,
    bus,
    hooks: {
      isIdle: () => true,
      run: (def, late) => runs.push({ id: def.id, late }),
    },
  });
  return { scheduler, state, runs };
}

describe("调度纯函数", () => {
  test("parseDuration 与 parseWindow", () => {
    expect(parseDuration("90s", 0)).toBe(90_000);
    expect(parseDuration("10m", 0)).toBe(600_000);
    expect(parseDuration("2h", 0)).toBe(7_200_000);
    expect(parseDuration("1d", 0)).toBe(86_400_000);
    expect(parseDuration("x", 123)).toBe(123);
    expect(parseWindow("07:00-22:00")).toEqual([420, 1320]);
  });

  test("cron：上次运行之后错过的一次会被找出来", () => {
    const { scheduler } = makeScheduler();
    const def = { id: "daily", cron: "0 9 * * *" };
    // 现在是 10:00，上次 08:59 跑过：09:00 那次迟到 1 小时。
    const verdict = scheduler.due(def, T("2026-11-25T10:00:00Z"), T("2026-11-25T08:59:00Z"));
    expect(verdict?.kind).toBe("fire");
    expect(new Date((verdict as { at: number }).at).toISOString()).toBe("2026-11-25T09:00:00.000Z");
    expect((verdict as { lateMs: number }).lateMs).toBe(3_600_000);
  });

  test("cron：已经跑过这一轮就没有下一个到点", () => {
    const { scheduler } = makeScheduler();
    const def = { id: "daily", cron: "0 9 * * *" };
    expect(scheduler.due(def, T("2026-11-25T10:00:00Z"), T("2026-11-25T09:00:01Z"))).toBeUndefined();
  });

  test("every：间隔到点才触发", () => {
    const { scheduler } = makeScheduler();
    const def = { id: "sweep", every: "10m" };
    expect(scheduler.due(def, T("2026-11-25T10:05:00Z"), T("2026-11-25T10:00:00Z"))).toBeUndefined();
    const verdict = scheduler.due(def, T("2026-11-25T10:12:00Z"), T("2026-11-25T10:00:00Z"));
    expect(verdict?.kind).toBe("fire");
  });

  test("窗口之外只记一次跳过，不算迟到", () => {
    const { scheduler } = makeScheduler();
    const def = { id: "sweep", every: "10m", window: "07:00-08:00" };
    const verdict = scheduler.due(def, T("2026-11-25T10:00:00Z"), T("2026-11-25T09:50:00Z"));
    expect(verdict?.kind).toBe("skip");
  });

  test("tick：超过宽限就记为错过并通知，不执行", () => {
    const { scheduler, state, runs } = makeScheduler();
    const missed: string[] = [];
    const off = (scheduler as unknown as { bus: { on: (fn: (e: { type: string; data: { id: string } }) => void) => () => void } }).bus.on((e) => {
      if (e.type === "schedule_missed") missed.push(e.data.id);
    });
    // cron 每天两点半，宽限 1h；现在 5:00 —— 上次从没跑过，从宽限起算没有更早的可补。
    scheduler.tick(T("2026-11-25T05:00:00Z"));
    expect(runs).toEqual([]);
    // 从没跑过时只看宽限内的：5:00 - 1h = 4:00 之后的触发点没有 → 不错过。
    expect(missed).toEqual([]);
    // 但如果上次运行在很久以前（昨天 2:30 跑过），这次触发迟到 26.5h > 1h → 记为错过。
    scheduler.tick(T("2026-11-25T05:00:00Z"));
    state.update((s) => {
      s.runs["night"] = T("2026-11-24T02:30:00Z");
    });
    (scheduler as unknown as { defs: { id: string; cron: string; catchUp: string }[] }).defs.push({ id: "night", cron: "30 2 * * *", catchUp: "1h" });
    scheduler.tick(T("2026-11-25T05:00:00Z"));
    expect(runs.filter((r) => r.id === "night")).toEqual([]);
    expect(missed).toEqual(["night"]);
    off();
  });

  test("every：休眠回来后直接跳到离现在最近的一格，不每 30 秒追一格", () => {
    const { scheduler, state } = makeScheduler();
    (scheduler as unknown as { defs: { id: string; every: string; window: string }[] }).defs = [{ id: "sweep", every: "10m", window: "07:00-08:00" }];
    // 昨天 22:00 跑过一次；机器睡到今天 10:00 才醒，中间隔了 48 格。
    state.update((s) => {
      s.runs.sweep = T("2026-11-24T22:00:00Z");
    });
    const now = T("2026-11-25T10:00:00Z");
    scheduler.tick(now);
    const handled = state.get().runs.sweep;
    expect(handled).toBeGreaterThanOrEqual(now - 10 * 60_000);
    expect(handled).toBeLessThanOrEqual(now);
  });

  test("every：隔久了只补最近一次，不连环报错过", () => {
    const { scheduler, state, runs } = makeScheduler();
    (scheduler as unknown as { defs: { id: string; every: string; catchUp: string }[] }).defs = [{ id: "sweep", every: "10m", catchUp: "5m" }];
    const missed: string[] = [];
    (scheduler as unknown as { bus: { on: (fn: (e: { type: string; data: { id: string } }) => void) => () => void } }).bus.on((e) => {
      if (e.type === "schedule_missed") missed.push(e.data.id);
    });
    state.update((s) => {
      s.runs.sweep = T("2026-11-25T10:00:00Z");
    });
    scheduler.tick(T("2026-11-25T15:00:00Z"));
    scheduler.tick(T("2026-11-25T15:00:30Z"));
    expect(runs).toEqual([{ id: "sweep", late: false }]);
    expect(missed).toEqual([]);
  });

  test("every：从没跑过时以现在为第一格（此前没有历史的 every 日程永远不到点）", () => {
    const { scheduler } = makeScheduler();
    const def = { id: "sweep", every: "10m" };
    expect(scheduler.due(def, T("2026-11-25T10:00:00Z"), undefined)?.kind).toBe("fire");
  });

  test("tick：到点执行并记下这一次的计划时刻；同一种不重叠", () => {
    const { scheduler, state, runs } = makeScheduler();
    (scheduler as unknown as { defs: { id: string; cron: string }[] }).defs = [{ id: "daily", cron: "0 9 * * *" }];
    const now = T("2026-11-25T09:30:00Z");
    scheduler.tick(now);
    expect(runs).toEqual([{ id: "daily", late: true }]);
    // 账本记的是处理掉的那一次触发（09:00），不是 tick 的时刻：同一个计划时刻只会被处理一次。
    expect(state.get().runs.daily).toBe(T("2026-11-25T09:00:00Z"));
    // 再 tick 一次：这一次已经记过，不会再触发。
    scheduler.tick(T("2026-11-25T09:31:00Z"));
    expect(runs.length).toBe(1);
  });

  test("every：锚在固定刻度上，不随 tick 的延迟漂移", () => {
    const { scheduler, state, runs } = makeScheduler();
    (scheduler as unknown as { defs: { id: string; every: string }[] }).defs = [{ id: "sweep", every: "10m" }];
    scheduler.tick(T("2026-11-25T10:00:00Z")); // 第一次：以现在为锚
    expect(state.get().runs.sweep).toBe(T("2026-11-25T10:00:00Z"));
    scheduler.tick(T("2026-11-25T10:10:20Z")); // tick 晚了 20 秒
    expect(state.get().runs.sweep).toBe(T("2026-11-25T10:10:00Z"));
    scheduler.tick(T("2026-11-25T10:20:05Z"));
    expect(state.get().runs.sweep).toBe(T("2026-11-25T10:20:00Z"));
    expect(runs.length).toBe(3);
  });

  test("停用与立即运行", () => {
    const { scheduler, runs } = makeScheduler();
    (scheduler as unknown as { defs: { id: string; cron: string }[] }).defs = [{ id: "daily", cron: "0 9 * * *" }];
    scheduler.setDisabled("daily", true);
    scheduler.tick(T("2026-11-25T09:00:00Z"));
    expect(runs).toEqual([]);
    scheduler.setDisabled("daily", false);
    expect(scheduler.runNow("daily")).toBe(true);
    expect(runs.length).toBe(1);
    expect(scheduler.runNow("nope")).toBe(false);
  });

  test("startAt 与 endAt 限定绝对起止时间（如今晚 03:00 到明早 10:00 每小时监控）", () => {
    const { scheduler, runs } = makeScheduler();
    const def = {
      id: "btc-monitor",
      cron: "0 * * * *",
      startAt: "2026-12-07T03:00:00",
      endAt: "2026-12-07T10:00:00",
      taskId: "T-20261206-01",
      wake: "[监控] 采集 BTC",
    };
    (scheduler as unknown as { defs: typeof def[] }).defs = [def];
    // 02:59 早于 startAt，不触发
    scheduler.tick(T("2026-12-07T02:59:00Z"));
    expect(runs).toEqual([]);
    // 03:00 整点首次触发
    scheduler.tick(T("2026-12-07T03:00:00Z"));
    expect(runs).toHaveLength(1);
    // 04:00 整点第二次触发
    scheduler.tick(T("2026-12-07T04:00:00Z"));
    expect(runs).toHaveLength(2);
    // 10:00 整点最后一次触发
    scheduler.tick(T("2026-12-07T10:00:00Z"));
    expect(runs).toHaveLength(3);
    // 11:00 晚于 endAt，不再触发
    scheduler.tick(T("2026-12-07T11:00:00Z"));
    expect(runs).toHaveLength(3);
  });
});
