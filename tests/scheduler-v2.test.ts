import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { Bus } from "../src/bus.ts";
import { Clock } from "../src/clock.ts";
import { META_DIR } from "../src/vault.ts";
import { previewSchedule, saveSchedules, Scheduler, type ScheduleDef } from "../src/scheduler.ts";
import { Store } from "../src/state.ts";

const roots: string[] = [];

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function setup(tz = "Asia/Shanghai") {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-sched-v2-"));
  roots.push(root);
  mkdirSync(join(root, META_DIR), { recursive: true });
  mkdirSync(join(root, ".pipa"), { recursive: true });
  const clock = new Clock(tz);
  const bus = new Bus();
  const state = new Store(join(root, ".pipa", "state.json"), bus);
  state.load();
  return { root, clock, bus, state };
}

describe("Scheduler v2（一次性 at、预览、DST 与两阶段投递）", () => {
  test("一次性 at：未到点不触发，宽限内触发一次，重启不重复，取消后不触发，首启超宽限记 missed", () => {
    const { root, clock, bus, state } = setup("Asia/Shanghai");
    const runs: { id: string; late: boolean }[] = [];
    const missed: string[] = [];
    bus.on((e) => {
      if (e.type === "schedule_missed") missed.push((e.data as { id: string }).id);
    });

    const defs: ScheduleDef[] = [
      { id: "once-ok", at: "2026-12-06T03:00:00", catchUp: "2h", wake: "提醒" },
      { id: "once-missed", at: "2026-12-06T00:00:00", catchUp: "1h", wake: "太晚了" },
      { id: "once-cancel", at: "2026-12-06T03:00:00", catchUp: "2h", wake: "取消的" },
    ];
    saveSchedules(root, defs);

    const sched = new Scheduler({
      clock,
      state,
      bus,
      hooks: { isIdle: () => true, run: (def, late) => runs.push({ id: def.id, late }) },
    });
    sched.reload(root);
    sched.cancelSchedule("once-cancel");

    // 2026-12-06 02:30 +08:00：once-ok 还没到；once-missed 已超 1h 宽限；once-cancel 已取消
    const tBefore = Date.parse("2026-12-06T02:30:00+08:00");
    sched.tick(tBefore);
    expect(runs).toEqual([]);
    expect(missed).toEqual(["once-missed"]);
    expect(state.get().scheduleDeliveries?.find((d) => d.scheduleId === "once-missed")?.status).toBe("missed");

    // 2026-12-06 03:45 +08:00：once-ok 在 2h 宽限内补触发一次
    const tAfter = Date.parse("2026-12-06T03:45:00+08:00");
    sched.tick(tAfter);
    expect(runs).toEqual([{ id: "once-ok", late: true }]);
    const delivery = state.get().scheduleDeliveries?.find((d) => d.scheduleId === "once-ok");
    expect(delivery?.status).toBe("delivered");

    // 重建 Store 与 Scheduler 再 tick，绝不重复触发
    const state2 = new Store(join(root, ".pipa", "state.json"), bus);
    state2.load();
    const sched2 = new Scheduler({
      clock,
      state: state2,
      bus,
      hooks: { isIdle: () => true, run: (def, late) => runs.push({ id: def.id, late }) },
    });
    sched2.reload(root);
    sched2.tick(Date.parse("2026-12-06T04:00:00+08:00"));
    expect(runs.length).toBe(1);
  });

  test("两阶段可靠投递：崩溃前残留 planned 记录，重启 start() 自动补送并标记 delivered", () => {
    const { root, clock, bus, state } = setup("Asia/Shanghai");
    saveSchedules(root, [{ id: "sunday-review", at: "2026-12-06T03:00:00", wake: "复盘" }]);
    const targetMs = Date.parse("2026-12-06T03:00:00+08:00");
    state.update((s) => {
      s.runs["sunday-review"] = targetMs;
      s.scheduleDeliveries = [
        {
          id: `sunday-review@${targetMs}`,
          scheduleId: "sunday-review",
          scheduledAtMs: targetMs,
          scheduledAt: "2026-12-06T03:00:00",
          late: false,
          status: "planned",
        },
      ];
    });

    const delivered: string[] = [];
    const sched = new Scheduler({
      clock,
      state,
      bus,
      hooks: { isIdle: () => true, run: (def) => delivered.push(def.id) },
    });
    sched.start(root);
    try {
      expect(delivered).toEqual(["sunday-review"]);
      const rec = state.get().scheduleDeliveries?.find((d) => d.scheduleId === "sunday-review");
      expect(rec?.status).toBe("delivered");
      expect(rec?.deliveredAt).toBeTruthy();
    } finally {
      sched.stop();
    }
  });

  test("预览：「30 分钟后」固化绝对时刻、工作日预览、DST 缺失与重复时刻提示", () => {
    const shanghai = new Clock("Asia/Shanghai");
    const fixedNow = Date.parse("2026-12-05T14:00:00+08:00");
    const after30 = previewSchedule({ kind: "at", afterMinutes: 30 }, shanghai, fixedNow);
    expect(after30.valid).toBe(true);
    expect(after30.resolvedAt).toBe("2026-12-05T14:30:00");
    expect(after30.occurrences[0]?.weekday).toBe("周六");
    expect(after30.occurrences[0]?.timezone).toBe("Asia/Shanghai");

    const weekdays = previewSchedule({ kind: "cron", cron: "0 9 * * 1-5" }, shanghai, fixedNow);
    expect(weekdays.valid).toBe(true);
    expect(weekdays.occurrences.length).toBe(5);
    expect(weekdays.occurrences.every((o) => !["周六", "周日"].includes(o.weekday))).toBe(true);

    const ny = new Clock("America/New_York");
    // 2026-03-08 02:30 在纽约夏令时起跳空缺期内不存在
    const gap = previewSchedule({ kind: "at", at: "2026-03-08T02:30:00" }, ny, fixedNow);
    expect(gap.valid).toBe(false);
    expect(gap.dstWarning).toContain("夏令时缺失");
    expect(gap.dstCandidates?.length).toBe(2);

    // 2026-11-01 01:30 在纽约夏令时回拨重叠期内出现两次
    const overlap = previewSchedule({ kind: "at", at: "2026-11-01T01:30:00" }, ny, fixedNow);
    expect(overlap.valid).toBe(true);
    expect(overlap.dstWarning).toContain("重复出现两次");
    expect(overlap.dstCandidates?.length).toBe(2);
  });

  test("info() 返回 at/every/cron 各自 kind、nextRun 与最近投递记录", () => {
    const { root, clock, bus, state } = setup("UTC");
    const future = clock.stamp(new Date(Date.now() + 3_600_000));
    const defs: ScheduleDef[] = [
      { id: "once", label: "一次性检查", at: future, wake: "hello" },
      { id: "interval", every: "15m", wake: "tick" },
      { id: "workdays", cron: "0 9 * * 1-5", wake: "morning" },
    ];
    writeFileSync(join(root, META_DIR, "schedules.yaml"), "");
    saveSchedules(root, defs);
    const sched = new Scheduler({ clock, state, bus, hooks: { isIdle: () => true, run: () => {} } });
    sched.reload(root);
    const list = sched.info();
    expect(list.find((x) => x.def.id === "once")?.kind).toBe("at");
    expect(list.find((x) => x.def.id === "once")?.nextRun).toBe(future);
    expect(list.find((x) => x.def.id === "interval")?.kind).toBe("every");
    expect(list.find((x) => x.def.id === "interval")?.nextRun).toBeTruthy();
    expect(list.find((x) => x.def.id === "workdays")?.kind).toBe("cron");
  });
});
