import { existsSync, mkdirSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { SessionManager, type AgentSession, type AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { Audit, snippet, type Actor } from "./audit.ts";
import { Bus } from "./bus.ts";
import type { Clock } from "./clock.ts";
import { Host, type GuardEvent } from "./host.ts";
import { listOutboxEntries, removeOutboxEntry, writeOutboxEntry, type OutboxEntry } from "./outbox.ts";
import { Roles, type CompiledRole } from "./roles.ts";
import { Store, type Assignment, type Decision, type FailureReason, type TokenUsage } from "./state.ts";
import { makeTools, type AskRequest, type AskResult, type DispatchResult, type KernelApi, type NotifyRequest, type TaskPatch } from "./tools.ts";
import { META_DIR, STATUSES, TASKS_DIR, TASK_ID_RE, appendUnderHeading, artifactDir, createNote, findNote, listNotes, parseNote, readNote, readFileIfExists, taskPath, watchDir, writeMeta, type Note, type Status } from "./vault.ts";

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
  /** 被中止的结构化原因，进 outbox 与任务 frontmatter；含义写在 runbook。 */
  failureReason?: FailureReason;
  /** 这一次尝试的用量：模型每回复一条就累加一次。 */
  usage: TokenUsage;
  instructions: string;
  /** 不沿用该任务上一次的 Worker 会话。 */
  fresh?: boolean;
}

/** Kernel 对宿主的依赖面。生产实现是 host.ts 的 Host；测试注入假实现，不碰真实的 pi 目录与网络。 */
export type HostApi = Pick<Host, "open" | "resolveModel" | "modelLabel" | "modelRuntime">;

export interface KernelOptions {
  vault: string;
  home: string;
  clock: Clock;
  state: Store;
  bus: Bus;
  maxWorkers: number;
  /** 日程运行情况，由 main 注入，供 status() 汇报。 */
  scheduleInfo?: () => unknown;
  /** 审计日志，由 main 注入。 */
  audit: Audit;
  /** 测试注入假宿主用；省略时建真实的 Host。 */
  host?: HostApi;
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
 * JSON 序列化时键排序：frontmatter 的内容比较不能依赖键序，
 * 否则模型重写正文时把同样的属性换个顺序写就会被误拦。
 */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

// ---------- 用量 ----------

const zeroUsage = (): TokenUsage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
const addUsage = (a: TokenUsage, b: TokenUsage): TokenUsage => ({
  input: a.input + b.input,
  output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  cost: a.cost + b.cost,
});
const hasUsage = (u: TokenUsage) => u.input + u.output + u.cacheRead + u.cacheWrite > 0;
const finite = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** 模型的一条回复上报的用量；不是带用量的 assistant 消息就返回 undefined。 */
function usageOf(message: unknown): TokenUsage | undefined {
  const m = message as { role?: string; usage?: { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown; cost?: { total?: unknown } } } | null;
  if (!m || m.role !== "assistant" || !m.usage || typeof m.usage !== "object") return undefined;
  return { input: finite(m.usage.input), output: finite(m.usage.output), cacheRead: finite(m.usage.cacheRead), cacheWrite: finite(m.usage.cacheWrite), cost: finite(m.usage.cost?.total) };
}

/** 任务笔记 frontmatter 里的 tokens（键是 snake_case）。缺字段或被人手改坏了都当 0。 */
function tokensFromNote(value: unknown): TokenUsage {
  const t = (value ?? {}) as Record<string, unknown>;
  return { input: finite(t.input), output: finite(t.output), cacheRead: finite(t.cache_read), cacheWrite: finite(t.cache_write), cost: finite(t.cost) };
}
const tokensToNote = (u: TokenUsage) => ({ input: u.input, output: u.output, cache_read: u.cacheRead, cache_write: u.cacheWrite, cost: Number(u.cost.toFixed(6)) });

// ---------- 任务之间的阻塞 ----------

/** frontmatter 里的字符串数组（blocked_by 这类）。手改坏了就当作没有。 */
const idList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && !!v) : []);

/** 按 ID 找任务笔记。ID 不合法也当作没有：blocked_by 可能是人在 Obsidian 里手写的。 */
function safeFindNote(vault: string, id: string): Note | undefined {
  try {
    return findNote(vault, id);
  } catch {
    return undefined;
  }
}

/** 等的任务到了这两种状态，就不必再等了：做完了，或者人决定不做了。failed 可能还会重做，不算。 */
const RESOLVED = new Set(["done", "dropped"]);

// ---------- 审计用的小工具 ----------

/** 只读的原生工具：调用了也不必进审计。其余（bash、write、edit、MCP 工具）每一次都记。 */
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
/** 五个自定义工具：它们做的事由内核方法自己记账（带上了是谁做的），守卫这边不重复记。 */
const KERNEL_TOOLS = new Set(["set_task", "dispatch", "ask", "notify", "status"]);

/** 内核的记账字段：它们的事实已经记在派工与 Worker 结束的事件里，不再各记一行。 */
const BOOKKEEPING_FIELDS = new Set(["updated", "tokens", "failure_reason"]);

