// NSH 细粒度响应式状态中心（Solid-style Signals，四端共用一套状态逻辑）
import { computed, signal } from "nsh";
import { toast } from "../ui";
import { HttpRpcTransport, type PipaV2Transport } from "./transport";
import type {
  ActionGateItem,
  AppTab,
  BbEntryItem,
  BbSearchHitItem,
  ChatMessageItem,
  LiveSessionState,
  ProjectItem,
  ScheduleItem,
  TaskItem,
} from "./types";

let activeTransport: PipaV2Transport = new HttpRpcTransport();

export const activeTab = signal<AppTab>("now");
export const connStatus = signal<"connecting" | "connected" | "error">("connecting");
export const connError = signal<string | null>(null);

export const projects = signal<ProjectItem[]>([]);
export const gates = signal<ActionGateItem[]>([]);
export const schedules = signal<ScheduleItem[]>([]);
export const selectedProjectId = signal<string>("personal-ops");
export const projectMessages = signal<ChatMessageItem[]>([]);
export const projectTasks = signal<TaskItem[]>([]);
export const xrayOpen = signal<boolean>(true);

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
    if (snap.projects.length > 0 && !snap.projects.some((p) => p.id === selectedProjectId())) {
      selectedProjectId.set(snap.projects[0]!.id);
    }
  } catch (err) {
    connStatus.set("error");
    connError.set(err instanceof Error ? err.message : String(err));
  }
}

export async function selectProject(projectId: string): Promise<void> {
  selectedProjectId.set(projectId);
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
  await activeTransport.call("projects.send", { projectId, text: trimmed, wait: true });
  await selectProject(projectId);
  await refreshNow();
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
  await activeTransport.call("gates.resolve", {
    gateId: gate.id,
    payloadHash: gate.payloadHash,
    decision,
  });
  await refreshNow();
  void toast({ kind: "success", title: decision === "approved" ? `已批准：${gate.title}` : `已拒绝：${gate.title}` });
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
  const res = await activeTransport.call<{ ok: boolean; entry?: BbEntryItem }>("bb.put", {
    uri: cur.uri,
    title: cur.title,
    body: activeBbDraft(),
    tags: cur.tags,
    expectedRev: cur.rev,
  });
  if (res.ok && res.entry) {
    activeBbEntry.set(res.entry);
    activeBbDraft.set(res.entry.body);
    await searchBlackboard(bbQuery());
    void toast({ kind: "success", title: `已保存黑板 rev ${res.entry.rev}` });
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
    stopWsSub = activeTransport.subscribe(() => {
      outboxCount.set(activeTransport.getOutboxCount?.() ?? 0);
      void refreshNow();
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
