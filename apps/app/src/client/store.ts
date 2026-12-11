// NSH 细粒度响应式状态中心（Solid-style Signals，四端共用一套状态逻辑）
import { computed, signal } from "nsh";
import { toast } from "../ui";
import {
  HttpRpcTransport,
  isQueuedOfflineReceipt,
  type PipaV2Transport,
} from "./transport";
import type {
  ActionGateItem,
  AppTab,
  BbEntryItem,
  BbSearchHitItem,
  ChatMessageItem,
  FocusStreamChunkItem,
  LiveSessionState,
  LlmApiProtocol,
  LlmConfigSnapshotItem,
  LlmProbeResultItem,
  LlmProviderUpsertPayload,
  ProjectItem,
  ScheduleItem,
  ServerSettingsInfo,
  TaskItem,
} from "./types";

let activeTransport: PipaV2Transport = new HttpRpcTransport();

export const activeTab = signal<AppTab>("now");
export const connStatus = signal<"connecting" | "connected" | "error">("connecting");
export const connError = signal<string | null>(null);
export const endpointUrl = signal<string>("http://127.0.0.1:7421");
export const authToken = signal<string>("");
export const settingsOpen = signal<boolean>(false);
export const settingsTab = signal<"llm" | "connection">("llm");
export const serverInfo = signal<ServerSettingsInfo | null>(null);
export const onlineEdgeNodes = signal<string[]>([]);
export const llmConfig = signal<LlmConfigSnapshotItem>({
  providers: [],
  activeProviderId: null,
  activeModel: null,
});
export const llmProbeResult = signal<LlmProbeResultItem | null>(null);
export const llmProbing = signal<boolean>(false);

export const projects = signal<ProjectItem[]>([]);
export const gates = signal<ActionGateItem[]>([]);
export const schedules = signal<ScheduleItem[]>([]);
export const selectedProjectId = signal<string>("personal-ops");
export const projectMessages = signal<ChatMessageItem[]>([]);
export const projectTasks = signal<TaskItem[]>([]);
export const xrayOpen = signal<boolean>(true);
export const focusStreamState = signal<"idle" | "running" | "waiting_gate" | "done" | "aborted">("idle");
export const streamingText = signal<string>("");
export const activeToolName = signal<string | null>(null);

export const bbQuery = signal<string>("");
export const bbHits = signal<BbSearchHitItem[]>([]);
export const activeBbEntry = signal<BbEntryItem | null>(null);
export const activeBbDraft = signal<string>("");

export const liveState = signal<LiveSessionState>({
  available: false,
  sandboxId: "default",
  mode: "unconfigured",
});
export const takeoverActive = signal<boolean>(false);
export const recordingTeach = signal<boolean>(false);
export const activeTeachTraceUri = signal<string | null>(null);
export const outboxCount = signal<number>(0);

let stopWsSub: (() => void) | null = null;

export const pendingGateCount = computed(() => gates().filter((g) => g.status === "pending").length);
export const activeScheduleCount = computed(
  () => schedules().filter((s) => s.status === "active").length,
);
export const selectedProject = computed(
  () => projects().find((p) => p.id === selectedProjectId()) ?? projects()[0] ?? null,
);

export function setTransport(transport: PipaV2Transport): void {
  activeTransport = transport;
}

export async function refreshNow(): Promise<void> {
  try {
    const snap = await activeTransport.call<{
      projects: ProjectItem[];
      gates: ActionGateItem[];
      activeSchedules: ScheduleItem[];
    }>("now.snapshot");
    projects.set(snap.projects);
    gates.set(snap.gates);
    schedules.set(snap.activeSchedules);
    connStatus.set("connected");
    connError.set(null);
    outboxCount.set(activeTransport.getOutboxCount?.() ?? 0);
    if (snap.projects.length > 0 && !snap.projects.some((p) => p.id === selectedProjectId())) {
      selectedProjectId.set(snap.projects[0]!.id);
    }
    try {
      const [info, llmSnap] = await Promise.all([
        activeTransport.call<ServerSettingsInfo>("settings.info"),
        activeTransport.call<LlmConfigSnapshotItem>("llm.list"),
      ]);
      serverInfo.set(info);
      onlineEdgeNodes.set(info.onlineEdgeNodes ?? []);
      llmConfig.set(llmSnap);
    } catch {
      // 兼容尚未提供 settings.info / llm.list 的旧后端
    }
  } catch (err) {
    connStatus.set("error");
    connError.set(err instanceof Error ? err.message : String(err));
  }
}

