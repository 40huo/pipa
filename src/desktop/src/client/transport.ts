import { PipaClient, PipaPlatform } from "pipa-native";
import type {
  ArtifactExportResult,
  ArtifactPreview,
  CreateTaskBody,
  DaemonStatusInfo,
  Decision,
  DispatchTaskInput,
  ModelsInfo,
  NotificationPayload,
  ProtocolError,
  RouterInfo,
  ScheduleDraftInput,
  ScheduleInfo,
  SchedulePreview,
  ScheduleSaveInput,
  ServerFrame,
  StateSnapshot,
  TaskDetail,
  TaskView,
  TranscriptItem,
} from "./types";

export const PROTOCOL_VERSION = 1;

export type ConnStatus = "disconnected" | "connecting" | "connected" | "reconnecting" | "error";

export type EventFrame = Extract<ServerFrame, { type: "event" }>;

export class RpcClientError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(err: ProtocolError) {
    super(err.message);
    this.name = "RpcClientError";
    this.code = err.code;
    this.details = err.details;
  }
}

// 只有本地传输错误才表示回执丢失；同名服务端错误不应误走恢复。
class UnacknowledgedRpcError extends RpcClientError {}

export class WriteOutcomeUnknown extends Error {
  readonly requestId: string;

  constructor(requestId: string) {
    super(`未能确认后台是否已接收。请先查看原 Vault 中的结果，不要直接重复提交。请求编号：${requestId}`);
    this.name = "WriteOutcomeUnknown";
    this.requestId = requestId;
  }
}

type TrackedWrite = "router.message" | "tasks.create" | "schedules.runNow";
type RequestReceipt = { requestId: string; method: string } & (
  { ok: true; result: unknown } | { ok: false; error: ProtocolError }
);

export interface PipaTransport {
  readonly kind: "real" | "fake";
  connect(opts?: { autoLaunchDaemon?: boolean; vaultHint?: string }): Promise<void>;
  disconnect(): void;
  onEvent(listener: (frame: EventFrame) => void): () => void;
  onConnectionChange(listener: (status: ConnStatus, error?: string) => void): () => void;
  onResync(listener: (snapshot: StateSnapshot, status: DaemonStatusInfo) => void): () => void;

  systemStatus(): Promise<DaemonStatusInfo>;
  vaultSelect(vault: string): Promise<DaemonStatusInfo>;
  shutdownDaemon(): Promise<void>;
  snapshot(): Promise<StateSnapshot>;

  decisionsGet(id: string): Promise<Decision>;
  decisionsAnswer(id: string, answer: unknown, requestId?: string): Promise<Decision>;

  tasksGet(id: string): Promise<TaskDetail>;
  tasksTranscript(id: string): Promise<TranscriptItem[]>;
  tasksArtifactPreview(id: string, path: string): Promise<ArtifactPreview>;
  tasksArtifactExport(id: string, path: string): Promise<ArtifactExportResult>;
  tasksCreate(input: CreateTaskBody, requestId?: string): Promise<{ id: string }>;
  tasksSetStatus(id: string, status: string, requestId?: string): Promise<void>;
  tasksDispatch(id: string, input?: DispatchTaskInput, requestId?: string): Promise<{ status: string; assignmentId: string }>;
  tasksAbort(id: string, requestId?: string): Promise<void>;
  tasksMessage(id: string, text: string, requestId?: string): Promise<void>;

  routerInfo(): Promise<RouterInfo>;
  routerMessage(text: string, mode?: "steer" | "auto", requestId?: string): Promise<void>;
  routerAbort(): Promise<void>;
  routerRotate(): Promise<void>;
  routerModels(): Promise<ModelsInfo>;
  routerSetModel(ref: string): Promise<void>;

  schedulesList(): Promise<ScheduleInfo[]>;
  schedulesPreview(input: ScheduleDraftInput): Promise<SchedulePreview>;
  schedulesUpsert(input: ScheduleSaveInput, requestId?: string): Promise<ScheduleInfo[]>;
  schedulesRemove(id: string, requestId?: string): Promise<ScheduleInfo[]>;
  schedulesToggle(id: string, disabled: boolean, requestId?: string): Promise<void>;
  schedulesRunNow(id: string, requestId?: string): Promise<void>;
}

let reqSeq = 0;
function nextFrameId(): string {
  reqSeq += 1;
  return `f-${Date.now().toString(36)}-${reqSeq}`;
}

