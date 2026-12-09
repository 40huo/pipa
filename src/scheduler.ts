import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Cron } from "croner";
import type { Actor, Audit } from "./audit.ts";
import type { Bus } from "./bus.ts";
import type { Clock } from "./clock.ts";
import type { ScheduleDelivery, Store } from "./state.ts";
import type { ScheduleToolRequest } from "./tools.ts";
import { atomicWrite, findNote, META_DIR, watchDir } from "./vault.ts";

import type { ScheduleDef, ScheduleKind, ScheduleInfo, ScheduleDraftInput, SchedulePreviewSlot, ScheduleDstCandidate, SchedulePreview } from "./contract.ts";
export type { ScheduleDef, ScheduleKind, ScheduleInfo, ScheduleDraftInput, SchedulePreviewSlot, ScheduleDstCandidate, SchedulePreview } from "./contract.ts";

export interface SchedulerHooks {
  /** 系统是否空闲：没有在跑的 Worker，Router 也不忙。 */
  isIdle: () => boolean;
  run: (def: ScheduleDef, late: boolean) => unknown;
}

export type Due = { kind: "fire"; at: number; lateMs: number } | { kind: "skip"; at: number } | undefined;

const TICK_MS = 30_000;
const DEFAULT_CATCHUP_MS = 2 * 3_600_000;
const IDLE_SPACING_MS = 30 * 60_000;
export const MAX_MODEL_SCHEDULES = 50;
export const MIN_MODEL_EVERY_MS = 60_000;
const RESOLVED_TASK_STATUSES = new Set(["done", "dropped"]);

const WEEKDAY_ZH: Record<string, string> = {
  Sun: "周日",
  Mon: "周一",
  Tue: "周二",
  Wed: "周三",
  Thu: "周四",
  Fri: "周五",
  Sat: "周六",
};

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
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  if (start < 0 || end > 24 * 60 || start >= end) return undefined;
  return [start, end];
}

export function inWindow(minute: number, window: string | undefined): boolean {
  const range = window ? parseWindow(window) : undefined;
  return !range || (minute >= range[0] && minute < range[1]);
}

