import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { Audit, snippet, type Actor } from "./audit.ts";
import { Bus } from "./bus.ts";
import type { Clock } from "./clock.ts";
import { DecisionManager } from "./decisions.ts";
import {
  BOOKKEEPING_FIELDS,
  restrictedRole,
  routerRole,
  runGuard,
  sameTaskMeta,
  taskRevision,
} from "./guard.ts";
import {
  Host,
  SessionManager,
  readSessionMessages,
  sessionCommands,
  sessionContextUsage,
  type AgentSession,
  type ContextUsageView,
  type SessionSpec,
} from "./host.ts";
import { createAuditedGuard, createFilePolicy } from "./kernel/guard-audit.ts";
import { OutboxDeliverer } from "./kernel/outbox-delivery.ts";
import { forwardSessionEvent } from "./kernel/session-events.ts";
import { blockedTaskIds, dependentTaskIds, idList, isDescendantOf, RESOLVED_STATUSES as RESOLVED, safeFindNote, taskAllowsWorkerDone } from "./kernel/task-graph.ts";
import { scopedPath } from "./paths.ts";
import { listOutboxEntries, removeOutboxEntry, type OutboxEntry } from "./outbox.ts";
import { Roles, type AvailableSkill, type CompiledRole, type RoleDetail, type RoleSaveInput } from "./roles.ts";
import { Store, type Assignment, type Decision, type FailureReason, type TokenUsage } from "./state.ts";
import { makeTools, type AskRequest, type AskResult, type CreateTaskToolInput, type CreateTaskToolResult, type DispatchResult, type KernelApi, type NotifyRequest, type ScheduleToolRequest, type TaskPatch } from "./tools.ts";
import {
  addUsage,
  hasUsage,
  sessionIssue,
  toTranscript,
  zeroUsage,
  type TranscriptItem,
} from "./transcript.ts";
import { META_DIR, STATUSES, TASKS_DIR, TASK_ID_RE, appendUnderHeading, moveTaskArchive, planTaskArchive, artifactDir, createNote, findNote, listNotes, readNote, readFileIfExists, taskPath, watchDir, writeMeta, type Note, type Status } from "./vault.ts";

// 保持既有对外导出兼容（守卫矩阵、转录测试与 contract.ts）。
export { runGuard, sameTaskMeta, taskRevision, toTranscript, type TranscriptItem };

const STALL_MINUTES = 15;
const DEFAULT_ROLE = "generalist";
const WORKER_TIMER_TICK_MS = 30_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const DEFAULT_ROUTER_ROTATE_PERCENT = 65;
const DEFAULT_ROUTER_ROTATE_DAYS = 14;
const ROTATE_COOLDOWN_MS = 10 * 60_000;
const MS_PER_DAY = 86_400_000;

interface WorkerRun {
  assignment: Assignment;
  session?: AgentSession;
  /** 墙钟启动时间（epoch 毫秒），供超时检测抵抗系统休眠时的单调时钟漂移。 */
  startedAt: number;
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
  /** Worker 提问后挂起的待决 ID；若本轮正常结束时问题仍未答，任务转入 blocked 并释放槽位。 */
  waitingDecisionId?: string;
  /** 经人工显式授权后，本次运行里 Worker 已将任务直接置为 done。 */
  completedByWorker?: boolean;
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
  /** 日程运行情况，由 boot 注入，供 status() 汇报。 */
  scheduleInfo?: () => unknown;
  /** 日程变更入口，由 boot 注入，供 Router schedule 工具维护 schedules.yaml。 */
  manageSchedule?: (req: ScheduleToolRequest, actor: Actor) => Promise<Record<string, unknown>>;
  /** 任务进入 done / dropped 终态时的清理回调（由 boot 注入，用于停用绑定到该任务的日程）。 */
  onTaskResolved?: (taskId: string, status: "done" | "dropped", actor: Actor) => void;
  /** 审计日志，由 main 注入。 */
  audit: Audit;
  /** 测试注入假宿主用；省略时建真实的 Host。 */
  host?: HostApi;
  /** 仅由机器本地配置授权；vault 角色文件不能自行取得宿主能力。 */
  trustedRoles?: readonly string[];
  workerReadRoots?: readonly string[];
  /** Router 会话自动轮换阈值（上下文占比百分比，默认 65；0 禁用）。 */
  routerRotatePercent?: number;
  /** Router 会话自动轮换阈值（会话天数，默认 14；0 禁用）。 */
  routerRotateDays?: number;
}

const taskIdOf = (note: Note) => note.name.replace(/\.md$/, "");
const shortId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 10);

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
 * 编排。这里不做任何需要理解内容的判断：判断在模型那边，这里只负责
 * 到点叫它、按角色起会话、把问题和回答来回递、如实记录发生了什么。
 */
export class Kernel implements KernelApi {
  private host!: HostApi;
  private roles!: Roles;
  private router?: AgentSession;
  private backgroundActive = false;
  private routerStale = false;
  private reopening = false;
  private rotating = false;
  private lastRotatedAt = 0;
  private workers = new Map<string, WorkerRun>();
  /** 已派出去但还没轮到槽位的派工，连同它的派工指令。 */
  private queued = new Map<string, WorkerRun>();
  private decisions: DecisionManager;
  private decisionSweepTimer?: ReturnType<typeof setInterval>;
  private unwatch: (() => void)[] = [];
  /** Router 本次内核启动以来的用量。它不属于任何一个任务，所以不进任务笔记，只在 status() 里汇报。 */
  private routerUsage = zeroUsage();
  private outboxDeliverer!: OutboxDeliverer;
  private routerWakes = 0;
  private outboxTimer?: ReturnType<typeof setInterval>;
  private stopped = false;

  private readonly o: KernelOptions;

  constructor(o: KernelOptions) {
    this.o = o;
    this.outboxDeliverer = new OutboxDeliverer({
      vault: o.vault,
      home: o.home,
      clock: o.clock,
      state: o.state,
      bus: o.bus,
      audit: o.audit,
      getRouter: () => this.router,
      isStopped: () => this.stopped,
      isRouterBusyOrTransitioning: () => Boolean(this.routerWakes || this.reopening || this.rotating),
      stampMessage: (text) => this.stamped(text),
      writeTaskPatch: (id, path, safe, patch, audited, actor, before) => this.writeTaskPatch(id, path, safe, patch, audited, actor, before),
      onDeliveryCycleFinished: () => {
        void this.reopenRouterIfIdle().then(() => this.maybeRotateRouter());
      },
    });
    this.decisions = new DecisionManager({
      vault: () => this.o.vault,
      clock: o.clock,
      state: o.state,
      bus: o.bus,
      audit: o.audit,
      setTask: (id, patch, actor) => this.setTask(id, patch, actor),
      onWorkerAsk: (taskId, decisionId) => {
        const run = [...this.workers.values()].find((w) => w.assignment.taskId === taskId);
        if (run) run.waitingDecisionId = decisionId;
      },
      onAnswered: (d, formatted, hint) => {
        if (this.router) this.wake(`[回答] 你之前问：「${d.question}」\n人的回答：${formatted}${hint}`);
      },
    });
  }

