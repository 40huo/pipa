import { Type, type Static } from "typebox";
import type { Actor } from "./audit.ts";
import type { ToolDefinition } from "./host.ts";
import type { Decision } from "./state.ts";

export interface TaskPatch {
  status?: string;
  title?: string;
  priority?: string;
  planned?: string;
  role?: string;
  tags?: string[];
  /** Worker 失败的结构化原因（timeout/stall/aborted/error/interrupted）。内核在置 failed 时写、重派时清；模型不设它。 */
  failure_reason?: string | null;
  /** 在等哪些任务先完成。它们都到 done / dropped 时内核叫 Router 一声并清掉这个字段。 */
  blocked_by?: string[] | null;
  /** 这个任务累计的用量（各次 Worker 尝试相加）。内核在 Worker 结束时写；模型不设它。 */
  tokens?: Record<string, number>;
  /** 仅由人显式授权（App / Vault），允许 Worker 直接将此任务（及其子任务）置为 done；不暴露给模型工具。 */
  allow_worker_done?: boolean | null;
}

export interface CreateTaskToolInput {
  title: string;
  status?: string;
  priority?: string;
  planned?: string;
  role?: string;
  tags?: string[];
  parent?: string;
  blockedBy?: string[];
  body?: string;
  source?: string;
  sourceId?: string;
}

export interface CreateTaskToolResult {
  id: string;
  status: string;
  created: boolean;
}

export interface ScheduleToolRequest {
  action: "upsert" | "toggle" | "remove";
  id: string;
  label?: string;
  kind?: "at" | "every" | "cron" | "idle";
  at?: string;
  afterMinutes?: number;
  every?: string;
  cron?: string;
  idleWindows?: string[];
  window?: string;
  startAt?: string;
  endAt?: string;
  catchUp?: string;
  taskId?: string;
  wake?: string;
  disabled?: boolean;
}

export interface AskRequest {
  question: string;
  options?: string[];
  multi?: boolean;
  kind?: Decision["kind"];
  taskId?: string;
  level?: Decision["level"];
  timeoutMinutes?: number;
}

export type AskResult =
  | { pending: true; decisionId: string; timeoutAt?: string }
  | { answered: false; reason: "cancelled" };

export interface NotifyRequest {
  text: string;
  title?: string;
  level?: Decision["level"];
  taskId?: string;
}

export interface DispatchResult {
  status: string;
  assignmentId: string;
}

/** 内核暴露给模型的全部能力。客户端与模型走同一批函数。 */
export interface KernelApi {
  createTaskForModel(input: CreateTaskToolInput): Promise<CreateTaskToolResult>;
  /** actor 是谁做的，审计用；省略时内核记在自己名下。 */
  setTask(id: string, patch: TaskPatch, actor?: Actor): Promise<Record<string, unknown>>;
  dispatch(id: string, opts: { instructions: string; role?: string; fresh?: boolean }, actor?: Actor): Promise<DispatchResult>;
  manageSchedule(req: ScheduleToolRequest, actor?: Actor): Promise<Record<string, unknown>>;
  ask(req: AskRequest, owner?: string): Promise<AskResult>;
  notify(req: NotifyRequest): void;
  status(): Promise<Record<string, unknown>>;
}

async function run(fn: () => Promise<unknown>) {
  try {
    return { content: [{ type: "text" as const, text: JSON.stringify(await fn(), null, 1) }], details: {} };
  } catch (error) {
    return { content: [{ type: "text" as const, text: `出错：${(error as Error).message}` }], details: {}, isError: true };
  }
}

