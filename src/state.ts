import { readFileSync } from "node:fs";
import type { Bus } from "./bus.ts";
import { atomicWrite } from "./vault.ts";

/**
 * Worker 失败的结构化原因。代码只记事实，含义与该重派还是问人写在 runbook。
 * timeout：超过角色时限；stall：长时间无活动；aborted：人手动停止；
 * error：会话出错；interrupted：内核重启时打断。
 */
export type FailureReason = "timeout" | "stall" | "aborted" | "error" | "interrupted";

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
  /** 超时时刻（epoch 毫秒），避免按本地墙钟字符串跨时区反推；旧账本缺省时按 timeoutAt 回退。 */
  timeoutAtMs?: number;
  /** expired：等到超时，不再可答。 */
  status: "pending" | "answered" | "cancelled" | "expired";
  answer?: unknown;
  /** 筛选展示时各任务的修订；防止旧选项覆盖后来的人工作业。 */
  triageRevisions?: Record<string, string>;
  answeredAt?: string;
}

/**
 * 一次会话运行消耗的 token 与费用：把模型每次调用上报的用量累加起来。
 * 记的是事实；贵不贵、值不值由人或模型判断。
 */
export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** 模型目录估的费用（美元）；模型没有定价时是 0。 */
  cost: number;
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
  /** 启动前、进入 running 后的预期任务修订。 */
  queuedRevision?: string;
  taskRevision?: string;
  terminalProjected?: boolean;
  terminalRevision?: string;
  permissionProfile?: "trusted" | "restricted";
  reason?: string;
  /** 失败的结构化原因；done 时没有。 */
  failureReason?: FailureReason;
  lastText?: string;
  sessionFile?: string;
  /** 这一次尝试的用量；内核被打断而没走到收尾的尝试没有。 */
  usage?: TokenUsage;
}

export interface ConnectorHealth {
  fails: number;
  lastOk?: string;
  lastError?: string;
  backoffUntil?: string;
  lastCreated?: number;
  skipped?: string;
}

export interface ScheduleDelivery {
  id: string;
  scheduleId: string;
  scheduledAtMs: number;
  scheduledAt: string;
  late: boolean;
  status: "planned" | "delivered" | "missed" | "cancelled";
  deliveredAt?: string;
  note?: string;
}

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
