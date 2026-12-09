import { createConnection, type Socket } from "node:net";
import type { ClientEventHandler, ClientEventKey, PipaFullClientApi, RequestOptions } from "../client-api.ts";
import type {
  ArtifactExportResult,
  ArtifactPreview,
  ClientEvents,
  CreateTaskBody,
  DaemonStatusInfo,
  Decision,
  DispatchTaskInput,
  ModelsInfo,
  RouterInfo,
  ScheduleDraftInput,
  ScheduleInfo,
  SchedulePreview,
  ScheduleSaveInput,
  StateSnapshot,
  TaskDetail,
  TranscriptItem,
} from "../contract.ts";
import {
  encodeFrame,
  formatProtocolMismatchMessage,
  parseServerFrame,
  parseServerProtocolVersion,
  PROTOCOL_VERSION,
  WRITE_METHODS,
  type ProtocolError,
  type ProtocolMethod,
  type ServerEventFrame,
  type ServerFrame,
} from "./protocol.ts";

export class DaemonClientError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(err: ProtocolError) {
    super(err.message);
    this.name = "DaemonClientError";
    this.code = err.code;
    this.details = err.details;
  }
}

export interface DaemonClientOptions {
  socketPath: string;
  clientName?: string;
  clientVersion?: string;
  autoReconnect?: boolean;
  onResync?: (snapshot: StateSnapshot) => void;
  onStatusChange?: (status: "connecting" | "connected" | "reconnecting" | "disconnected") => void;
}

