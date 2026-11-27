import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import type { Actor } from "./audit.ts";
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

export type AskResult = { answered: true; answer: unknown } | { answered: false; reason: "timeout" | "cancelled" };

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

/** 内核暴露给模型的全部能力。Web 与模型走同一批函数。 */
export interface KernelApi {
  /** actor 是谁做的，审计用；省略时内核记在自己名下。 */
  setTask(id: string, patch: TaskPatch, actor?: Actor): Promise<Record<string, unknown>>;
  dispatch(id: string, opts: { instructions: string; role?: string; fresh?: boolean }, actor?: Actor): Promise<DispatchResult>;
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

const SetTaskParams = Type.Object({
  id: Type.String({ description: "任务 ID，例如 T-20261125-01" }),
  status: Type.Optional(Type.String({ description: "candidate | ready | running | review | waiting | done | blocked | failed | dropped" })),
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

const DispatchParams = Type.Object({
  id: Type.String({ description: "任务 ID" }),
  instructions: Type.String({ description: "给 Worker 的派工指令：要做什么、边界、产出什么" }),
  role: Type.Optional(Type.String({ description: "角色名；省略则用任务上记的角色，再不行用 generalist" })),
  fresh: Type.Optional(Type.Boolean({ description: "为 true 时不沿用该任务上一次的 Worker 会话，新开一个" })),
});
type DispatchInput = Static<typeof DispatchParams>;

const AskParams = Type.Object({
  question: Type.String({ description: "要问的事。一条只问一件事。" }),
  options: Type.Optional(Type.Array(Type.String(), { description: "可选的选项；有选项时页面显示按钮" })),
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
 * 模型看到的全部接口就是这五个工具。
 * Worker 只拿到其中三个，并且 set_task 被钉死在它自己的任务上。
 */
export function makeTools(api: KernelApi, opts: { taskId?: string; setTask?: (id: string, patch: TaskPatch) => Promise<Record<string, unknown>> } = {}): ToolDefinition[] {
  const own = (id: string) => {
    if (!opts.taskId) return id;
    if (id !== opts.taskId) throw new Error(`你只能改自己的任务 ${opts.taskId}`);
    return id;
  };
  const tools: ToolDefinition[] = [
    {
      name: "set_task",
      label: "改任务",
      description: "改任务笔记的属性（frontmatter）。任务的每一次状态变化都经它记录。正文用 edit / write 直接写。",
      parameters: SetTaskParams,
      execute: async (_callId, p: SetTaskInput) => run(() => {
        const id = own(p.id);
        const patch = clean({ status: p.status, title: p.title, priority: p.priority, planned: p.planned, role: p.role, tags: p.tags, blocked_by: p.blocked_by });
        return opts.setTask ? opts.setTask(id, patch) : api.setTask(id, patch, opts.taskId ? "worker" : "router");
      }),
    },
  ];
  if (!opts.taskId) {
    // status 与 dispatch 只有 Router 有：Worker 没有 dispatch，派生深度恒为 1。
    tools.push(
      {
        name: "status",
        label: "看状态",
        description: "查看运行事实：各状态的任务数、未结束的任务、在跑的 Worker 及其最近活动、还没回答的问题、日程与来源的健康。巡检时先用它。",
        parameters: Type.Object({}),
        execute: async () => run(() => api.status()),
      },
      {
        name: "dispatch",
        label: "派工",
        description:
          "把任务派给一个 Worker 会话去执行。立即返回；Worker 结束后系统会带着它的最后回复再来找你，届时请读任务笔记验收。默认沿用该任务上一次的 Worker 会话（保留上下文），fresh 为 true 时新开。",
        parameters: DispatchParams,
        execute: async (_callId, p: DispatchInput) => run(() => api.dispatch(p.id, { instructions: p.instructions, role: p.role, fresh: p.fresh }, "router")),
      },
    );
  }
  tools.push(
    {
      name: "ask",
      label: "问人",
      description:
        "向人提问并等待回答，得到回答后才继续。一条只问一件事。晨报筛选时：kind 设为 triage、multi 为 true、options 放候选任务 ID，回答形如 { selected: [任务 ID], dropRest: 是否把其余的置为 dropped }。超时则返回 answered: false。",
      parameters: AskParams,
      execute: async (_callId, p: AskInput, signal) => {
        const cancelled = new Promise<AskResult>((resolve) => {
          signal?.addEventListener("abort", () => resolve({ answered: false, reason: "cancelled" }), { once: true });
        });
        const request = api.ask(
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
        );
        // 本次运行被中止时，工具调用必须返回，否则会话停不下来。
        return run(() => Promise.race([request, cancelled]));
      },
    },
    {
      name: "notify",
      label: "通知",
      description: "弹一条浏览器通知，不需要回答。level：info（只在页面上显示）| ask | urgent。",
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
