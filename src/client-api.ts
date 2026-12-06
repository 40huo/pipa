import type { PipaRuntime } from "./boot.ts";
import { readArtifactExport, readArtifactPreview, type ArtifactExportResult, type ArtifactPreview } from "./artifacts.ts";
export type { ArtifactExportResult, ArtifactPreview } from "./artifacts.ts";
import type { Bus } from "./bus.ts";
import {
  previewSchedule,
  saveSchedules,
  type ScheduleDef,
  type ScheduleDraftInput,
  type ScheduleInfo,
  type SchedulePreview,
} from "./scheduler.ts";
import { buildStateSnapshot, buildTaskDetail, pendingFirst } from "./snapshot.ts";
import type {
  ClientEvents,
  CreateTaskBody,
  Decision,
  DispatchTaskInput,
  ModelsInfo,
  RouterInfo,
  ScheduleSaveInput,
  StateSnapshot,
  TaskDetail,
  TranscriptItem,
} from "./contract.ts";

export type { DispatchTaskInput } from "./contract.ts";

export type ClientEventKey = keyof ClientEvents;
export type ClientEventHandler<K extends ClientEventKey> = (
  data: ClientEvents[K],
  meta: { seq: number; t: string },
) => void;

export interface RequestOptions {
  requestId?: string;
}

/**
 * 轻客户端（TUI 扩展 / 桌面端）访问 pipa 业务域的唯一薄接口。
 * - 全部复用 src/contract.ts 公开契约，绝不暴露 Kernel / Store / Vault 内部对象；
 * - 全部方法统一返回 Promise，对跨进程传输（Unix socket / HTTP）透明。
 */
export interface PipaClientApi {
  /** 拉取完整快照（结构与 state.snapshot / GET /api/state 一致）。 */
  snapshot(): Promise<StateSnapshot>;

  /** 订阅单类强类型事件，返回取消订阅函数。 */
  on<K extends ClientEventKey>(type: K, handler: ClientEventHandler<K>): () => void;

  /** 订阅全部事件（适合统一触发防抖刷新）。 */
  onAny(handler: (event: { seq: number; type: string; data: unknown; t: string }) => void): () => void;

  decisions: {
    listPending(): Promise<Decision[]>;
    get?(id: string): Promise<Decision>;
    answer(id: string, answer: unknown, opts?: RequestOptions): Promise<Decision>;
  };

  tasks: {
    get(id: string): Promise<TaskDetail>;
    transcript(id: string): Promise<TranscriptItem[]>;
    artifact(id: string, path: string): Promise<ArtifactPreview>;
    artifactExport?(id: string, path: string): Promise<ArtifactExportResult>;
    create(input: CreateTaskBody, opts?: RequestOptions): Promise<{ id: string }>;
    setStatus(id: string, status: string, opts?: RequestOptions): Promise<void>;
    setOptions?(id: string, allowWorkerDone: boolean, opts?: RequestOptions): Promise<void>;
    dispatch(id: string, input?: DispatchTaskInput, opts?: RequestOptions): Promise<{ status: string; assignmentId: string }>;
    abort(id: string, opts?: RequestOptions): Promise<void>;
    message(id: string, text: string, opts?: RequestOptions): Promise<void>;
  };

  router?: {
    info(): Promise<RouterInfo>;
    message(text: string, mode?: "steer" | "auto", opts?: RequestOptions): Promise<void>;
    abort(): Promise<void>;
    rotate(): Promise<void>;
    models(): Promise<ModelsInfo>;
    setModel(ref: string): Promise<void>;
  };

  schedules?: {
    list(): Promise<ScheduleInfo[]>;
    preview(input: ScheduleDraftInput): Promise<SchedulePreview>;
    upsert(input: ScheduleSaveInput, opts?: RequestOptions): Promise<ScheduleInfo[]>;
    remove(id: string, opts?: RequestOptions): Promise<ScheduleInfo[]>;
    toggle(id: string, disabled: boolean, opts?: RequestOptions): Promise<void>;
    runNow(id: string, opts?: RequestOptions): Promise<void>;
  };
}

export type PipaFullClientApi = PipaClientApi & {
  decisions: PipaClientApi["decisions"] & {
    get(id: string): Promise<Decision>;
  };
  tasks: PipaClientApi["tasks"] & {
    artifactExport(id: string, path: string): Promise<ArtifactExportResult>;
    setOptions(id: string, allowWorkerDone: boolean, opts?: RequestOptions): Promise<void>;
  };
  router: NonNullable<PipaClientApi["router"]>;
  schedules: NonNullable<PipaClientApi["schedules"]>;
};

export interface LocalClientApiDeps {
  /** 允许在 bootRuntime() 前提前创建并传入，消除扩展首启订阅竞态。 */
  bus: Bus;
  getRuntime: () => PipaRuntime | undefined;
}