export async function selectProject(projectId: string): Promise<void> {
  selectedProjectId.set(projectId);
  streamingText.set("");
  activeToolName.set(null);
  focusStreamState.set("idle");
  activeTransport.watchProject?.(projectId);
  const [msgRes, taskList] = await Promise.all([
    activeTransport.call<{ messages: ChatMessageItem[] }>("projects.messages", { projectId }),
    activeTransport.call<TaskItem[]>("tasks.list", { projectId }),
  ]);
  projectMessages.set(msgRes.messages ?? []);
  projectTasks.set(taskList ?? []);
}

export async function sendToProject(projectId: string, text: string): Promise<void> {
  const trimmed = text.trim();
  if (!trimmed) return;
  const isSteering = focusStreamState() === "running";
  if (isSteering && activeTransport.steerProject) {
    activeTransport.steerProject(projectId, trimmed);
    void toast({ kind: "info", title: "已发送中途纠偏指令" });
    return;
  }
  try {
    const res = await activeTransport.call("projects.send", {
      projectId,
      text: trimmed,
      mode: isSteering ? "steer" : "queue",
      wait: true,
    });
    outboxCount.set(activeTransport.getOutboxCount?.() ?? 0);
    if (isQueuedOfflineReceipt(res)) {
      void toast({ kind: "warning", title: "当前离线：消息已暂存待补发队列，联网后自动送达" });
      return;
    }
    await selectProject(projectId);
    await refreshNow();
  } catch (err) {
    void toast({
      kind: "error",
      title: `发送失败：${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

export function openSettings(tab: "llm" | "connection" = "llm"): void {
  settingsTab.set(tab);
  llmProbeResult.set(null);
  settingsOpen.set(true);
}

export async function saveLlmProvider(input: LlmProviderUpsertPayload): Promise<boolean> {
  try {
    const snap = await activeTransport.call<LlmConfigSnapshotItem>(
      "llm.upsert",
      input as unknown as Record<string, unknown>,
    );
    llmConfig.set(snap);
    await refreshNow();
    void toast({ kind: "success", title: `已保存并启用模型：${input.name} / ${input.defaultModel}` });
    return true;
  } catch (err) {
    void toast({
      kind: "error",
      title: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export async function setDefaultLlmProvider(providerId: string, model?: string): Promise<void> {
  try {
    const snap = await activeTransport.call<LlmConfigSnapshotItem>("llm.setDefault", {
      providerId,
      model,
    });
    llmConfig.set(snap);
    await refreshNow();
    void toast({ kind: "success", title: "已切换当前默认模型，立即生效" });
  } catch (err) {
    void toast({
      kind: "error",
      title: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function deleteLlmProvider(providerId: string): Promise<void> {
  try {
    const snap = await activeTransport.call<LlmConfigSnapshotItem>("llm.delete", {
      id: providerId,
    });
    llmConfig.set(snap);
    await refreshNow();
    void toast({ kind: "info", title: "已移除模型配置" });
  } catch (err) {
    void toast({
      kind: "error",
      title: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function testLlmProvider(input: {
  id?: string;
  protocol: LlmApiProtocol;
  baseUrl: string;
  apiKey?: string;
  model?: string;
}): Promise<LlmProbeResultItem | null> {
  llmProbing.set(true);
  llmProbeResult.set(null);
  try {
    const res = await activeTransport.call<LlmProbeResultItem>("llm.test", input);
    llmProbeResult.set(res);
    void toast({
      kind: res.ok ? "success" : "warning",
      title: res.message,
    });
    return res;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const failed: LlmProbeResultItem = { ok: false, latencyMs: 0, message: msg };
    llmProbeResult.set(failed);
    void toast({ kind: "error", title: msg });
    return failed;
  } finally {
    llmProbing.set(false);
  }
}

export async function applyConnectionConfig(nextEndpoint: string, nextToken: string): Promise<void> {
  const cleanUrl = nextEndpoint.trim().replace(/\/+$/, "");
  if (!cleanUrl) return;
  endpointUrl.set(cleanUrl);
  authToken.set(nextToken.trim());
  setTransport(new HttpRpcTransport(cleanUrl, nextToken.trim() || undefined));
  settingsOpen.set(false);
  connStatus.set("connecting");
  await bootstrapApp();
  if (connStatus() === "connected") {
    void toast({ kind: "success", title: `已连接到 ${cleanUrl}` });
  } else {
    void toast({ kind: "error", title: `连接失败：${connError() ?? "请检查后端地址与令牌"}` });
  }
}

export async function flushOutboxNow(): Promise<void> {
  if (!activeTransport.flushOutbox) return;
  try {
    const flushed = await activeTransport.flushOutbox();
    outboxCount.set(activeTransport.getOutboxCount?.() ?? 0);
    await refreshNow();
    void toast({
      kind: "success",
      title: flushed > 0 ? `已补发 ${flushed} 条离线操作` : "当前无待补发离线操作",
    });
  } catch (err) {
    void toast({
      kind: "error",
      title: `补发失败：${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

function handleStreamChunk(projectId: string, chunk: FocusStreamChunkItem): void {
  if (projectId !== selectedProjectId()) return;
  switch (chunk.kind) {
    case "text_delta":
      streamingText.set(streamingText() + chunk.text);
      return;
    case "tool_start":
      activeToolName.set(chunk.summary || chunk.tool);
      return;
    case "tool_end":
      activeToolName.set(null);
      return;
    case "state":
      focusStreamState.set(chunk.state);
      if (chunk.state === "done" || chunk.state === "idle" || chunk.state === "aborted") {
        activeToolName.set(null);
        if (chunk.state === "done") {
          streamingText.set("");
          void selectProject(projectId);
        }
      }
      return;
  }
}

export async function createProject(title: string): Promise<void> {
  const trimmed = title.trim();
  if (!trimmed) return;
  const created = await activeTransport.call<ProjectItem>("projects.create", { title: trimmed });
  await refreshNow();
  await selectProject(created.id);
  activeTab.set("projects");
  void toast({ kind: "success", title: `已新建项目：${created.title}` });
}

export async function createTaskInCurrentProject(title: string): Promise<void> {
  const trimmed = title.trim();
  if (!trimmed) return;
  await activeTransport.call("tasks.create", {
    projectId: selectedProjectId(),
    title: trimmed,
  });
  await selectProject(selectedProjectId());
}

export async function toggleTaskDone(task: TaskItem): Promise<void> {
  const next = task.status === "done" ? "open" : "done";
  await activeTransport.call("tasks.update", { id: task.id, status: next });
  await selectProject(task.projectId);
}

export async function resolveGate(
  gate: ActionGateItem,
  decision: "approved" | "rejected",
): Promise<void> {
  try {
    const res = await activeTransport.call("gates.resolve", {
      gateId: gate.id,
      payloadHash: gate.payloadHash,
      decision,
    });
    outboxCount.set(activeTransport.getOutboxCount?.() ?? 0);
    if (isQueuedOfflineReceipt(res)) {
      void toast({ kind: "warning", title: "当前离线：审批决定已暂存待补发，尚未送达服务端" });
      return;
    }
    await refreshNow();
    void toast({
      kind: "success",
      title: decision === "approved" ? `已批准：${gate.title}` : `已拒绝：${gate.title}`,
    });
  } catch (err) {
    void toast({
      kind: "error",
      title: `审批未生效：${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

export async function createSchedule(input: {
  title: string;
  expr: string;
  startAt?: string;
  endAt?: string;
  wakePrompt: string;
}): Promise<void> {
  await activeTransport.call("schedules.create", {
    projectId: selectedProjectId(),
    spec: {
      title: input.title.trim(),
      kind: "every",
      expr: input.expr.trim() || "1h",
      timezone: "Asia/Shanghai",
      startAt: input.startAt?.trim() || undefined,
      endAt: input.endAt?.trim() || undefined,
      wakePrompt: input.wakePrompt.trim() || input.title.trim(),
    },
  });
  await refreshNow();
  void toast({ kind: "success", title: `已创建定时日程：${input.title}` });
}

export async function toggleScheduleStatus(sched: ScheduleItem): Promise<void> {
  const projectId = sched.target.startsWith("project:")
    ? sched.target.slice("project:".length)
    : "personal-ops";
  const next = sched.status === "active" ? "paused" : "active";
  await activeTransport.call("schedules.toggle", {
    projectId,
    id: sched.id,
    status: next,
  });
  await refreshNow();
}

export async function searchBlackboard(query = bbQuery()): Promise<void> {
  bbQuery.set(query);
  const hits = await activeTransport.call<BbSearchHitItem[]>("bb.search", { query });
  bbHits.set(hits);
  if (hits.length > 0 && !activeBbEntry()) {
    await openBlackboardEntry(hits[0]!.uri);
  }
}

export async function openBlackboardEntry(uri: string): Promise<void> {
  const res = await activeTransport.call<{ entry: BbEntryItem } | null>("bb.get", { uri });
  if (res?.entry) {
    activeBbEntry.set(res.entry);
    activeBbDraft.set(res.entry.body);
  }
}

export async function saveBlackboardEntry(): Promise<void> {
  const cur = activeBbEntry();
  if (!cur) return;
  try {
    const res = await activeTransport.call<{ ok?: boolean; entry?: BbEntryItem }>("bb.put", {
      uri: cur.uri,
      title: cur.title,
      body: activeBbDraft(),
      tags: cur.tags,
      expectedRev: cur.rev,
    });
    outboxCount.set(activeTransport.getOutboxCount?.() ?? 0);
    if (isQueuedOfflineReceipt(res)) {
      void toast({ kind: "warning", title: "当前离线：黑板修改已暂存待补发队列，尚未写入服务端" });
      return;
    }
    if (res.ok && res.entry) {
      activeBbEntry.set(res.entry);
      activeBbDraft.set(res.entry.body);
      await searchBlackboard(bbQuery());
      void toast({ kind: "success", title: `已保存黑板 rev ${res.entry.rev}` });
    }
  } catch (err) {
    void toast({
      kind: "error",
      title: `保存失败：${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

export async function refreshLive(): Promise<void> {
  const res = await activeTransport.call<LiveSessionState>("live.session", {
    sandboxId: selectedProjectId(),
  });
  liveState.set(res);
}

export async function toggleTeachRecording(): Promise<void> {
  if (!recordingTeach()) {
    const res = await activeTransport.call<{ traceUri: string }>("teach.start", {
      title: `${selectedProject()?.title ?? "日常"} 示教流程`,
      projectId: selectedProjectId(),
    });
    activeTeachTraceUri.set(res.traceUri);
    takeoverActive.set(false);
    recordingTeach.set(true);
    void toast({ kind: "info", title: "已开始录制操作轨迹" });
  } else {
    const traceUri = activeTeachTraceUri();
    recordingTeach.set(false);
    activeTeachTraceUri.set(null);
    if (traceUri) {
      const res = await activeTransport.call<{ skillUri: string }>("teach.finish", {
        traceUri,
        title: `${selectedProject()?.title ?? "日常"} 示教流程`,
        projectId: selectedProjectId(),
      });
      await searchBlackboard(bbQuery());
      void toast({ kind: "success", title: `已沉淀技能：${res.skillUri}` });
    }
  }
}

export async function bootstrapApp(): Promise<void> {
  stopWsSub?.();
  if (activeTransport.subscribe) {
    stopWsSub = activeTransport.subscribe({
      onDelta: () => {
        outboxCount.set(activeTransport.getOutboxCount?.() ?? 0);
        void refreshNow();
      },
      onStream: handleStreamChunk,
      onNotification: (note) => {
        if (note.urgency === "silent") return;
        void toast({
          kind: note.urgency === "critical" ? "warning" : "info",
          title: `${note.title}${note.body ? `：${note.body}` : ""}`,
        });
      },
      onConnectionChange: (ok) => {
        if (ok) connStatus.set("connected");
      },
    });
  }
  await refreshNow();
  outboxCount.set(activeTransport.getOutboxCount?.() ?? 0);
  await Promise.all([
    selectProject(selectedProjectId()),
    searchBlackboard(""),
    refreshLive(),
  ]);
}