function normalizeWallStamp(raw: string): { y: number; mo: number; d: number; h: number; mi: number; s: number; text: string } | undefined {
  const m = raw.trim().match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return undefined;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4]);
  const mi = Number(m[5]);
  const s = Number(m[6] ?? "0");
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return undefined;
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return undefined;
  const text = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${String(s).padStart(2, "0")}`;
  return { y, mo, d, h, mi, s, text };
}

function formatOffsetLabel(utcMs: number, clock: Clock): string {
  const p = clock.parts(new Date(utcMs));
  const wallUtc = Date.UTC(Number(p.y), Number(p.mo) - 1, Number(p.d), Number(p.h), Number(p.mi), Number(p.s));
  const diffMin = Math.round((wallUtc - utcMs) / 60_000);
  const sign = diffMin >= 0 ? "+" : "-";
  const abs = Math.abs(diffMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return mm === "00" ? `UTC${sign}${Number(hh)}` : `UTC${sign}${hh}:${mm}`;
}

export interface WallClockResolution {
  ok: boolean;
  utcMs?: number;
  normalized: string;
  dstKind?: "nonexistent" | "ambiguous";
  dstCandidates?: ScheduleDstCandidate[];
}

/**
 * 将本地墙钟字符串在配置时区下解析为 epoch 毫秒，并检测夏令时缺失/重复时刻。
 */
export function resolveWallClock(raw: string, clock: Clock): WallClockResolution | undefined {
  const parsed = normalizeWallStamp(raw);
  if (!parsed) return undefined;
  const targetUtc = Date.UTC(parsed.y, parsed.mo - 1, parsed.d, parsed.h, parsed.mi, parsed.s);
  const wallAt = (ms: number) => {
    const p = clock.parts(new Date(ms));
    return Date.UTC(Number(p.y), Number(p.mo) - 1, Number(p.d), Number(p.h), Number(p.mi), Number(p.s));
  };

  let guess = targetUtc - (wallAt(targetUtc) - targetUtc);
  const secondDiff = wallAt(guess) - targetUtc;
  if (secondDiff !== 0) {
    guess -= secondDiff;
  }

  const matched: number[] = [];
  // 扫 ±2 小时内的半小时步长，兼容任意整点或半点偏移时区，找出所有映射到同一墙钟的时刻。
  for (let delta = -7_200_000; delta <= 7_200_000; delta += 1_800_000) {
    const probe = guess + delta;
    const w = wallAt(probe);
    const exact = probe + (targetUtc - w);
    if (wallAt(exact) === targetUtc && !matched.some((m) => Math.abs(m - exact) < 1000)) {
      matched.push(exact);
    }
  }
  matched.sort((a, b) => a - b);

  if (matched.length === 0) {
    // 处于夏令时跳过区间（nonexistent）：给出跳变前1分钟和跳变后可用时刻供人选择。
    const afterMs = guess;
    const afterStamp = clock.stamp(new Date(afterMs));
    const beforeMs = afterMs - 3_660_000;
    const beforeStamp = clock.stamp(new Date(beforeMs));
    const candidates: ScheduleDstCandidate[] = [beforeMs, afterMs].map((ms) => {
      const at = clock.stamp(new Date(ms));
      const wd = WEEKDAY_ZH[clock.parts(new Date(ms)).wd] ?? "";
      return { at, offsetLabel: formatOffsetLabel(ms, clock), display: `${at.replace("T", " ")} ${wd} (${formatOffsetLabel(ms, clock)})` };
    });
    void afterStamp;
    void beforeStamp;
    return {
      ok: false,
      normalized: parsed.text,
      dstKind: "nonexistent",
      dstCandidates: candidates,
    };
  }

  if (matched.length > 1) {
    const candidates: ScheduleDstCandidate[] = matched.map((ms) => {
      const at = clock.stamp(new Date(ms));
      const wd = WEEKDAY_ZH[clock.parts(new Date(ms)).wd] ?? "";
      const off = formatOffsetLabel(ms, clock);
      return { at, offsetLabel: off, display: `${at.replace("T", " ")} ${wd} (${off})` };
    });
    return {
      ok: true,
      utcMs: matched[0],
      normalized: parsed.text,
      dstKind: "ambiguous",
      dstCandidates: candidates,
    };
  }

  return { ok: true, utcMs: matched[0], normalized: parsed.text };
}

function toPreviewSlot(ms: number, clock: Clock): SchedulePreviewSlot {
  const p = clock.parts(new Date(ms));
  const at = clock.stamp(new Date(ms));
  const weekday = WEEKDAY_ZH[p.wd] ?? p.wd;
  return {
    at,
    weekday,
    timezone: clock.tz,
    display: `${at.slice(0, 10)} ${weekday} ${at.slice(11)} (${clock.tz})`,
  };
}

export function previewSchedule(input: ScheduleDraftInput, clock: Clock, nowMs: number = Date.now()): SchedulePreview {
  const tz = clock.tz;
  if (input.window && !parseWindow(input.window)) {
    return { valid: false, kind: input.kind, timezone: tz, occurrences: [], error: "时间窗口格式应为 HH:MM-HH:MM（如 07:00-22:00）" };
  }
  if (input.catchUp !== undefined && input.catchUp !== "0" && parseDuration(input.catchUp, -1) < 0) {
    return { valid: false, kind: input.kind, timezone: tz, occurrences: [], error: "补跑宽限格式应为 2h、30m 或 0" };
  }
  let startMs: number | undefined;
  let endMs: number | undefined;
  if (input.startAt?.trim()) {
    const resolved = resolveWallClock(input.startAt.trim(), clock);
    if (!resolved || !resolved.ok || resolved.utcMs === undefined) {
      return { valid: false, kind: input.kind, timezone: tz, occurrences: [], error: "开始时间（startAt）格式应为 YYYY-MM-DDTHH:mm[:ss]" };
    }
    startMs = resolved.utcMs;
  }
  if (input.endAt?.trim()) {
    const resolved = resolveWallClock(input.endAt.trim(), clock);
    if (!resolved || !resolved.ok || resolved.utcMs === undefined) {
      return { valid: false, kind: input.kind, timezone: tz, occurrences: [], error: "结束时间（endAt）格式应为 YYYY-MM-DDTHH:mm[:ss]" };
    }
    endMs = resolved.utcMs;
  }
  if (startMs !== undefined && endMs !== undefined && startMs > endMs) {
    return { valid: false, kind: input.kind, timezone: tz, occurrences: [], error: "开始时间（startAt）不能晚于结束时间（endAt）" };
  }

  if (input.kind === "idle") {
    const windows = (input.idleWindows ?? []).map((w) => w.trim()).filter(Boolean);
    for (const w of windows) {
      if (!parseWindow(w)) {
        return { valid: false, kind: "idle", timezone: tz, occurrences: [], error: `闲时窗口格式应为 HH:MM-HH:MM：${w}` };
      }
    }
    return { valid: true, kind: "idle", timezone: tz, occurrences: [] };
  }

  if (input.kind === "at") {
    let targetStamp = input.at?.trim();
    if (input.afterMinutes !== undefined) {
      if (!Number.isFinite(input.afterMinutes) || input.afterMinutes <= 0) {
        return { valid: false, kind: "at", timezone: tz, occurrences: [], error: "延迟分钟数必须大于 0" };
      }
      const targetMs = nowMs + Math.round(input.afterMinutes * 60_000);
      targetStamp = clock.stamp(new Date(targetMs));
    }
    if (!targetStamp) {
      return { valid: false, kind: "at", timezone: tz, occurrences: [], error: "请填写触发时间或选择快捷预设" };
    }
    const resolved = resolveWallClock(targetStamp, clock);
    if (!resolved) {
      return { valid: false, kind: "at", timezone: tz, occurrences: [], error: "时间格式应为 YYYY-MM-DDTHH:mm[:ss]" };
    }
    if (resolved.dstKind === "nonexistent") {
      return {
        valid: false,
        kind: "at",
        timezone: tz,
        resolvedAt: resolved.normalized,
        occurrences: [],
        error: `该时刻在时区 ${tz} 因夏令时切换而不存在，请改选下方实际时间`,
        dstWarning: `夏令时缺失时刻：${resolved.normalized}`,
        dstCandidates: resolved.dstCandidates,
      };
    }
    const ms = resolved.utcMs!;
    return {
      valid: true,
      kind: "at",
      timezone: tz,
      resolvedAt: resolved.normalized,
      occurrences: [toPreviewSlot(ms, clock)],
      ...(resolved.dstKind === "ambiguous"
        ? {
            dstWarning: `该时刻在时区 ${tz} 因夏令时回拨会重复出现两次，将按首次出现触发`,
            dstCandidates: resolved.dstCandidates,
          }
        : {}),
    };
  }

  if (input.kind === "every") {
    const everyMs = parseDuration(input.every, 0);
    if (!everyMs) {
      return { valid: false, kind: "every", timezone: tz, occurrences: [], error: "间隔格式应为 10m、1h 或 30s" };
    }
    const occurrences: SchedulePreviewSlot[] = [];
    let cursor = startMs !== undefined ? Math.max(nowMs, startMs) : nowMs;
    if (startMs !== undefined && cursor > startMs) {
      const steps = Math.ceil((cursor - startMs) / everyMs);
      cursor = startMs + steps * everyMs;
    }
    for (let i = 0; i < 400 && occurrences.length < 5; i++) {
      if (endMs !== undefined && cursor > endMs) break;
      if (inWindow(minuteIn(clock, cursor), input.window)) {
        occurrences.push(toPreviewSlot(cursor, clock));
      }
      cursor += everyMs;
    }
    return { valid: true, kind: "every", timezone: tz, occurrences };
  }

  const expr = input.cron?.trim();
  if (!expr) {
    return { valid: false, kind: "cron", timezone: tz, occurrences: [], error: "请填写五段 cron 表达式" };
  }
  try {
    const job = new Cron(expr, { timezone: tz, paused: true });
    const occurrences: SchedulePreviewSlot[] = [];
    let cursor = new Date(startMs !== undefined && startMs > nowMs ? startMs - 1000 : nowMs);
    for (let i = 0; i < 200 && occurrences.length < 5; i++) {
      const next = job.nextRun(cursor);
      if (!next) break;
      const ms = next.getTime();
      if (endMs !== undefined && ms > endMs) break;
      if ((startMs === undefined || ms >= startMs) && inWindow(minuteIn(clock, ms), input.window)) {
        occurrences.push(toPreviewSlot(ms, clock));
      }
      cursor = new Date(ms + 1000);
    }
    return { valid: true, kind: "cron", timezone: tz, occurrences };
  } catch (error) {
    return { valid: false, kind: "cron", timezone: tz, occurrences: [], error: `cron 表达式不合法：${(error as Error).message}` };
  }
}

export function scheduleKindOf(def: ScheduleDef): ScheduleKind {
  if (def.at) return "at";
  if (def.idle) return "idle";
  if (def.every) return "every";
  return "cron";
}

function yamlScalar(value: string | number | boolean): string {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (
    value === "" ||
    /[\n:"#\[\]{}&*!|>'%@`,]/.test(value) ||
    /^\s|\s$/.test(value) ||
    /^(true|false|null|~|-?\d)/i.test(value) ||
    value.endsWith(":") ||
    value.includes(": ")
  ) {
    return JSON.stringify(value);
  }
  return value;
}

