import { readFileSync } from "node:fs";
import type { Bus } from "./bus.ts";
import { atomicWrite } from "./vault.ts";

import type { FailureReason, Decision, TokenUsage, Assignment, ConnectorHealth, ScheduleDelivery } from "./contract.ts";
export type { FailureReason, Decision, TokenUsage, Assignment, ConnectorHealth, ScheduleDelivery } from "./contract.ts";

/** 内核离开它就无法工作的事实。任务状态在 vault 里，不在这里。 */
export interface State {
  router: { sessionFile?: string; createdAt?: string };
  decisions: Decision[];
  assignments: Assignment[];
  /**
   * 各日程最近一次已处理的计划触发时刻（epoch 毫秒）。存数值，避免本地时间与时区换算出错。
   * 它就是调度的幂等锚：tick 先记它再做事，同一个计划时刻只会被处理一次。
   */
  runs: Record<string, number>;
  /** 各日程最近一次因超过宽限期而错过的时间（epoch 毫秒）。 */
  missed: Record<string, number>;
  disabled: string[];
  /** 一次性日程的取消记录（scheduleId -> 取消时间本地墙钟）。 */
  cancelledSchedules?: Record<string, string>;
  /** 日程两阶段投递状态记录（崩溃前落盘 planned，送达后更新为 delivered）。 */
  scheduleDeliveries?: ScheduleDelivery[];
  connectors: Record<string, ConnectorHealth>;
  /** 打不开的会话文件（毒会话名单）：续会话时跳过，不再反复报错。 */
  poisonedSessions: string[];
}

function empty(): State {
  return {
    router: {},
    decisions: [],
    assignments: [],
    runs: {},
    missed: {},
    disabled: [],
    cancelledSchedules: {},
    scheduleDeliveries: [],
    connectors: {},
    poisonedSessions: [],
  };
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
    if (this.data.scheduleDeliveries && this.data.scheduleDeliveries.length > 200) {
      const planned = this.data.scheduleDeliveries.filter((d) => d.status === "planned");
      const rest = this.data.scheduleDeliveries.filter((d) => d.status !== "planned").slice(-200);
      this.data.scheduleDeliveries = [...planned, ...rest];
    }
    atomicWrite(this.file, JSON.stringify(this.data, null, 1));
    this.bus.emit("state", undefined);
  }
}