  async start(): Promise<void> {
    // 记在最前面：之后哪一步没起来，账上也能看到这次启动。
    this.o.audit.add("kernel", "kernel.start");
    const vault = scopedPath(resolve(this.o.vault), resolve(this.o.vault));
    this.o.vault = vault;
    this.roles = new Roles(vault);
    this.host = this.o.host ?? (await Host.create(this.o.home));
    await this.openRouter();
    this.watchVault();
    this.activateBackground();
  }

  /** 启动恢复扫描、阻塞解除检查、Outbox 补送与后台巡检定时器（幂等）。 */
  activateBackground(): void {
    if (this.backgroundActive || this.stopped) return;
    this.backgroundActive = true;
    this.recover();
    this.scanBlocked();
    void this.outboxDeliverer.deliver();
    this.outboxTimer = setInterval(() => void this.outboxDeliverer.deliver(), 30_000);
    this.outboxTimer.unref();
    this.decisionSweepTimer = setInterval(() => {
      this.decisions.sweep();
      void this.maybeRotateRouter();
    }, 30_000);
    this.decisionSweepTimer.unref();
  }

  async stop(opts: { skipRouterDispose?: boolean } = {}): Promise<void> {
    this.stopped = true;
    clearInterval(this.outboxTimer);
    clearInterval(this.decisionSweepTimer);
    for (const un of this.unwatch) un();
    for (const w of this.workers.values()) {
      for (const t of w.timers) {
        clearTimeout(t);
        clearInterval(t);
      }
      w.session?.dispose();
    }
    this.decisions.stop();
    if (!opts.skipRouterDispose) {
      this.router?.dispose();
    }
  }

  // ---------- Router ----------

  private defaults() {
    return { maxMinutes: 45 };
  }

  private buildRouterSpec(
    sessionManager: SessionManager,
    opts: { lostContext?: boolean; rotatedFrom?: string } = {},
  ): SessionSpec {
    const { vault } = this.o;
    const role = routerRole(this.roles.compile("router", this.defaults()));
    const doc = (file: string, title: string) => {
      const text = readFileIfExists(scopedPath(vault, join(vault, META_DIR, file)));
      return text?.trim() ? `## ${title}\n\n以下内容来自知识库的 90-Meta/${file}，是你必须遵守的规则与事实：\n\n${text.trim()}` : undefined;
    };
    const continuity = opts.lostContext
      ? "## 连续性\n\n你上一次的会话文件损坏无法恢复，这是全新会话：你没有之前的对话记忆。现状以 vault 为准（runbook、memory、任务笔记），先读它们再做事。"
      : opts.rotatedFrom
        ? `## 会话轮换\n\n这是轮换后的全新会话（原因：${opts.rotatedFrom}）。如今日日记（40-Journal/${this.o.clock.date()}.md）里有「交接摘要」小节，请先留意；任务与规则现状一律以 vault 为准。`
        : undefined;
    const extraSystem = [
      continuity,
      doc("runbook.md", "行为手册（runbook）"),
      doc("memory.md", "关于人的长期记忆"),
      `## 知识库\n\n你的工作目录就是知识库（vault）的根：${vault}。\n\n## 可以派给哪些角色\n\n${this.roles.catalog() || "（还没有定义角色）"}`,
    ].filter((s): s is string => !!s);

    // 命令模板是 vault 的一部分：人在 Obsidian 里增删改，pi 自动展开 `/name`。
    const promptsDir = join(vault, META_DIR, "prompts");
    return {
      role,
      cwd: vault,
      extraSystem,
      ...(existsSync(promptsDir) ? { promptTemplatePaths: [promptsDir] } : {}),
      // 无模型凭据的新 Vault 也允许无头启动，等用户后续配置模型或登录。
      allowMissingModel: true,
      persistSettings: true,
      tools: makeTools(this),
      guard: createAuditedGuard(this.o, "router", undefined, vault),
      files: createFilePolicy(vault, "router", undefined, vault),
      sessionManager,
      onEvent: (event) => this.handleSessionEvent("router", undefined, event),
    };
  }

  private recordRouterSession(session: AgentSession, resetCreated: boolean): void {
    this.router = session;
    this.routerStale = false;
    this.o.state.update((s) => {
      s.router = {
        sessionFile: session.sessionFile,
        createdAt: resetCreated || !s.router.createdAt ? this.o.clock.stamp() : s.router.createdAt,
      };
    });
    this.o.bus.emit("router", { busy: false });
  }

