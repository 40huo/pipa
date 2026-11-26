import { existsSync, mkdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { SessionManager, type AgentSession, type AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { Bus } from "./bus.ts";
import type { Clock } from "./clock.ts";
import { Host, type GuardEvent } from "./host.ts";
import { Roles, type CompiledRole } from "./roles.ts";
import { Store, type Assignment, type Decision } from "./state.ts";
import { makeTools, type AskRequest, type AskResult, type DispatchResult, type KernelApi, type NotifyRequest, type TaskPatch } from "./tools.ts";
import { META_DIR, STATUSES, TASKS_DIR, appendUnderHeading, artifactDir, createNote, findNote, listNotes, parseNote, readFileIfExists, taskPath, watchDir, writeMeta, type Note, type Status } from "./vault.ts";

const STALL_MINUTES = 15;
const DEFAULT_ASK_TIMEOUT_MINUTES = 240;
const DEFAULT_ROLE = "generalist";

/** Worker 的 bash 里拦下的一小份对外操作。纵深防御，不是安全边界。 */
const DENY: RegExp[] = [
  /\bdws\b.*\b(send|create|update|delete|remove|done|approve|reject|reply|forward)\b/,
  /\bgit\s+push\b/,
  /\brm\s+(-\w+\s+)*-\w*[rf]\w*/,
  /\bcurl\b.*\s(-X|--request)\s*(POST|PUT|PATCH|DELETE)\b/i,
];

export interface TranscriptItem {
  role: "user" | "assistant" | "toolResult";
  text: string;
  /** 模型的思考文本（被安全策略脱敏的思考不外传），仅 assistant 行有。 */
  thinking?: string;
  calls?: { id: string; name: string; args: string }[];
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
}

interface WorkerRun {
  assignment: Assignment;
  session?: AgentSession;
  lastEvent: number;
  timers: ReturnType<typeof setTimeout>[];
  abortReason?: string;
  instructions: string;
  /** 不沿用该任务上一次的 Worker 会话。 */
  fresh?: boolean;
}

export interface KernelOptions {
  vault: string;
  home: string;
  clock: Clock;
  state: Store;
  bus: Bus;
  maxWorkers: number;
  /** 日程运行情况，由 main 注入，供 status() 汇报。 */
  scheduleInfo?: () => unknown;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c): c is { type: "text"; text: string } => !!c && typeof c === "object" && (c as { type: unknown }).type === "text")
    .map((c) => c.text)
    .join("\n");
}