/** 原子保存 90-Meta/schedules.yaml。 */
export function saveSchedules(vault: string, schedules: ScheduleDef[]): string {
  const seen = new Set<string>();
  const lines = ["# 定时与闲时日程。可在桌面端或 Obsidian 修改，内核监听文件变化后生效。", "schedules:"];
  for (const def of schedules) {
    const id = def.id?.trim();
    if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) {
      throw new Error(`日程 ID 不合法：${def.id ?? "(空)"}（仅允许字母、数字、._-）`);
    }
    if (seen.has(id)) throw new Error(`日程 ID 重复：${id}`);
    seen.add(id);
    const kindCount = Number(!!def.at) + Number(!!def.cron) + Number(!!def.every) + Number(!!def.idle);
    if (kindCount !== 1) throw new Error(`日程 ${id} 必须且只能指定 at / cron / every / idle 之一`);
    lines.push(`  - id: ${yamlScalar(id)}`);
    if (def.label?.trim()) lines.push(`    label: ${yamlScalar(def.label.trim())}`);
    if (def.at) lines.push(`    at: ${yamlScalar(def.at)}`);
    if (def.cron) lines.push(`    cron: ${yamlScalar(def.cron)}`);
    if (def.every) lines.push(`    every: ${yamlScalar(def.every)}`);
    if (def.idle) {
      lines.push("    idle:");
      if (def.idle.windows?.length) {
        lines.push(`      windows: [${def.idle.windows.map((w) => yamlScalar(w)).join(", ")}]`);
      } else {
        lines.push("      windows: []");
      }
    }
    if (def.window) lines.push(`    window: ${yamlScalar(def.window)}`);
    if (def.startAt) lines.push(`    startAt: ${yamlScalar(def.startAt)}`);
    if (def.endAt) lines.push(`    endAt: ${yamlScalar(def.endAt)}`);
    if (def.catchUp !== undefined) lines.push(`    catchUp: ${yamlScalar(def.catchUp)}`);
    if (def.reconcile) lines.push("    reconcile: true");
    if (def.taskId?.trim()) lines.push(`    taskId: ${yamlScalar(def.taskId.trim())}`);
    if (def.managedBy === "router") lines.push("    managedBy: router");
    if (def.wake !== undefined) lines.push(`    wake: ${yamlScalar(def.wake)}`);
  }
  if (schedules.length === 0) lines[1] = "schedules: []";
  const file = join(vault, META_DIR, "schedules.yaml");
  atomicWrite(file, `${lines.join("\n")}\n`);
  return file;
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

