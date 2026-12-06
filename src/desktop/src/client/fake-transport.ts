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
  NotificationPayload,
  RouterInfo,
  ScheduleDraftInput,
  ScheduleInfo,
  SchedulePreview,
  ScheduleSaveInput,
  StateSnapshot,
  TaskDetail,
  TaskView,
  TranscriptItem,
} from "./types";

import { RpcClientError, type ConnStatus, type EventFrame, type PipaTransport } from "./transport-api";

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

  private notifyState: NotifySettings = { enabled: false, webhookConfigured: false, levels: ["ask", "urgent"], revision: "1" };
  async notifyGet(_vaultId: string): Promise<NotifySettings> { return { ...this.notifyState }; }
  async notifySave(_vaultId: string, input: NotifySaveInput): Promise<NotifySettings> {
    if (input.revision !== this.notifyState.revision) throw new RpcClientError({ code: "REVIEW_CONFLICT", message: "通知配置已变更" });
    const host = input.webhookUrl === undefined ? this.notifyState.webhookHost : input.webhookUrl ? new URL(input.webhookUrl).host : undefined;
    this.notifyState = { enabled: input.enabled, levels: input.levels, webhookHost: host, webhookConfigured: !!host, revision: input.revision + "-next" };
    return this.notifyGet(_vaultId);
  }
  async notifyTest(_vaultId: string, _revision: string): Promise<void> {}
  async archivePreview(_vaultId: string): Promise<TaskArchivePreview> {
    const ids = this.tasks.filter(t => t.id === "task-archive-fixture" && t.status === "done").map(t => t.id);
    return { ids, revision: ids.join(",") };
  }
  async archiveTasks(vaultId: string, revision: string): Promise<TaskArchiveResult> {
    const plan = await this.archivePreview(vaultId);
    if (plan.revision !== revision) throw new RpcClientError({ code: "REVIEW_CONFLICT", message: "可归档任务已变更" });
    this.tasks = this.tasks.filter(t => !plan.ids.includes(t.id));
    return { archived: plan.ids, count: plan.ids.length };
  }
  private management: ManagementInfo = {
    roles: [
      {
        name: "generalist",
        description: "通用角色",
        extends: "base",
        body: "整理工作资料",
        prompt: "append",
        tools: ["read", "ls", "write", "edit"],
        skills: [],
        mcp: [],
        allowDone: false,
        builtin: false,
        trusted: false,
        revision: "r1",
        effective: { tools: ["read", "ls", "write", "edit"], skills: [], mcp: [], maxMinutes: 45, allowDone: false },
      },
    ],
    skills: [{ name: "finance-data", description: "金融行情查询", source: "vault" }],
    tools: ["read", "grep", "find", "ls", "bash", "write", "edit"],
  };
  async managementGet(_vaultId: string): Promise<ManagementInfo> { return JSON.parse(JSON.stringify(this.management)); }
  async managementChange(_vaultId: string, change: ManagementChange): Promise<void> {
    const data = this.management;
    if (change.kind === "role.save") {
      const inp = change.input;
      const existing = data.roles.find((r) => r.name === inp.name);
      const trusted = typeof change.trusted === "boolean" ? change.trusted : (existing?.trusted ?? false);
      const nextTools = inp.tools ?? existing?.tools ?? ["read", "ls", "write", "edit"];
      const nextSkills = inp.skills ?? existing?.skills ?? [];
      const nextMcp = inp.mcp ?? existing?.mcp ?? [];
      const nextRole = {
        name: inp.name,
        description: inp.description ?? "",
        extends: inp.extends,
        model: inp.model,
        thinking: inp.thinking,
        maxMinutes: inp.maxMinutes,
        prompt: inp.prompt ?? "append",
        allowDone: inp.allowDone === true,
        tools: nextTools,
        skills: nextSkills,
        mcp: nextMcp,
        body: inp.body ?? "",
        builtin: existing?.builtin ?? false,
        trusted,
        revision: (existing?.revision ?? "new") + "-next",
        effective: {
          tools: nextTools,
          skills: nextSkills,
          mcp: nextMcp.map((m) => m.name),
          model: inp.model,
          maxMinutes: inp.maxMinutes ?? 45,
          allowDone: inp.allowDone === true,
        },
      };
      data.roles = existing ? data.roles.map((r) => (r.name === inp.name ? nextRole : r)) : [...data.roles, nextRole];
    } else if (change.kind === "role.delete") {
      data.roles = data.roles.filter((r) => r.name !== change.name);
    } else if (change.kind === "role.trust") {
      data.roles = data.roles.map((r) => (r.name === change.name ? { ...r, trusted: change.trusted } : r));
    }
  }
  private review: ReviewInfo = {
    runbook: "# 行为规则\n人工确认后交付。", memory: "# 长期记忆\n偏好简洁摘要。",
    revisions: { runbook: "r1", memory: "m1" }, proposalRevisions: { "review.md": "p1" },
    proposals: [{ name: "review.md", title: "调整验收规则", content: "建议在验收时检查产物。", updatedAt: "2026-12-05T02:00:00", target: "runbook" }],
  };
  private auditEvents: AuditEvent[] = [{ t: "2026-12-05T02:00:00", actor: "human", action: "task.create", taskId: "task-101" }];

  async reviewGet(_vaultId: string): Promise<ReviewInfo> { return JSON.parse(JSON.stringify(this.review)); }
  async reviewSave(_vaultId: string, input: MetaSaveInput) {
    if (this.review.revisions[input.target] !== input.revision) throw new RpcClientError({ code: "REVIEW_CONFLICT", message: "文档已变更" });
    this.review[input.target] = input.content;
    this.review.revisions[input.target] += "-next";
    this.auditEvents.push({ t: formatLocalIso(new Date()), actor: "human", action: "meta.save", target: input.target });
  }
  async reviewResolve(vaultId: string, input: ProposalResolveInput) {
    if (this.review.proposalRevisions[input.name] !== input.revision) throw new RpcClientError({ code: "REVIEW_CONFLICT", message: "提案已变更" });
    if (input.action === "apply") await this.reviewSave(vaultId, input.document);
    this.review.proposals = this.review.proposals.filter(p => p.name !== input.name);
    delete this.review.proposalRevisions[input.name];
    this.auditEvents.push({ t: formatLocalIso(new Date()), actor: "human", action: `proposal.${input.action}`, name: input.name });
  }
  async auditTail(_vaultId: string, limit: number) { return this.auditEvents.slice(-limit); }

  private currentModel = "anthropic/claude-sonnet-4-5";
  private routerBusy = false;
  private tasks: TaskView[] = [
    { id: "task-archive-fixture", title: "已结束的归档样例", status: "done", updated: "2020-01-01T10:00:00" },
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

  protected emit(event: string, data: unknown) {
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
    this.clearRouterTimers();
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
    const parent = task.parent ? this.tasks.find((t) => t.id === task.parent) : undefined;
    const children = this.tasks.filter((t) => t.parent === id);
    const effectiveAllowWorkerDone = task.allowWorkerDone === true || parent?.allowWorkerDone === true;
    return {
      path: `${this.vaultPath}/50-Tasks/${id}.md`,
      meta: {
        id: task.id,
        title: task.title,
        status: task.status,
        priority: task.priority,
        role: task.role,
        ...(task.parent ? { parent: task.parent } : {}),
        ...(task.allowWorkerDone ? { allow_worker_done: true } : {}),
      },
      body: this.taskBodies[id] ?? "",
      assignments: task.status === "running"
        ? [{ id: "asg-1", taskId: id, role: task.role ?? "coder", status: "running", createdAt: "2026-12-05T02:10:00" }]
        : [],
      artifacts: files,
      running: task.status === "running",
      ...(parent ? { parent: { ...parent } } : {}),
      ...(children.length ? { children: children.map((c) => ({ ...c })) } : {}),
      ...(effectiveAllowWorkerDone ? { effectiveAllowWorkerDone: true } : {}),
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
      ...(input.role ? { role: input.role } : {}),
      ...(input.parent ? { parent: input.parent } : {}),
      ...(input.allowWorkerDone ? { allowWorkerDone: true } : {}),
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

  async tasksSetOptions(id: string, allowWorkerDone: boolean): Promise<void> {
    const task = this.tasks.find((t) => t.id === id);
    if (task) task.allowWorkerDone = allowWorkerDone || undefined;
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
        { name: "intake", description: "派发采集角色收集新待办", source: "skill" },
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
        ...(input.startAt ? { startAt: input.startAt } : {}),
        ...(input.endAt ? { endAt: input.endAt } : {}),
        ...(input.taskId ? { taskId: input.taskId } : {}),
        catchUp: input.catchUp ?? "2h",
        wake: input.wake,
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