/** 内核唤醒消息开头的标签：`[晨报]`、`[完成]`。审计只记标签，不记正文。 */
function wakeTag(text: string): string {
  return /^\[[^\]]+\]/.exec(text)?.[0] ?? "（无标签）";
}

/** 消息里提到的第一个任务 ID，没有就不记。 */
const TASK_ID_IN_TEXT = /\b[A-Z]-\d{8}-\d+\b/;
function taskIdIn(text: string): string | undefined {
  return TASK_ID_IN_TEXT.exec(text)?.[0];
}

/**
 * 守卫的全部规则，纯函数。会话侧只是把它包一层回调；守卫矩阵测试直接打它。
 * 层次从外到内：bash 黑名单 → vault 边界 → 能力文件 → 任务笔记 frontmatter → Worker 的目录。
 */
export function runGuard(
  kind: "router" | "worker",
  taskId: string | undefined,
  o: { vault: string; cwd: string },
  event: GuardEvent,
): { block?: boolean; reason?: string; rule?: string } | undefined {
  // rule 是给审计与巡检看的稳定代号；reason 是给模型看的中文说明。两者一一对应。
  const block = (rule: string, reason: string) => ({ block: true, rule, reason });
  const { vault, cwd } = o;

  if (event.toolName === "bash") {
    if (kind === "router") return block("router_bash", "Router 不执行命令。要动手的活请用 dispatch 派给 Worker。");
    const command = String(event.input.command ?? "");
    if (DENY.some((re) => re.test(command))) return block("deny_bash", "这会对外产生影响。先用 ask 征得同意，得到同意之后再做。");
    return undefined;
  }
  if (event.toolName !== "write" && event.toolName !== "edit") return undefined;

  const path = resolve(cwd, String(event.input.path ?? ""));
  const rel = relative(vault, path);
  // Router 的写与改都收在 vault 内。vault 之外的事由 Worker 经 bash 触达（受 DENY 约束）。
  if (kind === "router" && rel.startsWith("..")) {
    return block("router_outside_vault", "Router 只能写知识库（vault）里的文件。要动 vault 之外的东西，请用 dispatch 派给 Worker。");
  }
  if (rel.startsWith(`${META_DIR}/roles/`) || rel === `${META_DIR}/connectors.yaml` || rel === `${META_DIR}/mcp.json`) {
    return block("capability_file", "这个文件定义了 agent 的能力（角色、MCP、采集来源），只能由人修改。");
  }

  const isTaskNote = rel.startsWith(`${TASKS_DIR}/`) && rel.endsWith(".md") && !rel.startsWith(`${TASKS_DIR}/artifacts/`);
  if (isTaskNote) {
    if (kind === "worker" && path !== taskPath(vault, taskId ?? "")) return block("not_own_note", "你只能改自己那个任务的笔记。");
    const raw = readFileIfExists(path);
    if (raw?.startsWith("---")) {
      if (event.toolName === "edit") {
        // edit 改的是第一处匹配；落在 frontmatter 里就拦下。
        const frontmatterEnd = raw.indexOf("\n---", 3);
        const at = raw.indexOf(String(event.input.oldText ?? ""));
        if (frontmatterEnd > 0 && at >= 0 && at <= frontmatterEnd) return block("frontmatter", "任务笔记的属性（frontmatter）只能用 set_task 改。");
      } else {
        const incoming = parseNote(String(event.input.content ?? ""));
        // 重写必须原样带回同样的 frontmatter（键序无关）；整个丢掉也算改了属性。
        if (stableJson(incoming.meta) !== stableJson(parseNote(raw).meta)) {
          return block("frontmatter", "任务笔记的属性（frontmatter）只能用 set_task 改。要改正文请用 edit。");
        }
      }
    }
  }
  if (kind === "worker") {
    const allowed = path.startsWith(`${artifactDir(vault, taskId ?? "")}/`) || path === taskPath(vault, taskId ?? "");
    if (!allowed) return block("worker_scope", "Worker 只能写自己的产物目录，和自己那个任务的笔记。");
  }
  return undefined;
}

/**
 * 审计里怎么写一个文件：vault 里的记相对路径；vault 之外的只记文件名。
 * 绝对路径是机器本地信息，不进日志（AGENTS.md 硬约束 8）。
 */
function auditPath(vault: string, cwd: string, input: string | undefined): string {
  const path = resolve(cwd, String(input ?? ""));
  const rel = relative(vault, path);
  return rel.startsWith("..") ? `(vault 外)${basename(path)}` : rel;
}

/**
 * 编排。这里不做任何需要理解内容的判断：判断在模型那边，这里只负责
 * 到点叫它、按角色起会话、把问题和回答来回递、如实记录发生了什么。
 */