export function newRequestId(prefix = "req"): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// ─── Real Unix Socket Transport ──────────────────────────────────────────────

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class RealTransport implements PipaTransport {
  readonly kind = "real" as const;
  private socketPathOverride?: string;
  private client: PipaClient | null = null;
  private offLine?: () => void;
  private offClose?: () => void;
  private status: ConnStatus = "disconnected";
  private instanceId: string | null = null;
  private lastSeq = 0;
  private wantConnected = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;
  private bufferedEvents: EventFrame[] | null = null;
  private syncInFlight: Promise<void> | null = null;
  private baselineStatus: DaemonStatusInfo | null = null;
  private pending = new Map<string, PendingCall>();
  private eventListeners = new Set<(frame: EventFrame) => void>();
  private connListeners = new Set<(status: ConnStatus, error?: string) => void>();
  private resyncListeners = new Set<(snapshot: StateSnapshot, status: DaemonStatusInfo) => void>();

  constructor(socketPath?: string) {
    this.socketPathOverride = socketPath;
  }

  private setStatus(status: ConnStatus, error?: string) {
    this.status = status;
    for (const cb of this.connListeners) cb(status, error);
  }

  onEvent(listener: (frame: EventFrame) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onConnectionChange(listener: (status: ConnStatus, error?: string) => void): () => void {
    this.connListeners.add(listener);
    listener(this.status);
    return () => this.connListeners.delete(listener);
  }

  onResync(listener: (snapshot: StateSnapshot, status: DaemonStatusInfo) => void): () => void {
    this.resyncListeners.add(listener);
    return () => this.resyncListeners.delete(listener);
  }

  private rejectAllPending(message: string) {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new UnacknowledgedRpcError({ code: "DISCONNECTED", message }));
      this.pending.delete(id);
    }
  }

  private cleanupSocket() {
    this.offLine?.();
    this.offLine = undefined;
    this.offClose?.();
    this.offClose = undefined;
    if (this.client) {
      try {
        this.client.close();
        this.client.dispose();
      } catch {
        // 清理连接时忽略重复关闭。
      }
      this.client = null;
    }
  }

  private handleIncomingLine(line: string) {
    let frame: ServerFrame;
    try {
      frame = JSON.parse(line) as ServerFrame;
    } catch {
      return;
    }
    if (frame.type === "event") {
      if (this.bufferedEvents) this.bufferedEvents.push(frame);
      else this.receiveEvent(frame);
      return;
    }
    const call = this.pending.get(frame.id);
    // 已超时的响应不属于任何其它在途请求。
    if (!call) return;
    this.pending.delete(frame.id);
    clearTimeout(call.timer);
    if (frame.type === "res" && !frame.ok) {
      call.reject(new RpcClientError(frame.error));
      return;
    }
    if (frame.type === "res") {
      call.resolve(frame.result);
      return;
    }
    call.resolve(frame);
  }

  private sendRaw(payload: Record<string, unknown>, timeoutMs = 15_000): Promise<unknown> {
    const client = this.client;
    if (!client || !client.isConnected()) {
      return Promise.reject(new RpcClientError({ code: "DISCONNECTED", message: "尚未连接到后台服务" }));
    }
    const id = nextFrameId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new UnacknowledgedRpcError({ code: "TIMEOUT", message: "后台服务响应超时" }));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      void client.sendLine(JSON.stringify({ id, ...payload })).catch((err: unknown) => {
        if (this.pending.delete(id)) {
          clearTimeout(timer);
          reject(new UnacknowledgedRpcError({ code: "SEND_FAILED", message: err instanceof Error ? err.message : String(err) }));
        }
      });
    });
  }

  private isVaultChange(frame: EventFrame): boolean {
    return frame.event === "state" && (frame.data as { vaultChanged?: boolean } | undefined)?.vaultChanged === true;
  }

  private needsSync(frame: EventFrame): boolean {
    return frame.instanceId !== this.instanceId || frame.seq > this.lastSeq + 1 ||
      this.isVaultChange(frame);
  }

  private receiveEvent(frame: EventFrame): void {
    if (frame.instanceId === this.instanceId && frame.seq <= this.lastSeq) return;
    if (this.needsSync(frame)) {
      const generation = this.generation;
      void this.sync(generation).catch((err: unknown) => this.connectionLost(generation, this.errorMessage(err)));
      return;
    }
    this.lastSeq = frame.seq;
    for (const cb of this.eventListeners) cb(frame);
  }

  private checkGeneration(generation: number): void {
    if (generation !== this.generation) {
      throw new RpcClientError({ code: "DISCONNECTED", message: "后台连接已变更" });
    }
  }

  private sync(generation: number): Promise<void> {
    if (this.syncInFlight) return this.syncInFlight;
    const turn = this.readBaseline(generation).finally(() => {
      if (this.syncInFlight === turn) this.syncInFlight = null;
    });
    this.syncInFlight = turn;
    return turn;
  }

  private async readBaseline(generation: number): Promise<void> {
    this.checkGeneration(generation);
    this.bufferedEvents = [];
    if (this.status === "connected") this.setStatus("reconnecting");
    // 若取快照时发生 Vault 切换或第二次缺帧，不能发布过时的快照。
    for (let attempt = 0; attempt < 3; attempt++) {
      const sub = (await this.sendRaw({ type: "subscribe", includeSnapshot: true })) as Extract<
        ServerFrame, { type: "subscribed" }
      >;
      this.checkGeneration(generation);
      if (sub.type !== "subscribed" || !sub.snapshot) throw new Error("后台未返回订阅快照");
      const status = sub.status ?? await this.systemStatus();
      this.checkGeneration(generation);
      if (status.instanceId !== sub.instanceId || status.setup !== sub.snapshot.setup || status.vault !== sub.snapshot.vault) continue;

      const events = this.bufferedEvents ?? [];
      this.bufferedEvents = [];
      let seq = sub.watermark;
      const ready: EventFrame[] = [];
      let invalid = false;
      for (const frame of events) {
        if (frame.instanceId === sub.instanceId && frame.seq <= seq) continue;
        if (frame.instanceId !== sub.instanceId || frame.seq !== seq + 1 || this.isVaultChange(frame)) {
          invalid = true;
          break;
        }
        ready.push(frame);
        seq = frame.seq;
      }
      if (invalid) continue;

      this.bufferedEvents = null;
      this.instanceId = sub.instanceId;
      this.lastSeq = sub.watermark;
      this.baselineStatus = status;
      for (const cb of this.resyncListeners) cb(sub.snapshot, status);
      for (const frame of ready) {
        this.checkGeneration(generation);
        this.receiveEvent(frame);
      }
      this.checkGeneration(generation);
      this.reconnectAttempt = 0;
      this.setStatus("connected");
      return;
    }
    throw new Error("后台工作区持续变化，正在重新连接");
  }

  private errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  private resetConnection(message: string): number {
    this.generation += 1;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.bufferedEvents = null;
    this.syncInFlight = null;
    this.baselineStatus = null;
    this.rejectAllPending(message);
    this.cleanupSocket();
    return this.generation;
  }

  async connect(opts?: { autoLaunchDaemon?: boolean; vaultHint?: string }): Promise<void> {
    this.wantConnected = true;
    this.reconnectAttempt = 0;
    return this.openSocket(opts, false);
  }

  private async openSocket(opts: { autoLaunchDaemon?: boolean; vaultHint?: string } | undefined, retry: boolean): Promise<void> {
    const generation = this.resetConnection("正在重新连接后台服务");
    this.setStatus(this.reconnectAttempt > 0 ? "reconnecting" : "connecting");

    try {
      let targetSocket = this.socketPathOverride || PipaPlatform.defaultSocketInfo().socketPath;
      if (opts?.autoLaunchDaemon !== false) {
        const status = PipaPlatform.backgroundServiceStatus(targetSocket);
        if (!status.daemonRunning) {
          const launch = await PipaPlatform.ensureDaemonRunning(opts?.vaultHint ?? null, this.socketPathOverride ?? null);
          targetSocket = launch.socketPath;
        }
      }
      this.checkGeneration(generation);
      const client = new PipaClient(targetSocket);
      this.client = client;
      this.bufferedEvents = [];
      this.offLine = client.onLine((line) => {
        if (generation === this.generation) this.handleIncomingLine(line);
      });
      this.offClose = client.onClose((reason) => this.connectionLost(generation, reason));
      await client.connect(5000);
      this.checkGeneration(generation);
      const hello = (await this.sendRaw({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        client: { name: "pipa-desktop", version: "0.1.0" },
      })) as Extract<ServerFrame, { type: "hello_ok" }>;
      this.checkGeneration(generation);
      if (hello.type !== "hello_ok" || hello.protocolVersion !== PROTOCOL_VERSION) {
        throw new Error("后台协议版本不兼容");
      }
      await this.sync(generation);
    } catch (err) {
      if (generation === this.generation) {
        this.resetConnection(this.errorMessage(err));
        if (retry) this.scheduleReconnect(this.errorMessage(err));
        else this.setStatus("error", this.errorMessage(err));
      }
      throw err;
    }
  }

  private connectionLost(generation: number, reason: string): void {
    if (generation !== this.generation) return;
    this.resetConnection(`后台连接已断开（${reason}）`);
    this.scheduleReconnect(reason);
  }

  private scheduleReconnect(reason: string): void {
    if (!this.wantConnected || this.reconnectTimer) return;
    const delay = Math.min(8000, 300 * Math.pow(2, this.reconnectAttempt));
    this.reconnectAttempt += 1;
    this.setStatus("reconnecting", reason);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.openSocket({ autoLaunchDaemon: false }, true).catch(() => {
        // openSocket 已安排下次重试；被手动操作取代的尝试不会再重试。
      });
    }, delay);
  }

  disconnect(): void {
    this.wantConnected = false;
    this.reconnectAttempt = 0;
    this.resetConnection("客户端主动断开");
    this.setStatus("disconnected");
  }

  private call<T>(method: string, params?: unknown, requestId?: string, vaultId?: string): Promise<T> {
    if (method !== "system.status" && this.status !== "connected") {
      return Promise.reject(new RpcClientError({ code: "DISCONNECTED", message: "后台工作区尚未同步" }));
    }
    return this.sendRaw({
      type: "req",
      method,
      ...(params !== undefined ? { params } : {}),
      ...(requestId ? { requestId } : {}),
      ...(vaultId ? { vaultId } : {}),
    }) as Promise<T>;
  }

  private waitForReady(timeoutMs: number): Promise<boolean> {
    if (this.status === "connected") return Promise.resolve(true);
    if (this.status === "disconnected" || this.status === "error") return Promise.resolve(false);
    return new Promise((resolve) => {
      const finish = (ready: boolean) => {
        clearTimeout(timer);
        this.connListeners.delete(listener);
        resolve(ready);
      };
      const listener = (status: ConnStatus) => {
        if (status === "connected") finish(true);
        if (status === "disconnected" || status === "error") finish(false);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.connListeners.add(listener);
    });
  }

  private async writeWithReceipt<T>(method: TrackedWrite, params: unknown, requestId: string): Promise<T> {
    const origin = this.baselineStatus;
    try {
      return await this.call<T>(method, params, requestId, origin?.vaultId);
    } catch (error) {
      if (!(error instanceof UnacknowledgedRpcError)) throw error;
    }

    // 只重试只读查询，不重放写入。查不到可能是在途、daemon 崩溃或账本已清理。
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && origin?.vault) {
      if (!await this.waitForReady(deadline - Date.now())) break;
      if (this.status !== "connected") continue;
      if (this.baselineStatus?.vault !== origin.vault) break;
      const generation = this.generation;
      const baseline = this.baselineStatus;
      let receipt: RequestReceipt | null;
      try {
        receipt = await this.sendRaw({
          type: "req", method: "requests.get", params: { requestId },
          ...(origin.vaultId ? { vaultId: origin.vaultId } : {}),
        }, Math.min(1500, Math.max(1, deadline - Date.now()))) as RequestReceipt | null;
      } catch (error) {
        if (!(error instanceof UnacknowledgedRpcError)) break;
        receipt = null;
      }
      if (generation === this.generation && baseline === this.baselineStatus && receipt) {
        if (receipt.requestId !== requestId || receipt.method !== method) break;
        if (receipt.ok) return receipt.result as T;
        if (receipt.error) throw new RpcClientError(receipt.error);
        break;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 350));
    }
    throw new WriteOutcomeUnknown(requestId);
  }

  systemStatus() {
    return this.call<DaemonStatusInfo>("system.status");
  }
  async vaultSelect(vault: string) {
    const generation = this.generation;
    const status = await this.call<DaemonStatusInfo>("vault.select", { vault }, newRequestId("vault"));
    this.checkGeneration(generation);
    if (this.syncInFlight || this.baselineStatus?.vault !== status.vault) {
      // 旧 daemon 没有切换标记；同样先更新工作区，再交回调用方。
      const sync = this.sync(generation);
      try {
        await sync;
      } catch (err) {
        this.connectionLost(generation, this.errorMessage(err));
        throw err;
      }
    }
    return status;
  }
  async shutdownDaemon() {
    await this.call("daemon.shutdown", undefined, newRequestId("shutdown"));
  }
  snapshot() {
    return this.call<StateSnapshot>("state.snapshot");
  }
  decisionsGet(id: string) {
    return this.call<Decision>("decisions.get", { id });
  }
  decisionsAnswer(id: string, answer: unknown, requestId?: string) {
    return this.call<Decision>("decisions.answer", { id, answer }, requestId ?? newRequestId("dec"));
  }
  tasksGet(id: string) {
    return this.call<TaskDetail>("tasks.get", { id });
  }
  tasksTranscript(id: string) {
    return this.call<TranscriptItem[]>("tasks.transcript", { id });
  }
  tasksArtifactPreview(id: string, path: string) {
    return this.call<ArtifactPreview>("tasks.artifactPreview", { id, path });
  }
  tasksArtifactExport(id: string, path: string) {
    return this.call<ArtifactExportResult>("tasks.artifactExport", { id, path });
  }
  tasksCreate(input: CreateTaskBody, requestId?: string) {
    return this.writeWithReceipt<{ id: string }>("tasks.create", input, requestId ?? newRequestId("task-new"));
  }
  async tasksSetStatus(id: string, status: string, requestId?: string) {
    await this.call("tasks.setStatus", { id, status }, requestId ?? newRequestId("task-st"));
  }
  tasksDispatch(id: string, input?: DispatchTaskInput, requestId?: string) {
    return this.call<{ status: string; assignmentId: string }>(
      "tasks.dispatch",
      { id, ...(input ?? {}) },
      requestId ?? newRequestId("dispatch"),
    );
  }
  async tasksAbort(id: string, requestId?: string) {
    await this.call("tasks.abort", { id }, requestId ?? newRequestId("abort"));
  }
  async tasksMessage(id: string, text: string, requestId?: string) {
    await this.call("tasks.message", { id, text }, requestId ?? newRequestId("task-msg"));
  }
  routerInfo() {
    return this.call<RouterInfo>("router.info");
  }
  async routerMessage(text: string, mode?: "steer" | "auto", requestId?: string) {
    await this.writeWithReceipt("router.message", { text, mode: mode ?? "auto" }, requestId ?? newRequestId("msg"));
  }
  async routerAbort() {
    await this.call("router.abort");
  }
  async routerRotate() {
    await this.call("router.rotate");
  }
  routerModels() {
    return this.call<ModelsInfo>("router.models");
  }
  async routerSetModel(ref: string) {
    await this.call("router.setModel", { ref });
  }
  schedulesList() {
    return this.call<ScheduleInfo[]>("schedules.list");
  }
  schedulesPreview(input: ScheduleDraftInput) {
    return this.call<SchedulePreview>("schedules.preview", input);
  }
  schedulesUpsert(input: ScheduleSaveInput, requestId?: string) {
    return this.call<ScheduleInfo[]>("schedules.upsert", input, requestId ?? newRequestId("sch-save"));
  }
  schedulesRemove(id: string, requestId?: string) {
    return this.call<ScheduleInfo[]>("schedules.remove", { id }, requestId ?? newRequestId("sch-del"));
  }
  async schedulesToggle(id: string, disabled: boolean, requestId?: string) {
    await this.call("schedules.toggle", { id, disabled }, requestId ?? newRequestId("sch-tog"));
  }
  async schedulesRunNow(id: string, requestId?: string) {
    await this.writeWithReceipt("schedules.runNow", { id }, requestId ?? newRequestId("sch-run"));
  }
}

