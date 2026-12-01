import { Audit, snippet, type Actor } from "./audit.ts";
import type { Bus } from "./bus.ts";
import type { Clock } from "./clock.ts";
import { taskRevision } from "./guard.ts";
import type { Decision, Store } from "./state.ts";
import type { AskRequest, AskResult, TaskPatch } from "./tools.ts";
import { scopedPath } from "./paths.ts";
import { readNote, taskPath, type Note } from "./vault.ts";

const DEFAULT_ASK_TIMEOUT_MINUTES = 240;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

const shortId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const fmtAnswer = (answer: unknown) => (typeof answer === "string" ? answer : JSON.stringify(answer));

function safeFindNote(vault: string, id: string): Note | undefined {
  try {
    return readNote(scopedPath(vault, taskPath(vault, id)));
  } catch {
    return undefined;
  }
}

export interface DecisionDeps {
  vault: () => string;
  clock: Clock;
  state: Store;
  bus: Bus;
  audit: Audit;
  setTask: (id: string, patch: TaskPatch, actor: Actor) => Promise<Record<string, unknown>>;
  onAnswered: (decision: Decision, answer: unknown, hint: string) => void;
  onWorkerAsk?: (taskId: string, decisionId: string) => void;
}

/**
 * 问人与筛选状态机：登记待决项、校验 triage 冲突、墙钟到期清理与重启恢复。
 * 全面非阻塞：ask() 登记后立刻返回 pending，人回答后再经回调唤醒 Router。
 */
export class DecisionManager {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly deps: DecisionDeps;

  constructor(deps: DecisionDeps) {
    this.deps = deps;
  }

  private timeoutMs(d: Decision, now = Date.now()): number | undefined {
    if (typeof d.timeoutAtMs === "number" && Number.isFinite(d.timeoutAtMs)) return d.timeoutAtMs;
    if (!d.timeoutAt) return undefined;
    // 两个本地墙钟字符串都按 UTC 解释后相减，消除本机与配置时区不一致造成的偏移。
    const targetWall = Date.parse(`${d.timeoutAt}Z`);
    const nowWall = Date.parse(`${this.deps.clock.stamp(new Date(now))}Z`);
    if (!Number.isFinite(targetWall) || !Number.isFinite(nowWall)) return undefined;
    return now + (targetWall - nowWall);
  }

