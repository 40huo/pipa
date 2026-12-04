import { join } from "node:path";
import type { PipaRuntime } from "./boot.ts";
import type { Bus } from "./bus.ts";
import { connectorAuthorized } from "./config.ts";
import { piVersion } from "./host.ts";
import { listNotes, TASKS_DIR } from "./vault.ts";
import type {
  ClientEvents,
  ConnectorView,
  Decision,
  StateSnapshot,
  SystemInfo,
  TaskView,
} from "./web/contract.ts";

export type ClientEventKey = keyof ClientEvents;
export type ClientEventHandler<K extends ClientEventKey> = (
  data: ClientEvents[K],
  meta: { seq: number; t: string },
) => void;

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
}

export interface LocalClientApiDeps {
  /** 允许在 bootRuntime() 前提前创建并传入，消除扩展首启订阅竞态。 */
  bus: Bus;
  getRuntime: () => PipaRuntime | undefined;
}

function pendingFirst(a: { status: string; createdAt: string }, b: { status: string; createdAt: string }): number {
  return Number(b.status === "pending") - Number(a.status === "pending") || Date.parse(b.createdAt) - Date.parse(a.createdAt);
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
      const s = rt.store.get();
      const today = rt.clock.date();
      const tasks: TaskView[] = listNotes(join(rt.vault, TASKS_DIR)).map((n) => ({
        id: String(n.meta.id ?? n.name.replace(/\.md$/, "")),
        title: String(n.meta.title ?? n.name),
        status: String(n.meta.status ?? ""),
        priority: n.meta.priority ? String(n.meta.priority) : undefined,
        planned: n.meta.planned ? String(n.meta.planned) : undefined,
        role: n.meta.role ? String(n.meta.role) : undefined,
        source: n.meta.source ? String(n.meta.source) : undefined,
        sourceId: n.meta.source_id ? String(n.meta.source_id) : undefined,
        url: n.meta.source_url ? String(n.meta.source_url) : undefined,
        updated: n.meta.updated ? String(n.meta.updated) : undefined,
        created: n.meta.created ? String(n.meta.created) : undefined,
        ...(Array.isArray(n.meta.blocked_by) && n.meta.blocked_by.length
          ? { blockedBy: n.meta.blocked_by.filter((x): x is string => typeof x === "string") }
          : {}),
        ...(n.meta.allow_worker_done === true ? { allowWorkerDone: true } : {}),
      }));

      const connectors: ConnectorView[] = rt.connectors().list.map((def) => {
        const authorized = connectorAuthorized(rt.config, def.id, def.run);
        return {
          id: def.id,
          run: def.run,
          ...(def.items ? { items: def.items } : {}),
          map: def.map,
          ...(def.if ? { if: def.if } : {}),
          ...(def.timeoutSeconds !== undefined ? { timeoutSeconds: def.timeoutSeconds } : {}),
          authorized,
          health: authorized ? s.connectors[def.id] : { fails: 0, skipped: "未在本机授权" },
        };
      });

      const active = s.assignments.filter((a) => a.status === "running" || a.status === "queued");
      const recent = s.assignments.filter((a) => a.status !== "running" && a.status !== "queued").slice(-20).reverse();
      const system: SystemInfo = {
        bun: Bun.version,
        pi: piVersion(),
        model: await rt.kernel.modelLabel(),
        routerBusy: rt.kernel.isRouterBusy(),
        maxWorkers: rt.config.maxWorkers,
        roles: rt.kernel.rolesList(),
        scheduleError: rt.scheduler?.errorText(),
        connectorError: rt.connectors().error,
      };

      return {
        setup: false,
        vault: rt.vault,
        timezone: rt.config.timezone,
        now: rt.clock.stamp(),
        today,
        tasks,
        decisions: [...s.decisions].sort(pendingFirst),
        assignments: [...active, ...recent],
        schedules: rt.scheduler?.info() ?? [],
        connectors,
        system,
      };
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
  };
}