// ─── Fake Transport for Headless & macOS Window Tests ────────────────────────

export interface FakeTransportOptions {
  initialSetup?: boolean;
  vaultPath?: string;
}

const WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatLocalIso(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export class FakeTransport implements PipaTransport {
  readonly kind = "fake" as const;
  private setupMode: boolean;
  private vaultPath: string;
  private seq = 10;
  private instanceId = "fake-daemon-1";
  private connStatus: ConnStatus = "connected";
  private eventListeners = new Set<(frame: EventFrame) => void>();
  private connListeners = new Set<(status: ConnStatus, error?: string) => void>();
  private resyncListeners = new Set<(snapshot: StateSnapshot, status: DaemonStatusInfo) => void>();
  private requestJournal = new Map<string, unknown>();
  private routerTimers: ReturnType<typeof setTimeout>[] = [];

  private currentModel = "anthropic/claude-sonnet-4-5";
  private routerBusy = false;
  private tasks: TaskView[] = [
    {
      id: "task-101",
      title: "整理本周工作台待验收清单",
      status: "waiting",
      priority: "P1",
      role: "researcher",
      updated: "2026-12-05T02:10:00",
      created: "2026-12-05T01:40:00",
    },
    {
      id: "task-102",
      title: "补充 Daemon Unix Socket 重连测试用例",
      status: "running",
      priority: "P1",
      role: "coder",
      updated: "2026-12-05T02:15:00",
      created: "2026-12-05T01:20:00",
    },
    {
      id: "task-103",
      title: "归档 macOS 打包签名检查表",
      status: "review",
      priority: "P2",
      role: "writer",
      updated: "2026-12-05T01:05:00",
      created: "2026-12-04T20:00:00",
    },
  ];
  private decisions: Decision[] = [
    {
      id: "dec-ask-1",
      kind: "question",
      question: "是否同步导出《本周工作台验收总结.md》并发送通知摘要？",
      options: ["批准导出并发送", "仅写入产物目录", "延后到明天早上"],
      taskId: "task-101",
      level: "ask",
      createdAt: "2026-12-05T02:10:00",
      status: "pending",
    },
    {
      id: "dec-triage-1",
      kind: "triage",
      question: "晨间筛选发现 2 个候选事项，勾选需要立即转入待做的条目：",
      options: ["task-101 · 整理本周工作台待验收清单", "task-103 · 归档 macOS 打包签名检查表"],
      multi: true,
      level: "info",
      createdAt: "2026-12-05T02:05:00",
      status: "pending",
      triageRevisions: { "task-101": "rev-1", "task-103": "rev-1" },
    },
    {
      id: "dec-exp-1",
      kind: "feedback",
      question: "凌晨例行巡检发现一个失效链接，是否自动修复？",
      options: ["自动修复", "忽略"],
      taskId: "task-103",
      level: "info",
      createdAt: "2026-12-05T00:15:00",
      status: "expired",
    },
    {
      id: "dec-conflict-1",
      kind: "question",
      question: "（模拟多端并发）是否将变更日志附带写入发布说明？",
      options: ["附带变更日志", "仅保留版本号"],
      taskId: "task-101",
      level: "ask",
      createdAt: "2026-12-05T02:03:00",
      status: "pending",
    },
  ];
  private schedules: ScheduleInfo[] = [
    {
      def: {
        id: "weekday-review",
        label: "工作日验收检查",
        cron: "0 9 * * 1-5",
        catchUp: "2h",
        wake: "请检查今天待验收的任务",
      },
      kind: "cron",
      nextRun: "2026-12-07T09:00:00",
      disabled: false,
      deliveries: [
        {
          id: "deliv-1",
          scheduleId: "weekday-review",
          scheduledAtMs: 1764896400000,
          scheduledAt: "2026-12-04T09:00:00",
          late: false,
          status: "delivered",
          deliveredAt: "2026-12-04T09:00:08",
        },
      ],
    },
  ];
  private transcript: TranscriptItem[] = [
    {
      role: "user",
      text: "帮我检查今天需要推进的任务与待决项。",
      at: "2026-12-05T02:08:00",
    },
    {
      role: "assistant",
      text: "已为你梳理当前工作台状态：\n\n1. **task-101** 正在等待你确认导出方式（待决 `dec-ask-1`）。\n2. **task-102** 正在由 `coder` 执行。\n3. 工作日 `09:00` 验收检查日程已就绪。",
      at: "2026-12-05T02:08:04",
      thinking: "先汇总待决和进行中任务，再给出简洁明确的清单。",
      calls: [
        { id: "c1", name: "status", args: "{}" },
        { id: "c2", name: "read", args: '{"path":"90-Meta/missing.md"}' },
        { id: "c3", name: "edit", args: '{"path":"50-Tasks/next.md"}' },
      ],
      durationMs: 3000,
      usage: { input: 640, output: 145, cacheRead: 0, cacheWrite: 0 },
    },
    { role: "toolResult", toolCallId: "c1", text: '{"pendingDecisions":2}', durationMs: 12 },
    { role: "toolResult", toolCallId: "c2", text: "找不到笔记", isError: true, durationMs: 4 },
    { role: "toolResult", toolCallId: "c3", text: "已更新任务正文", durationMs: 18 },
  ];
  private taskBodies: Record<string, string> = {
    "task-101": "# 整理本周工作台待验收清单\n\n- 核对 macOS 桌面端待决卡片\n- 验证产物 UTF-8 预览与导出流程\n",
    "task-102": "# 补充 Daemon Unix Socket 重连测试用例\n\n覆盖断线退避与 instanceId 变更重同步。",
    "task-103": "# 归档 macOS 打包签名检查表\n\n已完成草稿输出，请审阅交付产物。",
  };
  private taskArtifacts: Record<string, Record<string, string>> = {
    "task-101": {
      "summary.md": "# 本周工作台验收总结\n\n- 桌面端与后台服务通过 Unix domain socket 通信\n- 待决支持冲突检测与过期展示\n- 产物仅支持经保存对话框安全导出\n",
    },
    "task-103": {
      "release-checklist.md": "# macOS 发布检查表\n\n1. codesign --verify --strict --deep\n2. 内嵌 pipa-daemon 与 template/\n",
    },
  };

  constructor(opts: FakeTransportOptions = {}) {
    this.setupMode = opts.initialSetup ?? false;
    this.vaultPath = opts.vaultPath ?? "/tmp/pipa-demo-vault";
  }

  private emit(event: string, data: unknown) {
    this.seq += 1;
    const frame: EventFrame = {
      type: "event",
      instanceId: this.instanceId,
      seq: this.seq,
      event,
      data,
      t: formatLocalIso(new Date()),
    };
    for (const cb of this.eventListeners) cb(frame);
  }

  emitNotification(payload: NotificationPayload) {
    this.emit("notification", payload);
  }

  simulateConnection(status: ConnStatus, error?: string) {
    this.connStatus = status;
    for (const cb of this.connListeners) cb(status, error);
  }

  resolveDecisionExternally(id: string, answer: unknown) {
    const dec = this.decisions.find((d) => d.id === id);
    if (!dec) return;
    dec.status = "answered";
    dec.answer = answer;
    dec.answeredAt = formatLocalIso(new Date());
    this.emit("state", undefined);
  }

  onEvent(listener: (frame: EventFrame) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onConnectionChange(listener: (status: ConnStatus, error?: string) => void): () => void {
    this.connListeners.add(listener);
    listener(this.connStatus);
    return () => this.connListeners.delete(listener);
  }

  onResync(listener: (snapshot: StateSnapshot, status: DaemonStatusInfo) => void): () => void {
    this.resyncListeners.add(listener);
    return () => this.resyncListeners.delete(listener);
  }

  async connect(): Promise<void> {
    const snap = await this.snapshot();
    const st = await this.systemStatus();
    for (const cb of this.resyncListeners) cb(snap, st);
    this.simulateConnection("connected");
  }

  disconnect(): void {
    this.simulateConnection("disconnected");
  }

  async systemStatus(): Promise<DaemonStatusInfo> {
    return {
      instanceId: this.instanceId,
      setup: this.setupMode,
      ...(this.setupMode ? {} : { vault: this.vaultPath, vaultId: "fake-vault-1" }),
      pid: 4242,
      startedAt: "2026-12-05T02:00:00.000Z",
      socketPath: "/tmp/pipa-fake.sock",
    };
  }

  async vaultSelect(vault: string): Promise<DaemonStatusInfo> {
    this.vaultPath = vault.trim() || this.vaultPath;
    this.setupMode = false;
    this.emit("state", undefined);
    return this.systemStatus();
  }

  async shutdownDaemon(): Promise<void> {
    for (const cb of this.connListeners) cb("disconnected");
  }

  async snapshot(): Promise<StateSnapshot> {
    return {
      setup: this.setupMode,
      vault: this.setupMode ? undefined : this.vaultPath,
      timezone: "Asia/Shanghai",
      now: formatLocalIso(new Date()),
      today: "2026-12-05",
      tasks: this.tasks.map((t) => ({ ...t })),
      decisions: this.decisions.map((d) => ({ ...d })),
      assignments: [
        {
          id: "asg-1",
          taskId: "task-102",
          role: "coder",
          status: "running",
          createdAt: "2026-12-05T02:10:00",
          startedAt: "2026-12-05T02:10:01",
          lastText: "正在验证断线重连时订阅水位的连续性…",
        },
      ],
      schedules: this.schedules.map((s) => ({ ...s, def: { ...s.def } })),
      connectors: [{ id: "git-log", run: "git log -n 5", authorized: true }],
      system: {
        bun: "1.3.0",
        pi: "1.6.1",
        model: this.currentModel,
        routerBusy: this.routerBusy,
        maxWorkers: 3,
        roles: [
          { name: "coder", description: "编写代码与测试" },
          { name: "researcher", description: "调研与整理文档" },
          { name: "writer", description: "撰写汇报与检查表" },
        ],
      },
    };
  }

  async decisionsGet(id: string): Promise<Decision> {
    const found = this.decisions.find((d) => d.id === id);
    if (!found) throw new RpcClientError({ code: "NOT_FOUND", message: `未找到待决项：${id}` });
    return { ...found };
  }

  async decisionsAnswer(id: string, answer: unknown, requestId?: string): Promise<Decision> {
    if (requestId && this.requestJournal.has(requestId)) {
      return { ...(this.requestJournal.get(requestId) as Decision) };
    }
    const found = this.decisions.find((d) => d.id === id);
    if (!found) throw new RpcClientError({ code: "NOT_FOUND", message: `未找到待决项：${id}` });
    if (found.id === "dec-conflict-1" && found.status === "pending") {
      found.status = "answered";
      found.answer = "附带变更日志（已由 TUI 处理）";
      found.answeredAt = formatLocalIso(new Date());
      this.emit("state", undefined);
    }
    if (found.status !== "pending") {
      throw new RpcClientError({
        code: "DECISION_ALREADY_RESOLVED",
        message: "该待决项已由其他端处理或已过期",
        details: { decision: { ...found } },
      });
    }
    found.status = "answered";
    found.answer = answer;
    found.answeredAt = formatLocalIso(new Date());
    if (found.taskId) {
      const task = this.tasks.find((t) => t.id === found.taskId);
      if (task && task.status === "waiting") task.status = "running";
    }
    if (requestId) this.requestJournal.set(requestId, { ...found });
    this.emit("state", undefined);
    return { ...found };
  }

  async tasksGet(id: string): Promise<TaskDetail> {
    const task = this.tasks.find((t) => t.id === id);
    if (!task) throw new RpcClientError({ code: "NOT_FOUND", message: `任务不存在：${id}` });
    const files = Object.keys(this.taskArtifacts[id] ?? {});
    return {
      path: `${this.vaultPath}/10-Tasks/${id}.md`,
      meta: { id: task.id, title: task.title, status: task.status, priority: task.priority, role: task.role },
      body: this.taskBodies[id] ?? "",
      assignments: task.status === "running"
        ? [{ id: "asg-1", taskId: id, role: task.role ?? "coder", status: "running", createdAt: "2026-12-05T02:10:00" }]
        : [],
      artifacts: files,
      running: task.status === "running",
    };
  }

  async tasksTranscript(id: string): Promise<TranscriptItem[]> {
    return [
      {
        role: "assistant",
        text: `任务 ${id} 已读取工作区上下文并生成检查清单。`,
        at: "2026-12-05T02:11:00",
      },
    ];
  }

  async tasksArtifactPreview(id: string, path: string): Promise<ArtifactPreview> {
    const content = this.taskArtifacts[id]?.[path];
    if (content === undefined) throw new RpcClientError({ code: "NOT_FOUND", message: `产物不存在：${path}` });
    return { kind: "text", path, size: content.length, text: content };
  }

  async tasksArtifactExport(id: string, path: string): Promise<ArtifactExportResult> {
    const content = this.taskArtifacts[id]?.[path];
    if (content === undefined) throw new RpcClientError({ code: "NOT_FOUND", message: `产物不存在：${path}` });
    const bytes = new TextEncoder().encode(content);
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return { path, size: bytes.length, bytesBase64: btoa(bin) };
  }

  async tasksCreate(input: CreateTaskBody, requestId?: string): Promise<{ id: string }> {
    if (requestId && this.requestJournal.has(requestId)) {
      return this.requestJournal.get(requestId) as { id: string };
    }
    const id = `task-${104 + this.tasks.length}`;
    this.tasks.unshift({
      id,
      title: input.title,
      status: input.dispatch ? "running" : "ready",
      priority: input.priority ?? "P2",
      created: formatLocalIso(new Date()),
      updated: formatLocalIso(new Date()),
    });
    this.taskBodies[id] = input.body ?? `# ${input.title}\n\n${input.instructions ?? ""}`;
    const res = { id };
    if (requestId) this.requestJournal.set(requestId, res);
    this.emit("state", undefined);
    return res;
  }

  async tasksSetStatus(id: string, status: string): Promise<void> {
    const task = this.tasks.find((t) => t.id === id);
    if (task) task.status = status;
    this.emit("state", undefined);
  }

  async tasksDispatch(id: string, input?: DispatchTaskInput): Promise<{ status: string; assignmentId: string }> {
    const task = this.tasks.find((t) => t.id === id);
    if (task) {
      task.status = "running";
      if (input?.role) task.role = input.role;
    }
    this.emit("state", undefined);
    return { status: "running", assignmentId: `asg-${Date.now()}` };
  }

  async tasksAbort(id: string): Promise<void> {
    const task = this.tasks.find((t) => t.id === id);
    if (task && task.status === "running") task.status = "blocked";
    this.emit("state", undefined);
  }

  async tasksMessage(id: string, text: string): Promise<void> {
    this.emit("worker_delta", { taskId: id, assignmentId: "asg-1", delta: `\n[收到指令] ${text}\n` });
  }

  async routerInfo(): Promise<RouterInfo> {
    return {
      busy: this.routerBusy,
      model: this.currentModel,
      commands: [
        { name: "intake", description: "拉取外部连接器并归并新任务", source: "skill" },
        { name: "review", description: "汇总今日待验收事项", source: "prompt" },
      ],
      contextUsage: { tokens: 12400, contextWindow: 200000, percent: 6.2 },
      transcript: this.transcript.map((item) => ({ ...item })),
    };
  }

  private clearRouterTimers() {
    for (const timer of this.routerTimers) clearTimeout(timer);
    this.routerTimers = [];
  }

  async routerMessage(text: string): Promise<void> {
    this.clearRouterTimers();
    const at = formatLocalIso(new Date());
    this.transcript.push({ role: "user", text, at });
    this.routerBusy = true;

    const pendingTotal = this.decisions.filter((d) => d.status === "pending").length;
    const thinking1 = `正在核对「${text}」，先查询当前工作台状态与待决列表。`;
    const thinking2 = `已取得最新状态（共 ${pendingTotal} 项待决），整理简洁答复。`;
    const toolId = `call-${Date.now().toString(36)}`;
    const toolOutput = JSON.stringify({ pendingDecisions: pendingTotal, runningTasks: this.tasks.filter((t) => t.status === "running").length });
    const reply = `收到：「${text}」。当前有 **${pendingTotal}** 条待决事项，已同步后台工作台。`;

    // 模拟真实 pi SDK 的多步轮次：步骤1思考并调工具 -> tool_execution -> 步骤2思考并输出结论。
    this.emit("router", { busy: true });
    this.emit("router_step", { phase: "start" });
    this.emit("router_thinking", { delta: thinking1 });

    this.routerTimers.push(
      setTimeout(() => {
        this.emit("router_step", { phase: "end", durationMs: 15 });
        this.emit("router_tool", { id: toolId, name: "status", args: {} });
      }, 10),
      setTimeout(() => {
        this.emit("router_tool", { id: toolId, name: "status", end: true, isError: false, durationMs: 10, output: toolOutput });
        this.emit("router_step", { phase: "start" });
        this.emit("router_thinking", { delta: thinking2 });
        this.emit("router_delta", { delta: reply.slice(0, Math.ceil(reply.length / 2)) });
      }, 22),
      setTimeout(() => {
        this.emit("router_delta", { delta: reply.slice(Math.ceil(reply.length / 2)) });
        this.routerBusy = false;
        const doneAt = formatLocalIso(new Date());
        this.transcript.push(
          {
            role: "assistant",
            text: "",
            thinking: thinking1,
            calls: [{ id: toolId, name: "status", args: "{}" }],
            durationMs: 15,
            usage: { input: 620, output: 45, cacheRead: 0, cacheWrite: 0 },
            at: doneAt,
          },
          {
            role: "toolResult",
            toolCallId: toolId,
            toolName: "status",
            text: toolOutput,
            isError: false,
            durationMs: 10,
            at: doneAt,
          },
          {
            role: "assistant",
            text: reply,
            thinking: thinking2,
            durationMs: 20,
            usage: { input: 680, output: 64, cacheRead: 0, cacheWrite: 0 },
            at: doneAt,
            outcome: "stop",
          },
        );
        this.emit("router_step", { phase: "end", durationMs: 20 });
        this.emit("router", { busy: false });
        this.emit("state", undefined);
        this.clearRouterTimers();
      }, 36),
    );
  }

  async routerAbort(): Promise<void> {
    this.clearRouterTimers();
    this.routerBusy = false;
    this.emit("router", { busy: false });
  }

  async routerRotate(): Promise<void> {
    this.transcript.push({
      role: "assistant",
      text: "已完成上下文交接，已切换到新会话。",
      at: formatLocalIso(new Date()),
      outcome: "stop",
    });
    this.emit("state", undefined);
  }

  async routerModels(): Promise<ModelsInfo> {
    return {
      current: this.currentModel,
      models: [
        { ref: "anthropic/claude-sonnet-4-5", label: "Claude Sonnet 4.5", provider: "Anthropic", reasoning: true },
        { ref: "openai/gpt-5", label: "GPT-5", provider: "OpenAI", reasoning: true },
        { ref: "google/gemini-2.5-pro", label: "Gemini 2.5 Pro", provider: "Google", reasoning: true },
      ],
    };
  }

  async routerSetModel(ref: string): Promise<void> {
    this.currentModel = ref;
    this.emit("state", undefined);
  }

  async schedulesList(): Promise<ScheduleInfo[]> {
    return this.schedules.map((s) => ({ ...s, def: { ...s.def } }));
  }

  async schedulesPreview(input: ScheduleDraftInput): Promise<SchedulePreview> {
    const tz = "Asia/Shanghai";
    if (input.kind === "at") {
      const target =
        typeof input.afterMinutes === "number" && input.afterMinutes > 0
          ? new Date(Date.now() + input.afterMinutes * 60_000)
          : input.at
            ? new Date(input.at)
            : null;
      if (!target || Number.isNaN(target.getTime())) {
        return { valid: false, error: "请输入有效的本地日期时间或延迟分钟数", kind: "at", timezone: tz, occurrences: [] };
      }
      const iso = formatLocalIso(target);
      const wd = WEEKDAYS_ZH[target.getDay()] ?? "";
      return {
        valid: true,
        kind: "at",
        timezone: tz,
        resolvedAt: iso,
        occurrences: [{ at: iso, weekday: wd, timezone: tz, display: `${iso.replace("T", " ")} (${wd} · ${tz})` }],
      };
    }
    if (input.kind === "every") {
      if (!input.every?.trim()) {
        return { valid: false, error: "请输入间隔时长（如 30m 或 2h）", kind: "every", timezone: tz, occurrences: [] };
      }
      const d1 = new Date(Date.now() + 30 * 60_000);
      const iso1 = formatLocalIso(d1);
      return {
        valid: true,
        kind: "every",
        timezone: tz,
        occurrences: [{ at: iso1, weekday: WEEKDAYS_ZH[d1.getDay()] ?? "", timezone: tz, display: `${iso1.replace("T", " ")} (${tz})` }],
      };
    }
    if (!input.cron?.trim()) {
      return { valid: false, error: "请输入五段 Cron 表达式", kind: "cron", timezone: tz, occurrences: [] };
    }
    return {
      valid: true,
      kind: "cron",
      timezone: tz,
      occurrences: [
        { at: "2026-12-07T09:00:00", weekday: "周一", timezone: tz, display: "2026-12-07 09:00:00 (周一 · Asia/Shanghai)" },
        { at: "2026-12-08T09:00:00", weekday: "周二", timezone: tz, display: "2026-12-08 09:00:00 (周二 · Asia/Shanghai)" },
        { at: "2026-12-09T09:00:00", weekday: "周三", timezone: tz, display: "2026-12-09 09:00:00 (周三 · Asia/Shanghai)" },
      ],
    };
  }

  async schedulesUpsert(input: ScheduleSaveInput): Promise<ScheduleInfo[]> {
    const idx = this.schedules.findIndex((s) => s.def.id === input.id);
    const next: ScheduleInfo = {
      def: {
        id: input.id,
        label: input.label,
        ...(input.kind === "at" ? { at: input.at } : input.kind === "every" ? { every: input.every } : { cron: input.cron }),
        catchUp: input.catchUp ?? "2h",
        wake: input.wake,
        intake: input.intake,
      },
      kind: input.kind,
      nextRun: input.at ?? "2026-12-07T09:00:00",
      disabled: false,
      deliveries: [
        {
          id: `deliv-${Date.now()}`,
          scheduleId: input.id,
          scheduledAtMs: Date.now() + 60_000,
          scheduledAt: input.at ?? "2026-12-07T09:00:00",
          late: false,
          status: "planned",
        },
      ],
    };
    if (idx >= 0) this.schedules[idx] = next;
    else this.schedules.push(next);
    this.emit("state", undefined);
    return this.schedulesList();
  }

  async schedulesRemove(id: string): Promise<ScheduleInfo[]> {
    this.schedules = this.schedules.filter((s) => s.def.id !== id);
    this.emit("state", undefined);
    return this.schedulesList();
  }

  async schedulesToggle(id: string, disabled: boolean): Promise<void> {
    const found = this.schedules.find((s) => s.def.id === id);
    if (found) found.disabled = disabled;
    this.emit("state", undefined);
  }

  async schedulesRunNow(id: string): Promise<void> {
    const found = this.schedules.find((s) => s.def.id === id);
    if (found) found.lastRun = formatLocalIso(new Date());
    this.emit("state", undefined);
  }
}