const CreateTaskParams = Type.Object({
  title: Type.String({ description: "任务标题" }),
  status: Type.Optional(Type.String({ description: "初始状态：candidate（默认）| ready | blocked" })),
  priority: Type.Optional(Type.String({ description: "high | normal | low" })),
  planned: Type.Optional(Type.String({ description: "计划做的日期，YYYY-MM-DD" })),
  role: Type.Optional(Type.String({ description: "指定执行角色名（可在系统提示词角色列表中选择，如金融分析/采集角色）" })),
  tags: Type.Optional(Type.Array(Type.String())),
  parent: Type.Optional(Type.String({ description: "所属父任务 ID（创建子任务时填；创建后不可更改）" })),
  blocked_by: Type.Optional(Type.Array(Type.String(), { description: "阻塞它的任务 ID" })),
  body: Type.Optional(Type.String({ description: "初始任务说明、上下文或采集摘要（写入「摘要」小节）" })),
  source: Type.Optional(Type.String({ description: "外部来源标识（如 mail / dingtalk-todo），与 source_id 搭配用于幂等去重" })),
  source_id: Type.Optional(Type.String({ description: "外部条目唯一 ID；与 source 均存在且已有同源任务时直接返回旧任务不重复创建" })),
});
type CreateTaskInput = Static<typeof CreateTaskParams>;

const SetTaskParams = Type.Object({
  id: Type.String({ description: "任务 ID，例如 T-20261125-01" }),
  status: Type.Optional(Type.String({ description: "candidate | ready | running | review | waiting | done | blocked | failed | dropped。把运行中任务置为 blocked 或 dropped 会自动中止其 Worker" })),
  title: Type.Optional(Type.String()),
  priority: Type.Optional(Type.String({ description: "high | normal | low" })),
  planned: Type.Optional(Type.String({ description: "计划做的日期，YYYY-MM-DD" })),
  role: Type.Optional(Type.String({ description: "指定由哪个角色执行" })),
  tags: Type.Optional(Type.Array(Type.String())),
  blocked_by: Type.Optional(
    Type.Array(Type.String(), { description: "阻塞它的任务 ID。这些任务都到 done 或 dropped 之前不要派它；都结束后系统会叫你一声。传 [] 取消" }),
  ),
});
type SetTaskInput = Static<typeof SetTaskParams>;

const WorkerSetTaskParams = Type.Object({
  id: Type.String({ description: "自己的任务 ID" }),
  status: Type.Optional(Type.String({ description: "review | waiting | blocked | done（仅在人显式授权本任务/父任务/角色时允许 done；禁止 dropped）" })),
  tags: Type.Optional(Type.Array(Type.String())),
});
type WorkerSetTaskInput = Static<typeof WorkerSetTaskParams>;

const DispatchParams = Type.Object({
  id: Type.String({ description: "任务 ID" }),
  instructions: Type.String({ description: "给 Worker 的派工指令：要做什么、边界、产出什么" }),
  role: Type.Optional(Type.String({ description: "角色名；省略则用任务上记的角色，再不行用 generalist" })),
  fresh: Type.Optional(Type.Boolean({ description: "为 true 时不沿用该任务上一次的 Worker 会话，新开一个" })),
});
type DispatchInput = Static<typeof DispatchParams>;

const ScheduleParams = Type.Object({
  action: Type.Union([Type.Literal("upsert"), Type.Literal("toggle"), Type.Literal("remove")], {
    description: "upsert：新建或更新日程；toggle：启停日程；remove：删除日程",
  }),
  id: Type.String({ description: "日程唯一 ID（仅字母、数字、._-，如 btc-monitor）" }),
  label: Type.Optional(Type.String({ description: "展示名称" })),
  kind: Type.Optional(Type.Union([Type.Literal("at"), Type.Literal("every"), Type.Literal("cron"), Type.Literal("idle")], {
    description: "upsert 必填：at（一次性）| every（固定间隔）| cron（五段 cron）| idle（闲时）",
  })),
  at: Type.Optional(Type.String({ description: "kind=at：本地墙钟 YYYY-MM-DDTHH:mm[:ss]" })),
  after_minutes: Type.Optional(Type.Number({ description: "kind=at：相对当前时刻的延迟分钟数，提交时固化为绝对墙钟" })),
  every: Type.Optional(Type.String({ description: "kind=every：固定间隔，如 1h、30m（最小 1m）" })),
  cron: Type.Optional(Type.String({ description: "kind=cron：五段 cron，如 0 * * * *" })),
  idle_windows: Type.Optional(Type.Array(Type.String(), { description: "kind=idle：闲时窗口数组，如 [\"12:30-13:30\"]" })),
  window: Type.Optional(Type.String({ description: "每日允许触发的时间窗口，如 07:00-22:00" })),
  start_at: Type.Optional(Type.String({ description: "绝对生效起点（本地墙钟 YYYY-MM-DDTHH:mm[:ss]），早于此时刻不触发" })),
  end_at: Type.Optional(Type.String({ description: "绝对截止终点（本地墙钟 YYYY-MM-DDTHH:mm[:ss]），晚于此时刻自动停止触发" })),
  catch_up: Type.Optional(Type.String({ description: "补跑宽限，如 2h、30m 或 0（默认 2h）" })),
  task_id: Type.Optional(Type.String({ description: "关联的父任务 ID（如周期监控绑定的父任务）" })),
  wake: Type.Optional(Type.String({ description: "到点唤醒 Router 的提示语" })),
  disabled: Type.Optional(Type.Boolean({ description: "action=toggle 时必填：true 暂停，false 启用" })),
});
type ScheduleInput = Static<typeof ScheduleParams>;