  private async openRouter(opts: { forceNew?: boolean; rotatedFrom?: string } = {}): Promise<void> {
    const { vault, state, bus } = this.o;
    const dir = join(this.o.home, "sessions");
    const previous = opts.forceNew ? undefined : state.get().router.sessionFile;
    let sessionManager: SessionManager;
    let lostContext = false;
    const freshId = () => `router-${this.o.clock.compact()}-${shortId()}`;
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
        sessionManager = SessionManager.create(vault, dir, { id: freshId() });
      }
    } else {
      sessionManager = SessionManager.create(vault, dir, { id: opts.forceNew ? freshId() : "router" });
    }

    const session = await this.host.open(this.buildRouterSpec(sessionManager, { lostContext, rotatedFrom: opts.rotatedFrom }));
    this.recordRouterSession(session, opts.forceNew === true || lostContext);
  }

  /** runbook 或 memory 改了：等 Router 空下来就带着新内容重开，旧会话的上下文保留。 */
  private async reopenRouterIfIdle(): Promise<void> {
    if (!this.routerStale || this.stopped || this.reopening || this.rotating || this.outboxDeliverer.isDelivering() || !this.router || this.router.isStreaming) return;
    this.reopening = true;
    try {
      this.router?.dispose();
      this.router = undefined;
      await this.openRouter();
    } catch (error) {
      console.error("[kernel] 重开 Router 失败", error);
    } finally {
      this.reopening = false;
      void this.outboxDeliverer.deliver();
    }
  }

  /** 判断当前 Router 会话是否到达自动轮换条件（上下文占用或存活天数）。 */
  private shouldRotateRouter(now = Date.now()): { reason: string; percent?: number; ageDays?: number } | undefined {
    // 冷却期内不重复自动轮换，避免系统提示词本身占比较高时陷入连续轮换死循环。
    if (this.lastRotatedAt && now - this.lastRotatedAt < ROTATE_COOLDOWN_MS) return undefined;
    const pctLimit = this.o.routerRotatePercent ?? DEFAULT_ROUTER_ROTATE_PERCENT;
    const usage = this.routerContextUsage();
    if (pctLimit > 0 && (this.router?.messages.length ?? 0) > 0 && usage?.percent !== null && usage?.percent !== undefined && usage.percent >= pctLimit) {
      return { reason: `上下文占用已达 ${Math.round(usage.percent)}%`, percent: Math.round(usage.percent) };
    }
    const daysLimit = this.o.routerRotateDays ?? DEFAULT_ROUTER_ROTATE_DAYS;
    const createdAt = this.o.state.get().router.createdAt;
    if (daysLimit > 0 && createdAt) {
      const createdWall = Date.parse(`${createdAt}Z`);
      const nowWall = Date.parse(`${this.o.clock.stamp(new Date(now))}Z`);
      if (Number.isFinite(createdWall) && Number.isFinite(nowWall)) {
        const ageDays = (nowWall - createdWall) / MS_PER_DAY;
        if (ageDays >= daysLimit) return { reason: `会话已持续 ${Math.floor(ageDays)} 天`, ageDays: Math.floor(ageDays) };
      }
    }
    return undefined;
  }

  private async maybeRotateRouter(): Promise<void> {
    if (this.stopped || this.reopening || this.rotating || this.outboxDeliverer.isDelivering() || !this.router || this.router.isStreaming || this.routerWakes) return;
    const due = this.shouldRotateRouter();
    if (!due) return;
    await this.rotateRouter(due.reason, { percent: due.percent, ageDays: due.ageDays });
  }

  /**
   * 轮换 Router 会话：先请旧会话写一段交接摘要到今日日记，再开全新 SessionManager 接续。
   * 仅在空闲时执行；若当前正忙则返回 false。
   */
  async rotateRouter(reason = "手动触发", meta: { percent?: number; ageDays?: number } = {}): Promise<boolean> {
    const router = this.router;
    if (this.stopped || this.reopening || this.rotating || this.outboxDeliverer.isDelivering() || !router || router.isStreaming || this.routerWakes) return false;
    this.rotating = true;
    const today = this.o.clock.date();
    try {
      // 交接摘要失败不阻塞轮换：无模型或上下文已满时旧会话可能无法完成最后一轮，直接切新会话更安全。
      try {
        await router.prompt(
          this.stamped(
            `[轮换交接] 当前会话即将轮换到新会话（原因：${reason}）。请把当前尚未完结的重要事项、待跟进上下文与提醒，简明写入今日日记（40-Journal/${today}.md）的「交接摘要」小节（不超过 15 行）。写完回复「已交接」即可，不要派工、不要提问。`,
          ),
        );
      } catch (error) {
        console.warn("[kernel] Router 轮换交接摘要未完成，继续切换新会话：", snippet(error instanceof Error ? error.message : error, 200));
      }
      if (this.stopped) return false;
      router.dispose();
      this.router = undefined;
      await this.openRouter({ forceNew: true, rotatedFrom: reason });
      this.lastRotatedAt = Date.now();
      this.o.audit.add("kernel", "router.rotate", { reason, ...(meta.percent !== undefined ? { percent: meta.percent } : {}), ...(meta.ageDays !== undefined ? { ageDays: meta.ageDays } : {}) });
      this.o.bus.emit("notification", {
        level: "info",
        title: "Router 会话已轮换",
        text: `${reason}，已开启新会话接续工作。`,
      });
      return true;
    } catch (error) {
      console.error("[kernel] Router 轮换失败", error);
      return false;
    } finally {
      this.rotating = false;
      void this.outboxDeliverer.deliver();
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
    this.routerWakes++;
    const run = busy ? (opts.steer ? router.steer(body) : router.followUp(body)) : router.prompt(body, { streamingBehavior: opts.steer ? "steer" : "followUp" });
    run.catch((error: unknown) => {
      const message = String((error as Error)?.message ?? error);
      console.error("[kernel] Router 运行失败：", message);
      this.o.bus.emit("router_error", { message });
      this.o.bus.emit("notification", { level: "urgent", title: "Router 运行失败", text: message });
      this.o.bus.emit("router", { busy: false });
    }).finally(() => {
      this.routerWakes--;
      void this.outboxDeliverer.deliver();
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
    return this.router ? toTranscript(this.router.messages, this.o.clock) : this.transcriptFromFile(this.o.state.get().router.sessionFile);
  }

  // ---------- 任务 ----------

  /** actor 是谁改的：模型经工具、人在页面，还是内核自己的事实性改动（默认）。 */
  async setTask(id: string, patch: TaskPatch, actor: Actor = "kernel", opts: { workerAllowDone?: boolean } = {}): Promise<Record<string, unknown>> {
    if (patch.status !== undefined && !STATUSES.includes(patch.status as Status)) {
      throw new Error(`status 只能是：${STATUSES.join(" / ")}`);
    }
    const path = taskPath(this.o.vault, id);
    const safe = scopedPath(this.o.vault, path);
    if (!existsSync(safe)) throw new Error(`找不到任务 ${id}`);
    const before = readNote(safe)?.meta;
    if (!before) throw new Error(`找不到有效的任务 ${id}`);
    if (actor === "router") this.outboxDeliverer.checkTerminalRevision(id, before);
    if (actor === "worker") {
      if (patch.status === "dropped") {
        throw new Error("Worker 不能直接取消任务（dropped）；请在任务笔记写明原因，由 Router 或人决定。");
      }
      if (patch.status === "done" && !opts.workerAllowDone && !taskAllowsWorkerDone(this.o.vault, id)) {
        throw new Error("默认禁止 Worker 直接将任务置为 done；请保留产物并在任务笔记写明结论，等待验收。");
      }
    }
    if (patch.blocked_by) {
      // 只校验取值：在等的必须是别的、真实存在的任务。该不该等是模型的判断。
      for (const blocker of patch.blocked_by) {
        if (blocker === id) throw new Error(`任务不能等它自己：${id}`);
        if (!existsSync(taskPath(this.o.vault, blocker))) throw new Error(`找不到任务 ${blocker}`);
      }
    }
    const clean: Record<string, unknown> = { ...patch, updated: this.o.clock.stamp() };
    if (actor !== "kernel" && Object.keys(patch).some((k) => !BOOKKEEPING_FIELDS.has(k) && patch[k as keyof TaskPatch] !== undefined)) clean.task_revision = crypto.randomUUID();
    for (const k of Object.keys(clean)) if (clean[k] === undefined) delete clean[k];
    const next = this.writeTaskPatch(id, path, safe, clean, patch, actor, before);
    if (actor === "router") this.outboxDeliverer.updateTerminalRevision(id, next);
    // Router 或人把任务置为 blocked / dropped 时，自动中止/取消该任务的活跃派工，且新修订会阻止终态投影覆盖目标状态。
    if (actor !== "worker" && actor !== "kernel" && (patch.status === "blocked" || patch.status === "dropped")) {
      const stopReason = patch.status === "blocked"
        ? (actor === "router" ? "任务已置为受阻，中止执行" : "人将任务置为受阻")
        : (actor === "router" ? "任务已取消，中止执行" : "人取消了任务");
      const childStopReason = `父任务 ${id} 已取消，中止执行`;
      this.o.state.update((s) => {
        for (const a of s.assignments) {
          if (a.status !== "queued") continue;
          if (a.taskId === id) {
            a.status = "aborted";
            a.endedAt = this.o.clock.stamp();
            a.reason = stopReason;
          } else if (patch.status === "dropped" && isDescendantOf(this.o.vault, a.taskId, id)) {
            a.status = "aborted";
            a.endedAt = this.o.clock.stamp();
            a.reason = childStopReason;
          }
        }
      });
      for (const run of [...this.workers.values()]) {
        if (run.abortReason) continue;
        if (run.assignment.taskId === id) {
          run.abortReason = stopReason;
          run.failureReason = "aborted";
          this.o.audit.add(actor, "worker.abort", { taskId: id, assignmentId: run.assignment.id, viaStatus: patch.status });
          run.session?.abort().catch(() => {});
        } else if (patch.status === "dropped" && isDescendantOf(this.o.vault, run.assignment.taskId, id)) {
          run.abortReason = childStopReason;
          run.failureReason = "aborted";
          this.o.audit.add(actor, "worker.abort", { taskId: run.assignment.taskId, assignmentId: run.assignment.id, viaParentStatus: "dropped", parentId: id });
          run.session?.abort().catch(() => {});
        }
      }
    }
    // 父任务进入 done / dropped 终态时，自动停用绑定到该任务的定时日程，避免监控日程继续空转唤醒。
    if (actor !== "worker" && actor !== "kernel" && (patch.status === "done" || patch.status === "dropped")) {
      this.o.onTaskResolved?.(id, patch.status, actor);
    }
    // 等它的任务只关心这个任务的状态；它自己只关心状态和在等谁。其余改动不必扫一遍任务目录。
    if (patch.status !== undefined || patch.blocked_by !== undefined) this.notesChanged(id);
    return next;
  }

  private writeTaskPatch(id: string, path: string, safe: string, patch: Record<string, unknown>, audited: TaskPatch, actor: Actor, before?: Record<string, unknown>): Record<string, unknown> {
    const next = writeMeta(safe, patch).meta;
    this.o.audit.noteSelfWrite(path);
    this.o.bus.emit("task", { id, meta: next });
    this.auditTaskPatch(actor, id, audited, before, next);
    return next;
  }

  /** 任务笔记的一次改动进审计：改了状态就记前后状态，其余只记改了哪些字段。字段的值与正文不进审计。 */
  private auditTaskPatch(actor: Actor, id: string, patch: TaskPatch, before: Record<string, unknown> | undefined, after: Record<string, unknown>): void {
    const keys = Object.keys(patch).filter((key) => !BOOKKEEPING_FIELDS.has(key) && key !== "status");
    if (patch.status !== undefined) {
      this.o.audit.add(actor, "task.status", { taskId: id, from: String(before?.status ?? ""), to: String(after.status ?? "") });
    }
    if (keys.length) this.o.audit.add(actor, "task.update", { taskId: id, keys });
  }

  /** 新建任务笔记（可供人或 Router 调用）。allowWorkerDone 仅在 actor === "human" 时生效。 */
  async createTask(
    input: {
      title: string;
      instructions?: string;
      status?: string;
      priority?: string;
      planned?: string;
      role?: string;
      tags?: string[];
      parent?: string;
      blockedBy?: string[];
      source?: string;
      sourceId?: string;
      body?: string;
      allowWorkerDone?: boolean;
    },
    actor: Actor = "human",
  ): Promise<Note> {
    const { vault, clock } = this.o;
    const title = input.title?.trim();
    if (!title) throw new Error("请填写任务标题");
    const status = input.status ?? "ready";
    if (!STATUSES.includes(status as Status)) throw new Error(`status 只能是：${STATUSES.join(" / ")}`);
    const parent = input.parent?.trim() || undefined;
    if (parent) {
      const parentNote = safeFindNote(vault, parent);
      if (!parentNote) throw new Error(`找不到父任务 ${parent}`);
      if (actor === "router" && RESOLVED.has(String(parentNote.meta.status ?? ""))) {
        throw new Error(`父任务 ${parent} 已结束（${String(parentNote.meta.status)}），不能再挂载新子任务`);
      }
    }
    const role = input.role?.trim() || undefined;
    if (role) {
      if (role === "router" || role === "base" || !this.roles.has(role)) throw new Error(`角色「${role}」不可用于任务`);
    }
    const blockedBy = input.blockedBy?.map((x) => x.trim()).filter(Boolean);
    if (blockedBy?.length) {
      for (const blocker of blockedBy) {
        if (!safeFindNote(vault, blocker)) throw new Error(`找不到任务 ${blocker}`);
      }
    }

    const date = clock.compact();
    const taskDir = scopedPath(vault, join(vault, TASKS_DIR));
    const ids = listNotes(taskDir)
      .map((n) => n.name.match(/^[A-Z]-(\d{8})-(\d+)\.md$/))
      .filter((m): m is RegExpMatchArray => !!m && m[1] === date)
      .map((m) => Number(m[2]));
    const id = `T-${date}-${String((ids.length ? Math.max(...ids) : 0) + 1).padStart(2, "0")}`;
    const stamp = clock.stamp();
    const notePath = scopedPath(vault, taskPath(vault, id));
    const meta: Record<string, unknown> = {
      type: "task",
      id,
      title,
      status,
      priority: input.priority ?? "normal",
      created: stamp,
      updated: stamp,
    };
    if (input.planned?.trim()) meta.planned = input.planned.trim();
    if (role) meta.role = role;
    if (parent) meta.parent = parent;
    if (input.tags?.length) meta.tags = input.tags.filter((t) => typeof t === "string" && t.trim()).map((t) => t.trim());
    if (blockedBy?.length) meta.blocked_by = blockedBy;
    if (input.source?.trim()) meta.source = input.source.trim();
    if (input.sourceId?.trim()) meta.source_id = input.sourceId.trim();
    if (actor === "human" && input.allowWorkerDone === true) meta.allow_worker_done = true;
    createNote(notePath, meta, input.body ? `## 摘要\n\n${input.body}` : "## 摘要\n");
    if (input.instructions) appendUnderHeading(notePath, "## 派工指令", `${stamp} ${actor === "human" ? "人下达" : "Router 下达"}\n${input.instructions}`);
    const note = findNote(vault, id)!;
    this.o.audit.noteSelfWrite(notePath);
    this.o.audit.add(actor, "task.create", {
      taskId: id,
      status: String(note.meta.status),
      ...(parent ? { parent } : {}),
      ...(role ? { role } : {}),
      title: snippet(title, 80),
    });
    this.o.bus.emit("task", { id, meta: note.meta });
    return note;
  }

  /** Router 专用建任务入口：限定非终态初始状态，并按 (source, source_id) 幂等去重。 */
  async createTaskForModel(input: CreateTaskToolInput): Promise<CreateTaskToolResult> {
    const status = input.status?.trim() || "candidate";
    if (!["candidate", "ready", "blocked"].includes(status)) {
      throw new Error("create_task 初始状态只能是 candidate / ready / blocked");
    }
    const source = input.source?.trim();
    const sourceId = input.sourceId?.trim();
    if (source && sourceId) {
      const existing = listNotes(join(this.o.vault, TASKS_DIR)).find(
        (n) => String(n.meta.source ?? "") === source && String(n.meta.source_id ?? "") === sourceId,
      );
      if (existing) {
        return { id: String(existing.meta.id ?? taskIdOf(existing)), status: String(existing.meta.status ?? ""), created: false };
      }
    }
    const note = await this.createTask(
      {
        title: input.title,
        status,
        priority: input.priority,
        planned: input.planned,
        role: input.role,
        tags: input.tags,
        parent: input.parent,
        blockedBy: input.blockedBy,
        body: input.body,
        source,
        sourceId,
      },
      "router",
    );
    return { id: String(note.meta.id), status: String(note.meta.status), created: true };
  }

  /** Router 经由 schedule 工具维护定时日程。 */
  async manageSchedule(req: ScheduleToolRequest, actor: Actor = "router"): Promise<Record<string, unknown>> {
    if (!this.o.manageSchedule) throw new Error("调度器未启用，无法修改日程");
    return this.o.manageSchedule(req, actor);
  }

  // ---------- 任务之间的阻塞 ----------

  /** 某个任务笔记变了（经 set_task，或人在 Obsidian 里改）：重新看看它自己、以及等它的任务，还有没有在等的。 */
  private notesChanged(taskId: string): void {
    this.unblockIfReady(taskId);
    for (const id of dependentTaskIds(this.o.vault, taskId)) this.unblockIfReady(id);
  }

  /** 启动时扫一遍：内核不在的时候，可能有任务等的任务已经结束了（人在 Obsidian 里改的）。 */
  private scanBlocked(): void {
    for (const id of blockedTaskIds(this.o.vault)) this.unblockIfReady(id);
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
    if (this.wake(`[解除] 任务 ${taskId} 等的任务都结束了：${waited}。请读任务笔记，按 runbook 决定是否分派。`)) {
      this.setTask(taskId, { blocked_by: null }).catch((error: unknown) => console.error("[kernel] 清除 blocked_by 失败", error));
    }
  }

  // ---------- 派工 ----------

  /** actor 是谁派的：Router 经工具，或人在页面上。 */
  async dispatch(id: string, opts: { instructions: string; role?: string; fresh?: boolean }, actor: Actor = "kernel"): Promise<DispatchResult> {
    const { vault, state, clock } = this.o;
    const taskFile = scopedPath(vault, taskPath(vault, id));
    const note = readNote(taskFile);
    if (!note) throw new Error(`找不到任务 ${id}`);
    if (actor === "router") {
      this.outboxDeliverer.checkTerminalRevision(id, note.meta);
      if (RESOLVED.has(String(note.meta.status))) throw new Error("任务已经完成或取消；请由人明确重新打开后再派工");
    }
    const active = state.get().assignments.find((a) => a.taskId === id && (a.status === "queued" || a.status === "running"));
    if (active) return { status: active.status, assignmentId: active.id };
    const role = opts.role ?? (typeof note.meta.role === "string" && note.meta.role ? note.meta.role : undefined) ?? DEFAULT_ROLE;
    if (role === "router" || role === "base" || !this.roles.has(role)) throw new Error(`角色「${role}」不可派工`);
    this.roles.compile(role, this.defaults());

    const assignment: Assignment = { id: `A-${shortId()}`, taskId: id, role, status: "queued", createdAt: clock.stamp(), queuedRevision: taskRevision(note.meta) };
    appendUnderHeading(note.path, "## 派工指令", `${assignment.createdAt} 派给 ${role}\n${opts.instructions.trim()}`);
    this.o.audit.noteSelfWrite(note.path);
    // 派工指令是给 Worker 的 prompt，不进日志；只记派给了谁。
    this.o.audit.add(actor, "task.dispatch", { taskId: id, role, fresh: opts.fresh === true, assignmentId: assignment.id });
    state.update((s) => {
      s.assignments.push(assignment);
    });
    const now = Date.now();
    this.queued.set(assignment.id, { assignment, startedAt: now, lastEvent: now, timers: [], usage: zeroUsage(), instructions: opts.instructions, fresh: opts.fresh });
    this.o.bus.emit("assignment", assignment);
    this.pump();
    return { status: assignment.status, assignmentId: assignment.id };
  }

  private pump(): void {
    for (const a of this.o.state.get().assignments.filter((x) => x.status === "queued")) {
      if (this.workers.size >= this.o.maxWorkers) break;
      // 兼容旧账本里可能已有的重复队列项，只允许同一任务运行一个 Worker。
      if ([...this.workers.values()].some((w) => w.assignment.taskId === a.taskId)) continue;
      const run = this.queued.get(a.id);
      this.queued.delete(a.id);
      try {
        this.launch(a, run);
      } catch (error) {
        this.outboxDeliverer.settleEntry({ assignmentId: a.id, taskId: a.taskId, outcome: "failed", failureReason: "error", reason: String(error), version: 1, endedAt: this.o.clock.stamp() });
        void this.outboxDeliverer.deliver();
      }
    }
  }

  private launch(assignment: Assignment, prepared?: WorkerRun): void {
    const { vault, clock, state, bus } = this.o;
    const task = readNote(scopedPath(vault, taskPath(vault, assignment.taskId)));
    if (!task || (assignment.queuedRevision !== undefined && taskRevision(task.meta) !== assignment.queuedRevision)) {
      assignment.status = "aborted";
      assignment.endedAt = clock.stamp();
      assignment.reason = "任务在排队期间已更改或移除，未启动";
      state.update(() => {});
      bus.emit("assignment", assignment);
      this.o.audit.add("kernel", "worker.skipped", { taskId: assignment.taskId, assignmentId: assignment.id });
      return;
    }
    const trusted = this.o.trustedRoles?.includes(assignment.role) === true;
    const compiled = this.roles.compile(assignment.role, this.defaults());
    const role = trusted ? compiled : restrictedRole(compiled);
    const cwd = artifactDir(vault, assignment.taskId);
    mkdirSync(scopedPath(vault, cwd), { recursive: true });

    const previous = prepared?.fresh ? undefined : [...state.get().assignments].reverse().find((a) => a.taskId === assignment.taskId && a.id !== assignment.id && a.sessionFile);
    const previousFile = previous?.sessionFile;
    // 恢复门控：续会话前先验证真的能打开。打不开就明说连续性中断、换新会话，
    // 并把坏文件标进毒名单；毒名单里的不再重试，也不再重复报。
    let sessionManager: SessionManager;
    let continuity = true;
    if (!previousFile || !existsSync(previousFile) || (!trusted && previous?.permissionProfile !== "restricted")) {
      continuity = !previousFile;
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
    const now = Date.now();
    const run: WorkerRun = prepared ?? { assignment, startedAt: now, lastEvent: now, timers: [], usage: zeroUsage(), instructions: "见任务笔记的「派工指令」小节。" };
    run.assignment = assignment;
    run.startedAt = now;
    run.lastEvent = now;
    this.workers.set(assignment.id, run);
    state.update(() => {});

    const guard = createAuditedGuard(this.o, "worker", assignment.taskId, cwd, trusted);
    assignment.permissionProfile = trusted ? "trusted" : "restricted";
    this.host
      .open({
        role,
        cwd,
        tools: makeTools(this, { taskId: assignment.taskId, setTask: async (id, patch) => {
          const note = readNote(scopedPath(vault, taskPath(vault, id)));
          if (!this.workers.has(assignment.id) || !note || taskRevision(note.meta) !== assignment.taskRevision) throw new Error("任务已被修改，请保留产物，由人或 Router 决定后续");
          const next = await this.setTask(id, patch, "worker", { workerAllowDone: role.allowDone || taskAllowsWorkerDone(this.o.vault, id) });
          if (patch.status === "done") run.completedByWorker = true;
          assignment.taskRevision = taskRevision(next);
          state.update(() => {});
          return next;
        } }),
        guard,
        files: createFilePolicy(vault, "worker", assignment.taskId, cwd, trusted),
        sessionManager,
        onEvent: (event) => this.handleSessionEvent("worker", assignment.id, event),
      })
      .then(async (session) => {
        if (this.stopped) { session.dispose(); return; }
        run.session = session;
        if (run.abortReason) { this.finish(run, "failed"); return; }
        const before = readNote(scopedPath(vault, taskPath(vault, assignment.taskId)));
        if (!before || (assignment.queuedRevision !== undefined && taskRevision(before.meta) !== assignment.queuedRevision)) {
          this.finish(run, "failed", "任务在会话启动期间已变更，未执行");
          return;
        }
        const { failure_reason: _failure, ...intent } = before.meta;
        assignment.taskRevision = taskRevision({ ...intent, status: "running", role: role.name });
        assignment.sessionFile = session.sessionFile;
        state.update(() => {});
        await this.setTask(assignment.taskId, { status: "running", role: role.name, failure_reason: null });
        this.armTimers(run, role);
        bus.emit("assignment", assignment);
        const turnStart = session.messages.length;
        await session.prompt(this.workerPrompt(before, cwd, run.instructions, continuity));
        const issue = sessionIssue(session, turnStart);
        this.finish(run, issue ? "failed" : "done", issue);
      })
      .catch((error: unknown) => {
        this.finish(run, "failed", String((error as Error)?.message ?? error));
      });
  }

  private workerPrompt(task: Note, cwd: string, instructions: string, continuity: boolean): string {
    const m = task.meta;
    const lines = [`你负责任务 ${task.name.replace(/\.md$/, "")}：${String(m.title ?? "")}`, "", `- 任务笔记：${task.path}`, `- 工作目录（产物写在这里）：${cwd}`];
    if (m.source) lines.push(`- 来源：${String(m.source)}${m.source_id ? ` / ${String(m.source_id)}` : ""}${m.source_url ? ` / ${String(m.source_url)}` : ""}`);
    if (!continuity) {
      lines.push("", "注意：你上一次的会话文件无法恢复，这次是全新会话，没有之前的对话上下文。任务笔记里留有此前的过程记录，请先读它再继续。");
    }
    lines.push("", "派工指令：", instructions.trim());
    return lines.join("\n");
  }

  /** 按墙钟检查 Worker 超时与停滞：系统休眠期间单调时钟不走，唤醒后由轮询立即补判。 */
  private checkWorkerTimers(run: WorkerRun, role: CompiledRole, now = Date.now()): void {
    if (run.abortReason || !this.workers.has(run.assignment.id)) return;
    if (now - run.startedAt >= role.maxMinutes * 60_000) {
      run.abortReason = `超过 ${role.maxMinutes} 分钟`;
      run.failureReason = "timeout";
      run.session?.abort().catch(() => {});
      return;
    }
    if (now - run.lastEvent > STALL_MINUTES * 60_000) {
      run.abortReason = `${STALL_MINUTES} 分钟没有任何活动`;
      run.failureReason = "stall";
      run.session?.abort().catch(() => {});
    }
  }

  private armTimers(run: WorkerRun, role: CompiledRole): void {
    const deadlineMs = Math.max(0, role.maxMinutes * 60_000);
    const deadlineTimer = setTimeout(() => this.checkWorkerTimers(run, role), Math.min(deadlineMs, MAX_TIMER_DELAY_MS));
    deadlineTimer.unref();
    const ticker = setInterval(() => this.checkWorkerTimers(run, role), WORKER_TIMER_TICK_MS);
    ticker.unref();
    run.timers.push(deadlineTimer, ticker);
  }

  private finish(run: WorkerRun, outcome: "done" | "failed", reason?: string): void {
    const a = run.assignment;
    if (this.stopped || !this.workers.has(a.id)) return;
    this.workers.delete(a.id);
    for (const t of run.timers) {
      clearTimeout(t);
      clearInterval(t);
    }
    const text = run.session?.getLastAssistantText();
    run.session?.dispose();
    if (run.abortReason) outcome = "failed";
    const failureReason = outcome === "failed" ? (run.failureReason ?? "error") : undefined;
    const pendingDecision = run.waitingDecisionId
      ? this.o.state.get().decisions.find((d) => d.id === run.waitingDecisionId && d.status === "pending")
      : undefined;
    // Worker 失败/被中止时取消本次挂起的问题；正常结束且问题仍待答，则转入受阻并释放槽位。
    if (outcome === "failed" && pendingDecision) {
      this.decisions.cancel(pendingDecision.id);
    }
    const waitingForDecision = outcome === "done" && pendingDecision ? pendingDecision.id : undefined;
    // 终态先落 outbox：从这里起无论进程死在哪一步，这条汇报都能补送。
    const entry: OutboxEntry = {
      assignmentId: a.id,
      taskId: a.taskId,
      outcome,
      reason: waitingForDecision ? "等待回答问题" : (run.abortReason ?? reason),
      failureReason,
      lastText: text?.slice(0, 2000),
      usage: hasUsage(run.usage) ? run.usage : undefined,
      endedAt: this.o.clock.stamp(),
      taskRevision: a.taskRevision,
      ...(waitingForDecision ? { waitingForDecision } : {}),
      ...(outcome === "done" && !waitingForDecision && run.completedByWorker ? { completedByWorker: true } : {}),
      version: 1,
    };
    this.outboxDeliverer.settleEntry(entry);
    // 等待人工回答的挂起态已将任务投影为 blocked，不作为待验收唤醒 Router；直接清理 outbox。
    if (waitingForDecision && !this.outboxDeliverer.hasPendingWriteRetry(a.id)) {
      removeOutboxEntry(this.o.home, a.id);
    }
    this.o.audit.add("kernel", "worker.end", {
      taskId: a.taskId, assignmentId: a.id, outcome, failureReason,
      ...(waitingForDecision ? { waitingForDecision } : {}),
      ...(entry.usage ? { tokens: { input: entry.usage.input, output: entry.usage.output } } : {}),
    });
    this.pump();
    if (!waitingForDecision) void this.outboxDeliverer.deliver(a.id);
  }

  private deliverOutbox(freshId?: string): Promise<void> {
    return this.outboxDeliverer.deliver(freshId);
  }

  /** 中止某个任务在跑的 Worker。入口只有页面，所以记在人名下。 */
  abortTask(taskId: string): boolean {
    const run = [...this.workers.values()].find((w) => w.assignment.taskId === taskId);
    if (!run) return false;
    run.abortReason = "人手动停止";
    run.failureReason = "aborted";
    this.o.audit.add("human", "worker.abort", { taskId, assignmentId: run.assignment.id });
    run.session?.abort().catch(() => {});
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
    if (run?.session) return toTranscript(run.session.messages, this.o.clock);
    const file = [...this.o.state.get().assignments].reverse().find((a) => a.taskId === taskId && a.sessionFile)?.sessionFile;
    return this.transcriptFromFile(file);
  }

  private transcriptFromFile(file: string | undefined): TranscriptItem[] {
    return toTranscript(readSessionMessages(file), this.o.clock);
  }

  // ---------- 问人 ----------

  ask(req: AskRequest, owner = "router"): Promise<AskResult> {
    return this.decisions.ask(req, owner);
  }

  answer(id: string, answer: unknown): Decision {
    return this.decisions.answer(id, answer);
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
    const runningIds = new Set(running.map((w) => w.taskId));
    const childStats = new Map<string, { total: number; running: number; done: number; review: number; failed: number; blocked: number }>();
    for (const n of notes) {
      const parentId = typeof n.meta.parent === "string" && n.meta.parent.trim() ? n.meta.parent.trim() : undefined;
      if (!parentId) continue;
      const stat = childStats.get(parentId) ?? { total: 0, running: 0, done: 0, review: 0, failed: 0, blocked: 0 };
      const id = String(n.meta.id ?? taskIdOf(n));
      const st = String(n.meta.status ?? "");
      stat.total++;
      if (runningIds.has(id) || st === "running") stat.running++;
      if (st === "done") stat.done++;
      if (st === "review") stat.review++;
      if (st === "failed") stat.failed++;
      if (st === "blocked") stat.blocked++;
      childStats.set(parentId, stat);
    }
    const openTasks = notes
      .filter((n) => !["done", "dropped", "candidate"].includes(String(n.meta.status)))
      .map((n) => {
        const id = String(n.meta.id ?? taskIdOf(n));
        const blockers = idList(n.meta.blocked_by);
        const parent = typeof n.meta.parent === "string" && n.meta.parent.trim() ? n.meta.parent.trim() : undefined;
        const subtasks = childStats.get(id);
        return {
          id,
          title: n.meta.title,
          status: n.meta.status,
          role: n.meta.role,
          priority: n.meta.priority,
          planned: n.meta.planned,
          ...(parent ? { parent } : {}),
          ...(subtasks ? { subtasks } : {}),
          ...(blockers.length ? { blockedBy: blockers } : {}),
        };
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

  /** 当前 Router 会话的上下文占用；只读，给对话页的上下文视图用。 */
  routerContextUsage(): ContextUsageView | undefined {
    return this.router ? sessionContextUsage(this.router) : undefined;
  }

  /** 人按下停止：只中止当前这一轮，不动会话本身。返回是否真的有一轮在跑。 */
  abortRouter(): boolean {
    const router = this.router;
    if (!router || !router.isStreaming) return false;
    this.o.audit.add("human", "router.abort");
    void router.abort().catch(() => {});
    return true;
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

  private activeAssignmentTaskIds(): Set<string> {
    return new Set(this.o.state.get().assignments.filter(a => a.status === "running" || a.status === "queued").map(a => a.taskId));
  }

  previewTaskArchive(olderThanDays: number, now = Date.now()): string[] {
    return planTaskArchive(this.o.vault, this.o.clock, olderThanDays, this.activeAssignmentTaskIds(), now).map(task => task.id);
  }

  /** 将超过 olderThanDays 天的已完成/已取消任务移入 60-Archive/。 */
  archiveTasks(olderThanDays = 30, actor: Actor = "human", confirm?: (ids: string[]) => void): string[] {
    const plan = planTaskArchive(this.o.vault, this.o.clock, olderThanDays, this.activeAssignmentTaskIds());
    confirm?.(plan.map(task => task.id));
    const archived = moveTaskArchive(plan);
    if (archived.length) {
      for (const id of archived) this.o.audit.noteSelfWrite(taskPath(this.o.vault, id));
      this.o.audit.add(actor, "tasks.archive", { count: archived.length, olderThanDays });
      this.o.bus.emit("tasks", undefined);
      this.o.bus.emit("state", undefined);
    }
    return archived;
  }

  rolesList(): { name: string; description?: string }[] {
    return this.roles.list();
  }

  roleDetails(): RoleDetail[] {
    this.roles.load();
    const trusted = new Set(this.o.trustedRoles ?? []);
    return this.roles.listDetails(this.defaults(), trusted);
  }

  setTrustedRoles(roles: readonly string[]): void {
    this.o.trustedRoles = [...roles];
    this.o.bus.emit("roles", undefined);
    this.o.bus.emit("state", undefined);
  }

  availableSkills(): AvailableSkill[] {
    return this.roles.availableSkills();
  }

  saveRole(input: RoleSaveInput): RoleDetail {
    const trusted = new Set(this.o.trustedRoles ?? []);
    const { detail, path } = this.roles.save(input, this.defaults(), trusted);
    this.o.audit.noteSelfWrite(path);
    this.o.audit.add("human", "role.save", { role: detail.name });
    this.o.bus.emit("roles", undefined);
    this.o.bus.emit("state", undefined);
    return detail;
  }

  editRoleText(name: string, description: string, body: string): void {
    const path = this.roles.editText(name, description, body);
    this.o.audit.noteSelfWrite(path);
    this.o.audit.add("human", "role.save", { role: name });
    this.o.bus.emit("roles", undefined);
    this.o.bus.emit("state", undefined);
  }

  deleteRole(name: string): void {
    const path = this.roles.remove(name);
    this.o.audit.noteSelfWrite(path);
    this.o.audit.add("human", "role.delete", { role: name });
    this.o.bus.emit("roles", undefined);
    this.o.bus.emit("state", undefined);
  }

  /** Router 会话可用的 `/` 命令（pi SDK 自动发现），给对话页的浮层用。 */
  routerCommands(): { name: string; description?: string; argumentHint?: string; source: "prompt" | "skill" }[] {
    return this.router ? sessionCommands(this.router) : [];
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

  /** 同步返回当前在跑的 Worker 摘要，供 TUI 顶栏与任务面板快速读取。 */
  activeWorkers(): { assignmentId: string; taskId: string; role: string; startedAt?: string }[] {
    return [...this.workers.values()].map((w) => ({
      assignmentId: w.assignment.id,
      taskId: w.assignment.taskId,
      role: w.assignment.role,
      startedAt: w.assignment.startedAt,
    }));
  }

  /** 给 Router 会话换模型；只影响这个会话，不改角色文件。忙时换模型交给下一轮生效。 */
  async setRouterModel(ref: string): Promise<void> {
    if (!this.router) throw new Error("Router 还没有起来");
    const model = await this.host.resolveModel(ref);
    await this.router.setModel(model);
    this.o.bus.emit("router", { busy: this.isRouterBusy() });
  }

  async modelLabel(): Promise<string | undefined> {
    try {
      // 会话在跑就如实取会话当前生效的模型；否则取角色默认。
      const live = this.router?.model;
      if (live) {
        const provider = (live as unknown as { provider?: { id?: string } | string }).provider;
        const providerId = typeof provider === "string" ? provider : (provider?.id ?? "unknown");
        if (!live.id || (providerId === "unknown" && live.id === "unknown")) return undefined;
        return `${providerId}/${live.id}`;
      }
      return await this.host.modelLabel(this.roles.compile("router", this.defaults()).model);
    } catch {
      return undefined;
    }
  }

  // ---------- 守卫 ----------

  // ---------- 事件与恢复 ----------

  private handleSessionEvent(who: "router" | "worker", assignmentId: string | undefined, event: Parameters<typeof forwardSessionEvent>[3]): void {
    forwardSessionEvent(
      {
        bus: this.o.bus,
        audit: this.o.audit,
        addRouterUsage: (usage) => {
          this.routerUsage = addUsage(this.routerUsage, usage);
        },
        getWorker: (id) => this.workers.get(id),
        onRouterSettled: () => {
          void this.reopenRouterIfIdle().then(() => this.maybeRotateRouter());
        },
      },
      who,
      assignmentId,
      event,
    );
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
          } else if (name === "prompts" || name.startsWith("prompts/")) {
            // 命令模板在会话打开时加载：改了就等空闲重开，让 `/` 菜单跟上 vault。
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
    this.decisions.recover();
    const outbox = listOutboxEntries(this.o.home);
    for (const entry of outbox) {
      try { this.outboxDeliverer.projectTerminal(entry); }
      catch (error) {
        this.o.audit.add("kernel", "outbox.project_failed", { assignmentId: entry.assignmentId, taskId: entry.taskId });
        console.error("[kernel] 终态暂未完成对账：", (error as NodeJS.ErrnoException).code ?? "projection error");
      }
    }
    const terminalIds = new Set(outbox.map((entry) => entry.assignmentId));
    const interrupted = this.o.state.get().assignments.filter((a) => !terminalIds.has(a.id) && (a.status === "running" || a.status === "queued"));
    if (!interrupted.length) return;
    const interruptedTaskIds = new Set(interrupted.map((a) => a.taskId));
    const resumable = new Set<string>();
    const reason = "内核重启时被打断";
    for (const a of interrupted) {
      a.status = "failed";
      a.reason = reason;
      a.failureReason = "interrupted";
      a.endedAt = this.o.clock.stamp();
      const note = safeFindNote(this.o.vault, a.taskId);
      const expected = a.taskRevision ?? a.queuedRevision;
      if (note && (expected ? expected === taskRevision(note.meta) : ["ready", "running"].includes(String(note.meta.status)))) {
        resumable.add(a.taskId);
        this.setTask(a.taskId, { status: "failed", failure_reason: "interrupted" }).catch((error: unknown) => console.error("[kernel] 重启对账失败", error));
      }
    }
    // 清理重启前未走到 blocked 收尾的已死 Worker 遗留 pending 提问；已正常进入 blocked 的保留。
    for (const d of [...this.o.state.get().decisions]) {
      if (d.status !== "pending" || !d.taskId || !interruptedTaskIds.has(d.taskId)) continue;
      const note = safeFindNote(this.o.vault, d.taskId);
      if (String(note?.meta.status ?? "") !== "blocked") {
        this.decisions.cancel(d.id);
      }
    }
    this.o.state.update(() => {});
    this.o.audit.add("kernel", "kernel.recover", { tasks: [...interruptedTaskIds] });
    if (resumable.size) this.wake(`[恢复] 内核重启过，这些任务的 Worker 被打断了：${[...resumable].join("、")}。请按 runbook 决定是否重派。`);
  }
}