export class PipaDaemonClient implements PipaFullClientApi {
  private readonly opts: DaemonClientOptions;
  private socket?: Socket;
  private buf = "";
  private nextId = 1;
  private pending = new Map<string, { resolve: (frame: ServerFrame) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private typedListeners = new Map<string, Set<(data: unknown, meta: { seq: number; t: string }) => void>>();
  private anyListeners = new Set<(event: { seq: number; type: string; data: unknown; t: string }) => void>();
  private instanceId?: string;
  private lastSeq = 0;
  private latestSnapshot?: StateSnapshot;
  private closedByUser = false;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private reconnectAttempt = 0;

  constructor(opts: DaemonClientOptions) {
    this.opts = opts;
  }

  currentInstanceId(): string | undefined {
    return this.instanceId;
  }

  lastSnapshot(): StateSnapshot | undefined {
    return this.latestSnapshot;
  }

  async connect(timeoutMs = 10_000, includeSnapshot = true): Promise<{ instanceId: string; snapshot?: StateSnapshot }> {
    this.closedByUser = false;
    this.opts.onStatusChange?.(this.reconnectAttempt > 0 ? "reconnecting" : "connecting");

    const socket = createConnection(this.opts.socketPath);
    this.socket = socket;
    this.buf = "";

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`连接后台服务超时（${this.opts.socketPath}）`));
      }, timeoutMs);
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buf += chunk;
      let idx: number;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx);
        this.buf = this.buf.slice(idx + 1);
        if (line.trim()) this.handleLine(line);
      }
    });

    socket.on("close", () => {
      if (this.socket === socket) this.socket = undefined;
      for (const [id, item] of this.pending) {
        clearTimeout(item.timer);
        item.reject(new Error("与后台服务的连接已断开"));
        this.pending.delete(id);
      }
      if (!this.closedByUser && this.opts.autoReconnect !== false) {
        this.scheduleReconnect();
      } else {
        this.opts.onStatusChange?.("disconnected");
      }
    });

    socket.on("error", () => {
      // 错误后随即触发 close，由 close 统一清理并决定重连。
    });

    const helloRes = await this.sendAndWait({
      type: "hello",
      id: this.genId(),
      protocolVersion: PROTOCOL_VERSION,
      client: { name: this.opts.clientName ?? "pipa-ts-client", version: this.opts.clientVersion ?? "0.1.0" },
    });
    if (helloRes.type === "res" && !helloRes.ok) {
      if (helloRes.error.code === "UNSUPPORTED_VERSION") {
        const serverProtocolVersion = parseServerProtocolVersion(helloRes.error);
        const details = helloRes.error.details && typeof helloRes.error.details === "object"
          ? (helloRes.error.details as Record<string, unknown>)
          : undefined;
        const daemonPid = typeof details?.pid === "number" ? details.pid : undefined;
        throw new DaemonClientError({
          ...helloRes.error,
          message: formatProtocolMismatchMessage({
            serverProtocolVersion,
            clientProtocolVersion: PROTOCOL_VERSION,
            daemonPid,
            rawMessage: helloRes.error.message,
          }),
          details: {
            ...details,
            ...(serverProtocolVersion !== undefined ? { serverProtocolVersion } : {}),
            clientProtocolVersion: PROTOCOL_VERSION,
          },
        });
      }
      throw new DaemonClientError(helloRes.error);
    }
    if (helloRes.type !== "hello_ok") {
      throw new Error("握手响应格式异常");
    }

    const subRes = await this.sendAndWait({
      type: "subscribe",
      id: this.genId(),
      includeSnapshot,
    });
    if (subRes.type === "res" && !subRes.ok) {
      throw new DaemonClientError(subRes.error);
    }
    if (subRes.type !== "subscribed") {
      throw new Error("订阅响应格式异常");
    }

    const prevInstance = this.instanceId;
    this.instanceId = subRes.instanceId;
    this.lastSeq = subRes.watermark;
    this.reconnectAttempt = 0;
    if (subRes.snapshot) this.latestSnapshot = subRes.snapshot;
    this.opts.onStatusChange?.("connected");

    if (prevInstance && prevInstance !== subRes.instanceId && subRes.snapshot) {
      this.opts.onResync?.(subRes.snapshot);
      this.dispatchEvent({ seq: subRes.watermark, type: "state", data: undefined, t: new Date().toISOString() });
    }

    return { instanceId: subRes.instanceId, snapshot: subRes.snapshot };
  }

  disconnect(): void {
    this.closedByUser = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    if (this.socket) {
      this.socket.destroy();
      this.socket = undefined;
    }
    this.opts.onStatusChange?.("disconnected");
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.closedByUser) return;
    this.opts.onStatusChange?.("reconnecting");
    const delay = Math.min(15_000, 150 * Math.pow(2, this.reconnectAttempt));
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closedByUser) return;
      void this.connect().catch((error) => {
        if (error instanceof DaemonClientError && error.code === "UNSUPPORTED_VERSION") {
          this.opts.onStatusChange?.("disconnected");
          return;
        }
        if (!this.closedByUser) this.scheduleReconnect();
      });
    }, delay);
  }

  private genId(): string {
    return `f-${this.nextId++}`;
  }

  private sendAndWait(frame: Parameters<typeof encodeFrame>[0], timeoutMs = 15_000): Promise<ServerFrame> {
    if (!this.socket || this.socket.destroyed || !this.socket.writable) {
      return Promise.reject(new Error("后台服务未连接"));
    }
    const id = "id" in frame ? frame.id : this.genId();
    return new Promise<ServerFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`请求超时（${id}）`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket!.write(encodeFrame(frame));
    });
  }

  private handleLine(line: string): void {
    let frame: ServerFrame;
    try {
      frame = parseServerFrame(line);
    } catch {
      return;
    }
    if (frame.type === "event") {
      this.handleEventFrame(frame);
      return;
    }
    const waiter = this.pending.get(frame.id);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.pending.delete(frame.id);
      waiter.resolve(frame);
    }
  }

  private handleEventFrame(frame: ServerEventFrame): void {
    const seqJump = frame.instanceId !== this.instanceId || (this.lastSeq > 0 && frame.seq !== this.lastSeq + 1);
    if (seqJump) {
      // 实例变更或序号跳跃：重订阅拉快照。
      void this.resubscribe();
      return;
    }
    this.lastSeq = frame.seq;
    this.dispatchEvent({ seq: frame.seq, type: frame.event, data: frame.data, t: frame.t });
  }

  private async resubscribe(): Promise<void> {
    try {
      const prevVault = this.latestSnapshot?.vault;
      const subRes = await this.sendAndWait({ type: "subscribe", id: this.genId(), includeSnapshot: true });
      if (subRes.type === "subscribed") {
        this.instanceId = subRes.instanceId;
        this.lastSeq = subRes.watermark;
        const nextVault = subRes.status?.vault ?? subRes.snapshot?.vault;
        const vaultChanged = prevVault !== undefined && nextVault !== undefined && prevVault !== nextVault;
        if (subRes.snapshot) {
          this.latestSnapshot = subRes.snapshot;
          this.opts.onResync?.(subRes.snapshot);
        }
        this.dispatchEvent({
          seq: subRes.watermark,
          type: "state",
          data: vaultChanged
            ? { vaultChanged: true, vault: nextVault, ...(subRes.status?.vaultId ? { vaultId: subRes.status.vaultId } : {}) }
            : undefined,
          t: new Date().toISOString(),
        });
      }
    } catch {
      // 交由断线重连处理
    }
  }

  private dispatchEvent(ev: { seq: number; type: string; data: unknown; t: string }): void {
    const set = this.typedListeners.get(ev.type);
    if (set) {
      for (const fn of set) {
        try {
          fn(ev.data, { seq: ev.seq, t: ev.t });
        } catch {
          // 单订阅者出错不影响其余订阅者
        }
      }
    }
    for (const fn of this.anyListeners) {
      try {
        fn(ev);
      } catch {
        // 单订阅者出错不影响其余订阅者
      }
    }
  }

  async call<T>(method: ProtocolMethod, params?: unknown, opts?: RequestOptions & { vaultId?: string }): Promise<T> {
    const requestId = opts?.requestId ?? (WRITE_METHODS.has(method) ? crypto.randomUUID() : undefined);
    const res = await this.sendAndWait({
      type: "req",
      id: this.genId(),
      method,
      ...(params !== undefined ? { params } : {}),
      ...(requestId ? { requestId } : {}),
      ...(opts?.vaultId ? { vaultId: opts.vaultId } : {}),
    });
    if (res.type !== "res") throw new Error("服务端返回了非预期的帧类型");
    if (!res.ok) throw new DaemonClientError(res.error);
    return res.result as T;
  }

  systemStatus(): Promise<DaemonStatusInfo> {
    return this.call<DaemonStatusInfo>("system.status");
  }

  selectVault(vault: string, opts?: RequestOptions): Promise<DaemonStatusInfo> {
    return this.call<DaemonStatusInfo>("vault.select", { vault }, opts);
  }

  shutdownDaemon(): Promise<{ ok: boolean }> {
    return this.call<{ ok: boolean }>("daemon.shutdown");
  }

  getRequestResult(requestId: string): Promise<{ requestId: string; method: string; ok: boolean; result?: unknown; error?: ProtocolError; recordedAt: string } | null> {
    return this.call("requests.get", { requestId });
  }

  async snapshot(): Promise<StateSnapshot> {
    const snap = await this.call<StateSnapshot>("state.snapshot");
    this.latestSnapshot = snap;
    return snap;
  }

  on<K extends ClientEventKey>(type: K, handler: ClientEventHandler<K>): () => void {
    let set = this.typedListeners.get(type);
    if (!set) {
      set = new Set();
      this.typedListeners.set(type, set);
    }
    const wrapped = handler as (data: unknown, meta: { seq: number; t: string }) => void;
    set.add(wrapped);
    return () => set!.delete(wrapped);
  }

  onAny(handler: (event: { seq: number; type: string; data: unknown; t: string }) => void): () => void {
    this.anyListeners.add(handler);
    return () => this.anyListeners.delete(handler);
  }

  decisions = {
    listPending: () => this.call<Decision[]>("decisions.list"),
    get: (id: string) => this.call<Decision>("decisions.get", { id }),
    answer: (id: string, answer: unknown, opts?: RequestOptions) => this.call<Decision>("decisions.answer", { id, answer }, opts),
  };

  tasks = {
    get: (id: string) => this.call<TaskDetail>("tasks.get", { id }),
    transcript: (id: string) => this.call<TranscriptItem[]>("tasks.transcript", { id }),
    artifact: (id: string, path: string) => this.call<ArtifactPreview>("tasks.artifactPreview", { id, path }),
    artifactExport: (id: string, path: string) => this.call<ArtifactExportResult>("tasks.artifactExport", { id, path }),
    create: (input: CreateTaskBody, opts?: RequestOptions) => this.call<{ id: string }>("tasks.create", input, opts),
    setStatus: async (id: string, status: string, opts?: RequestOptions) => {
      await this.call("tasks.setStatus", { id, status }, opts);
    },
    setOptions: async (id: string, allowWorkerDone: boolean, opts?: RequestOptions) => {
      await this.call("tasks.setOptions", { id, allowWorkerDone }, opts);
    },
    dispatch: (id: string, input?: DispatchTaskInput, opts?: RequestOptions) =>
      this.call<{ status: string; assignmentId: string }>("tasks.dispatch", { id, ...input }, opts),
    abort: async (id: string, opts?: RequestOptions) => {
      await this.call("tasks.abort", { id }, opts);
    },
    message: async (id: string, text: string, opts?: RequestOptions) => {
      await this.call("tasks.message", { id, text }, opts);
    },
  };

  router = {
    info: () => this.call<RouterInfo>("router.info"),
    message: async (text: string, mode: "steer" | "auto" = "auto", opts?: RequestOptions) => {
      await this.call("router.message", { text, mode }, opts);
    },
    abort: async () => {
      await this.call("router.abort");
    },
    rotate: async () => {
      await this.call("router.rotate");
    },
    models: () => this.call<ModelsInfo>("router.models"),
    setModel: async (ref: string) => {
      await this.call("router.setModel", { ref });
    },
  };

  schedules = {
    list: () => this.call<ScheduleInfo[]>("schedules.list"),
    preview: (input: ScheduleDraftInput) => this.call<SchedulePreview>("schedules.preview", input),
    upsert: (input: ScheduleSaveInput, opts?: RequestOptions) => this.call<ScheduleInfo[]>("schedules.upsert", input, opts),
    remove: (id: string, opts?: RequestOptions) => this.call<ScheduleInfo[]>("schedules.remove", { id }, opts),
    toggle: async (id: string, disabled: boolean, opts?: RequestOptions) => {
      await this.call("schedules.toggle", { id, disabled }, opts);
    },
    runNow: async (id: string, opts?: RequestOptions) => {
      await this.call("schedules.runNow", { id }, opts);
    },
  };
}