const AskParams = Type.Object({
  question: Type.String({ description: "要问的事。一条只问一件事。" }),
  options: Type.Optional(Type.Array(Type.String(), { description: "可选的选项；有选项时客户端显示按钮" })),
  multi: Type.Optional(Type.Boolean({ description: "可多选。用于晨报筛选时设为 true，并把候选任务 ID 放进 options" })),
  kind: Type.Optional(Type.String({ description: "triage | question | feedback | other" })),
  task_id: Type.Optional(Type.String({ description: "关联的任务 ID" })),
  level: Type.Optional(Type.String({ description: "info | ask | urgent" })),
  timeout_minutes: Type.Optional(Type.Number({ description: "最多等多久；省略为 240 分钟" })),
});
type AskInput = Static<typeof AskParams>;

const NotifyParams = Type.Object({
  text: Type.String({ description: "通知正文，一两句话" }),
  title: Type.Optional(Type.String()),
  level: Type.Optional(Type.String({ description: "info | ask | urgent" })),
  task_id: Type.Optional(Type.String()),
});
type NotifyInput = Static<typeof NotifyParams>;

/**
 * 模型看到的全部自定义工具：唯一出口。
 * Router 恒带 7 个（create_task / set_task / dispatch / schedule / status / ask / notify）；
 * Worker 只拿到 3 个（set_task / ask / notify），且 set_task 钉死在自己的任务上并收窄字段。
 */
