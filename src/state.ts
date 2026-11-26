import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Bus } from "./bus.ts";

/** 模型向人提的问题。 */
export interface Decision {
  id: string;
  kind: "triage" | "question" | "feedback" | "other";
  question: string;
  options?: string[];
  multi?: boolean;
  taskId?: string;
  level: "info" | "ask" | "urgent";
  createdAt: string;
  timeoutAt?: string;
  status: "pending" | "answered" | "cancelled";
  answer?: unknown;
  answeredAt?: string;
}

/** 任务与一次 Worker 尝试的绑定。 */
export interface Assignment {
  id: string;
  taskId: string;
  role: string;
  status: "queued" | "running" | "done" | "failed" | "aborted";
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  reason?: string;
  lastText?: string;
  sessionFile?: string;
}

export interface ConnectorHealth {
  fails: number;
  lastOk?: string;
  lastError?: string;
  backoffUntil?: string;
  lastCreated?: number;
  skipped?: string;
}

/** 内核离开它就无法工作的事实。任务状态在 vault 里，不在这里。 */
export interface State {
  router: { sessionFile?: string; createdAt?: string };
  decisions: Decision[];
  assignments: Assignment[];
  /** 各日程上次触发的时间（epoch 毫秒）。存数值，避免本地时间与时区换算出错。 */
  runs: Record<string, number>;
  /** 各日程最近一次因超过宽限期而错过的时间（epoch 毫秒）。 */
  missed: Record<string, number>;
  disabled: string[];
  connectors: Record<string, ConnectorHealth>;
}

function empty(): State {
  return { router: {}, decisions: [], assignments: [], runs: {}, missed: {}, disabled: [], connectors: {} };
}

export class Store {
  private data: State = empty();
  readonly file: string;

  private bus: Bus;

  constructor(file: string, bus: Bus) {
    this.bus = bus;
    this.file = file;
  }

  load(): void {
    try {
      this.data = { ...empty(), ...JSON.parse(readFileSync(this.file, "utf8")) };
    } catch {
      this.data = empty();
    }
  }

  get(): State {
    return this.data;
  }

  /** 同步改、同步落盘：文件很小，这样重启后绝不会读到半截状态。 */
  update(fn: (draft: State) => void): void {
    fn(this.data);
    // 只留最近的一批历史，未回答的问题永远保留。
    this.data.decisions = this.data.decisions.filter((d) => d.status === "pending").concat(this.data.decisions.filter((d) => d.status !== "pending").slice(-200));
    this.data.assignments = this.data.assignments.filter((a) => a.status === "queued" || a.status === "running").concat(this.data.assignments.filter((a) => a.status !== "queued" && a.status !== "running").slice(-200));
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 1));
    renameSync(tmp, this.file);
    this.bus.emit("state", undefined);
  }
}