export function toTranscript(messages: unknown[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  for (const raw of messages) {
    const m = raw as { role?: string; content?: unknown; toolCallId?: string; toolName?: string; isError?: boolean };
    if (m.role === "user") {
      items.push({ role: "user", text: textOf(m.content) });
    } else if (m.role === "assistant") {
      const blocks = Array.isArray(m.content) ? (m.content as { type?: string }[]) : [];
      const calls = blocks
        .filter((c) => !!c && typeof c === "object" && (c as { type: unknown }).type === "toolCall")
        .map((c) => {
          const call = c as { id: string; name: string; arguments?: unknown };
          return { id: call.id, name: call.name, args: JSON.stringify(call.arguments ?? {}) };
        });
      const thinking = blocks
        .filter((c) => !!c && typeof c === "object" && (c as { type: unknown }).type === "thinking" && (c as { redacted?: boolean }).redacted !== true)
        .map((c) => String((c as { thinking?: string }).thinking ?? ""))
        .join("\n")
        .trim();
      const text = textOf(m.content);
      if (text || calls.length || thinking) items.push({ role: "assistant", text, thinking: thinking || undefined, calls });
    } else if (m.role === "toolResult") {
      items.push({ role: "toolResult", toolCallId: m.toolCallId, toolName: m.toolName, text: textOf(m.content).slice(0, 6000), isError: m.isError === true });
    }
  }
  return items;
}

const taskIdOf = (note: Note) => String(note.meta.id ?? note.name.replace(/\.md$/, ""));
const shortId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const fmtAnswer = (answer: unknown) => (typeof answer === "string" ? answer : JSON.stringify(answer));

/**
 * 编排。这里不做任何需要理解内容的判断：判断在模型那边，这里只负责
 * 到点叫它、按角色起会话、把问题和回答来回递、如实记录发生了什么。
 */
export class Kernel implements KernelApi {
  private host!: Host;
  private roles!: Roles;
  private router?: AgentSession;
  private routerStale = false;
  private reopening = false;
  private workers = new Map<string, WorkerRun>();
  /** 已派出去但还没轮到槽位的派工，连同它的派工指令。 */
  private queued = new Map<string, WorkerRun>();
  private asks = new Map<string, { resolve: (r: AskResult) => void; owner: string }>();
  private unwatch: (() => void)[] = [];

  private readonly o: KernelOptions;

  constructor(o: KernelOptions) {
    this.o = o;
  }

  async start(): Promise<void> {
    this.roles = new Roles(this.o.vault);
    this.host = await Host.create(this.o.home);
    await this.openRouter();
    this.watchVault();
    this.recover();
  }

  async stop(): Promise<void> {
    for (const un of this.unwatch) un();
    for (const w of this.workers.values()) {
      for (const t of w.timers) clearTimeout(t);
      w.session?.dispose();
    }
    this.router?.dispose();
  }

  // ---------- Router ----------

  private defaults() {
    return { maxMinutes: 45 };
  }

  private async openRouter(): Promise<void> {
    const { vault, state } = this.o;
    const role = this.roles.compile("router", this.defaults());
    const dir = join(this.o.home, "sessions");
    const previous = state.get().router.sessionFile;
    const sessionManager = previous && existsSync(previous) ? SessionManager.open(previous, undefined, vault) : SessionManager.create(vault, dir, { id: "router" });

    const doc = (file: string, title: string) => {
      const text = readFileIfExists(join(vault, META_DIR, file));
      return text?.trim() ? `## ${title}\n\n以下内容来自知识库的 90-Meta/${file}，是你必须遵守的规则与事实：\n\n${text.trim()}` : undefined;
    };
    const extraSystem = [doc("runbook.md", "行为手册（runbook）"), doc("memory.md", "关于人的长期记忆"), `## 知识库\n\n你的工作目录就是知识库（vault）的根：${vault}。\n\n## 可以派给哪些角色\n\n${this.roles.catalog() || "（还没有定义角色）"}`].filter(
      (s): s is string => !!s,
    );

    const session = await this.host.open({
      role,
      cwd: vault,
      extraSystem,
      tools: makeTools(this),
      guard: (event) => this.guard("router", undefined, vault, event),
      sessionManager,
      onEvent: (event) => this.onSessionEvent("router", undefined, event),
    });
    this.router = session;
    this.routerStale = false;
    state.update((s) => {
      s.router = { sessionFile: session.sessionFile, createdAt: s.router.createdAt ?? this.o.clock.stamp() };
    });
    this.o.bus.emit("router", { busy: false });
  }

  /** runbook 或 memory 改了：等 Router 空下来就带着新内容重开，旧会话的上下文保留。 */
  private async reopenRouterIfIdle(): Promise<void> {
    if (!this.routerStale || this.reopening || !this.router || this.router.isStreaming) return;
    this.reopening = true;
    try {
      this.router?.dispose();
      this.router = undefined;
      this.cancelAsks("router");
      await this.openRouter();
    } catch (error) {
      console.error("[kernel] 重开 Router 失败", error);
    } finally {
      this.reopening = false;
    }
  }

  /** 叫 Router 一声。它忙时消息排队，空时立刻开始一轮。内核发的消息默认带时间戳头。 */
  wake(text: string, opts: { steer?: boolean; stamp?: boolean } = {}): void {
    const router = this.router;
    if (!router) {
      this.o.bus.emit("notification", { level: "urgent", title: "Router 没有起来", text });
      return;
    }
    const body = opts.stamp === false ? text : this.stamped(text);
    const busy = router.isStreaming;
    const run = busy ? (opts.steer ? router.steer(body) : router.followUp(body)) : router.prompt(body);
    run.catch((error: unknown) => {
      const message = String((error as Error)?.message ?? error);
      console.error("[kernel] Router 运行失败：", message);
      this.o.bus.emit("router_error", { message });
      this.o.bus.emit("notification", { level: "urgent", title: "Router 运行失败", text: message });
      this.o.bus.emit("router", { busy: false });
    });
    this.o.bus.emit("router", { busy: true, queued: busy });
  }

  /** 每条唤醒消息前带一行时间，免得在系统提示词里放会过期的日期。 */
  private stamped(text: string): string {
    const c = this.o.clock;
    return `${c.stamp()}（${c.parts().wd}）\n\n${text}`;
  }

  /** 对话页发的消息不带时间戳头，保持人写的内容原样。 */
  routerMessage(text: string, mode: "steer" | "auto" = "auto"): void {
    this.wake(text, { steer: mode === "steer", stamp: false });
  }

  routerTranscript(): TranscriptItem[] {
    return this.router ? toTranscript(this.router.messages) : this.transcriptFromFile(this.o.state.get().router.sessionFile);
  }

  // ---------- 任务 ----------

  async setTask(id: string, patch: TaskPatch): Promise<Record<string, unknown>> {
    if (patch.status !== undefined && !STATUSES.includes(patch.status as Status)) {
      throw new Error(`status 只能是：${STATUSES.join(" / ")}`);
    }
    const path = taskPath(this.o.vault, id);
    if (!existsSync(path)) throw new Error(`找不到任务 ${id}`);
    const clean: Record<string, unknown> = { ...patch, updated: this.o.clock.stamp() };
    for (const k of Object.keys(clean)) if (clean[k] === undefined) delete clean[k];
    const next = writeMeta(path, clean);
    this.o.bus.emit("task", { id, meta: next.meta });
    return next.meta;
  }

  async createTask(input: { title: string; instructions?: string; status?: string; priority?: string; source?: string; body?: string }): Promise<Note> {
    const { vault, clock } = this.o;
    const date = clock.compact();
    const ids = listNotes(join(vault, TASKS_DIR))
      .map((n) => n.name.match(/^[A-Z]-(\d{8})-(\d+)\.md$/))
      .filter((m): m is RegExpMatchArray => !!m && m[1] === date)
      .map((m) => Number(m[2]));
    const id = `T-${date}-${String((ids.length ? Math.max(...ids) : 0) + 1).padStart(2, "0")}`;
    const stamp = clock.stamp();
    const notePath = taskPath(vault, id);
    const meta: Record<string, unknown> = { type: "task", id, title: input.title, status: input.status ?? "ready", priority: input.priority ?? "normal", created: stamp, updated: stamp };
    if (input.source) meta.source = input.source;
    createNote(notePath, meta, input.body ? `## 摘要\n\n${input.body}` : "## 摘要\n");
    if (input.instructions) appendUnderHeading(notePath, "## 派工指令", `${stamp} 人下达\n${input.instructions}`);
    const note = findNote(vault, id)!;
    this.o.bus.emit("task", { id, meta: note.meta });
    return note;
  }

  // ---------- 派工 ----------

  async dispatch(id: string, opts: { instructions: string; role?: string; fresh?: boolean }): Promise<DispatchResult> {
    const { vault, state, clock } = this.o;
    const note = findNote(vault, id);
    if (!note) throw new Error(`找不到任务 ${id}`);
    const role = opts.role ?? (typeof note.meta.role === "string" && note.meta.role ? note.meta.role : undefined) ?? DEFAULT_ROLE;
    if (!this.roles.has(role)) throw new Error(`没有角色「${role}」。可用：${this.roles.names().join("、")}`);

    const assignment: Assignment = { id: `A-${shortId()}`, taskId: id, role, status: "queued", createdAt: clock.stamp() };
    appendUnderHeading(note.path, "## 派工指令", `${assignment.createdAt} 派给 ${role}\n${opts.instructions.trim()}`);
    state.update((s) => {
      s.assignments.push(assignment);
    });
    this.queued.set(assignment.id, { assignment, lastEvent: Date.now(), timers: [], instructions: opts.instructions, fresh: opts.fresh });
    this.o.bus.emit("assignment", assignment);
    this.pump();
    return { status: assignment.status, assignmentId: assignment.id };
  }

  private pump(): void {
    for (const a of this.o.state.get().assignments.filter((x) => x.status === "queued")) {
      if (this.workers.size >= this.o.maxWorkers) break;
      // 每个任务同时只跑一个 Worker；后来的排在前一个结束之后。
      if ([...this.workers.values()].some((w) => w.assignment.taskId === a.taskId)) continue;
      const run = this.queued.get(a.id);
      this.queued.delete(a.id);
      this.launch(a, run);
    }
  }

  private launch(assignment: Assignment, prepared?: WorkerRun): void {
    const { vault, clock, state, bus } = this.o;
    const task = findNote(vault, assignment.taskId);
    if (!task) {
      assignment.status = "failed";
      assignment.reason = "任务笔记不存在";
      state.update(() => {});
      return;
    }
    const role = this.roles.compile(assignment.role, this.defaults());
    const cwd = artifactDir(vault, taskIdOf(task));
    mkdirSync(cwd, { recursive: true });

    const previous = [...state.get().assignments].reverse().find((a) => a.taskId === taskIdOf(task) && a.id !== assignment.id && a.sessionFile);
    const reuse = !prepared?.fresh && previous?.sessionFile;
    const sessionManager = reuse && existsSync(reuse) ? SessionManager.open(reuse, undefined, cwd) : SessionManager.create(cwd, join(this.o.home, "sessions", taskIdOf(task)), { id: `${taskIdOf(task)}-${shortId()}` });

    assignment.status = "running";
    assignment.startedAt = clock.stamp();
    const run: WorkerRun = prepared ?? { assignment, lastEvent: Date.now(), timers: [], instructions: "见任务笔记的「派工指令」小节。" };
    run.assignment = assignment;
    this.workers.set(assignment.id, run);
    state.update(() => {});

    const guard = (event: GuardEvent) => this.guard("worker", taskIdOf(task), cwd, event);
    this.host
      .open({
        role,
        cwd,
        tools: makeTools(this, { taskId: taskIdOf(task) }),
        guard,
        sessionManager,
        onEvent: (event) => this.onSessionEvent("worker", assignment.id, event),
      })
      .then(async (session) => {
        run.session = session;
        state.update((s) => {
          const a = s.assignments.find((x) => x.id === assignment.id);
          if (a) a.sessionFile = session.sessionFile;
        });
        await this.setTask(taskIdOf(task), { status: "running", role: role.name });
        this.armTimers(run, role);
        bus.emit("assignment", assignment);
        await session.prompt(this.workerPrompt(task, cwd, run.instructions));
        this.finish(run, "done");
      })
      .catch((error: unknown) => {
        this.finish(run, "failed", String((error as Error)?.message ?? error));
      });
  }

  private workerPrompt(task: Note, cwd: string, instructions: string): string {
    const m = task.meta;
    const lines = [`你负责任务 ${taskIdOf(task)}：${String(m.title ?? "")}`, "", `- 任务笔记：${task.path}`, `- 工作目录（产物写在这里）：${cwd}`];
    if (m.source) lines.push(`- 来源：${String(m.source)}${m.source_id ? ` / ${String(m.source_id)}` : ""}${m.source_url ? ` / ${String(m.source_url)}` : ""}`);
    lines.push("", "派工指令：", instructions.trim());
    return lines.join("\n");
  }

  private armTimers(run: WorkerRun, role: CompiledRole): void {
    run.timers.push(
      setTimeout(() => {
        run.abortReason = `超过 ${role.maxMinutes} 分钟`;
        run.session?.abort().catch(() => {});
      }, role.maxMinutes * 60_000),
      setInterval(() => {
        if (Date.now() - run.lastEvent > STALL_MINUTES * 60_000) {
          run.abortReason = `${STALL_MINUTES} 分钟没有任何活动`;
          run.session?.abort().catch(() => {});
        }
      }, 60_000),
    );
  }

  private finish(run: WorkerRun, outcome: "done" | "failed", reason?: string): void {
    const a = run.assignment;
    if (!this.workers.has(a.id)) return;
    this.workers.delete(a.id);
    for (const t of run.timers) {
      clearTimeout(t);
      clearInterval(t);
    }
    const text = run.session?.getLastAssistantText();
    run.session?.dispose();
    if (run.abortReason) outcome = "failed";
    a.status = outcome;
    a.endedAt = this.o.clock.stamp();
    a.reason = run.abortReason ?? reason;
    if (text) a.lastText = text.slice(0, 2000);
    this.cancelAsks(a.taskId);
    this.o.state.update(() => {});
    this.setTask(a.taskId, { status: outcome === "done" ? "review" : "failed" }).catch(() => {});
    this.o.bus.emit("assignment", a);
    this.pump();
    this.wake(
      outcome === "done"
        ? `[完成] 任务 ${a.taskId} 的 Worker 已结束。\n最后回复：\n${text ?? "（没有回复）"}\n请读任务笔记验收，并按 runbook 决定后续。`
        : `[失败] 任务 ${a.taskId} 的 Worker 没有完成（${a.reason ?? "被中止"}）。\n最后回复：\n${text ?? "（没有回复）"}\n请按 runbook 决定：重派、换角色，还是问人。`,
    );
  }

  abortTask(taskId: string): boolean {
    const run = [...this.workers.values()].find((w) => w.assignment.taskId === taskId);
    if (!run?.session) return false;
    run.abortReason = "人手动停止";
    run.session.abort().catch(() => {});
    return true;
  }

  /** 给在跑的 Worker 插话（运行中）或续话（空下来后）。 */
  workerMessage(taskId: string, text: string): boolean {
    const run = [...this.workers.values()].find((w) => w.assignment.taskId === taskId);
    if (!run?.session) return false;
    const session = run.session;
    (session.isStreaming ? session.steer(text) : session.prompt(text)).catch((error: unknown) => console.error("[kernel] Worker 续话失败", error));
    return true;
  }

  taskTranscript(taskId: string): TranscriptItem[] {
    const run = [...this.workers.values()].find((w) => w.assignment.taskId === taskId);
    if (run?.session) return toTranscript(run.session.messages);
    const file = [...this.o.state.get().assignments].reverse().find((a) => a.taskId === taskId && a.sessionFile)?.sessionFile;
    return this.transcriptFromFile(file);
  }

  private transcriptFromFile(file: string | undefined): TranscriptItem[] {
    if (!file || !existsSync(file)) return [];
    try {
      return toTranscript(SessionManager.open(file).getBranch().flatMap((e) => (e.type === "message" ? [(e as { message: unknown }).message] : [])));
    } catch {
      return [];
    }
  }

  // ---------- 问人 ----------

  /** owner 是提问者：Router 或某个任务。提问者结束时，它挂着的问题一并了结。 */
  ask(req: AskRequest, owner = "router"): Promise<AskResult> {
    const { clock, state } = this.o;
    const multi = req.multi === true;
    const minutes = req.timeoutMinutes ?? DEFAULT_ASK_TIMEOUT_MINUTES;
    const d: Decision = {
      id: `D-${shortId()}`,
      kind: req.kind ?? (multi ? "triage" : "question"),
      question: req.question,
      options: req.options?.length ? req.options : undefined,
      multi,
      taskId: req.taskId,
      level: req.level ?? "ask",
      createdAt: clock.stamp(),
      timeoutAt: minutes > 0 ? clock.stamp(new Date(Date.now() + minutes * 60_000)) : undefined,
      status: "pending",
    };
    state.update((s) => {
      s.decisions.push(d);
    });
    this.o.bus.emit("decision", d);
    if (d.level !== "info") {
      this.o.bus.emit("notification", { level: d.level, title: d.multi ? "请筛选今天要做的" : "有一个问题等你回答", text: d.question, taskId: d.taskId, decisionId: d.id });
    }
    return new Promise((resolveAnswer) => {
      this.asks.set(d.id, { resolve: resolveAnswer, owner });
      if (minutes > 0) {
        setTimeout(() => {
          if (this.asks.delete(d.id)) resolveAnswer({ answered: false, reason: "timeout" });
        }, minutes * 60_000);
      }
    });
  }

  answer(id: string, answer: unknown): Decision {
    const d = this.o.state.get().decisions.find((x) => x.id === id);
    if (!d) throw new Error(`找不到这个问题 ${id}`);
    if (d.status !== "pending") throw new Error("这个问题已经回答过了");
    d.answer = answer;
    d.status = "answered";
    d.answeredAt = this.o.clock.stamp();
    this.o.state.update(() => {});
    this.o.bus.emit("decision", d);

    if (d.kind === "triage") {
      const a = answer as { selected?: string[]; dropRest?: boolean } | string;
      const selected = Array.isArray(a) ? a.map(String) : typeof a === "string" ? [a] : (a?.selected ?? []);
      const dropRest = typeof a === "object" && a !== null && "dropRest" in a ? a.dropRest === true : false;
      for (const taskId of d.options ?? []) {
        this.setTask(taskId, selected.includes(taskId) ? { status: "ready" } : dropRest ? { status: "dropped" } : {}).catch((error: unknown) => console.error("[kernel] 筛选落盘失败", error));
      }
    }
    const waiting = this.asks.get(id);
    if (waiting) {
      this.asks.delete(id);
      waiting.resolve({ answered: true, answer });
    } else {
      this.wake(`[回答] 你之前问：「${d.question}」\n人的回答：${fmtAnswer(answer)}${d.taskId ? `\n（关联任务 ${d.taskId}）` : ""}`);
    }
    return d;
  }

  private cancelAsks(owner: string): void {
    for (const [id, entry] of this.asks) {
      if (entry.owner !== owner) continue;
      const d = this.o.state.get().decisions.find((x) => x.id === id);
      if (d) {
        d.status = "cancelled";
        this.o.bus.emit("decision", d);
      }
      this.asks.delete(id);
      entry.resolve({ answered: false, reason: "cancelled" });
    }
    this.o.state.update(() => {});
  }

  notify(req: NotifyRequest): void {
    this.o.bus.emit("notification", { level: req.level ?? "info", title: req.title ?? "通知", text: req.text, taskId: req.taskId });
  }

  // ---------- 状态 ----------

  async status(): Promise<Record<string, unknown>> {
    const notes = listNotes(join(this.o.vault, TASKS_DIR));
    const counts: Record<string, number> = {};
    for (const s of STATUSES) counts[s] = 0;
    for (const n of notes) {
      const s = String(n.meta.status ?? "unknown");
      counts[s] = (counts[s] ?? 0) + 1;
    }
    const now = Date.now();
    const running = [...this.workers.values()].map((w) => ({
      taskId: w.assignment.taskId,
      role: w.assignment.role,
      startedAt: w.assignment.startedAt,
      quietSeconds: Math.round((now - w.lastEvent) / 1000),
    }));
    const pendingQuestions = this.o.state
      .get()
      .decisions.filter((d) => d.status === "pending")
      .map((d) => ({ id: d.id, kind: d.kind, question: d.question.slice(0, 200), ageMinutes: Math.round((now - Date.parse(d.createdAt)) / 60_000) }));
    const openTasks = notes
      .filter((n) => !["done", "dropped", "candidate"].includes(String(n.meta.status)))
      .map((n) => ({ id: n.meta.id, title: n.meta.title, status: n.meta.status, role: n.meta.role, priority: n.meta.priority, planned: n.meta.planned }));
    return {
      time: this.o.clock.stamp(),
      taskCounts: counts,
      openTasks,
      runningWorkers: running,
      slots: { used: running.length, total: this.o.maxWorkers },
      pendingQuestions,
      routerBusy: this.router?.isStreaming ?? false,
      schedules: this.o.scheduleInfo?.() ?? {},
      connectors: this.o.state.get().connectors,
    };
  }

  isRouterBusy(): boolean {
    return this.router?.isStreaming ?? false;
  }

  /** 调度器用来判断闲时：Router 空闲，且没有 Worker 在跑。 */
  isIdle(): boolean {
    return !this.isRouterBusy() && this.workers.size === 0;
  }

  /** ready 但没有在跑或排队的任务数。对账唤醒只在它大于零时发生，免得每 10 分钟白跑一次模型。 */
  reconcileBacklog(): number {
    const active = new Set(this.o.state.get().assignments.filter((a) => a.status === "running" || a.status === "queued").map((a) => a.taskId));
    return listNotes(join(this.o.vault, TASKS_DIR)).filter((n) => String(n.meta.status) === "ready" && !active.has(String(n.meta.id))).length;
  }

  rolesList(): { name: string; description?: string }[] {
    return this.roles.list();
  }

  /** 可供切换的模型（含当前生效的那个），给对话页的选择器用。 */
  async listModels(): Promise<{ current?: string; models: { ref: string; label: string; provider: string; reasoning: boolean }[] }> {
    const available = await this.host.modelRuntime.getAvailable();
    const models = available.map((m) => {
      const provider = (m as unknown as { provider?: { id?: string } | string }).provider;
      const providerId = typeof provider === "string" ? provider : (provider?.id ?? "unknown");
      return { ref: `${providerId}/${m.id}`, label: m.name || m.id, provider: providerId, reasoning: m.reasoning === true };
    });
    return { current: await this.modelLabel(), models };
  }

  /** 给 Router 会话换模型；只影响这个会话，不改角色文件。忙时换模型交给下一轮生效。 */
  async setRouterModel(ref: string): Promise<void> {
    if (!this.router) throw new Error("Router 还没有起来");
    const model = await this.host.resolveModel(ref);
    await this.router.setModel(model);
  }

  async modelLabel(): Promise<string | undefined> {
    try {
      // 会话在跑就如实取会话当前生效的模型；否则取角色默认。
      const live = this.router?.model;
      if (live) {
        const provider = (live as unknown as { provider?: { id?: string } | string }).provider;
        const providerId = typeof provider === "string" ? provider : (provider?.id ?? "unknown");
        return `${providerId}/${live.id}`;
      }
      return await this.host.modelLabel(this.roles.compile("router", this.defaults()).model);
    } catch {
      return undefined;
    }
  }

  // ---------- 守卫 ----------

  private async guard(kind: "router" | "worker", taskId: string | undefined, cwd: string, event: GuardEvent): Promise<{ block?: boolean; reason?: string } | undefined> {
    const block = (reason: string) => ({ block: true, reason });
    const { vault } = this.o;

    if (event.toolName === "bash") {
      if (kind === "router") return block("Router 不执行命令。要动手的活请用 dispatch 派给 Worker。");
      const command = String(event.input.command ?? "");
      if (DENY.some((re) => re.test(command))) return block("这会对外产生影响。先用 ask 征得同意，得到同意之后再做。");
      return undefined;
    }
    if (event.toolName !== "write" && event.toolName !== "edit") return undefined;

    const path = resolve(cwd, String(event.input.path ?? ""));
    const rel = relative(vault, path);
    if (rel.startsWith(`${META_DIR}/roles/`) || rel === `${META_DIR}/connectors.yaml` || rel === `${META_DIR}/mcp.json`) {
      return block("这个文件定义了 agent 的能力（角色、MCP、采集来源），只能由人修改。");
    }

    const isTaskNote = rel.startsWith(`${TASKS_DIR}/`) && rel.endsWith(".md") && !rel.startsWith(`${TASKS_DIR}/artifacts/`);
    if (isTaskNote) {
      if (kind === "worker" && path !== taskPath(vault, taskId ?? "")) return block("你只能改自己那个任务的笔记。");
      const raw = readFileIfExists(path);
      if (raw?.startsWith("---")) {
        if (event.toolName === "edit") {
          // edit 改的是第一处匹配；落在 frontmatter 里就拦下。
          const frontmatterEnd = raw.indexOf("\n---", 3);
          const at = raw.indexOf(String(event.input.oldText ?? ""));
          if (frontmatterEnd > 0 && at >= 0 && at <= frontmatterEnd) return block("任务笔记的属性（frontmatter）只能用 set_task 改。");
        } else {
          const incoming = parseNote(String(event.input.content ?? ""));
          if (incoming.fm && JSON.stringify(incoming.meta) !== JSON.stringify(parseNote(raw).meta)) {
            return block("任务笔记的属性（frontmatter）只能用 set_task 改。要改正文请用 edit。");
          }
        }
      }
    }
    if (kind === "worker") {
      const allowed = path.startsWith(`${artifactDir(vault, taskId ?? "")}/`) || path === taskPath(vault, taskId ?? "");
      if (!allowed) return block("Worker 只能写自己的产物目录，和自己那个任务的笔记。");
    }
    return undefined;
  }

  // ---------- 事件与恢复 ----------

  private onSessionEvent(who: "router" | "worker", assignmentId: string | undefined, event: AgentSessionEvent): void {
    const e = event as { type: string; assistantMessageEvent?: { type?: string; delta?: string }; toolName?: string; args?: unknown; result?: unknown; isError?: boolean };
    // 模型调用失败（如限流）被 SDK 静默重试；不让它无声无息地结束一轮。
    if (e.type === "auto_retry_start") {
      const r = event as unknown as { attempt: number; maxAttempts: number; errorMessage?: string };
      this.o.bus.emit("notification", {
        level: "info",
        title: `模型调用失败，自动重试 ${r.attempt}/${r.maxAttempts}`,
        text: String(r.errorMessage ?? "").slice(0, 200),
      });
      return;
    }
    if (e.type === "auto_retry_end") {
      const r = event as unknown as { success: boolean; attempt: number; finalError?: string };
      if (!r.success) {
        const message = String(r.finalError ?? "模型调用失败");
        if (who === "router") {
          this.o.bus.emit("router_error", { message });
          this.o.bus.emit("notification", { level: "urgent", title: "Router 这轮失败了", text: message.slice(0, 300) });
        } else {
          this.o.bus.emit("notification", { level: "urgent", title: "Worker 模型调用失败", text: message.slice(0, 300) });
        }
        console.error(`[kernel] ${who === "router" ? "Router" : `Worker ${assignmentId ?? ""}`} 模型调用失败：`, message);
      }
      return;
    }
    if (who === "router") {
      if (e.type === "agent_start") this.o.bus.emit("router", { busy: true });
      else if (e.type === "agent_settled") {
        this.o.bus.emit("router", { busy: false });
        void this.reopenRouterIfIdle();
      } else if (e.type === "message_update" && e.assistantMessageEvent?.type === "thinking_delta") this.o.bus.emit("router_thinking", { delta: e.assistantMessageEvent.delta });
      else if (e.type === "message_update" && e.assistantMessageEvent?.type === "text_delta") this.o.bus.emit("router_delta", { delta: e.assistantMessageEvent.delta });
      else if (e.type === "tool_execution_start") this.o.bus.emit("router_tool", { name: e.toolName, args: e.args });
      else if (e.type === "tool_execution_end") this.o.bus.emit("router_tool", { name: e.toolName, end: true, isError: e.isError === true });
      return;
    }
    const run = assignmentId ? this.workers.get(assignmentId) : undefined;
    if (!run) return;
    run.lastEvent = Date.now();
    const base = { taskId: run.assignment.taskId, assignmentId: run.assignment.id };
    if (e.type === "message_update" && e.assistantMessageEvent?.type === "thinking_delta") this.o.bus.emit("worker_thinking", { ...base, delta: e.assistantMessageEvent.delta });
    else if (e.type === "message_update" && e.assistantMessageEvent?.type === "text_delta") this.o.bus.emit("worker_delta", { ...base, delta: e.assistantMessageEvent.delta });
    else if (e.type === "tool_execution_start") this.o.bus.emit("worker_tool", { ...base, name: e.toolName, args: e.args });
    else if (e.type === "tool_execution_end") this.o.bus.emit("worker_tool", { ...base, name: e.toolName, end: true, isError: e.isError === true });
  }

  private watchVault(): void {
    const { vault, bus } = this.o;
    this.unwatch.push(
      watchDir(join(vault, TASKS_DIR), () => bus.emit("tasks", undefined)),
      watchDir(
        join(vault, META_DIR),
        (name) => {
          if (name === "runbook.md" || name === "memory.md") {
            this.routerStale = true;
            void this.reopenRouterIfIdle();
          } else if (name.startsWith("roles")) {
            this.roles.load();
            bus.emit("roles", undefined);
          }
        },
      ),
    );
  }

  /** 内核重启时，账本里还在跑的 Worker 必然已经断了：如实记为失败，交给 Router 决定要不要重派。 */
  private recover(): void {
    const interrupted = this.o.state.get().assignments.filter((a) => a.status === "running" || a.status === "queued");
    if (!interrupted.length) return;
    const reason = "内核重启时被打断";
    for (const a of interrupted) {
      a.status = "failed";
      a.reason = reason;
      a.endedAt = this.o.clock.stamp();
      this.setTask(a.taskId, { status: "failed" }).catch(() => {});
    }
    this.o.state.update(() => {});
    this.wake(`[恢复] 内核重启过，这些任务的 Worker 被打断了：${[...new Set(interrupted.map((a) => a.taskId))].join("、")}。请按 runbook 决定是否重派。`);
  }
}