function buildScheduleDef(input: ScheduleSaveInput, rt: PipaRuntime): ScheduleDef {
  const id = input.id?.trim();
  if (!id) throw new Error("请填写日程 ID");
  const check = previewSchedule(input, rt.clock);
  if (!check.valid) throw new Error(check.error ?? "日程配置无效");
  const base: ScheduleDef = {
    id,
    ...(input.label?.trim() ? { label: input.label.trim() } : {}),
    ...(input.window?.trim() ? { window: input.window.trim() } : {}),
    ...(input.startAt?.trim() ? { startAt: input.startAt.trim() } : {}),
    ...(input.endAt?.trim() ? { endAt: input.endAt.trim() } : {}),
    ...(input.catchUp !== undefined && input.catchUp.trim() !== "" ? { catchUp: input.catchUp.trim() } : {}),
    ...(input.taskId?.trim() ? { taskId: input.taskId.trim() } : {}),
    ...(input.wake !== undefined ? { wake: input.wake } : {}),
  };
  if (input.kind === "at") return { ...base, at: check.resolvedAt ?? input.at?.trim() };
  if (input.kind === "every") return { ...base, every: input.every?.trim() };
  if (input.kind === "idle") return { ...base, idle: { windows: (input.idleWindows ?? []).map((w) => w.trim()).filter(Boolean) } };
  return { ...base, cron: input.cron?.trim() };
}

