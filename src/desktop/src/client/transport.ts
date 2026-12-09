import { PipaClient, PipaPlatform } from "pipa-native";
import type {
  AuditEvent, ReviewInfo, MetaSaveInput, ProposalResolveInput, ManagementInfo, ManagementChange,
  NotifySaveInput, NotifySettings, TaskArchivePreview, TaskArchiveResult,
  ArtifactExportResult,
  ArtifactPreview,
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
  ServerFrame,
  StateSnapshot,
  TaskDetail,
  TranscriptItem,
} from "./types";

import { formatProtocolMismatchMessage, parseServerProtocolVersion, PROTOCOL_VERSION } from "./types";
export { PROTOCOL_VERSION } from "./types";

import { RpcClientError, UnacknowledgedRpcError, WriteOutcomeUnknown, newRequestId, type ConnStatus, type EventFrame, type PipaTransport, type TrackedWrite, type RequestReceipt } from "./transport-api";
export * from "./transport-api";
export { FakeTransport, type FakeTransportOptions } from "./fake-transport";

let reqSeq = 0;
function nextFrameId(): string {
  reqSeq += 1;
  return `f-${Date.now().toString(36)}-${reqSeq}`;
}

// ─── Real Unix Socket Transport ──────────────────────────────────────────────

export type SocketClient = Pick<PipaClient, "connect" | "sendLine" | "onLine" | "onClose" | "isConnected" | "close" | "dispose">;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class RealTransport implements PipaTransport {
  readonly kind = "real" as const;
  private socketPathOverride?: string;
  private client: SocketClient | null = null;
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

  constructor(socketPath?: string, private readonly createSocket: (path: string) => SocketClient = (path) => new PipaClient(path)) {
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
      let daemonPid: number | undefined;
      if (opts?.autoLaunchDaemon !== false) {
        const status = PipaPlatform.backgroundServiceStatus(targetSocket);
        daemonPid = status.daemonPid ?? undefined;
        if (!status.daemonRunning) {
          const launch = await PipaPlatform.ensureDaemonRunning(opts?.vaultHint ?? null, this.socketPathOverride ?? null);
          targetSocket = launch.socketPath;
        }
      }
      this.checkGeneration(generation);
      const client = this.createSocket(targetSocket);
      this.client = client;
      this.bufferedEvents = [];
      this.offLine = client.onLine((line) => {
        if (generation === this.generation) this.handleIncomingLine(line);
      });
      this.offClose = client.onClose((reason) => this.connectionLost(generation, reason));
      await client.connect(5000);
      this.checkGeneration(generation);
      let hello: Extract<ServerFrame, { type: "hello_ok" }>;
      try {
        hello = (await this.sendRaw({
          type: "hello",
          protocolVersion: PROTOCOL_VERSION,
          client: { name: "pipa-desktop", version: "0.1.0" },
        })) as Extract<ServerFrame, { type: "hello_ok" }>;
      } catch (err) {
        if (err instanceof RpcClientError && err.code === "UNSUPPORTED_VERSION") {
          const serverProtocolVersion = parseServerProtocolVersion(err);
          const details = err.details && typeof err.details === "object"
            ? (err.details as Record<string, unknown>)
            : undefined;
          const pid = typeof details?.pid === "number" ? details.pid : daemonPid;
          throw new RpcClientError({
            code: err.code,
            message: formatProtocolMismatchMessage({
              serverProtocolVersion,
              clientProtocolVersion: PROTOCOL_VERSION,
              daemonPid: pid,
              rawMessage: err.message,
            }),
            details: err.details,
          });
        }
        throw err;
      }
      this.checkGeneration(generation);
      if (hello.type !== "hello_ok" || hello.protocolVersion !== PROTOCOL_VERSION) {
        throw new RpcClientError({
          code: "UNSUPPORTED_VERSION",
          message: formatProtocolMismatchMessage({
            serverProtocolVersion: hello.type === "hello_ok" ? hello.protocolVersion : undefined,
            clientProtocolVersion: PROTOCOL_VERSION,
            daemonPid,
          }),
        });
      }
      await this.sync(generation);
    } catch (err) {
      if (generation === this.generation) {
        const incompatible = err instanceof RpcClientError && err.code === "UNSUPPORTED_VERSION";
        this.resetConnection(this.errorMessage(err));
        if (retry && !incompatible) this.scheduleReconnect(this.errorMessage(err));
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

  private async writeWithReceipt<T>(method: TrackedWrite, params: unknown, requestId: string, vaultId?: string): Promise<T> {
    const origin = this.baselineStatus;
    if (vaultId && origin?.vaultId !== vaultId) throw new RpcClientError({ code: "VAULT_CHANGED", message: "当前 Vault 已切换" });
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

  archivePreview(vaultId: string) { return this.call<TaskArchivePreview>("tasks.archivePreview", undefined, undefined, vaultId); }
  archiveTasks(vaultId: string, revision: string) { return this.writeWithReceipt<TaskArchiveResult>("tasks.archive", { revision }, newRequestId("archive"), vaultId); }
  notifyGet(vaultId: string) { return this.call<NotifySettings>("notify.get", undefined, undefined, vaultId); }
  notifySave(vaultId: string, input: NotifySaveInput) { return this.writeWithReceipt<NotifySettings>("notify.save", input, newRequestId("notify-save"), vaultId); }
  async notifyTest(vaultId: string, revision: string) {
    await this.writeWithReceipt("notify.test", { revision }, newRequestId("notify-test"), vaultId);
  }
  managementGet(vaultId: string) { return this.call<ManagementInfo>("management.get", undefined, undefined, vaultId); }
  async managementChange(vaultId: string, input: ManagementChange) {
    await this.writeWithReceipt("management.change", input, newRequestId("management"), vaultId);
  }
  reviewGet(vaultId: string) { return this.call<ReviewInfo>("review.get", undefined, undefined, vaultId); }
  async reviewSave(vaultId: string, input: MetaSaveInput) {
    await this.writeWithReceipt("review.save", input, newRequestId("meta"), vaultId);
  }
  async reviewResolve(vaultId: string, input: ProposalResolveInput) {
    await this.writeWithReceipt("review.resolve", input, newRequestId("proposal"), vaultId);
  }
  auditTail(vaultId: string, limit: number) { return this.call<AuditEvent[]>("audit.tail", { limit }, undefined, vaultId); }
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
  async tasksSetOptions(id: string, allowWorkerDone: boolean, requestId?: string) {
    await this.call("tasks.setOptions", { id, allowWorkerDone }, requestId ?? newRequestId("task-opt"));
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