export interface ScheduleMutationDeps {
  vault: string;
  clock: Clock;
  scheduler: Scheduler | undefined;
  audit: Audit;
}

export interface ScheduleMutationResult {
  ok: true;
  id: string;
  kind?: ScheduleKind;
  disabled?: boolean;
  removed?: boolean;
  nextRun?: string;
  occurrences?: string[];
  schedules: ScheduleInfo[];
}

function assertRouterCanMutate(existing: ScheduleDef, id: string): void {
  if (existing.reconcile || existing.managedBy !== "router") {
    throw new Error(`日程「${id}」属于人工或系统内置日程，Router 不能修改、启停或删除；请由人在桌面端或 Obsidian 中维护`);
  }
}

/**
 * 统一的日程变更入口：同时服务 Router 的 schedule 工具与人类客户端（Desktop / TUI）。
 * Router 仅能修改/启停/删除自己创建的日程（managedBy: "router"），不能动人工或内置日程。
 */
export function mutateSchedule(deps: ScheduleMutationDeps, req: ScheduleToolRequest, actor: Actor): ScheduleMutationResult {
  const { vault, clock, scheduler, audit } = deps;
  if (!scheduler) throw new Error("调度器未启动");
  const id = req.id?.trim();
  if (!id) throw new Error("请填写日程 ID");
  const current = scheduler.definitions();
  const existing = current.find((s) => s.id === id);

  if (req.action === "toggle") {
    if (!existing) throw new Error(`没有这个日程 ${id}`);
    if (actor === "router") assertRouterCanMutate(existing, id);
    if (typeof req.disabled !== "boolean") throw new Error("toggle 需要提供 disabled 布尔值");
    scheduler.setDisabled(id, req.disabled);
    audit.add(actor, "schedule.toggle", { id, disabled: req.disabled });
    return { ok: true, id, disabled: req.disabled, schedules: scheduler.info() };
  }

  if (req.action === "remove") {
    if (!existing) throw new Error(`没有这个日程 ${id}`);
    if (actor === "router") assertRouterCanMutate(existing, id);
    if (existing.at) scheduler.cancelSchedule(id);
    const nextList = current.filter((s) => s.id !== id);
    const file = saveSchedules(vault, nextList);
    audit.noteSelfWrite(file);
    audit.add(actor, "schedule.delete", { id });
    scheduler.reload(vault);
    return { ok: true, id, removed: true, schedules: scheduler.info() };
  }

  if (req.action !== "upsert") throw new Error(`未知日程操作：${String(req.action)}`);
  if (actor === "router" && existing) assertRouterCanMutate(existing, id);
  if (!req.kind) throw new Error("upsert 需要指定 kind（at / every / cron / idle）");

  if (actor === "router") {
    if (req.kind === "every") {
      const ms = parseDuration(req.every, 0);
      if (!ms || ms < MIN_MODEL_EVERY_MS) throw new Error("every 间隔不能小于 1m");
    }
    if (req.kind === "cron") {
      const fields = (req.cron?.trim() ?? "").split(/\s+/).filter(Boolean);
      if (fields.length !== 5) throw new Error("Router 只能使用五段标准 cron 表达式（不支持秒级 6 段 cron）");
    }
  }

  const taskId = req.taskId?.trim() || undefined;
  if (taskId) {
    const taskNote = findNote(vault, taskId);
    if (!taskNote) throw new Error(`找不到关联任务 ${taskId}`);
    if (actor === "router" && RESOLVED_TASK_STATUSES.has(String(taskNote.meta.status ?? ""))) {
      throw new Error(`关联任务 ${taskId} 已结束，不能再绑定新日程`);
    }
  }

  const check = previewSchedule(
    {
      id,
      label: req.label,
      kind: req.kind,
      at: req.at,
      afterMinutes: req.afterMinutes,
      every: req.every,
      cron: req.cron,
      idleWindows: req.idleWindows,
      window: req.window,
      startAt: req.startAt,
      endAt: req.endAt,
      catchUp: req.catchUp,
      taskId,
      wake: req.wake,
    },
    clock,
  );
  if (!check.valid) throw new Error(check.error ?? "日程配置无效");

  if (actor === "router" && !existing && current.length >= MAX_MODEL_SCHEDULES) {
    throw new Error(`日程数量已达上限（${MAX_MODEL_SCHEDULES}），请先清理过期日程`);
  }

  const managedBy = actor === "router" ? "router" : existing?.managedBy;
  const base: ScheduleDef = {
    id,
    ...(req.label?.trim() ? { label: req.label.trim() } : {}),
    ...(req.window?.trim() ? { window: req.window.trim() } : {}),
    ...(req.startAt?.trim() ? { startAt: req.startAt.trim() } : {}),
    ...(req.endAt?.trim() ? { endAt: req.endAt.trim() } : {}),
    ...(req.catchUp !== undefined && req.catchUp.trim() !== "" ? { catchUp: req.catchUp.trim() } : {}),
    ...(existing?.reconcile && actor !== "router" ? { reconcile: true } : {}),
    ...(taskId ? { taskId } : {}),
    ...(managedBy === "router" ? { managedBy: "router" } : {}),
    ...(req.wake !== undefined ? { wake: req.wake } : {}),
  };
  const nextDef: ScheduleDef =
    req.kind === "at"
      ? { ...base, at: check.resolvedAt ?? req.at?.trim() }
      : req.kind === "every"
        ? { ...base, every: req.every?.trim() }
        : req.kind === "idle"
          ? { ...base, idle: { windows: (req.idleWindows ?? []).map((w) => w.trim()).filter(Boolean) } }
          : { ...base, cron: req.cron?.trim() };

  const idx = current.findIndex((s) => s.id === id);
  const nextList = idx >= 0 ? current.map((s, i) => (i === idx ? nextDef : s)) : [...current, nextDef];
  const file = saveSchedules(vault, nextList);
  audit.noteSelfWrite(file);
  audit.add(actor, "schedule.save", { id, kind: req.kind, ...(taskId ? { taskId } : {}) });
  scheduler.clearCancelled(id);
  scheduler.reload(vault);
  const schedules = scheduler.info();
  const info = schedules.find((s) => s.def.id === id);
  return {
    ok: true,
    id,
    kind: req.kind,
    nextRun: info?.nextRun,
    occurrences: check.occurrences.map((o) => o.display),
    schedules,
  };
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
    this.replayPendingDeliveries();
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

  definitions(): ScheduleDef[] {
    return [...this.defs];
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

  private boundMs(raw: string | undefined): number | undefined {
    if (!raw?.trim()) return undefined;
    const res = resolveWallClock(raw.trim(), this.clock);
    if (!res?.ok || res.utcMs === undefined) return undefined;
    return res.utcMs;
  }

  private atMs(def: ScheduleDef): number | undefined {
    return this.boundMs(def.at);
  }

  /** 上次运行之后（含宽限期）最近的一次触发时刻。 */
  private latestOccurrence(def: ScheduleDef, now: number, last: number | undefined): number | undefined {
    const startMs = this.boundMs(def.startAt);
    const endMs = this.boundMs(def.endAt);
    if (startMs !== undefined && now < startMs) return undefined;
    const upper = endMs !== undefined ? Math.min(now, endMs) : now;
    if (startMs !== undefined && upper < startMs) return undefined;

    if (def.at) {
      if (last !== undefined) return undefined;
      if (this.state.get().cancelledSchedules?.[def.id]) return undefined;
      const target = this.atMs(def);
      if (target === undefined || target > upper) return undefined;
      if (startMs !== undefined && target < startMs) return undefined;
      return target;
    }
    if (def.cron) {
      const cron = this.cron(def);
      if (!cron) return undefined;
      // 从没跑过就只看宽限期内，避免一启动就补一大堆。
      let from = last !== undefined ? last + 1000 : now - this.catchUpMs(def);
      if (startMs !== undefined) from = Math.max(from, startMs - 1000);
      if (from > upper) return undefined;
      const next = cron.nextRun(new Date(from));
      if (!next || next.getTime() > upper) return undefined;
      let at = next.getTime();
      // 错过了好几次也只补最近的一次。
      for (let guard = 0; guard < 500; guard++) {
        const again = cron.nextRun(new Date(at + 1000));
        if (!again || again.getTime() > upper) break;
        at = again.getTime();
      }
      return at;
    }
    const every = parseDuration(def.every, 0);
    if (!every) return undefined;
    // 从没跑过：有 startAt 时以 startAt 为锚点，否则把当前有效上限当作第一格。
    if (last === undefined) {
      if (startMs !== undefined) return startMs + Math.floor((upper - startMs) / every) * every;
      return upper;
    }
    const next = last + every;
    if (next > upper) return undefined;
    // 和 cron 一样只补最近的一次：直接跳到不晚于有效上限的最后一格。
    // 否则休眠回来后每 tick 只前进一格，隔了 48 格就要追 24 分钟、每格写一次账本。
    return next + Math.floor((upper - next) / every) * every;
  }

  /** 这一刻该怎么处理这条日程。纯函数，便于测试。 */
  due(def: ScheduleDef, now: number, last: number | undefined): Due {
    const at = this.latestOccurrence(def, now, last);
    if (at === undefined) return undefined;
    if (!inWindow(minuteIn(this.clock, at), def.window)) return { kind: "skip", at };
    return { kind: "fire", at, lateMs: now - at };
  }

  private upsertDelivery(entry: ScheduleDelivery): void {
    this.state.update((s) => {
      const list = (s.scheduleDeliveries ??= []);
      const idx = list.findIndex((item) => item.id === entry.id);
      if (idx >= 0) list[idx] = entry;
      else list.push(entry);
    });
  }

  private deliverAndConfirm(def: ScheduleDef, deliveryId: string, late: boolean): void {
    const finalize = () => {
      this.state.update((s) => {
        const item = s.scheduleDeliveries?.find((x) => x.id === deliveryId);
        if (item && item.status === "planned") {
          item.status = "delivered";
          item.deliveredAt = this.clock.stamp();
        }
      });
      this.bus.emit("schedule_run", { id: def.id, late, at: this.clock.stamp() });
    };
    try {
      const result = this.hooks.run(def, late);
      if (result && typeof (result as Promise<unknown>).then === "function") {
        void (result as Promise<unknown>).then(finalize).catch((error: unknown) => {
          console.error(`[scheduler] 日程 ${def.id} 投递失败：`, error);
        });
      } else {
        finalize();
      }
    } catch (error) {
      console.error(`[scheduler] 日程 ${def.id} 投递失败：`, error);
    }
  }

  /** 重启后补投上次在「记为 planned 后、确认 delivered 前」崩溃的触发记录。 */
  replayPendingDeliveries(): void {
    const pending = (this.state.get().scheduleDeliveries ?? []).filter((d) => d.status === "planned");
    for (const item of pending) {
      if (this.state.get().cancelledSchedules?.[item.scheduleId]) {
        this.upsertDelivery({ ...item, status: "cancelled" });
        continue;
      }
      const def = this.defs.find((d) => d.id === item.scheduleId);
      if (!def) continue;
      this.deliverAndConfirm(def, item.id, true);
    }
  }

  tick(now: number = Date.now()): void {
    const state = this.state.get();
    for (const def of this.defs) {
      if (state.disabled.includes(def.id)) continue;
      if (state.cancelledSchedules?.[def.id]) continue;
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
      const deliveryId = `${def.id}@${verdict.at}`;
      if (verdict.lateMs > this.catchUpMs(def)) {
        this.state.update((s) => {
          s.runs[def.id] = verdict.at;
          s.missed[def.id] = verdict.at;
          const list = (s.scheduleDeliveries ??= []);
          if (!list.some((x) => x.id === deliveryId)) {
            list.push({
              id: deliveryId,
              scheduleId: def.id,
              scheduledAtMs: verdict.at,
              scheduledAt: this.clock.stamp(new Date(verdict.at)),
              late: true,
              status: "missed",
              note: "超过补跑宽限期",
            });
          }
        });
        this.bus.emit("schedule_missed", { id: def.id, at: this.clock.stamp(new Date(verdict.at)) });
        continue;
      }
      const late = verdict.lateMs > TICK_MS * 2;
      // 两阶段可靠投递：先持久化计划触发记录与 runs 锚点，再执行投递并在成功后标为 delivered。
      this.state.update((s) => {
        s.runs[def.id] = verdict.at;
        const list = (s.scheduleDeliveries ??= []);
        if (!list.some((x) => x.id === deliveryId)) {
          list.push({
            id: deliveryId,
            scheduleId: def.id,
            scheduledAtMs: verdict.at,
            scheduledAt: this.clock.stamp(new Date(verdict.at)),
            late,
            status: "planned",
          });
        }
      });
      this.deliverAndConfirm(def, deliveryId, late);
    }
  }

  private tickIdle(def: ScheduleDef, now: number, last: number | undefined): void {
    const startMs = this.boundMs(def.startAt);
    const endMs = this.boundMs(def.endAt);
    if (startMs !== undefined && now < startMs) return;
    if (endMs !== undefined && now > endMs) return;
    const windows = def.idle?.windows ?? [];
    const minute = minuteIn(this.clock, now);
    if (windows.length && !windows.some((w) => inWindow(minute, w))) return;
    if (last !== undefined && now - last < IDLE_SPACING_MS) return;
    if (!this.hooks.isIdle()) return;
    const deliveryId = `${def.id}@${now}`;
    this.state.update((s) => {
      s.runs[def.id] = now;
      const list = (s.scheduleDeliveries ??= []);
      list.push({
        id: deliveryId,
        scheduleId: def.id,
        scheduledAtMs: now,
        scheduledAt: this.clock.stamp(new Date(now)),
        late: false,
        status: "planned",
      });
    });
    this.deliverAndConfirm(def, deliveryId, false);
  }

  private markRun(id: string, at: number): void {
    this.state.update((s) => {
      s.runs[id] = at;
    });
  }

  runNow(id: string): boolean {
    const def = this.defs.find((s) => s.id === id);
    if (!def) return false;
    const now = Date.now();
    const deliveryId = `${def.id}@manual-${now}`;
    this.state.update((s) => {
      s.runs[def.id] = now;
      const list = (s.scheduleDeliveries ??= []);
      list.push({
        id: deliveryId,
        scheduleId: def.id,
        scheduledAtMs: now,
        scheduledAt: this.clock.stamp(new Date(now)),
        late: false,
        status: "delivered",
        deliveredAt: this.clock.stamp(new Date(now)),
        note: "手动触发",
      });
    });
    this.bus.emit("schedule_run", { id: def.id, late: false, at: this.clock.stamp(), manual: true });
    void this.hooks.run(def, false);
    return true;
  }

  setDisabled(id: string, disabled: boolean): void {
    this.state.update((s) => {
      s.disabled = disabled ? [...new Set([...s.disabled, id])] : s.disabled.filter((x) => x !== id);
    });
  }

  /** 停用所有绑定到目标任务（taskId）的启用中日程，返回被停用的日程 ID 列表。 */
  disableTaskSchedules(taskId: string): string[] {
    const state = this.state.get();
    const targets = this.defs
      .filter((def) => def.taskId === taskId && !state.disabled.includes(def.id))
      .map((def) => def.id);
    if (!targets.length) return [];
    this.state.update((s) => {
      s.disabled = [...new Set([...s.disabled, ...targets])];
    });
    this.bus.emit("schedules", undefined);
    return targets;
  }

  cancelSchedule(id: string): void {
    const stamp = this.clock.stamp();
    this.state.update((s) => {
      const map = (s.cancelledSchedules ??= {});
      map[id] = stamp;
      for (const item of s.scheduleDeliveries ?? []) {
        if (item.scheduleId === id && item.status === "planned") {
          item.status = "cancelled";
        }
      }
    });
    this.bus.emit("schedules", undefined);
  }

  clearCancelled(id: string): void {
    this.state.update((s) => {
      if (s.cancelledSchedules && Object.hasOwn(s.cancelledSchedules, id)) {
        delete s.cancelledSchedules[id];
      }
    });
  }

  info(): ScheduleInfo[] {
    const state = this.state.get();
    const deliveries = state.scheduleDeliveries ?? [];
    const now = Date.now();
    return this.defs.map((def) => {
      const kind = scheduleKindOf(def);
      const last = state.runs[def.id];
      const missed = state.missed[def.id];
      const cancelledAt = state.cancelledSchedules?.[def.id];
      const startMs = this.boundMs(def.startAt);
      const endMs = this.boundMs(def.endAt);
      const expired = endMs !== undefined && now > endMs;
      let next: Date | undefined;
      if (!cancelledAt && !expired && !state.disabled.includes(def.id)) {
        if (kind === "at") {
          const atMs = this.atMs(def);
          if (atMs !== undefined && last === undefined && atMs > now && (startMs === undefined || atMs >= startMs) && (endMs === undefined || atMs <= endMs)) next = new Date(atMs);
        } else if (kind === "cron") {
          const cursor = startMs !== undefined && startMs > now ? new Date(startMs - 1000) : new Date(now);
          const candidate = this.cron(def)?.nextRun(cursor) ?? undefined;
          if (candidate && (endMs === undefined || candidate.getTime() <= endMs)) next = candidate;
        } else if (kind === "every") {
          const every = parseDuration(def.every, 0);
          if (every > 0) {
            let candidateMs: number;
            if (last !== undefined) {
              candidateMs = Math.max(now, last + every);
            } else if (startMs !== undefined) {
              candidateMs = startMs >= now ? startMs : startMs + Math.ceil((now - startMs) / every) * every;
            } else {
              candidateMs = now;
            }
            if (endMs === undefined || candidateMs <= endMs) next = new Date(candidateMs);
          }
        }
      }
      const recentDeliveries = deliveries.filter((d) => d.scheduleId === def.id).slice(-5).reverse();
      return {
        def,
        kind,
        lastRun: last !== undefined ? this.clock.stamp(new Date(last)) : undefined,
        nextRun: next ? this.clock.stamp(next) : undefined,
        missedAt: missed !== undefined ? this.clock.stamp(new Date(missed)) : undefined,
        ...(cancelledAt ? { cancelledAt } : {}),
        ...(expired ? { expired: true } : {}),
        disabled: state.disabled.includes(def.id),
        ...(recentDeliveries.length ? { deliveries: recentDeliveries } : {}),
      };
    });
  }

  errorText(): string | undefined {
    return this.error;
  }
}