  private clearTimer(id: string): void {
    const timer = this.timers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(id);
    }
  }

  expire(id: string): void {
    this.clearTimer(id);
    const d = this.deps.state.get().decisions.find((y) => y.id === id);
    if (!d || d.status !== "pending") return;
    this.deps.state.update((s) => {
      const x = s.decisions.find((y) => y.id === id);
      if (x?.status === "pending") x.status = "expired";
    });
    this.deps.audit.add("kernel", "decision.expired", { decisionId: id, taskId: d.taskId });
    this.deps.bus.emit("decision", d);
  }

  cancel(id: string): void {
    this.clearTimer(id);
    const d = this.deps.state.get().decisions.find((y) => y.id === id);
    if (!d || d.status !== "pending") return;
    this.deps.state.update((s) => {
      const x = s.decisions.find((y) => y.id === id);
      if (x?.status === "pending") x.status = "cancelled";
    });
    this.deps.audit.add("kernel", "decision.cancelled", { decisionId: id, taskId: d.taskId });
    this.deps.bus.emit("decision", d);
  }

  private armTimer(d: Decision): void {
    const target = this.timeoutMs(d);
    if (target === undefined) return;
    const remaining = target - Date.now();
    if (remaining <= 0) {
      this.expire(d.id);
      return;
    }
    this.clearTimer(d.id);
    const timer = setTimeout(() => this.expire(d.id), Math.min(remaining, MAX_TIMER_DELAY_MS));
    timer.unref();
    this.timers.set(d.id, timer);
  }

  sweep(now = Date.now()): void {
    for (const d of this.deps.state.get().decisions) {
      if (d.status !== "pending") continue;
      const target = this.timeoutMs(d, now);
      if (target !== undefined && target <= now) this.expire(d.id);
    }
  }

  recover(): void {
    const now = Date.now();
    for (const d of this.deps.state.get().decisions) {
      if (d.status !== "pending") continue;
      const target = this.timeoutMs(d, now);
      if (target !== undefined && target <= now) this.expire(d.id);
      else if (target !== undefined) this.armTimer(d);
    }
  }

  stop(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  async ask(req: AskRequest, owner = "router"): Promise<AskResult> {
    const { clock, state, bus, audit } = this.deps;
    const vault = this.deps.vault();
    const multi = req.multi === true;
    const minutes = req.timeoutMinutes ?? DEFAULT_ASK_TIMEOUT_MINUTES;
    const timeoutAtMs = minutes > 0 ? Date.now() + minutes * 60_000 : undefined;
    const d: Decision = {
      id: `D-${shortId()}`,
      kind: req.kind ?? (multi ? "triage" : "question"),
      question: req.question,
      options: req.options?.length ? req.options : undefined,
      multi,
      taskId: req.taskId,
      level: req.level ?? "ask",
      createdAt: clock.stamp(),
      timeoutAt: timeoutAtMs !== undefined ? clock.stamp(new Date(timeoutAtMs)) : undefined,
      timeoutAtMs,
      status: "pending",
      ...(req.kind === "triage" || (req.kind === undefined && multi)
        ? {
            triageRevisions: Object.fromEntries(
              (req.options ?? []).flatMap((id) => {
                const note = safeFindNote(vault, id);
                return note ? [[id, taskRevision(note.meta)]] : [];
              }),
            ),
          }
        : {}),
    };
    state.update((s) => {
      s.decisions.push(d);
    });
    bus.emit("decision", d);
    audit.add(owner === "router" ? "router" : "worker", "decision.ask", {
      decisionId: d.id,
      kind: d.kind,
      level: d.level,
      taskId: d.taskId,
      question: snippet(req.question, 200),
    });
    if (d.level !== "info") {
      bus.emit("notification", { level: d.level, title: d.multi ? "请筛选今天要做的" : "有一个问题等你回答", text: d.question, taskId: d.taskId, decisionId: d.id });
    }
    if (owner !== "router") this.deps.onWorkerAsk?.(owner, d.id);
    if (timeoutAtMs !== undefined) this.armTimer(d);
    return { pending: true, decisionId: d.id, ...(d.timeoutAt ? { timeoutAt: d.timeoutAt } : {}) };
  }

  answer(id: string, answer: unknown): Decision {
    const { state, bus, audit, clock } = this.deps;
    const vault = this.deps.vault();
    const d = state.get().decisions.find((x) => x.id === id);
    if (!d) throw new Error(`找不到这个问题 ${id}`);
    if (d.status === "answered") throw new Error("这个问题已经回答过了");
    if (d.status !== "pending") throw new Error("这个问题已经关闭了");
    if (d.kind === "triage") {
      const opts = new Set(d.options ?? []);
      const selected = typeof answer === "string" ? [answer] : Array.isArray(answer) ? answer : (answer as { selected?: unknown } | null)?.selected;
      if (!Array.isArray(selected) || !selected.every((item) => typeof item === "string" && opts.has(item))) {
        throw new Error("请只选择此问题中的任务");
      }
      const dropRest = (answer as { dropRest?: unknown } | null)?.dropRest === true;
      const conflicts: string[] = [];
      for (const taskId of opts) {
        if (!selected.includes(taskId) && !dropRest) continue;
        const note = safeFindNote(vault, taskId);
        const expected = d.triageRevisions?.[taskId];
        if (!note || (expected ? taskRevision(note.meta) !== expected : note.meta.status !== "candidate")) {
          conflicts.push(taskId);
          continue;
        }
        this.deps.setTask(taskId, { status: selected.includes(taskId) ? "ready" : "dropped" }, "human").catch((error: unknown) => console.error("[kernel] 筛选落盘失败", error));
      }
      answer = { selected: selected.filter((item) => !conflicts.includes(item)), dropRest, ...(conflicts.length ? { conflicts } : {}) };
    }
    d.answer = answer;
    d.status = "answered";
    d.answeredAt = clock.stamp();
    state.update(() => {});
    bus.emit("decision", d);
    audit.add("human", "decision.answer", { decisionId: d.id, taskId: d.taskId, answer: snippet(answer, 300) });

    this.clearTimer(id);
    const taskNote = d.taskId ? safeFindNote(vault, d.taskId) : undefined;
    const hint = taskNote && String(taskNote.meta.status) === "blocked"
      ? `\n（关联任务 ${d.taskId} 当前处于受阻状态等待此回答；请按 runbook 决定是否继续 dispatch 续跑。）`
      : d.taskId
        ? `\n（关联任务 ${d.taskId}）`
        : "";
    this.deps.onAnswered(d, fmtAnswer(answer), hint);
    return d;
  }
}
