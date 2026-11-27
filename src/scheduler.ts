import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Cron } from "croner";
import type { Bus } from "./bus.ts";
import type { Clock } from "./clock.ts";
import type { Store } from "./state.ts";
import { META_DIR, watchDir } from "./vault.ts";

/** 90-Meta/schedules.yaml 里的一条。 */
export interface ScheduleDef {
  id: string;
  /** 五段 cron，按配置的时区。 */
  cron?: string;
  /** 固定间隔，如 "10m"。与 cron 二选一。 */
  every?: string;
  /** 只在这个本地时间窗口内触发，如 "07:00-22:00"。 */
  window?: string;
  /** 补跑宽限，默认 2h；为 0 表示错过就跳过。 */
  catchUp?: string;
  /** 闲时任务：只在这些窗口内、且系统空闲时触发。 */
  idle?: { windows: string[] };
  /** 触发后先执行采集。 */
  intake?: boolean;
  /** 对账：触发时只数积压（ready 且没在跑的任务），有积压才叫 Router。 */
  reconcile?: boolean;
  /** 触发后给 Router 的唤醒消息；省略则只做事（例如只采集）。 */
  wake?: string;
}

export interface ScheduleInfo {
  def: ScheduleDef;
  lastRun?: string;
  nextRun?: string;
  disabled: boolean;
}

export interface SchedulerHooks {
  /** 系统是否空闲：没有在跑的 Worker，Router 也不忙。 */
  isIdle: () => boolean;
  run: (def: ScheduleDef, late: boolean) => void;
}

export type Due = { kind: "fire"; at: number; lateMs: number } | { kind: "skip"; at: number } | undefined;

const TICK_MS = 30_000;
const DEFAULT_CATCHUP_MS = 2 * 3_600_000;
const IDLE_SPACING_MS = 30 * 60_000;

export function parseDuration(text: string | undefined, fallbackMs: number): number {
  if (!text) return fallbackMs;
  const m = text.trim().match(/^(\d+)\s*(s|m|h|d)$/i);
  if (!m) return fallbackMs;
  const unit = m[2].toLowerCase();
  return Number(m[1]) * (unit === "s" ? 1000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000);
}

/** "07:00-22:00" → 当天的分钟区间。 */
export function parseWindow(window: string): [number, number] | undefined {
  const m = window.trim().match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!m) return undefined;
  return [Number(m[1]) * 60 + Number(m[2]), Number(m[3]) * 60 + Number(m[4])];
}

export function inWindow(minute: number, window: string | undefined): boolean {
  const range = window ? parseWindow(window) : undefined;
  return !range || (minute >= range[0] && minute < range[1]);
}

export function loadSchedules(vault: string): { schedules: ScheduleDef[]; error?: string } {
  const file = join(vault, META_DIR, "schedules.yaml");
  if (!existsSync(file)) return { schedules: [] };
  try {
    const parsed = Bun.YAML.parse(readFileSync(file, "utf8")) as { schedules?: ScheduleDef[] } | ScheduleDef[];
    const list = Array.isArray(parsed) ? parsed : (parsed.schedules ?? []);
    return { schedules: list.filter((s) => s && typeof s.id === "string") };
  } catch (error) {
    return { schedules: [], error: String((error as Error).message ?? error) };
  }
}

/** 某个时刻（配置时区的当天第几分钟）。 */
export function minuteIn(clock: Clock, ms: number): number {
  return clock.minuteOfDay(new Date(ms));
}

/**
 * 墙钟驱动的日程：每 30 秒按 Date.now() 看一眼哪些到期。
 * 不用长定时器——系统休眠期间单调时钟不走，长定时器会在唤醒后迟到很久。
 */
export class Scheduler {
  private defs: ScheduleDef[] = [];
  private error?: string;
  private timer?: ReturnType<typeof setInterval>;
  private unwatch?: () => void;
  private readonly clock: Clock;
  private readonly state: Store;
  private readonly bus: Bus;
  private readonly hooks: SchedulerHooks;

  constructor(deps: { clock: Clock; state: Store; bus: Bus; hooks: SchedulerHooks }) {
    this.clock = deps.clock;
    this.state = deps.state;
    this.bus = deps.bus;
    this.hooks = deps.hooks;
  }

  start(vault: string): void {
    this.reload(vault);
    this.unwatch = watchDir(join(vault, META_DIR), (name) => {
      if (name === "schedules.yaml") this.reload(vault);
    });
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.tick();
  }

  stop(): void {
    clearInterval(this.timer);
    this.unwatch?.();
  }

  reload(vault: string): void {
    const { schedules, error } = loadSchedules(vault);
    this.defs = schedules;
    this.error = error;
    this.bus.emit("schedules", undefined);
  }

  private catchUpMs(def: ScheduleDef): number {
    return def.catchUp === undefined ? DEFAULT_CATCHUP_MS : parseDuration(def.catchUp, DEFAULT_CATCHUP_MS);
  }

