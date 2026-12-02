import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { inspect } from "node:util";
import { redact } from "./audit.ts";
import type { Clock } from "./clock.ts";

export interface LogEntry {
  t: string;
  level: "log" | "warn" | "error";
  text: string;
}

const MAX_LOG_RING = 200;

function formatArgs(args: unknown[]): string {
  const raw = args
    .map((arg) => (typeof arg === "string" ? arg : inspect(arg, { depth: 3, breakLength: 120 })))
    .join(" ");
  return redact(raw).replace(/\s+$/g, "");
}

function localTimestamp(clock?: Clock): string {
  if (clock) return clock.stamp();
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * 接管 console.log / warn / error 输出：脱敏后写入内存环形缓冲与 <VAULT>/.pipa/pipa.log。
 * 用于 TUI 模式下屏蔽后台异步日志，防止直接打印到 stdout/stderr 冲花终端画面。
 */
export class LogCapture {
  private readonly ring: LogEntry[] = [];
  private filePath?: string;
  private installed = false;
  private clock?: Clock;
  private origLog = console.log;
  private origWarn = console.warn;
  private origError = console.error;

  setClock(clock: Clock): void {
    this.clock = clock;
  }

  setFile(filePath: string): void {
    this.filePath = filePath;
    try {
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
      if (this.ring.length > 0) {
        const initial = `${this.ring.map((e) => `${e.t} [${e.level}] ${e.text}`).join("\n")}\n`;
        appendFileSync(filePath, initial, { mode: 0o600 });
      }
    } catch {
      // 日志写盘失败绝不能抛错或再次打 console，避免递归与中断 TUI。
    }
  }

  install(): void {
    if (this.installed) return;
    this.installed = true;
    this.origLog = console.log;
    this.origWarn = console.warn;
    this.origError = console.error;
    console.log = (...args: unknown[]) => this.record("log", args);
    console.warn = (...args: unknown[]) => this.record("warn", args);
    console.error = (...args: unknown[]) => this.record("error", args);
  }

  restore(): void {
    if (!this.installed) return;
    this.installed = false;
    console.log = this.origLog;
    console.warn = this.origWarn;
    console.error = this.origError;
  }

  entries(limit = MAX_LOG_RING): LogEntry[] {
    return limit >= this.ring.length ? [...this.ring] : this.ring.slice(-Math.max(1, limit));
  }

  private record(level: LogEntry["level"], args: unknown[]): void {
    const entry: LogEntry = { t: localTimestamp(this.clock), level, text: formatArgs(args) };
    this.ring.push(entry);
    if (this.ring.length > MAX_LOG_RING) this.ring.splice(0, this.ring.length - MAX_LOG_RING);
    if (!this.filePath) return;
    try {
      appendFileSync(this.filePath, `${entry.t} [${entry.level}] ${entry.text}\n`, { mode: 0o600 });
    } catch {
      // 日志文件不可写时保留内存缓冲即可，不调用原始 console 避免破画面或死循环。
    }
  }
}