/** 进程内直连实现：扩展在 bootRuntime 前即可安全订阅 Bus，业务调用在运行时就绪后直达内核。 */
export function createLocalClientApi(deps: LocalClientApiDeps): PipaFullClientApi {
  const requireRuntime = (): PipaRuntime => {
    const rt = deps.getRuntime();
    if (!rt) throw new Error("pipa 内核尚未就绪");
    return rt;
  };

  return {
    async snapshot(): Promise<StateSnapshot> {
      const rt = requireRuntime();
      return buildStateSnapshot({
        config: rt.config,
        clock: rt.clock,
        store: rt.store,
        kernel: rt.kernel,
        scheduler: rt.scheduler,
      });
    },

    on<K extends ClientEventKey>(type: K, handler: ClientEventHandler<K>): () => void {
      return deps.bus.on((event) => {
        if (event.type !== type) return;
        handler(event.data as ClientEvents[K], { seq: event.seq, t: event.t });
      });
    },

    onAny(handler) {
      return deps.bus.on((event) => {
        handler({ seq: event.seq, type: event.type, data: event.data, t: event.t });
      });
    },

    decisions: {
      async listPending(): Promise<Decision[]> {
        const rt = requireRuntime();
        return rt.store
          .get()
          .decisions.filter((d) => d.status === "pending")
          .sort(pendingFirst);
      },

      async get(id: string): Promise<Decision> {
        const rt = requireRuntime();
        const found = rt.store.get().decisions.find((d) => d.id === id);
        if (!found) throw new Error(`找不到这个问题 ${id}`);
        return found;
      },

      async answer(id: string, answer: unknown): Promise<Decision> {
        const rt = requireRuntime();
        return rt.kernel.answer(id, answer);
      },
    },

    tasks: {
      async get(id: string): Promise<TaskDetail> {
        const rt = requireRuntime();
        return buildTaskDetail(rt.vault, id, rt.store, rt.kernel);
      },

      async transcript(id: string): Promise<TranscriptItem[]> {
        const rt = requireRuntime();
        return rt.kernel.taskTranscript(id);
      },

      async artifact(id: string, path: string): Promise<ArtifactPreview> {
        return readArtifactPreview(requireRuntime().vault, id, path);
      },

      async artifactExport(id: string, path: string): Promise<ArtifactExportResult> {
        return readArtifactExport(requireRuntime().vault, id, path);
      },

      async create(input: CreateTaskBody): Promise<{ id: string }> {
        const rt = requireRuntime();
        const title = input.title?.trim();
        if (!title) throw new Error("请填写标题");
        const note = await rt.kernel.createTask({
          title,
          instructions: input.instructions,
          priority: input.priority,
          role: input.role,
          parent: input.parent,
          body: input.body,
          allowWorkerDone: input.allowWorkerDone === true,
        });
        const id = String(note.meta.id);
        if (input.dispatch) {
          await rt.kernel.dispatch(
            id,
            { instructions: input.instructions?.trim() || "请先读任务笔记，完成它。", role: input.role, fresh: true },
            "human",
          );
        }
        return { id };
      },

      async setStatus(id: string, status: string): Promise<void> {
        const rt = requireRuntime();
        await rt.kernel.setTask(id, { status }, "human");
      },

      async setOptions(id: string, allowWorkerDone: boolean): Promise<void> {
        const rt = requireRuntime();
        await rt.kernel.setTask(id, { allow_worker_done: allowWorkerDone ? true : null }, "human");
      },

      async dispatch(id: string, input?: DispatchTaskInput): Promise<{ status: string; assignmentId: string }> {
        const rt = requireRuntime();
        return rt.kernel.dispatch(
          id,
          {
            instructions: input?.instructions?.trim() || "请先读任务笔记，继续完成它。",
            role: input?.role,
            fresh: input?.fresh,
          },
          "human",
        );
      },

      async abort(id: string): Promise<void> {
        const rt = requireRuntime();
        if (!rt.kernel.abortTask(id)) throw new Error("这个任务没有在跑的 Worker");
      },

      async message(id: string, text: string): Promise<void> {
        const rt = requireRuntime();
        const clean = text.trim();
        if (!clean) throw new Error("请填写内容");
        if (!rt.kernel.workerMessage(id, clean)) throw new Error("这个任务没有在跑的 Worker");
      },
    },

    router: {
      async info(): Promise<RouterInfo> {
        const rt = requireRuntime();
        return {
          busy: rt.kernel.isRouterBusy(),
          model: await rt.kernel.modelLabel(),
          commands: rt.kernel.routerCommands(),
          contextUsage: rt.kernel.routerContextUsage(),
          transcript: rt.kernel.routerTranscript(),
        };
      },

      async message(text: string, mode: "steer" | "auto" = "auto"): Promise<void> {
        const rt = requireRuntime();
        const clean = text.trim();
        if (!clean) throw new Error("请填写内容");
        rt.kernel.routerMessage(clean, mode);
      },

      async abort(): Promise<void> {
        const rt = requireRuntime();
        if (!rt.kernel.abortRouter()) throw new Error("Router 当前没有在跑");
      },

      async rotate(): Promise<void> {
        const rt = requireRuntime();
        const ok = await rt.kernel.rotateRouter("人手动触发");
        if (!ok) throw new Error("Router 当前正忙，请空闲后再轮换");
      },

      async models(): Promise<ModelsInfo> {
        const rt = requireRuntime();
        return rt.kernel.listModels();
      },

      async setModel(ref: string): Promise<void> {
        const rt = requireRuntime();
        if (!ref.trim()) throw new Error("请提供模型 ref");
        rt.audit.add("human", "router.model", { ref: ref.trim() });
        await rt.kernel.setRouterModel(ref.trim());
      },
    },

    schedules: {
      async list(): Promise<ScheduleInfo[]> {
        const rt = requireRuntime();
        return rt.scheduler?.info() ?? [];
      },

      async preview(input: ScheduleDraftInput): Promise<SchedulePreview> {
        const rt = requireRuntime();
        return previewSchedule(input, rt.clock);
      },

      async upsert(input: ScheduleSaveInput): Promise<ScheduleInfo[]> {
        const rt = requireRuntime();
        if (!rt.scheduler) throw new Error("调度器未启动");
        const nextDef = buildScheduleDef(input, rt);
        const current = rt.scheduler.definitions();
        const idx = current.findIndex((s) => s.id === nextDef.id);
        const nextList = idx >= 0 ? current.map((s, i) => (i === idx ? nextDef : s)) : [...current, nextDef];
        const file = saveSchedules(rt.vault, nextList);
        rt.audit.noteSelfWrite(file);
        rt.audit.add("human", "schedule.save", { id: nextDef.id, kind: input.kind });
        rt.scheduler.clearCancelled(nextDef.id);
        rt.scheduler.reload(rt.vault);
        return rt.scheduler.info();
      },

      async remove(id: string): Promise<ScheduleInfo[]> {
        const rt = requireRuntime();
        if (!rt.scheduler) throw new Error("调度器未启动");
        const current = rt.scheduler.definitions();
        const target = current.find((s) => s.id === id);
        if (!target) throw new Error(`没有这个日程 ${id}`);
        if (target.at) rt.scheduler.cancelSchedule(id);
        const nextList = current.filter((s) => s.id !== id);
        const file = saveSchedules(rt.vault, nextList);
        rt.audit.noteSelfWrite(file);
        rt.audit.add("human", "schedule.delete", { id });
        rt.scheduler.reload(rt.vault);
        return rt.scheduler.info();
      },

      async toggle(id: string, disabled: boolean): Promise<void> {
        const rt = requireRuntime();
        if (!rt.scheduler) throw new Error("调度器未启动");
        rt.scheduler.setDisabled(id, disabled);
        rt.audit.add("human", "schedule.toggle", { id, disabled });
      },

      async runNow(id: string): Promise<void> {
        const rt = requireRuntime();
        if (!rt.scheduler?.runNow(id)) throw new Error(`没有这个日程 ${id}`);
      },
    },
  };
}