export function makeTools(api: KernelApi, opts: { taskId?: string; setTask?: (id: string, patch: TaskPatch) => Promise<Record<string, unknown>> } = {}): ToolDefinition[] {
  const own = (id: string) => {
    if (!opts.taskId) return id;
    if (id !== opts.taskId) throw new Error(`你只能改自己的任务 ${opts.taskId}`);
    return id;
  };
  const tools: ToolDefinition[] = [];

  if (!opts.taskId) {
    tools.push(
      {
        name: "create_task",
        label: "建任务",
        description:
          "新建一条任务笔记（可设为父任务或指定 parent 作为子任务，可指定 role）。若同时提供 source 与 source_id，内核会按来源自动去重，不重复建单。",
        parameters: CreateTaskParams,
        execute: async (_callId, p: CreateTaskInput) =>
          run(() =>
            api.createTaskForModel({
              title: p.title,
              status: p.status,
              priority: p.priority,
              planned: p.planned,
              role: p.role,
              tags: p.tags,
              parent: p.parent,
              blockedBy: p.blocked_by,
              body: p.body,
              source: p.source,
              sourceId: p.source_id,
            }),
          ),
      },
      {
        name: "set_task",
        label: "改任务",
        description:
          "改任务笔记的属性（frontmatter）。任务的每一次状态变化都经它记录；把运行中或排队中的任务置为 blocked 或 dropped 会自动中止其 Worker。正文用 edit / write 直接写。",
        parameters: SetTaskParams,
        execute: async (_callId, p: SetTaskInput) =>
          run(() => {
            const patch = clean({
              status: p.status,
              title: p.title,
              priority: p.priority,
              planned: p.planned,
              role: p.role,
              tags: p.tags,
              blocked_by: p.blocked_by,
            });
            return opts.setTask ? opts.setTask(p.id, patch) : api.setTask(p.id, patch, "router");
          }),
      },
      {
        name: "status",
        label: "看状态",
        description: "查看运行事实：各状态的任务数、未结束的任务（含父子进度）、在跑的 Worker 及其最近活动、还没回答的问题、日程与今日守卫/用量。巡检时先用它。",
        parameters: Type.Object({}),
        execute: async () => run(() => api.status()),
      },
      {
        name: "dispatch",
        label: "派工",
        description:
          "把任务派给一个 Worker 会话去执行（可指定 role）。立即返回；Worker 结束后系统会带着它的最后回复再来找你，届时请读任务笔记验收或汇总。默认沿用该任务上一次的 Worker 会话（保留上下文），fresh 为 true 时新开。",
        parameters: DispatchParams,
        execute: async (_callId, p: DispatchInput) => run(() => api.dispatch(p.id, { instructions: p.instructions, role: p.role, fresh: p.fresh }, "router")),
      },
      {
        name: "schedule",
        label: "管日程",
        description:
          "创建、更新、启停或删除由 Router 管理的定时/周期/一次性/闲时日程（人工或系统内置日程受保护，不能由 Router 修改或删除）。临时监控任务请设置 start_at 与 end_at，并可绑定 task_id 指向父任务。",
        parameters: ScheduleParams,
        execute: async (_callId, p: ScheduleInput) =>
          run(() =>
            api.manageSchedule(
              {
                action: p.action,
                id: p.id,
                label: p.label,
                kind: p.kind,
                at: p.at,
                afterMinutes: p.after_minutes,
                every: p.every,
                cron: p.cron,
                idleWindows: p.idle_windows,
                window: p.window,
                startAt: p.start_at,
                endAt: p.end_at,
                catchUp: p.catch_up,
                taskId: p.task_id,
                wake: p.wake,
                disabled: p.disabled,
              },
              "router",
            ),
          ),
      },
    );
  } else {
    tools.push({
      name: "set_task",
      label: "改任务",
      description: "更新自己任务的状态或标签（frontmatter）。默认禁止写 done（除非人显式授权），禁止写 dropped。正文用 edit / write 直接写。",
      parameters: WorkerSetTaskParams,
      execute: async (_callId, p: WorkerSetTaskInput) =>
        run(() => {
          const id = own(p.id);
          const patch = clean({ status: p.status, tags: p.tags });
          return opts.setTask ? opts.setTask(id, patch) : api.setTask(id, patch, "worker");
        }),
    });
  }

  tools.push(
    {
      name: "ask",
      label: "问人",
      description:
        "向人提问并登记到待决队列，立即返回（不阻塞等待回答）。一条只问一件事；提问后请直接结束本轮。晨报筛选时：kind 设为 triage、multi 为 true、options 放候选任务 ID，人提交后系统会自动将选中项置为 ready 并以 [回答] 再次唤醒你。Worker 提问后任务会进入受阻（blocked）状态并释放槽位，等回答后再续跑。",
      parameters: AskParams,
      execute: async (_callId, p: AskInput, signal) => {
        if (signal?.aborted) {
          return run(async () => ({ answered: false, reason: "cancelled" as const }));
        }
        return run(() =>
          api.ask(
            {
              question: p.question,
              options: p.options,
              multi: p.multi,
              kind: p.kind as AskRequest["kind"] | undefined,
              taskId: p.task_id ?? opts.taskId,
              level: p.level as AskRequest["level"] | undefined,
              timeoutMinutes: p.timeout_minutes,
            },
            opts.taskId,
          ),
        );
      },
    },
    {
      name: "notify",
      label: "通知",
      description: "发送一条系统/桌面通知（并按本机配置转发 Webhook），不需要回答。level：info | ask | urgent。",
      parameters: NotifyParams,
      execute: async (_callId, p: NotifyInput) =>
        run(async () => {
          api.notify({ text: p.text, title: p.title, level: p.level as NotifyRequest["level"] | undefined, taskId: p.task_id ?? opts.taskId });
          return { ok: true };
        }),
    },
  );
  return tools;
}

function clean<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}
