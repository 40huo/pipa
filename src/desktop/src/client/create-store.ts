import { batch, computed, Notifications, signal } from "nsh";
import { Application, isAvailable as desktopAvailable } from "nsh/desktop";
import { PipaPlatform, type BackgroundServiceInfo } from "pipa-native";
import { confirmAlert, toast } from "../ui";
import {
  type ConnStatus,
  newRequestId,
  type PipaTransport,
  RpcClientError,
  WriteOutcomeUnknown,
} from "./transport-api";
import type {
  ArtifactPreview,
  CreateTaskBody,
  DaemonStatusInfo,
  Decision,
  DispatchTaskInput,
  ModelsInfo,
  NotificationPayload,
  RouterInfo,
  ScheduleDraftInput,
  ScheduleInfo,
  ScheduleSaveInput,
  StateSnapshot,
  TaskDetail,
  TranscriptItem,
} from "./types";

import { createPreferences } from "./preferences";
export { DEFAULT_ROUTER_NAME, type AppearancePref } from "./preferences";

export type AppSection = "chat" | "decisions" | "tasks" | "schedules" | "settings" | "review" | "management";
export interface LiveToolItem {
  id: string;
  name: string;
  args?: string;
  state: "running" | "done" | "error";
  durationMs?: number;
  output?: string;
}

export interface LiveStepItem {
  id: string;
  thinking: string;
  thinkingStartedAt: number | null;
  thinkingSeconds: number | null;
  text: string;
  tools: LiveToolItem[];
  closed: boolean;
}

export interface LiveBuffer {
  active: boolean;
  steps: LiveStepItem[];
}

export interface PendingUserMessage {
  id: string;
  text: string;
  at: string;
}

const emptyLive = (): LiveBuffer => ({
  active: false,
  steps: [],
});

function createLiveStep(index: number): LiveStepItem {
  return {
    id: `live-step-${index}`,
    thinking: "",
    thinkingStartedAt: null,
    thinkingSeconds: null,
    text: "",
    tools: [],
    closed: false,
  };
}

function finishStepThinking(step: LiveStepItem): void {
  if (step.thinkingStartedAt !== null && step.thinkingSeconds === null) {
    step.thinkingSeconds = Math.max(1, Math.round((Date.now() - step.thinkingStartedAt) / 1000));
  }
}