export class Kernel implements KernelApi {
  private host!: HostApi;
  private roles!: Roles;
  private router?: AgentSession;
  private routerStale = false;
  private reopening = false;
  private workers = new Map<string, WorkerRun>();
  /** 已派出去但还没轮到槽位的派工，连同它的派工指令。 */
  private queued = new Map<string, WorkerRun>();
  private asks = new Map<string, { resolve: (r: AskResult) => void; owner: string; timer?: ReturnType<typeof setTimeout> }>();
  private unwatch: (() => void)[] = [];
  /** Router 本次内核启动以来的用量。它不属于任何一个任务，所以不进任务笔记，只在 status() 里汇报。 */
  private routerUsage = zeroUsage();

  private readonly o: KernelOptions;

  constructor(o: KernelOptions) {
    this.o = o;
  }

  async start(): Promise<void> {
    // 记在最前面：之后哪一步没起来，账上也能看到这次启动。
    this.o.audit.add("kernel", "kernel.start");
    this.roles = new Roles(this.o.vault);
    this.host = this.o.host ?? (await Host.create(this.o.home));
    await this.openRouter();
    this.watchVault();
    this.recover();
    this.scanBlocked();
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
    const { vault, state, bus } = this.o;
    const role = this.roles.compile("router", this.defaults());
    const dir = join(this.o.home, "sessions");
    const previous = state.get().router.sessionFile;
    let sessionManager: SessionManager;
    let lostContext = false;
    if (previous && existsSync(previous)) {
      try {
        sessionManager = SessionManager.open(previous, undefined, vault);
      } catch (error) {
        // Router 的会话文件坏了，不该让整个内核起不来：换新会话，并向人与它自己明说上下文丢了。
        lostContext = true;
        const message = String((error as Error)?.message ?? error);
        // pi 的错误消息末尾带着会话文件的绝对路径：那是机器本地信息，不进日志。
        this.o.audit.add("kernel", "session.unrecoverable", { who: "router", error: snippet(message.replace(/:\s*\S*\/\S*\s*$/, ""), 200) });
        bus.emit("notification", {
          level: "ask",
          title: "Router 的会话文件无法恢复",
          text: `已带看 runbook 与 memory 重新开始，但之前的对话记忆丢了。${message.slice(0, 200)}`,
        });
        sessionManager = SessionManager.create(vault, dir, { id: "router" });
      }
    } else {
      sessionManager = SessionManager.create(vault, dir, { id: "router" });
    }

    const doc = (file: string, title: string) => {
      const text = readFileIfExists(join(vault, META_DIR, file));
      return text?.trim() ? `## ${title}\n\n以下内容来自知识库的 90-Meta/${file}，是你必须遵守的规则与事实：\n\n${text.trim()}` : undefined;
    };
    const continuity = lostContext
      ? "## 连续性\n\n你上一次的会话文件损坏无法恢复，这是全新会话：你没有之前的对话记忆。现状以 vault 为准（runbook、memory、任务笔记），先读它们再做事。"
      : undefined;
    const extraSystem = [
      lostContext ? continuity : undefined,
      doc("runbook.md", "行为手册（runbook）"),
      doc("memory.md", "关于人的长期记忆"),
      `## 知识库\n\n你的工作目录就是知识库（vault）的根：${vault}。\n\n## 可以派给哪些角色\n\n${this.roles.catalog() || "（还没有定义角色）"}`,
    ].filter((s): s is string => !!s);

    const session = await this.host.open({
      role,
      cwd: vault,
      extraSystem,
      tools: makeTools(this),
      guard: this.auditedGuard("router", undefined, vault),
      sessionManager,
      onEvent: (event) => this.onSessionEvent("router", undefined, event),
    });
    this.router = session;
    this.routerStale = false;
    state.update((s) => {
      s.router = { sessionFile: session.sessionFile, createdAt: s.router.createdAt ?? this.o.clock.stamp() };
    });
    this.o.bus.emit("router", { busy: false });
    // Router 到位了：把崩溃前没送到的终态汇报补送掉（跑着的派工也会在 recover 里对账）。
    this.flushOutbox();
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

  /**
   * 叫 Router 一声。它忙时消息排队，空时立刻开始一轮。内核发的消息默认带时间戳头。
   * 返回是否已递交到会话：false 表示 Router 不在，消息只能等 outbox / 下次冲刷补送。
   */
  wake(text: string, opts: { steer?: boolean; stamp?: boolean } = {}): boolean {
    const router = this.router;
    if (!router) {
      this.o.bus.emit("notification", { level: "urgent", title: "Router 没有起来", text });
      return false;
    }
    const body = opts.stamp === false ? text : this.stamped(text);
    const busy = router.isStreaming;
    // 内核发的才在这里记账，而且只记标签与关联的任务；人发的由 routerMessage 记。
    if (opts.stamp !== false) this.o.audit.add("kernel", "router.wake", { tag: wakeTag(text), taskId: taskIdIn(text), queued: busy });
    const run = busy ? (opts.steer ? router.steer(body) : router.followUp(body)) : router.prompt(body);
    run.catch((error: unknown) => {
      const message = String((error as Error)?.message ?? error);
      console.error("[kernel] Router 运行失败：", message);
      this.o.bus.emit("router_error", { message });
      this.o.bus.emit("notification", { level: "urgent", title: "Router 运行失败", text: message });
      this.o.bus.emit("router", { busy: false });
    });
    this.o.bus.emit("router", { busy: true, queued: busy });
    return true;
  }

  /** 每条唤醒消息前带一行时间，免得在系统提示词里放会过期的日期。 */
  private stamped(text: string): string {
    const c = this.o.clock;
    return `${c.stamp()}（${c.parts().wd}）\n\n${text}`;
  }

  /** 对话页发的消息不带时间戳头，保持人写的内容原样。 */
  routerMessage(text: string, mode: "steer" | "auto" = "auto"): void {
    // 说了什么留在会话转录里；审计只记发过、多长。
    this.o.audit.add("human", "router.message", { mode, chars: text.length });
    this.wake(text, { steer: mode === "steer", stamp: false });
  }

  routerTranscript(): TranscriptItem[] {
    return this.router ? toTranscript(this.router.messages) : this.transcriptFromFile(this.o.state.get().router.sessionFile);
  }

  // ---------- 任务 ----------

  /** actor 是谁改的：模型经工具、人在页面，还是内核自己的事实性改动（默认）。 */
  async setTask(id: string, patch: TaskPatch, actor: Actor = "kernel"): Promise<Record<string, unknown>> {
    if (patch.status !== undefined && !STATUSES.includes(patch.status as Status)) {
      throw new Error(`status 只能是：${STATUSES.join(" / ")}`);
    }
    const path = taskPath(this.o.vault, id);
    if (!existsSync(path)) throw new Error(`找不到任务 ${id}`);
    const before = readNote(path)?.meta;
    if (patch.blocked_by) {
      // 只校验取值：在等的必须是别的、真实存在的任务。该不该等是模型的判断。
      for (const blocker of patch.blocked_by) {
        if (blocker === id) throw new Error(`任务不能等它自己：${id}`);
        if (!existsSync(taskPath(this.o.vault, blocker))) throw new Error(`找不到任务 ${blocker}`);
      }
    }
    const clean: Record<string, unknown> = { ...patch, updated: this.o.clock.stamp() };
    for (const k of Object.keys(clean)) if (clean[k] === undefined) delete clean[k];
    const next = writeMeta(path, clean);
    this.o.audit.noteSelfWrite(path);
    this.o.bus.emit("task", { id, meta: next.meta });
    this.auditTaskPatch(actor, id, patch, before, next.meta);
    // 等它的任务只关心这个任务的状态；它自己只关心状态和在等谁。其余改动不必扫一遍任务目录。
    if (patch.status !== undefined || patch.blocked_by !== undefined) this.notesChanged(id);
    return next.meta;
  }

  /** 任务笔记的一次改动进审计：改了状态就记前后状态，其余只记改了哪些字段。字段的值与正文不进审计。 */
  private auditTaskPatch(actor: Actor, id: string, patch: TaskPatch, before: Record<string, unknown> | undefined, after: Record<string, unknown>): void {
    const keys = Object.keys(patch).filter((key) => !BOOKKEEPING_FIELDS.has(key) && key !== "status");
    if (patch.status !== undefined) {
      this.o.audit.add(actor, "task.status", { taskId: id, from: String(before?.status ?? ""), to: String(after.status ?? "") });
    }
    if (keys.length) this.o.audit.add(actor, "task.update", { taskId: id, keys });
  }

  /** 新建任务笔记。入口目前只有页面，所以 actor 默认是 human；采集来的候选不走这里。 */
  async createTask(input: { title: string; instructions?: string; status?: string; priority?: string; source?: string; body?: string }, actor: Actor = "human"): Promise<Note> {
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
    this.o.audit.noteSelfWrite(notePath);
    this.o.audit.add(actor, "task.create", { taskId: id, status: String(note.meta.status), title: snippet(input.title, 80) });
    this.o.bus.emit("task", { id, meta: note.meta });
    return note;
  }

  // ---------- 任务之间的阻塞 ----------

  /** 某个任务笔记变了（经 set_task，或人在 Obsidian 里改）：重新看看它自己、以及等它的任务，还有没有在等的。 */
  private notesChanged(taskId: string): void {
    this.unblockIfReady(taskId);
    for (const note of listNotes(join(this.o.vault, TASKS_DIR))) {
      const id = note.name.replace(/\.md$/, "");
      if (id !== taskId && idList(note.meta.blocked_by).includes(taskId)) this.unblockIfReady(id);
    }
  }

  /** 启动时扫一遍：内核不在的时候，可能有任务等的任务已经结束了（人在 Obsidian 里改的）。 */
  private scanBlocked(): void {
    for (const note of listNotes(join(this.o.vault, TASKS_DIR))) {
      if (idList(note.meta.blocked_by).length) this.unblockIfReady(note.name.replace(/\.md$/, ""));
    }
  }

  /**
   * blocked_by 里的任务都不必再等了：叫 Router 一声，由它决定接不接着做。这里只认事实。
   * 先叫、后把 blocked_by 从笔记上去掉：万一中间死了，下次启动扫描会再叫一次——宁可多叫一声，不能漏掉。
   * 清掉之后，同一个任务就不会被反复叫（set_task、文件监听、启动扫描三条路都走到这里）。
   */
  private unblockIfReady(taskId: string): void {
    const { vault } = this.o;
    const note = safeFindNote(vault, taskId);
    const blockers = idList(note?.meta.blocked_by);
    if (!note || !blockers.length) return;
    if (RESOLVED.has(String(note.meta.status))) return;
    // 已经在跑或排着队：没人在等，不必叫。
    if (this.o.state.get().assignments.some((a) => a.taskId === taskId && (a.status === "running" || a.status === "queued"))) return;
    const states = blockers.map((id) => ({ id, status: String(safeFindNote(vault, id)?.meta.status ?? "") }));
    // 没做完的不算结束（failed 可能还会重做）；找不到笔记的更不算，免得一个手写错的 ID 把任务悄悄放开。
    if (states.some((s) => !RESOLVED.has(s.status))) return;
    const waited = states.map((s) => `${s.id}（${s.status || "找不到笔记"}）`).join("、");
    this.o.audit.add("kernel", "task.unblocked", { taskId, blockers: states.map((s) => `${s.id}:${s.status || "missing"}`) });
    this.wake(`[解除] 任务 ${taskId} 等的任务都结束了：${waited}。请读任务笔记，按 runbook 决定是否分派。`);
    this.setTask(taskId, { blocked_by: null }).catch((error: unknown) => console.error("[kernel] 清除 blocked_by 失败", error));
  }

  // ---------- 派工 ----------

  /** actor 是谁派的：Router 经工具，或人在页面上。 */
  async dispatch(id: string, opts: { instructions: string; role?: string; fresh?: boolean }, actor: Actor = "kernel"): Promise<DispatchResult> {
    const { vault, state, clock } = this.o;
    const note = findNote(vault, id);
    if (!note) throw new Error(`找不到任务 ${id}`);
    const role = opts.role ?? (typeof note.meta.role === "string" && note.meta.role ? note.meta.role : undefined) ?? DEFAULT_ROLE;
    if (!this.roles.has(role)) throw new Error(`没有角色「${role}」。可用：${this.roles.names().join("、")}`);

    const assignment: Assignment = { id: `A-${shortId()}`, taskId: id, role, status: "queued", createdAt: clock.stamp() };
    appendUnderHeading(note.path, "## 派工指令", `${assignment.createdAt} 派给 ${role}\n${opts.instructions.trim()}`);
    this.o.audit.noteSelfWrite(note.path);
    // 派工指令是给 Worker 的 prompt，不进日志；只记派给了谁。
    this.o.audit.add(actor, "task.dispatch", { taskId: id, role, fresh: opts.fresh === true, assignmentId: assignment.id });
    state.update((s) => {
      s.assignments.push(assignment);
    });
    this.queued.set(assignment.id, { assignment, lastEvent: Date.now(), timers: [], usage: zeroUsage(), instructions: opts.instructions, fresh: opts.fresh });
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

    const previousFile = prepared?.fresh ? undefined : [...state.get().assignments].reverse().find((a) => a.taskId === taskIdOf(task) && a.id !== assignment.id && a.sessionFile)?.sessionFile;
    // 恢复门控：续会话前先验证真的能打开。打不开就明说连续性中断、换新会话，
    // 并把坏文件标进毒名单；毒名单里的不再重试，也不再重复报。
    let sessionManager: SessionManager;
    let continuity = true;
    if (!previousFile || !existsSync(previousFile)) {
      sessionManager = SessionManager.create(cwd, join(this.o.home, "sessions", taskIdOf(task)), { id: `${taskIdOf(task)}-${shortId()}` });
    } else if (state.get().poisonedSessions.includes(previousFile)) {
      continuity = false;
      sessionManager = SessionManager.create(cwd, join(this.o.home, "sessions", taskIdOf(task)), { id: `${taskIdOf(task)}-${shortId()}` });
    } else {
      try {
        sessionManager = SessionManager.open(previousFile, undefined, cwd);
      } catch (error) {
        continuity = false;
        const message = String((error as Error)?.message ?? error);
        state.update((s) => {
          s.poisonedSessions = [...new Set([...s.poisonedSessions, previousFile])].slice(-50);
        });
        bus.emit("notification", { level: "info", title: `任务 ${taskIdOf(task)} 的上次会话无法恢复`, text: `已换新会话继续。${message.slice(0, 200)}` });
        sessionManager = SessionManager.create(cwd, join(this.o.home, "sessions", taskIdOf(task)), { id: `${taskIdOf(task)}-${shortId()}` });
      }
    }

    assignment.status = "running";
    assignment.startedAt = clock.stamp();
    const run: WorkerRun = prepared ?? { assignment, lastEvent: Date.now(), timers: [], usage: zeroUsage(), instructions: "见任务笔记的「派工指令」小节。" };
    run.assignment = assignment;
    this.workers.set(assignment.id, run);
    state.update(() => {});

    const guard = this.auditedGuard("worker", taskIdOf(task), cwd);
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
        await this.setTask(taskIdOf(task), { status: "running", role: role.name, failure_reason: null });
        this.armTimers(run, role);
        bus.emit("assignment", assignment);
        await session.prompt(this.workerPrompt(task, cwd, run.instructions, continuity));
        this.finish(run, "done");
      })
      .catch((error: unknown) => {
        this.finish(run, "failed", String((error as Error)?.message ?? error));
      });
  }

  private workerPrompt(task: Note, cwd: string, instructions: string, continuity: boolean): string {
    const m = task.meta;
    const lines = [`你负责任务 ${taskIdOf(task)}：${String(m.title ?? "")}`, "", `- 任务笔记：${task.path}`, `- 工作目录（产物写在这里）：${cwd}`];
    if (m.source) lines.push(`- 来源：${String(m.source)}${m.source_id ? ` / ${String(m.source_id)}` : ""}${m.source_url ? ` / ${String(m.source_url)}` : ""}`);
    if (!continuity) {
      lines.push("", "注意：你上一次的会话文件无法恢复，这次是全新会话，没有之前的对话上下文。任务笔记里留有此前的过程记录，请先读它再继续。");
    }
    lines.push("", "派工指令：", instructions.trim());
    return lines.join("\n");
  }

  private armTimers(run: WorkerRun, role: CompiledRole): void {
    run.timers.push(
      setTimeout(() => {
        run.abortReason = `超过 ${role.maxMinutes} 分钟`;
        run.failureReason = "timeout";
        run.session?.abort().catch(() => {});
      }, role.maxMinutes * 60_000),
      setInterval(() => {
        if (Date.now() - run.lastEvent > STALL_MINUTES * 60_000) {
          run.abortReason = `${STALL_MINUTES} 分钟没有任何活动`;
          run.failureReason = "stall";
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
    const failureReason = outcome === "failed" ? (run.failureReason ?? "error") : undefined;
    // 终态先落 outbox：从这里起无论进程死在哪一步，这条汇报都能补送。
    const entry: OutboxEntry = {
      assignmentId: a.id,
      taskId: a.taskId,
      outcome,
      reason: run.abortReason ?? reason,
      failureReason,
      lastText: text?.slice(0, 2000),
      usage: hasUsage(run.usage) ? run.usage : undefined,
      endedAt: this.o.clock.stamp(),
    };
    writeOutboxEntry(this.o.home, entry);
    a.status = outcome;
    a.endedAt = entry.endedAt;
    a.reason = entry.reason;
    a.failureReason = failureReason;
    a.lastText = entry.lastText;
    a.usage = entry.usage;
    this.cancelAsks(a.taskId);
    this.o.audit.add("kernel", "worker.end", {
      taskId: a.taskId,
      assignmentId: a.id,
      outcome,
      failureReason,
      ...(a.usage ? { tokens: { input: a.usage.input, output: a.usage.output } } : {}),
    });
    this.o.state.update(() => {});
    this.setTask(a.taskId, { status: outcome === "done" ? "review" : "failed", failure_reason: failureReason ?? null, ...this.tokensPatch(a.taskId, entry.usage) }).catch(() => {});
    this.o.bus.emit("assignment", a);
    this.pump();
    if (this.wake(this.terminalMessage(entry, false))) removeOutboxEntry(this.o.home, a.id);
  }

  /** 把一次尝试的用量记进任务笔记：与笔记里已有的 tokens 相加。没有用量就不写，免得留一串 0。 */
  private tokensPatch(taskId: string, usage: TokenUsage | undefined): { tokens?: Record<string, number> } {
    if (!usage || !hasUsage(usage)) return {};
    return { tokens: tokensToNote(addUsage(tokensFromNote(safeFindNote(this.o.vault, taskId)?.meta.tokens), usage)) };
  }

  /** [完成] / [失败] 的唤醒消息。补送时明说，Router 才知道中间隔过一次重启。 */
  private terminalMessage(entry: OutboxEntry, replayed: boolean): string {
    const note = replayed ? "（这条是内核崩溃后补送的；结果早已落盘，照常处理即可。）" : "";
    const why = entry.outcome === "failed" ? `（failure_reason: ${entry.failureReason ?? "unknown"}；${entry.reason ?? "被中止"}）` : "";
    return entry.outcome === "done"
      ? `[完成] 任务 ${entry.taskId} 的 Worker 已结束。${note}\n最后回复：\n${entry.lastText ?? "（没有回复）"}\n请读任务笔记验收，并按 runbook 决定后续。`
      : `[失败] 任务 ${entry.taskId} 的 Worker 没有完成${why}。${note}\n最后回复：\n${entry.lastText ?? "（没有回复）"}\n请按 runbook 决定：重派、换角色，还是问人。`;
  }

  /** Router 到位后冲刷 outbox：崩溃前没送到的终态汇报在这里补送，先于 recover 对账。 */
  private flushOutbox(): void {
    for (const entry of listOutboxEntries(this.o.home)) {
      const a = this.o.state.get().assignments.find((x) => x.id === entry.assignmentId);
      // 账本里还挂着的派工按补送的结果落定（用量也是这时才记）；已落定的只补消息，不重记。
      const unsettled = !!a && (a.status === "running" || a.status === "queued");
      if (a && unsettled) {
        a.status = entry.outcome;
        a.endedAt = entry.endedAt;
        a.reason = entry.reason;
        a.failureReason = entry.failureReason;
        a.lastText = entry.lastText;
        a.usage = entry.usage;
        this.o.bus.emit("assignment", a);
      }
      this.o.audit.add("kernel", "outbox.replay", { taskId: entry.taskId, assignmentId: entry.assignmentId, outcome: entry.outcome });
      this.o.state.update(() => {});
      this.setTask(entry.taskId, { status: entry.outcome === "done" ? "review" : "failed", failure_reason: entry.failureReason ?? null, ...(unsettled ? this.tokensPatch(entry.taskId, entry.usage) : {}) }).catch(() => {});
      if (this.wake(this.terminalMessage(entry, true))) removeOutboxEntry(this.o.home, entry.assignmentId);
    }
  }

  /** 中止某个任务在跑的 Worker。入口只有页面，所以记在人名下。 */
  abortTask(taskId: string): boolean {
    const run = [...this.workers.values()].find((w) => w.assignment.taskId === taskId);
    if (!run?.session) return false;
    run.abortReason = "人手动停止";
    run.failureReason = "aborted";
    this.o.audit.add("human", "worker.abort", { taskId, assignmentId: run.assignment.id });
    run.session.abort().catch(() => {});
    return true;
  }

  /** 给在跑的 Worker 插话（运行中）或续话（空下来后）。说了什么留在会话转录里，审计只记发过、多长。 */
  workerMessage(taskId: string, text: string): boolean {
    const run = [...this.workers.values()].find((w) => w.assignment.taskId === taskId);
    if (!run?.session) return false;
    const session = run.session;
    this.o.audit.add("human", "worker.message", { taskId, chars: text.length, steer: session.isStreaming });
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
    // 问了什么只留一小段：完整的问题在待决项里，审计要的是「问过、问的是哪个任务」。
    this.o.audit.add(owner === "router" ? "router" : "worker", "decision.ask", {
      decisionId: d.id,
      kind: d.kind,
      level: d.level,
      taskId: d.taskId,
      question: snippet(req.question, 200),
    });
    if (d.level !== "info") {
      this.o.bus.emit("notification", { level: d.level, title: d.multi ? "请筛选今天要做的" : "有一个问题等你回答", text: d.question, taskId: d.taskId, decisionId: d.id });
    }
    return new Promise((resolveAnswer) => {
      // 超时后问题随之关闭，不再永远挂在「今日」页的待决项里。
      const timer = minutes > 0
        ? setTimeout(() => {
            if (!this.asks.delete(d.id)) return;
            this.o.state.update((s) => {
              const x = s.decisions.find((y) => y.id === d.id);
            if (x?.status === "pending") x.status = "expired";
          });
          this.o.audit.add("kernel", "decision.expired", { decisionId: d.id });
          this.o.bus.emit("decision", d);
          resolveAnswer({ answered: false, reason: "timeout" });
          }, minutes * 60_000)
        : undefined;
      this.asks.set(d.id, { resolve: resolveAnswer, owner, timer });
    });
  }

  answer(id: string, answer: unknown): Decision {
    const d = this.o.state.get().decisions.find((x) => x.id === id);
    if (!d) throw new Error(`找不到这个问题 ${id}`);
    if (d.status === "answered") throw new Error("这个问题已经回答过了");
    if (d.status !== "pending") throw new Error("这个问题已经关闭了");
    d.answer = answer;
    d.status = "answered";
    d.answeredAt = this.o.clock.stamp();
    this.o.state.update(() => {});
    this.o.bus.emit("decision", d);
    this.o.audit.add("human", "decision.answer", { decisionId: d.id, taskId: d.taskId, answer: snippet(answer, 300) });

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
      if (waiting.timer) clearTimeout(waiting.timer);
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
      this.o.audit.add("kernel", "decision.cancelled", { decisionId: id, taskId: owner === "router" ? undefined : owner });
      if (entry.timer) clearTimeout(entry.timer);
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
      .map((n) => {
        const blockers = idList(n.meta.blocked_by);
        return { id: n.meta.id, title: n.meta.title, status: n.meta.status, role: n.meta.role, priority: n.meta.priority, planned: n.meta.planned, ...(blockers.length ? { blockedBy: blockers } : {}) };
      });
    // Worker 的用量在派工账本里按天汇总；Router 不属于任何任务，只有内存里这一份。
    const today = this.o.clock.date();
    const runsToday = this.o.state.get().assignments.filter((a): a is Assignment & { usage: TokenUsage } => !!a.usage && !!a.endedAt?.startsWith(today));
    const workers = runsToday.reduce((sum, a) => addUsage(sum, a.usage), zeroUsage());
    // 今天撞了几次守卫。以前只有被拦的那个 agent 自己知道，巡检看不到。
    const blocks = this.o.audit.on(today).filter((event) => event.action === "guard.block");
    const byRule: Record<string, number> = {};
    for (const b of blocks) byRule[String(b.rule)] = (byRule[String(b.rule)] ?? 0) + 1;
    return {
      time: this.o.clock.stamp(),
      taskCounts: counts,
      openTasks,
      guardBlocks: {
        today: blocks.length,
        byRule,
        last: blocks.slice(-5).map((b) => ({ t: b.t, actor: b.actor, taskId: b.taskId, tool: b.tool, rule: b.rule })),
      },
      runningWorkers: running,
      slots: { used: running.length, total: this.o.maxWorkers },
      pendingQuestions,
      routerBusy: this.router?.isStreaming ?? false,
      schedules: this.o.scheduleInfo?.() ?? {},
      connectors: this.o.state.get().connectors,
      usage: {
        date: today,
        router: this.routerUsage,
        workers,
        total: addUsage(this.routerUsage, workers),
        workerRuns: runsToday.length,
        note: "router 是本次内核启动以来的；workers 是今天结束的 Worker 尝试之和。单个任务的累计用量在它笔记的 tokens 里。",
      },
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

  /**
   * 守卫的每一次裁决都进审计：拦下的记规则，放行的 bash 记命令、write / edit 记目标文件。
   * 只记事实——写了什么内容、改了什么，从不进日志。
   */
  private auditedGuard(kind: "router" | "worker", taskId: string | undefined, cwd: string) {
    return async (event: GuardEvent) => {
      const verdict = runGuard(kind, taskId, { vault: this.o.vault, cwd }, event);
      this.auditToolCall(kind, taskId, cwd, event, verdict);
      return verdict;
    };
  }

  private auditToolCall(kind: "router" | "worker", taskId: string | undefined, cwd: string, event: GuardEvent, verdict: { block?: boolean; rule?: string } | undefined): void {
    const { audit, vault } = this.o;
    const tool = event.toolName;
    // 只读工具不必记；五个自定义工具做的事由内核方法自己记账。
    if (KERNEL_TOOLS.has(tool) || READ_ONLY_TOOLS.has(tool)) return;
    if (verdict?.block) {
      audit.add(kind, "guard.block", {
        taskId,
        tool,
        rule: verdict.rule ?? "unknown",
        ...(tool === "bash" ? { command: snippet(event.input.command, 200) } : { path: auditPath(vault, cwd, event.input.path as string | undefined) }),
      });
      return;
    }
    if (tool === "bash") {
      audit.add(kind, "bash", { taskId, command: snippet(event.input.command, 200) });
    } else if (tool === "write" || tool === "edit") {
      audit.add(kind, tool, { taskId, path: auditPath(vault, cwd, event.input.path as string | undefined) });
      audit.noteSelfWrite(resolve(cwd, String(event.input.path ?? "")));
    }
    else audit.add(kind, "tool.call", { taskId, tool }); // MCP 等工具：只记名字，参数里什么都有可能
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
    // 用量挂在模型的每一条回复上：逐条累加，Worker 收尾时记进派工账本与任务笔记。
    if (e.type === "message_end") {
      const usage = usageOf((event as { message?: unknown }).message);
      if (usage) {
        if (who === "router") this.routerUsage = addUsage(this.routerUsage, usage);
        else if (assignmentId) {
          const run = this.workers.get(assignmentId);
          if (run) run.usage = addUsage(run.usage, usage);
        }
      }
      return;
    }
    // 一条能写文件的工具调用跑完了（bash、write、edit、MCP）：此后文件监听看到的任务笔记变化不算人改的。
    // 记在「跑完」而不是「开始」：长命令要到结束才落盘。
    if (e.type === "tool_execution_end" && !READ_ONLY_TOOLS.has(String(e.toolName))) this.o.audit.noteSelfWrite();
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
      watchDir(join(vault, TASKS_DIR), (name) => {
        bus.emit("tasks", undefined);
        const id = name.replace(/\.md$/, "");
        if (!TASK_ID_RE.test(id)) return;
        this.notesChanged(id);
        // 内核、连接器和 agent 刚写过的痕迹还在，就是它们写的。剩下的改动来自内核之外——
        // 通常是人在 Obsidian 里改。记下改完后的状态；改了什么 diff 无从得知（vault 是事实，内存里不留旧账）。
        if (!this.o.audit.recentSelfWrite(join(vault, TASKS_DIR, name))) {
          const status = safeFindNote(vault, id)?.meta.status;
          this.o.audit.add("human", "task.edit", { taskId: id, status: status ? String(status) : "找不到笔记" });
        }
      }),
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
      a.failureReason = "interrupted";
      a.endedAt = this.o.clock.stamp();
      this.setTask(a.taskId, { status: "failed", failure_reason: "interrupted" }).catch(() => {});
    }
    this.o.state.update(() => {});
    this.o.audit.add("kernel", "kernel.recover", { tasks: [...new Set(interrupted.map((a) => a.taskId))] });
    this.wake(`[恢复] 内核重启过，这些任务的 Worker 被打断了：${[...new Set(interrupted.map((a) => a.taskId))].join("、")}。请按 runbook 决定是否重派。`);
  }
}