  private cron(def: ScheduleDef): Cron | undefined {
    if (!def.cron) return undefined;
    try {
      return new Cron(def.cron, { timezone: this.clock.tz, paused: true });
    } catch (error) {
      console.warn(`[scheduler] 日程 ${def.id} 的 cron 不合法：${(error as Error).message}`);
      return undefined;
    }
  }

  /** 上次运行之后（含宽限期）最近的一次触发时刻。 */
  private latestOccurrence(def: ScheduleDef, now: number, last: number | undefined): number | undefined {
    if (def.cron) {
      const cron = this.cron(def);
      if (!cron) return undefined;
      // 从没跑过就只看宽限期内，避免一启动就补一大堆。
      const from = last !== undefined ? last + 1000 : now - this.catchUpMs(def);
      let next = cron.nextRun(new Date(from));
      if (!next || next.getTime() > now) return undefined;
      let at = next.getTime();
      // 错过了好几次也只补最近的一次。
      for (let guard = 0; guard < 500; guard++) {
        const again = cron.nextRun(new Date(at + 1000));
        if (!again || again.getTime() > now) break;
        at = again.getTime();
      }
      return at;
    }
    const every = parseDuration(def.every, 0);
    if (!every) return undefined;
    // 从没跑过就没有锚点：把现在当作第一格。
    if (last === undefined) return now;
    const next = last + every;
    if (next > now) return undefined;
    // 和 cron 一样只补最近的一次：直接跳到不晚于现在的最后一格。
    // 否则休眠回来后每 tick 只前进一格，隔了 48 格就要追 24 分钟、每格写一次账本。
    return next + Math.floor((now - next) / every) * every;
  }

  /** 这一刻该怎么处理这条日程。纯函数，便于测试。 */
  due(def: ScheduleDef, now: number, last: number | undefined): Due {
    const at = this.latestOccurrence(def, now, last);
    if (at === undefined) return undefined;
    if (!inWindow(minuteIn(this.clock, at), def.window)) return { kind: "skip", at };
    return { kind: "fire", at, lateMs: now - at };
  }

  tick(now: number = Date.now()): void {
    const state = this.state.get();
    for (const def of this.defs) {
      if (state.disabled.includes(def.id)) continue;
      const last = state.runs[def.id];
      if (def.idle) {
        this.tickIdle(def, now, last);
        continue;
      }
      const verdict = this.due(def, now, last);
      if (!verdict) continue;
      if (verdict.kind === "skip") {
        // 落在窗口之外（比如夜里的每 10 分钟一次）：记为已处理，不算错过。
        this.markRun(def.id, verdict.at);
        continue;
      }
      if (verdict.lateMs > this.catchUpMs(def)) {
        this.state.update((s) => {
          s.runs[def.id] = verdict.at;
          s.missed[def.id] = verdict.at;
        });
        this.bus.emit("schedule_missed", { id: def.id, at: this.clock.stamp(new Date(verdict.at)) });
        continue;
      }
      // 先记后做：即使这次唤醒失败，也不会每 30 秒重来一遍。
      // 记的是这一次的计划时刻，不是 tick 的时刻：账本回答的是「哪个计划时刻已经处理过」，
      // 同一个计划时刻因此只会被处理一次；every 也因此锚在固定刻度上，不随 tick 的延迟漂移。
      this.markRun(def.id, verdict.at);
      const late = verdict.lateMs > TICK_MS * 2;
      this.bus.emit("schedule_run", { id: def.id, late, at: this.clock.stamp() });
      this.hooks.run(def, late);
    }
  }

  private tickIdle(def: ScheduleDef, now: number, last: number | undefined): void {
    const windows = def.idle?.windows ?? [];
    const minute = minuteIn(this.clock, now);
    if (windows.length && !windows.some((w) => inWindow(minute, w))) return;
    if (last !== undefined && now - last < IDLE_SPACING_MS) return;
    if (!this.hooks.isIdle()) return;
    this.markRun(def.id, now);
    this.bus.emit("schedule_run", { id: def.id, late: false, at: this.clock.stamp() });
    this.hooks.run(def, false);
  }

  private markRun(id: string, at: number): void {
    this.state.update((s) => {
      s.runs[id] = at;
    });
  }

  runNow(id: string): boolean {
    const def = this.defs.find((s) => s.id === id);
    if (!def) return false;
    this.markRun(def.id, Date.now());
    this.bus.emit("schedule_run", { id: def.id, late: false, at: this.clock.stamp(), manual: true });
    this.hooks.run(def, false);
    return true;
  }

  setDisabled(id: string, disabled: boolean): void {
    this.state.update((s) => {
      s.disabled = disabled ? [...new Set([...s.disabled, id])] : s.disabled.filter((x) => x !== id);
    });
  }

  info(): ScheduleInfo[] {
    const state = this.state.get();
    return this.defs.map((def) => {
      const last = state.runs[def.id];
      const next = !def.idle ? this.cron(def)?.nextRun(new Date()) : undefined;
      return { def, lastRun: last !== undefined ? this.clock.stamp(new Date(last)) : undefined, nextRun: next ? this.clock.stamp(next) : undefined, disabled: state.disabled.includes(def.id) };
    });
  }

  errorText(): string | undefined {
    return this.error;
  }
}