function formatLocalStamp(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatToolArgs(args: unknown): string | undefined {
  if (args === undefined) return undefined;
  if (typeof args === "string") return args;
  try {
    return JSON.stringify(args);
  } catch {
    return String(args);
  }
}

// ─── Reactive App Store ──────────────────────────────────────────────────────

/** 每个实例独立拥有连接、缓存、读取代次与流式状态。 */
export function createAppStore(initialTransport: PipaTransport) {
  function ensureWritableStep(): LiveStepItem {
    const last = pendingRouterLive.steps[pendingRouterLive.steps.length - 1];
    if (last && !last.closed) return last;
    const created = createLiveStep(pendingRouterLive.steps.length);
    pendingRouterLive.steps.push(created);
    return created;
  }

  let activeTransport = initialTransport;
  let disposed = false;
  let offTransport: (() => void)[] = [];
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  // 同一 Vault 重连会淘汰读响应，但不能取消该 Vault 的离线发送队列。
  let workspaceGeneration = 0;
  let vaultGeneration = 0;
  let refreshRequested = false;
  let refreshInFlight: Promise<void> | null = null;
  let routerRead = 0;
  let modelsRead = 0;
  let taskRead = 0;
  let decisionRead = 0;
  let liveFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let endedLiveGeneration: number | null = null;
  let liveGeneration = 0;
  let flushingVault: number | null = null;
  let pendingRouterLive = emptyLive();
  const pendingWorkerLive = new Map<string, string>();
  let knownNotifiedIds = new Set<string>();

  const connStatus = signal<ConnStatus>("disconnected");
  const connError = signal<string | null>(null);
  const daemonStatus = signal<DaemonStatusInfo | null>(null);
  const backgroundStatus = signal<BackgroundServiceInfo | null>(null);
  const launchAtLoginState = signal<boolean>(false);

  const snapshot = signal<StateSnapshot | null>(null);
  const routerInfo = signal<RouterInfo | null>(null);
  const modelsInfo = signal<ModelsInfo | null>(null);
  const routerBusy = signal<boolean>(false);
  const routerError = signal<string | null>(null);
  const routerLive = signal<LiveBuffer>(emptyLive());
  const optimisticUserMessage = signal<PendingUserMessage | null>(null);
  const offlineQueue = signal<PendingUserMessage[]>([]);

  const selectedTaskId = signal<string | null>(null);
  const taskDetail = signal<TaskDetail | null>(null);
  const taskTranscript = signal<TranscriptItem[]>([]);
  const workerLive = signal<Record<string, string>>({});
  const artifactPreviews = signal<Record<string, ArtifactPreview>>({});

  const activeSection = signal<AppSection>("chat");
  const focusedDecisionId = signal<string | null>(null);
  const focusedDecisionRecord = signal<Decision | null>(null);

  const preferences = createPreferences();
  const { sidebarOpen, appearance, savedPlacement, lastVaultHint, chatDraft, routerName, routerDisplayName, setAppearance, toggleSidebar, setChatDraft, setRouterName, loadDecisionDraft, saveDecisionDraft, saveWindowPlacement, hydratePreferences, rememberVault } = preferences;
  const paletteOpen = signal<boolean>(false);
  const newScheduleModalOpen = signal<boolean>(false);
  const newTaskModalOpen = signal<boolean>(false);


  const isSetupRequired = computed(() => snapshot()?.setup === true);

  const pendingDecisions = computed(() =>
    (snapshot()?.decisions ?? []).filter((d) => d.status === "pending"),
  );

  const pendingCount = computed(() => pendingDecisions().length);

  const runningCount = computed(
    () => (snapshot()?.tasks ?? []).filter((t) => t.status === "running").length,
  );

  function getTransport(): PipaTransport {
    return activeTransport;
  }

  function refreshBackgroundInfo() {
    try {
      backgroundStatus.set(PipaPlatform.backgroundServiceStatus(daemonStatus()?.socketPath ?? null));
    } catch {
      // 无原生环境时忽略。
    }
    if (desktopAvailable) {
      void Application.launchAtLogin()
        .then((enabled) => launchAtLoginState.set(enabled))
        .catch(() => {
          // 非签名打包态下保持当前已知状态。
        });
    }
  }

  function flushLiveDeltas() {
    if (liveFlushTimer) clearTimeout(liveFlushTimer);
    liveFlushTimer = null;
    batch(() => {
      routerLive.set({
        active: pendingRouterLive.active,
        steps: pendingRouterLive.steps.map((step) => ({
          ...step,
          tools: step.tools.map((tool) => ({ ...tool })),
        })),
      });
      if (pendingWorkerLive.size > 0) {
        const next = { ...workerLive() };
        for (const [taskId, text] of pendingWorkerLive) {
          next[taskId] = text;
        }
        pendingWorkerLive.clear();
        workerLive.set(next);
      }
    });
  }

  function resetRouterLive() {
    endedLiveGeneration = null;
    pendingRouterLive = emptyLive();
    routerLive.set(emptyLive());
  }

  function finishAllLiveThinking(closeSteps = false) {
    for (const step of pendingRouterLive.steps) {
      finishStepThinking(step);
      if (closeSteps) step.closed = true;
    }
  }

  function clearRouterError() {
    routerError.set(null);
  }

  function scheduleLiveFlush() {
    if (liveFlushTimer) return;
    liveFlushTimer = setTimeout(flushLiveDeltas, 40);
  }

  function scheduleWorkspaceRefresh() {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void refreshWorkspace();
    }, 60);
  }

  async function refreshRouterOnly(): Promise<void> {
    const snap = snapshot();
    if (!snap || snap.setup) return;
    const generation = workspaceGeneration;
    const read = ++routerRead;
    const live = liveGeneration;
    try {
      const rInfo = await activeTransport.routerInfo();
      if (workspaceGeneration !== generation || read !== routerRead || live !== liveGeneration) return;
      batch(() => {
        routerInfo.set(rInfo);
        routerBusy.set(rInfo.busy);
        const opt = optimisticUserMessage();
        if (opt) {
          const tail = rInfo.transcript.slice(-6);
          const matched = tail.some((item) => item.role === "user" && item.text.trim() === opt.text.trim());
          if (matched || !rInfo.busy) optimisticUserMessage.set(null);
        }
        if (!rInfo.busy && live === liveGeneration && (!pendingRouterLive.active || endedLiveGeneration === live)) resetRouterLive();
      });
    } catch {
      // 重连或 setup 切换时由订阅的新快照恢复正式转录。
    }
  }

  async function flushOfflineQueue(): Promise<void> {
    const vault = vaultGeneration;
    if (flushingVault === vault) return;
    flushingVault = vault;
    try {
      while (vault === vaultGeneration && connStatus() === "connected" && !snapshot()?.setup && offlineQueue().length > 0) {
        const next = offlineQueue()[0];
        if (!next) break;
        offlineQueue.set(offlineQueue().slice(1));
        try {
          optimisticUserMessage.set(next);
          await activeTransport.routerMessage(next.text, "auto", next.id);
          if (vault === vaultGeneration) void refreshRouterOnly();
        } catch (err) {
          if (vault !== vaultGeneration) break;
          optimisticUserMessage.set(null);
          if (err instanceof RpcClientError && err.code === "DISCONNECTED") {
            // 未交给 socket，保留原请求编号等待下次连接。
            offlineQueue.set([next, ...offlineQueue()]);
            break;
          }
          void toast({
            kind: err instanceof WriteOutcomeUnknown ? "warning" : "error",
            title: err instanceof WriteOutcomeUnknown ? "发送结果待确认" : "离线消息发送失败",
            description: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } finally {
      if (flushingVault === vault) flushingVault = null;
    }
  }

  function updateBadge(count: number) {
    try {
      void Notifications.setBadge(count);
    } catch {
      // headless 或无权限时忽略。
    }
  }

  async function handleNotifyEvent(payload: NotificationPayload) {
    const vault = vaultGeneration;
    if (payload.decisionId && knownNotifiedIds.has(payload.decisionId)) return;
    if (payload.decisionId) knownNotifiedIds.add(payload.decisionId);
    if (payload.level === "info" && !payload.decisionId) return;
    try {
      const shown = await Notifications.show({
        id: payload.decisionId ?? `pipa-${Date.now()}`,
        title: payload.title,
        body: payload.text,
      });
      if (!shown && vault === vaultGeneration) {
        void toast({
          id: payload.decisionId ? `notif-${payload.decisionId}` : undefined,
          kind: payload.level === "urgent" ? "warning" : "info",
          title: payload.title,
          description: payload.text,
          action: payload.decisionId ? "去处理" : undefined,
        }).then((ans) => {
          if (vault === vaultGeneration && ans === "去处理" && payload.decisionId) {
            void openDecisionById(payload.decisionId);
          }
        });
      }
    } catch {
      // 通知通道不可用时保留页内提示。
    }
  }

  function detachTransport() {
    for (const off of offTransport) off();
    offTransport = [];
  }

  function attachTransport(t: PipaTransport) {
    detachTransport();
    activeTransport = t;
    offTransport.push(
      t.onConnectionChange((status, err) => {
        if (status !== "connected") workspaceGeneration += 1;
        batch(() => {
          connStatus.set(status);
          connError.set(err ?? null);
        });
        if (status === "connected") {
          void refreshAuxState();
          if (offlineQueue().length > 0) void flushOfflineQueue();
        }
      }),
      t.onResync(applyBaseline),
      t.onEvent((frame) => {
        switch (frame.event) {
          case "router": {
            const data = frame.data as { busy?: boolean; queued?: boolean };
            if (data?.busy) {
              routerBusy.set(true);
              if (!data.queued && (!pendingRouterLive.active || endedLiveGeneration !== null)) {
                liveGeneration += 1;
                endedLiveGeneration = null;
                routerError.set(null);
                pendingRouterLive = {
                  active: true,
                  steps: [],
                };
                flushLiveDeltas();
              }
            } else {
              routerBusy.set(false);
              finishAllLiveThinking(true);
              flushLiveDeltas();
              endedLiveGeneration = ++liveGeneration;
              // 读取成功且仍是同一轮才交接；失败或被更新的读取取代时保留临时输出。
              void refreshRouterOnly();
              scheduleWorkspaceRefresh();
            }
            break;
          }
          case "router_step": {
            const data = frame.data as { phase?: "start" | "end"; durationMs?: number };
            routerBusy.set(true);
            pendingRouterLive.active = true;
            if (data?.phase === "start") {
              pendingRouterLive.steps.push(createLiveStep(pendingRouterLive.steps.length));
              scheduleLiveFlush();
            } else if (data?.phase === "end") {
              const last = pendingRouterLive.steps[pendingRouterLive.steps.length - 1];
              if (last) {
                finishStepThinking(last);
                last.closed = true;
              }
              scheduleLiveFlush();
            }
            break;
          }
          case "router_thinking": {
            const data = frame.data as { delta?: string };
            if (data?.delta) {
              routerBusy.set(true);
              pendingRouterLive.active = true;
              const step = ensureWritableStep();
              if (step.thinkingStartedAt === null) {
                step.thinkingStartedAt = Date.now();
                step.thinkingSeconds = null;
              }
              step.thinking += data.delta;
              scheduleLiveFlush();
            }
            break;
          }
          case "router_delta": {
            const data = frame.data as { delta?: string };
            if (data?.delta) {
              routerBusy.set(true);
              pendingRouterLive.active = true;
              const step = ensureWritableStep();
              finishStepThinking(step);
              step.text += data.delta;
              scheduleLiveFlush();
            }
            break;
          }
          case "router_tool": {
            const data = frame.data as {
              id?: string;
              name?: string;
              args?: unknown;
              end?: boolean;
              isError?: boolean;
              durationMs?: number;
              output?: string;
            };
            if (data?.name) {
              routerBusy.set(true);
              pendingRouterLive.active = true;
              // pi SDK 在 message_end（router_step: end）之后才派发 tool_execution_start/end，
              // 因此优先匹配已有调用或挂到最近一步上，避免工具行被拆成独立无头步骤。
              let targetStep = data.id
                ? pendingRouterLive.steps.find((s) => s.tools.some((t) => t.id === data.id))
                : undefined;
              if (!targetStep) {
                targetStep =
                  pendingRouterLive.steps[pendingRouterLive.steps.length - 1] ?? ensureWritableStep();
              }
              finishStepThinking(targetStep);
              const callId = data.id || `${data.name}-${targetStep.tools.length}`;
              const idx = targetStep.tools.findIndex((tool) => tool.id === callId);
              const prev = idx >= 0 ? targetStep.tools[idx] : undefined;
              const entry: LiveToolItem = {
                id: callId,
                name: data.name,
                args: formatToolArgs(data.args) ?? prev?.args,
                state: data.end ? (data.isError ? "error" : "done") : "running",
                durationMs: data.durationMs ?? prev?.durationMs,
                output: data.output ?? prev?.output,
              };
              if (idx >= 0) targetStep.tools[idx] = entry;
              else targetStep.tools.push(entry);
              scheduleLiveFlush();
            }
            break;
          }
          case "router_error": {
            const data = frame.data as { message?: string };
            const message = data?.message || "Router 运行失败";
            liveGeneration += 1;
            routerBusy.set(false);
            routerError.set(message);
            resetRouterLive();
            void refreshRouterOnly();
            void toast({ kind: "error", title: "Router 回复失败", description: message });
            break;
          }
          case "worker_delta": {
            const data = frame.data as { taskId?: string; delta?: string };
            if (data?.taskId && data?.delta) {
              const prev = pendingWorkerLive.get(data.taskId) ?? workerLive()[data.taskId] ?? "";
              pendingWorkerLive.set(data.taskId, prev + data.delta);
              scheduleLiveFlush();
            }
            break;
          }
          case "worker_step": {
            const data = frame.data as { taskId?: string; phase?: string };
            if (data?.phase === "end" && data?.taskId && selectedTaskId() === data.taskId) {
              void loadTaskDetail(data.taskId);
            }
            break;
          }
          case "assignment": {
            const data = frame.data as { taskId?: string; status?: string };
            if (data?.taskId && data.status && data.status !== "running") {
              pendingWorkerLive.delete(data.taskId);
              const next = { ...workerLive() };
              delete next[data.taskId];
              workerLive.set(next);
              if (selectedTaskId() === data.taskId) {
                void loadTaskDetail(data.taskId);
              }
            }
            scheduleWorkspaceRefresh();
            break;
          }
          case "notification":
            if (frame.data && typeof frame.data === "object") {
              void handleNotifyEvent(frame.data as NotificationPayload);
            }
            break;
          case "task":
          case "tasks":
          case "decision":
          case "schedules":
          case "schedule_run":
          case "schedule_missed":
          case "roles":
          case "state":
            scheduleWorkspaceRefresh();
            break;
        }
      }),
    );
  }

  function resetLiveBuffers() {
    liveGeneration += 1;
    if (liveFlushTimer) clearTimeout(liveFlushTimer);
    liveFlushTimer = null;
    pendingWorkerLive.clear();
    resetRouterLive();
    workerLive.set({});
  }

  function clearWorkspaceDetails() {
    vaultGeneration += 1;
    knownNotifiedIds.clear();
    routerInfo.set(null);
    modelsInfo.set(null);
    routerError.set(null);
    optimisticUserMessage.set(null);
    offlineQueue.set([]);
    selectedTaskId.set(null);
    taskDetail.set(null);
    taskTranscript.set([]);
    artifactPreviews.set({});
    focusedDecisionId.set(null);
    focusedDecisionRecord.set(null);
    newTaskModalOpen.set(false);
    newScheduleModalOpen.set(false);
  }

  function applyBaseline(snap: StateSnapshot, st: DaemonStatusInfo) {
    workspaceGeneration += 1;
    const previous = snapshot();
    const oldStatus = daemonStatus();
    const vaultChanged = previous !== null && (previous.setup !== snap.setup || previous.vault !== snap.vault ||
      (!!oldStatus?.vaultId && !!st.vaultId && oldStatus.vaultId !== st.vaultId));
    const droppedMessages = vaultChanged && offlineQueue().length > 0;
    batch(() => {
      resetLiveBuffers();
      if (vaultChanged) clearWorkspaceDetails();
      snapshot.set(snap);
      daemonStatus.set(st);
      routerBusy.set(snap.system.routerBusy);
    });
    if (droppedMessages) {
      void toast({ kind: "warning", title: "Vault 已切换，未发送的消息已取消" });
    }
    updateBadge(snap.decisions.filter((d) => d.status === "pending").length);
  }

  function setAppTransport(t: PipaTransport) {
    if (disposed) throw new Error("工作区已释放");
    if (activeTransport === t) return;
    workspaceGeneration += 1;
    detachTransport();
    activeTransport.disconnect();
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = null;
    refreshRequested = false;
    batch(() => {
      resetLiveBuffers();
      clearWorkspaceDetails();
      snapshot.set(null);
      daemonStatus.set(null);
      routerBusy.set(false);
    });
    attachTransport(t);
  }


  async function refreshModels(): Promise<void> {
    const generation = workspaceGeneration;
    const read = ++modelsRead;
    try {
      const models = await activeTransport.routerModels();
      if (workspaceGeneration === generation && read === modelsRead) modelsInfo.set(models);
    } catch {
      // 无模型或断开时不覆盖当前模型选择。
    }
  }

  async function refreshAuxState(): Promise<void> {
    const snap = snapshot();
    if (!snap || snap.setup || connStatus() !== "connected") return;
    const taskId = selectedTaskId();
    const decisionId = focusedDecisionId();
    await Promise.all([
      refreshRouterOnly(),
      refreshModels(),
      taskId ? loadTaskDetail(taskId) : undefined,
      decisionId ? loadFocusedDecision(decisionId) : undefined,
    ]);
  }

  async function readWorkspace(): Promise<void> {
    if (connStatus() !== "connected") return;
    const generation = workspaceGeneration;
    try {
      const [snap, st] = await Promise.all([activeTransport.snapshot(), activeTransport.systemStatus()]);
      if (generation !== workspaceGeneration) return;
      // 旧协议 daemon 未发 Vault 切换标记时，也不允许跨 Vault 的状态拼在一起。
      if (snap.setup !== st.setup || snap.vault !== st.vault) {
        scheduleWorkspaceRefresh();
        return;
      }
      const previous = snapshot();
      if (!previous || previous.vault !== snap.vault || previous.setup !== snap.setup) {
        applyBaseline(snap, st);
      } else {
        batch(() => {
          snapshot.set(snap);
          daemonStatus.set(st);
          // 已归档或移除的任务不能把旧详情留给回退选中的另一项。
          const selected = selectedTaskId();
          if (selected && !snap.tasks.some(task => task.id === selected)) {
            selectedTaskId.set(null);
            taskDetail.set(null);
            taskTranscript.set([]);
            artifactPreviews.set({});
          }
        });
        updateBadge(snap.decisions.filter((d) => d.status === "pending").length);
      }
      await refreshAuxState();
      if (connStatus() === "connected" && offlineQueue().length > 0) void flushOfflineQueue();
      refreshBackgroundInfo();
    } catch (err) {
      if (generation === workspaceGeneration) connError.set(err instanceof Error ? err.message : String(err));
    }
  }

  async function refreshWorkspace(): Promise<void> {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = null;
    refreshRequested = true;
    if (!refreshInFlight) {
      refreshInFlight = (async () => {
        try {
          while (refreshRequested) {
            refreshRequested = false;
            await readWorkspace();
          }
        } finally {
          refreshInFlight = null;
        }
      })();
    }
    await refreshInFlight;
  }

  async function initializeApp(opts?: { autoLaunchDaemon?: boolean }): Promise<void> {
    const transport = activeTransport;
    await hydratePreferences();
    if (disposed || transport !== activeTransport) return;
    refreshBackgroundInfo();
    try {
      await activeTransport.connect({
        autoLaunchDaemon: opts?.autoLaunchDaemon ?? true,
        vaultHint: lastVaultHint() ?? undefined,
      });
    } finally {
      refreshBackgroundInfo();
    }
  }

  async function selectVault(vault: string): Promise<void> {
    const clean = vault.trim();
    if (!clean) throw new Error("请输入或选择有效的 Vault 目录路径");
    const transport = activeTransport;
    await transport.vaultSelect(clean);
    if (transport !== activeTransport || disposed) return;
    rememberVault(clean);
    await refreshWorkspace();
    activeSection.set("chat");
  }

  async function loadFocusedDecision(id: string): Promise<void> {
    const generation = workspaceGeneration;
    const read = ++decisionRead;
    let record: Decision | null;
    try {
      record = await activeTransport.decisionsGet(id);
    } catch {
      record = (snapshot()?.decisions ?? []).find((d) => d.id === id) ?? null;
    }
    if (generation === workspaceGeneration && read === decisionRead && focusedDecisionId() === id) {
      focusedDecisionRecord.set(record);
    }
  }

  async function openDecisionById(id: string): Promise<void> {
    batch(() => {
      focusedDecisionId.set(id);
      focusedDecisionRecord.set(null);
      activeSection.set("decisions");
    });
    await loadFocusedDecision(id);
  }

  async function answerDecision(
    id: string,
    answer: unknown,
  ): Promise<{ ok: boolean; conflict: boolean; decision?: Decision }> {
    const vault = vaultGeneration;
    const t = activeTransport;
    const reqId = newRequestId("dec");
    try {
      const updated = await t.decisionsAnswer(id, answer, reqId);
      if (vault === vaultGeneration && focusedDecisionId() === id) focusedDecisionRecord.set(updated);
      await refreshWorkspace();
      return { ok: true, conflict: false, decision: updated };
    } catch (err) {
      if (vault === vaultGeneration && err instanceof RpcClientError && err.code === "DECISION_ALREADY_RESOLVED") {
        const latest =
          (err.details as { decision?: Decision } | undefined)?.decision ??
          (await t.decisionsGet(id).catch(() => undefined));
        if (latest && vault === vaultGeneration && focusedDecisionId() === id) focusedDecisionRecord.set(latest);
        await refreshWorkspace();
        void toast({
          kind: "warning",
          title: "该待决项已被处理",
          description: "状态已更新为最新结果，避免重复提交。",
        });
        return { ok: false, conflict: true, decision: latest };
      }
      throw err;
    }
  }

  async function loadTaskDetail(id: string): Promise<void> {
    const generation = workspaceGeneration;
    const read = ++taskRead;
    try {
      const [detail, tr] = await Promise.all([activeTransport.tasksGet(id), activeTransport.tasksTranscript(id)]);
      if (generation !== workspaceGeneration || read !== taskRead || selectedTaskId() !== id) return;
      batch(() => {
        taskDetail.set(detail);
        taskTranscript.set(tr);
      });
    } catch {
      // 任务被移除或无权限时保持现有视图并由 toast/snapshot 处理。
    }
  }

  async function selectTask(id: string): Promise<void> {
    batch(() => {
      if (selectedTaskId() !== id) {
        taskDetail.set(null);
        taskTranscript.set([]);
      }
      selectedTaskId.set(id);
      activeSection.set("tasks");
    });
    await loadTaskDetail(id);
  }

  async function loadArtifactPreview(taskId: string, path: string): Promise<ArtifactPreview> {
    const generation = workspaceGeneration;
    const preview = await activeTransport.tasksArtifactPreview(taskId, path);
    if (generation === workspaceGeneration) {
      artifactPreviews.set({ ...artifactPreviews(), [`${taskId}:${path}`]: preview });
    }
    return preview;
  }

  async function exportTaskArtifact(
    taskId: string,
    path: string,
    destPath?: string,
  ): Promise<{ savedPath?: string; cancelled: boolean }> {
    const generation = workspaceGeneration;
    const name = path.split("/").pop() || "artifact.txt";
    const dest = destPath !== undefined ? destPath.trim() : await PipaPlatform.pickExportPath(name);
    if (!dest || generation !== workspaceGeneration) return { cancelled: true };
    const payload = await activeTransport.tasksArtifactExport(taskId, path);
    if (generation !== workspaceGeneration) return { cancelled: true };
    const bytes = await PipaPlatform.writeExportFile(dest, payload.bytesBase64);
    void toast({
      kind: "success",
      title: "产物已导出",
      description: destPath !== undefined ? `${dest} (${bytes} 字节)` : `${name} (${bytes} 字节)`,
    });
    return { savedPath: dest, cancelled: false };
  }

  async function createTask(input: CreateTaskBody): Promise<string> {
    const vault = vaultGeneration;
    const res = await activeTransport.tasksCreate(input, newRequestId("task-create"));
    await refreshWorkspace();
    if (vault === vaultGeneration) await selectTask(res.id);
    return res.id;
  }

  async function updateTaskStatus(id: string, status: string): Promise<void> {
    await activeTransport.tasksSetStatus(id, status, newRequestId("task-status"));
    await refreshWorkspace();
    await loadTaskDetail(id);
  }

  async function updateTaskOptions(id: string, allowWorkerDone: boolean): Promise<void> {
    await activeTransport.tasksSetOptions(id, allowWorkerDone, newRequestId("task-options"));
    await refreshWorkspace();
    await loadTaskDetail(id);
  }

  async function dispatchTask(id: string, input: DispatchTaskInput): Promise<void> {
    await activeTransport.tasksDispatch(id, input, newRequestId("dispatch"));
    await refreshWorkspace();
    await loadTaskDetail(id);
  }

  async function abortTask(id: string): Promise<void> {
    await activeTransport.tasksAbort(id, newRequestId("abort"));
    await refreshWorkspace();
    await loadTaskDetail(id);
  }

  async function sendWorkerMessage(id: string, text: string): Promise<void> {
    await activeTransport.tasksMessage(id, text, newRequestId("worker-msg"));
    await loadTaskDetail(id);
  }

  async function sendRouterMessage(text: string): Promise<void> {
    const clean = text.trim();
    if (!clean) return;
    const message = { id: newRequestId("router-msg"), text: clean, at: formatLocalStamp() };
    setChatDraft("");
    routerError.set(null);
    if (connStatus() !== "connected") {
      offlineQueue.set([...offlineQueue(), message]);
      return;
    }
    const vault = vaultGeneration;
    optimisticUserMessage.set(message);
    try {
      await activeTransport.routerMessage(clean, "auto", message.id);
      void refreshRouterOnly();
    } catch (err) {
      if (vault === vaultGeneration) {
        optimisticUserMessage.set(null);
        if (!(err instanceof WriteOutcomeUnknown) && !chatDraft()) setChatDraft(clean);
      }
      throw err;
    }
  }

  async function abortRouter(): Promise<void> {
    await activeTransport.routerAbort();
    await refreshAuxState();
  }

  async function rotateRouter(): Promise<void> {
    await activeTransport.routerRotate();
    await refreshAuxState();
  }

  async function switchRouterModel(ref: string): Promise<void> {
    await activeTransport.routerSetModel(ref);
    await refreshAuxState();
  }

  async function previewSchedule(input: ScheduleDraftInput) {
    return activeTransport.schedulesPreview(input);
  }

  async function saveSchedule(input: ScheduleSaveInput): Promise<ScheduleInfo[]> {
    const list = await activeTransport.schedulesUpsert(input, newRequestId("sch-save"));
    await refreshWorkspace();
    return list;
  }

  async function removeSchedule(id: string): Promise<void> {
    await activeTransport.schedulesRemove(id, newRequestId("sch-rm"));
    await refreshWorkspace();
  }

  async function toggleSchedule(id: string, disabled: boolean): Promise<void> {
    await activeTransport.schedulesToggle(id, disabled, newRequestId("sch-toggle"));
    await refreshWorkspace();
  }

  async function runScheduleNow(id: string): Promise<void> {
    await activeTransport.schedulesRunNow(id, newRequestId("sch-now"));
    await refreshWorkspace();
    void toast({ kind: "info", title: "已立即触发日程", description: id });
  }

  const stoppingBackground = signal(false);

  async function confirmStopBackgroundDaemon(): Promise<void> {
    if (stoppingBackground() || connStatus() !== "connected") return;
    stoppingBackground.set(true);
    try {
      const { action } = await confirmAlert({
        title: "停止后台服务？",
        description: "当前执行可能中断，日程会暂停。之后可从设置中的「重连 / 启动后台」恢复。",
        actions: [
          { id: "cancel", label: "取消", role: "cancel" },
          { id: "stop", label: "确认停止", role: "destructive" },
        ],
      });
      if (action !== "stop") return;
      await activeTransport.shutdownDaemon();
      activeTransport.disconnect();
      refreshBackgroundInfo();
      void toast({ kind: "info", title: "后台已接受停止请求", description: "需要时可从设置重新启动。" });
    } catch (err) {
      refreshBackgroundInfo();
      void toast({ kind: "warning", title: "未确认后台已停止", description: err instanceof Error ? err.message : String(err) });
    } finally {
      stoppingBackground.set(false);
    }
  }

  async function toggleLaunchAtLogin(enable: boolean): Promise<boolean> {
    if (!desktopAvailable) return false;
    try {
      await Application.setLaunchAtLogin(enable);
      const actual = await Application.launchAtLogin();
      launchAtLoginState.set(actual);
      refreshBackgroundInfo();
      return actual === enable;
    } catch (err) {
      const actual = await Application.launchAtLogin().catch(() => false);
      launchAtLoginState.set(actual);
      refreshBackgroundInfo();
      void toast({
        kind: "warning",
        title: "未能更新开机自启状态",
        description: err instanceof Error ? err.message : "请检查系统“登录项”授权设置。",
      });
      return false;
    }
  }

  function dispose() {
    disposed = true;
    workspaceGeneration += 1;
    detachTransport();
    activeTransport.disconnect();
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = null;
    refreshRequested = false;
    resetLiveBuffers();
    clearWorkspaceDetails();
    snapshot.set(null);
    daemonStatus.set(null);
    routerBusy.set(false);
    connStatus.set("disconnected");
  }

  attachTransport(activeTransport);
  return {
    connStatus,
    connError,
    daemonStatus,
    backgroundStatus,
    launchAtLoginState,
    snapshot,
    routerInfo,
    modelsInfo,
    routerBusy,
    routerError,
    routerLive,
    optimisticUserMessage,
    offlineQueue,
    selectedTaskId,
    taskDetail,
    taskTranscript,
    workerLive,
    artifactPreviews,
    activeSection,
    focusedDecisionId,
    focusedDecisionRecord,
    sidebarOpen,
    appearance,
    savedPlacement,
    lastVaultHint,
    paletteOpen,
    newScheduleModalOpen,
    newTaskModalOpen,
    chatDraft,
    routerName,
    routerDisplayName,
    isSetupRequired,
    pendingDecisions,
    pendingCount,
    runningCount,
    getTransport,
    setAppearance,
    toggleSidebar,
    setChatDraft,
    setRouterName,
    loadDecisionDraft,
    saveDecisionDraft,
    saveWindowPlacement,
    hydratePreferences,
    refreshBackgroundInfo,
    clearRouterError,
    setAppTransport,
    refreshAuxState,
    refreshWorkspace,
    initializeApp,
    selectVault,
    openDecisionById,
    answerDecision,
    loadTaskDetail,
    selectTask,
    loadArtifactPreview,
    exportTaskArtifact,
    createTask,
    updateTaskStatus,
    updateTaskOptions,
    dispatchTask,
    abortTask,
    sendWorkerMessage,
    sendRouterMessage,
    abortRouter,
    rotateRouter,
    switchRouterModel,
    previewSchedule,
    saveSchedule,
    removeSchedule,
    toggleSchedule,
    runScheduleNow,
    stoppingBackground,
    confirmStopBackgroundDaemon,
    toggleLaunchAtLogin,
    dispose,
  };
}
