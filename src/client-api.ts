import type { PipaRuntime } from "./boot.ts";
import { readArtifactPreview, type ArtifactPreview } from "./artifacts.ts";
export type { ArtifactPreview } from "./artifacts.ts";
import type { Bus } from "./bus.ts";
import { buildStateSnapshot, buildTaskDetail, pendingFirst } from "./snapshot.ts";
import type {
  ClientEvents,
  CreateTaskBody,
  Decision,
  StateSnapshot,
  TaskDetail,
  TranscriptItem,
} from "./web/contract.ts";

export type ClientEventKey = keyof ClientEvents;
export type ClientEventHandler<K extends ClientEventKey> = (
  data: ClientEvents[K],
  meta: { seq: number; t: string },
) => void;

export interface DispatchTaskInput {
  instructions?: string;
  role?: string;
  fresh?: boolean;
}

/**
 * TUI 扩展（及未来任意轻客户端）访问 pipa 业务域的唯一薄接口。
 * - 全部复用 src/web/contract.ts 公开契约，绝不暴露 Kernel / Store / Vault 内部对象；
 * - 全部方法统一返回 Promise，对未来切换远程 Daemon（HTTP/SSE）透明；
 * - 按需随扩展增量生长，不包含已由原生 pi InteractiveMode 接管的 Router 对话与模型能力。
 */
export interface PipaClientApi {
  /** 拉取完整快照（结构与 GET /api/state 一致）。 */
  snapshot(): Promise<StateSnapshot>;

  /** 订阅单类强类型事件，返回取消订阅函数。 */
  on<K extends ClientEventKey>(type: K, handler: ClientEventHandler<K>): () => void;

  /** 订阅全部事件（适合统一触发防抖刷新）。 */
  onAny(handler: (event: { seq: number; type: string; data: unknown; t: string }) => void): () => void;

  decisions: {
    listPending(): Promise<Decision[]>;
    answer(id: string, answer: unknown): Promise<Decision>;
  };

  tasks: {
    get(id: string): Promise<TaskDetail>;
    transcript(id: string): Promise<TranscriptItem[]>;
    artifact(id: string, path: string): Promise<ArtifactPreview>;
    create(input: CreateTaskBody): Promise<{ id: string }>;
    setStatus(id: string, status: string): Promise<void>;
    dispatch(id: string, input?: DispatchTaskInput): Promise<{ status: string; assignmentId: string }>;
    abort(id: string): Promise<void>;
    message(id: string, text: string): Promise<void>;
  };
}

export interface LocalClientApiDeps {
  /** 允许在 bootRuntime() 前提前创建并传入，消除扩展首启订阅竞态。 */
  bus: Bus;
  getRuntime: () => PipaRuntime | undefined;
}

/** 进程内直连实现：扩展在 bootRuntime 前即可安全订阅 Bus，业务调用在运行时就绪后直达内核。 */
export function createLocalClientApi(deps: LocalClientApiDeps): PipaClientApi {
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
        connectors: rt.connectors(),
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

      async create(input: CreateTaskBody): Promise<{ id: string }> {
        const rt = requireRuntime();
        const title = input.title?.trim();
        if (!title) throw new Error("请填写标题");
        const note = await rt.kernel.createTask({
          title,
          instructions: input.instructions,
          priority: input.priority,
          body: input.body,
          allowWorkerDone: input.allowWorkerDone === true,
        });
        const id = String(note.meta.id);
        if (input.dispatch) {
          await rt.kernel.dispatch(
            id,
            { instructions: input.instructions?.trim() || "请先读任务笔记，完成它。", fresh: true },
            "human",
          );
        }
        return { id };
      },

      async setStatus(id: string, status: string): Promise<void> {
        const rt = requireRuntime();
        await rt.kernel.setTask(id, { status }, "human");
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
  };
}
