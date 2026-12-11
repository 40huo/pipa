// 全端统一传输层：生产走 HTTP JSON-RPC + WebSocket，单测可注入 InMemoryFixtureTransport
import type {
  ActionGateItem,
  BbEntryItem,
  BbSearchHitItem,
  ChatMessageItem,
  FocusStreamChunkItem,
  LiveSessionState,
  LlmConfigSnapshotItem,
  LlmProbeResultItem,
  LlmProviderProfileItem,
  LlmProviderUpsertPayload,
  NowSnapshot,
  ProjectItem,
  ScheduleItem,
  ServerSettingsInfo,
  TaskItem,
} from "./types";

export interface QueuedMutation {
  id: string;
  method: string;
  params: Record<string, unknown>;
  createdAt: number;
}

export interface OfflineQueuedReceipt {
  queuedOffline: true;
  clientMutationId: string;
}

export function isQueuedOfflineReceipt(v: unknown): v is OfflineQueuedReceipt {
  return Boolean(v && typeof v === "object" && (v as { queuedOffline?: unknown }).queuedOffline === true);
}

/** 服务端明确拒绝的错误（401/400/403/409/500 等）：绝不混入离线重试队列 */
export class RpcRejectedError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "RpcRejectedError";
    this.status = status;
    this.code = code;
  }
}

export interface OutboxStorage {
  load(): QueuedMutation[];
  save(items: QueuedMutation[]): void;
}

const DEFAULT_OUTBOX_KEY = "pipa_v2_offline_outbox_v1";

function createDefaultOutboxStorage(): OutboxStorage {
  return {
    load() {
      try {
        const ls = (globalThis as { localStorage?: { getItem(k: string): string | null } }).localStorage;
        const raw = ls?.getItem(DEFAULT_OUTBOX_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? (parsed as QueuedMutation[]) : [];
      } catch {
        return [];
      }
    },
    save(items) {
      try {
        const ls = (globalThis as { localStorage?: { setItem(k: string, v: string): void } }).localStorage;
        ls?.setItem(DEFAULT_OUTBOX_KEY, JSON.stringify(items));
      } catch {
        // 无持久化 localStorage 宿主（如无头测试）回退至进程内存
      }
    },
  };
}

export interface TransportSubscribeHandlers {
  onDelta: (frameType: string) => void;
  onStream?: (projectId: string, chunk: FocusStreamChunkItem) => void;
  onNotification?: (note: { title: string; body: string; urgency: "silent" | "normal" | "critical" }) => void;
  onConnectionChange?: (connected: boolean) => void;
}

export interface PipaV2Transport {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  subscribe?(handlers: TransportSubscribeHandlers): () => void;
  watchProject?(projectId: string): void;
  steerProject?(projectId: string, text: string): void;
  getOutboxCount?(): number;
  flushOutbox?(): Promise<number>;
}

const MUTATING_METHODS = new Set([
  "projects.create",
  "projects.send",
  "tasks.create",
  "tasks.update",
  "gates.resolve",
  "schedules.create",
  "schedules.toggle",
  "bb.put",
  "teach.start",
  "teach.step",
  "teach.finish",
]);

let reqSeq = 1;

export class HttpRpcTransport implements PipaV2Transport {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly outboxStorage: OutboxStorage;
  private outbox: QueuedMutation[] = [];
  private lastEventSeq = 0;
  private lastBbSeq = 0;
  private activeWs: WebSocket | null = null;
  private watchedProjectId: string | null = null;

  constructor(
    baseUrl = "http://127.0.0.1:7421",
    token?: string,
    opts: { outboxStorage?: OutboxStorage } = {},
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.token = token;
    this.outboxStorage = opts.outboxStorage ?? createDefaultOutboxStorage();
    this.outbox = this.outboxStorage.load();
  }

  private persistOutbox(): void {
    this.outboxStorage.save(this.outbox);
  }

  watchProject(projectId: string): void {
    const prev = this.watchedProjectId;
    this.watchedProjectId = projectId;
    if (!this.activeWs || this.activeWs.readyState !== WebSocket.OPEN) return;
    if (prev && prev !== projectId) {
      this.activeWs.send(JSON.stringify({ type: "unwatch.focus", projectId: prev }));
    }
    this.activeWs.send(JSON.stringify({ type: "watch.focus", projectId }));
  }

  steerProject(projectId: string, text: string): void {
    if (!this.activeWs || this.activeWs.readyState !== WebSocket.OPEN) return;
    this.activeWs.send(
      JSON.stringify({ type: "steer", projectId, focusId: "root", text }),
    );
  }

  getOutboxCount(): number {
    return this.outbox.length;
  }

  async flushOutbox(): Promise<number> {
    let flushed = 0;
    while (this.outbox.length > 0) {
      const head = this.outbox[0]!;
      try {
        await this.sendRpc(head.id, head.method, head.params);
        this.outbox.shift();
        this.persistOutbox();
        flushed++;
      } catch (err) {
        if (err instanceof RpcRejectedError && err.status >= 400 && err.status < 500 && err.status !== 401) {
          // 服务端明确判定该条业务参数无效（非鉴权失败、非断网），移出队头避免永久阻塞后续队列
          this.outbox.shift();
          this.persistOutbox();
        }
        throw err;
      }
    }
    return flushed;
  }

  private async sendRpc<T>(id: string, method: string, params: Record<string, unknown>): Promise<T> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.token) headers["authorization"] = `Bearer ${this.token}`;
    const resp = await fetch(`${this.baseUrl}/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id, method, params, clientMutationId: id }),
    });
    let json: {
      ok?: boolean;
      result?: T;
      error?: { code?: string; message?: string };
    } | null = null;
    try {
      json = (await resp.json()) as {
        ok?: boolean;
        result?: T;
        error?: { code?: string; message?: string };
      };
    } catch {
      json = null;
    }
    if (!resp.ok || !json?.ok) {
      throw new RpcRejectedError(
        json?.error?.message ?? `服务端拒绝请求（HTTP ${resp.status}）`,
        resp.status,
        json?.error?.code ?? `HTTP_${resp.status}`,
      );
    }
    return json.result as T;
  }

  async call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = `r-${Date.now()}-${reqSeq++}`;
    try {
      return await this.sendRpc<T>(id, method, params);
    } catch (err) {
      // 服务端明确拒绝（鉴权失败、参数错误、版本冲突等）绝不伪装为离线暂存
      if (err instanceof RpcRejectedError) {
        throw err;
      }
      // 仅在真实网络不可达时把幂等写操作持久化暂存 Outbox，待恢复连接补发
      if (MUTATING_METHODS.has(method)) {
        this.outbox.push({ id, method, params, createdAt: Date.now() });
        this.persistOutbox();
        return { queuedOffline: true, clientMutationId: id } as OfflineQueuedReceipt as T;
      }
      throw err;
    }
  }

  /** 连接 Cloudflare UserHubDO 或 Bun Daemon WebSocket，断线指数退避重连、实时流式订阅并自动冲刷离线 Outbox */
  subscribe(handlers: TransportSubscribeHandlers): () => void {
    let closed = false;
    let attempt = 0;
    let ws: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (closed || typeof WebSocket === "undefined") return;
      const wsBase = this.baseUrl.replace(/^http/, "ws");
      const url = this.token
        ? `${wsBase}/ws?token=${encodeURIComponent(this.token)}`
        : `${wsBase}/ws`;
      ws = new WebSocket(url);
      this.activeWs = ws;

      ws.onopen = () => {
        attempt = 0;
        handlers.onConnectionChange?.(true);
        ws?.send(
          JSON.stringify({
            type: "hello",
            lastEventSeq: this.lastEventSeq,
            lastBbSeq: this.lastBbSeq,
            deviceId: "nsh-client",
          }),
        );
        if (this.watchedProjectId) {
          ws?.send(
            JSON.stringify({ type: "watch.focus", projectId: this.watchedProjectId }),
          );
        }
        void this.flushOutbox()
          .then((n) => {
            if (n > 0) handlers.onDelta("outbox.flushed");
          })
          .catch(() => {});
      };

      ws.onmessage = (ev) => {
        const text = typeof ev.data === "string" ? ev.data : "";
        if (!text) return;
        try {
          const frame = JSON.parse(text) as {
            type: string;
            headEventSeq?: number;
            headBbSeq?: number;
            projectId?: string;
            chunk?: FocusStreamChunkItem;
            notification?: { title: string; body: string; urgency: "silent" | "normal" | "critical" };
          };
          if (typeof frame.headEventSeq === "number") this.lastEventSeq = frame.headEventSeq;
          if (typeof frame.headBbSeq === "number") this.lastBbSeq = frame.headBbSeq;
          if (frame.type === "focus.stream" && frame.projectId && frame.chunk) {
            handlers.onStream?.(frame.projectId, frame.chunk);
            return;
          }
          if (frame.type === "notification" && frame.notification) {
            handlers.onNotification?.(frame.notification);
            return;
          }
          if (
            frame.type === "delta.bb" ||
            frame.type === "delta.events" ||
            frame.type === "gate.created" ||
            frame.type === "gate.resolved"
          ) {
            handlers.onDelta(frame.type);
          }
        } catch {
          // 忽略非法帧
        }
      };

      ws.onclose = () => {
        if (this.activeWs === ws) this.activeWs = null;
        handlers.onConnectionChange?.(false);
        if (closed) return;
        const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt++, 5));
        timer = setTimeout(connect, delay);
      };
    };

    connect();
    return () => {
      closed = true;
      if (timer) clearTimeout(timer);
      if (this.activeWs === ws) this.activeWs = null;
      ws?.close();
    };
  }
}

/** 确定性内存测试夹具（供 nsh test 无头 UI 验收与离线预览，零网络依赖） */
export class InMemoryFixtureTransport implements PipaV2Transport {
  private bbSeq = 2;
  private streamListeners = new Set<(projectId: string, chunk: FocusStreamChunkItem) => void>();
  private fixtureOutbox = 0;
  private llmProviders: LlmProviderProfileItem[] = [
    {
      id: "anthropic-default",
      name: "Anthropic 官方",
      protocol: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      authMode: "api_key",
      hasApiKey: true,
      apiKeyHint: "sk-a...demo",
      models: ["claude-sonnet-4-5", "claude-opus-4-5"],
      defaultModel: "claude-sonnet-4-5",
      isDefault: true,
      updatedAt: 1797000000000,
    },
  ];

  subscribe(handlers: TransportSubscribeHandlers): () => void {
    if (handlers.onStream) this.streamListeners.add(handlers.onStream);
    return () => {
      if (handlers.onStream) this.streamListeners.delete(handlers.onStream);
    };
  }

  getOutboxCount(): number {
    return this.fixtureOutbox;
  }

  async flushOutbox(): Promise<number> {
    const n = this.fixtureOutbox;
    this.fixtureOutbox = 0;
    return n;
  }

  private emitStream(projectId: string, chunk: FocusStreamChunkItem): void {
    for (const fn of this.streamListeners) {
      fn(projectId, chunk);
    }
  }
  private projects: ProjectItem[] = [
    {
      id: "personal-ops",
      slug: "personal-ops",
      title: "Personal Ops（日常与主动监测）",
      status: "active",
      charterUri: "bb://plans/personal-ops.md",
      pulseText: "已排定明晨 03:00–10:00 BTC 每小时监控，当前一切平稳。",
      updatedAt: 1797000000000,
    },
    {
      id: "tokyo-trip",
      slug: "tokyo-trip",
      title: "东京出差筹备",
      status: "active",
      charterUri: "bb://plans/tokyo-trip.md",
      pulseText: "已筛选 3 套新宿酒店与 ANA 航班方案，待你确认一封外发预约邮件。",
      updatedAt: 1797000001000,
    },
  ];

  private tasks: TaskItem[] = [
    {
      id: "t-1",
      projectId: "tokyo-trip",
      title: "确认 NH962 航班与酒店衔接",
      status: "running",
      docUri: "bb://knowledge/flight-nh962.md",
      updatedAt: 1797000001000,
    },
  ];

  private gates: ActionGateItem[] = [
    {
      id: "gate-mail-1",
      projectId: "tokyo-trip",
      focusId: "1",
      kind: "approve",
      title: "send_email · 酒店确认函",
      preview: "收件人：concierge@hilton-shinjuku.example · 确认 12/18 晚 22:30 延迟入住",
      payloadHash: "sha256-fixed-demo-hash",
      status: "pending",
      createdAt: 1797000002000,
    },
  ];

  private schedules: ScheduleItem[] = [
    {
      id: "sched-btc",
      target: "project:personal-ops",
      title: "夜间每小时监控 BTC 走势",
      kind: "every",
      expr: "1h",
      timezone: "Asia/Shanghai",
      startAt: Date.parse("2026-12-12T03:00:00+08:00"),
      endAt: Date.parse("2026-12-12T10:00:00+08:00"),
      runsCount: 0,
      nextFireAt: Date.parse("2026-12-12T03:00:00+08:00"),
      wakePrompt: "检查 BTC 走势，暴跌超 5% 强推，10:00 收官汇总",
      status: "active",
    },
  ];

  private entries = new Map<string, BbEntryItem>([
    [
      "bb://knowledge/flight-nh962.md",
      {
        uri: "bb://knowledge/flight-nh962.md",
        title: "NH962 航班记录",
        body: "# NH962 航班记录\n\n出发 09:30，到达羽田 13:40，关联 [[plans/tokyo-trip]]。",
        tags: ["travel", "flight"],
        rev: 1,
        bbSeq: 1,
        updatedBy: "focus:lead",
        updatedAt: 1797000001000,
      },
    ],
    [
      "bb://plans/tokyo-trip.md",
      {
        uri: "bb://plans/tokyo-trip.md",
        title: "东京出差筹备",
        body: "# 东京出差筹备\n\n## 目标\n完成 12 月东京客户拜访行程与机酒预订。",
        tags: ["charter", "travel"],
        rev: 1,
        bbSeq: 2,
        updatedBy: "human",
        updatedAt: 1797000002000,
      },
    ],
  ]);

  private messages = new Map<string, ChatMessageItem[]>([
    [
      "personal-ops",
      [
        {
          id: "m-1",
          role: "assistant",
          text: "你好！我是 Personal Ops 主管，所有日常提醒与持续监测都交给我。",
          createdAt: 1797000000000,
        },
      ],
    ],
    [
      "tokyo-trip",
      [
        {
          id: "m-2",
          role: "assistant",
          text: "已整理好 NH962 航班与新宿酒店对接，已提交一封确认邮件审批卡，批准后立即发送。",
          createdAt: 1797000001000,
        },
      ],
    ],
  ]);

  async call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    switch (method) {
      case "now.snapshot": {
        const snap: NowSnapshot = {
          headEventSeq: 10,
          headBbSeq: this.bbSeq,
          projects: [...this.projects],
          gates: this.gates.filter((g) => g.status === "pending"),
          activeSchedules: [...this.schedules],
        };
        return snap as T;
      }
      case "projects.create": {
        const title = String(params.title ?? "新项目");
        const id = `proj-${this.projects.length + 1}`;
        const proj: ProjectItem = {
          id,
          slug: id,
          title,
          status: "active",
          charterUri: `bb://plans/${id}.md`,
          pulseText: "项目刚立项，等待你的目标说明。",
          updatedAt: Date.now(),
        };
        this.projects = [proj, ...this.projects];
        this.messages.set(id, []);
        return proj as T;
      }
      case "projects.messages": {
        const pid = String(params.projectId ?? "personal-ops");
        return { messages: [...(this.messages.get(pid) ?? [])] } as T;
      }
      case "projects.send": {
        const pid = String(params.projectId ?? "personal-ops");
        const text = String(params.text ?? "");
        const reply = `收到：「${text}」。已纳入项目黑板并安排执行。`;
        this.emitStream(pid, { kind: "state", state: "running" });
        this.emitStream(pid, { kind: "tool_start", callId: "fx-1", tool: "bb_write", summary: "bb_write" });
        this.emitStream(pid, { kind: "text_delta", text: reply });
        this.emitStream(pid, { kind: "tool_end", callId: "fx-1", ok: true });
        const list = this.messages.get(pid) ?? [];
        const next: ChatMessageItem[] = [
          ...list,
          { id: `u-${Date.now()}`, role: "user", text, createdAt: Date.now() },
          {
            id: `a-${Date.now() + 1}`,
            role: "assistant",
            text: reply,
            createdAt: Date.now() + 1,
          },
        ];
        this.messages.set(pid, next);
        this.emitStream(pid, { kind: "state", state: "done" });
        this.emitStream(pid, { kind: "state", state: "idle" });
        return { ok: true } as T;
      }
      case "tasks.list": {
        const pid = params.projectId ? String(params.projectId) : undefined;
        return this.tasks.filter((t) => !pid || t.projectId === pid) as T;
      }
      case "tasks.create": {
        const task: TaskItem = {
          id: `t-${this.tasks.length + 1}`,
          projectId: String(params.projectId ?? "personal-ops"),
          title: String(params.title ?? "新任务"),
          status: "open",
          docUri: `bb://tasks/t-${this.tasks.length + 1}.md`,
          updatedAt: Date.now(),
        };
        this.tasks = [task, ...this.tasks];
        return task as T;
      }
      case "tasks.update": {
        const id = String(params.id ?? "");
        this.tasks = this.tasks.map((t) =>
          t.id === id ? { ...t, status: (params.status as TaskItem["status"]) ?? t.status } : t,
        );
        return this.tasks.find((t) => t.id === id) as T;
      }
      case "gates.resolve": {
        const gateId = String(params.gateId ?? "");
        const decision = params.decision === "approved" ? "approved" : "rejected";
        this.gates = this.gates.map((g) => (g.id === gateId ? { ...g, status: decision } : g));
        return { gate: this.gates.find((g) => g.id === gateId) } as T;
      }
      case "schedules.create": {
        const spec = params.spec as Record<string, unknown>;
        const item: ScheduleItem = {
          id: `sched-${this.schedules.length + 1}`,
          target: `project:${String(params.projectId ?? "personal-ops")}`,
          title: String(spec.title ?? "新定时任务"),
          kind: (spec.kind as ScheduleItem["kind"]) ?? "every",
          expr: String(spec.expr ?? "1h"),
          timezone: String(spec.timezone ?? "Asia/Shanghai"),
          startAt: spec.startAt ? Date.parse(String(spec.startAt)) : null,
          endAt: spec.endAt ? Date.parse(String(spec.endAt)) : null,
          runsCount: 0,
          nextFireAt: Date.now() + 3_600_000,
          wakePrompt: String(spec.wakePrompt ?? ""),
          status: "active",
        };
        this.schedules = [item, ...this.schedules];
        return item as T;
      }
      case "schedules.toggle": {
        const id = String(params.id ?? "");
        const status = (params.status as ScheduleItem["status"]) ?? "paused";
        this.schedules = this.schedules.map((s) => (s.id === id ? { ...s, status } : s));
        return this.schedules.find((s) => s.id === id) as T;
      }
      case "bb.search": {
        const q = String(params.query ?? "").trim().toLowerCase();
        const hits: BbSearchHitItem[] = [];
        for (const e of this.entries.values()) {
          if (
            !q ||
            e.title.toLowerCase().includes(q) ||
            e.body.toLowerCase().includes(q) ||
            e.uri.toLowerCase().includes(q) ||
            e.tags.some((t) => t.toLowerCase().includes(q))
          ) {
            hits.push({
              uri: e.uri,
              title: e.title,
              rev: e.rev,
              tags: e.tags,
              snippet: e.body.slice(0, 120),
              score: 1,
            });
          }
        }
        return hits as T;
      }
      case "bb.get": {
        const uri = String(params.uri ?? "");
        const entry = this.entries.get(uri);
        if (!entry) return null as T;
        return { entry, backlinks: [], totalLines: entry.body.split("\n").length } as T;
      }
      case "bb.put": {
        const uri = String(params.uri ?? "");
        const prev = this.entries.get(uri);
        const next: BbEntryItem = {
          uri,
          title: String(params.title ?? prev?.title ?? uri),
          body: String(params.body ?? ""),
          tags: Array.isArray(params.tags) ? (params.tags as string[]) : (prev?.tags ?? []),
          rev: (prev?.rev ?? 0) + 1,
          bbSeq: ++this.bbSeq,
          updatedBy: "human",
          updatedAt: Date.now(),
        };
        this.entries.set(uri, next);
        return { ok: true, entry: next, backlinks: [] } as T;
      }
      case "edge.nodes": {
        return { nodes: ["mac-local"] } as T;
      }
      case "llm.list": {
        const active = this.llmProviders.find((p) => p.isDefault) ?? this.llmProviders[0] ?? null;
        const snap: LlmConfigSnapshotItem = {
          providers: [...this.llmProviders],
          activeProviderId: active?.id ?? null,
          activeModel: active ? `${active.id}/${active.defaultModel}` : null,
        };
        return snap as T;
      }
      case "llm.upsert": {
        const input = params as unknown as LlmProviderUpsertPayload;
        const id = input.id?.trim() || `llm-${this.llmProviders.length + 1}`;
        const existing = this.llmProviders.find((p) => p.id === id);
        const makeDef = Boolean(input.setAsDefault || this.llmProviders.length === 0 || existing?.isDefault);
        if (makeDef) {
          this.llmProviders = this.llmProviders.map((p) => ({ ...p, isDefault: false }));
        }
        const keyStr = (input.apiKey ?? "").trim();
        const next: LlmProviderProfileItem = {
          id,
          name: input.name.trim() || id,
          protocol: input.protocol,
          baseUrl: input.baseUrl.trim().replace(/\/+$/, ""),
          authMode: input.authMode ?? "api_key",
          hasApiKey: keyStr.length > 0 || Boolean(existing?.hasApiKey),
          apiKeyHint:
            keyStr.length > 0
              ? `${keyStr.slice(0, 4)}...${keyStr.slice(-4)}`
              : (existing?.apiKeyHint ?? ""),
          models: [...new Set([input.defaultModel.trim(), ...(input.models ?? [])].filter(Boolean))],
          defaultModel: input.defaultModel.trim(),
          isDefault: makeDef,
          updatedAt: Date.now(),
        };
        this.llmProviders = existing
          ? this.llmProviders.map((p) => (p.id === id ? next : p))
          : [next, ...this.llmProviders];
        const active = this.llmProviders.find((p) => p.isDefault) ?? this.llmProviders[0] ?? null;
        return {
          providers: [...this.llmProviders],
          activeProviderId: active?.id ?? null,
          activeModel: active ? `${active.id}/${active.defaultModel}` : null,
        } as T;
      }
      case "llm.setDefault": {
        const providerId = String(params.providerId ?? "");
        const model = params.model ? String(params.model) : undefined;
        this.llmProviders = this.llmProviders.map((p) =>
          p.id === providerId
            ? {
                ...p,
                isDefault: true,
                defaultModel: model ?? p.defaultModel,
                models: model && !p.models.includes(model) ? [model, ...p.models] : p.models,
              }
            : { ...p, isDefault: false },
        );
        const active = this.llmProviders.find((p) => p.isDefault) ?? null;
        return {
          providers: [...this.llmProviders],
          activeProviderId: active?.id ?? null,
          activeModel: active ? `${active.id}/${active.defaultModel}` : null,
        } as T;
      }
      case "llm.delete": {
        const id = String(params.id ?? "");
        this.llmProviders = this.llmProviders.filter((p) => p.id !== id);
        if (this.llmProviders.length > 0 && !this.llmProviders.some((p) => p.isDefault)) {
          this.llmProviders[0] = { ...this.llmProviders[0]!, isDefault: true };
        }
        const active = this.llmProviders.find((p) => p.isDefault) ?? null;
        return {
          providers: [...this.llmProviders],
          activeProviderId: active?.id ?? null,
          activeModel: active ? `${active.id}/${active.defaultModel}` : null,
        } as T;
      }
      case "llm.test": {
        const res: LlmProbeResultItem = {
          ok: true,
          latencyMs: 42,
          message: "连接成功（42ms），发现 2 个可用模型",
          discoveredModels: ["deepseek-chat", "deepseek-reasoner"],
        };
        return res as T;
      }
      case "settings.info": {
        const active = this.llmProviders.find((p) => p.isDefault) ?? this.llmProviders[0] ?? null;
        const info: ServerSettingsInfo = {
          runtime: "bun-daemon (fixture)",
          version: "2.0.0-alpha.0",
          defaultModel: active ? `${active.name} / ${active.defaultModel}` : "未配置模型",
          hasRealModel: Boolean(active),
          onlineEdgeNodes: ["mac-local"],
        };
        return info as T;
      }
      case "live.session": {
        const state: LiveSessionState = {
          available: false,
          streamConnected: false,
          sandboxId: String(params.sandboxId ?? "local"),
          mode: "unconfigured",
          note: "当前未接入远端 WebRTC 实时浏览器流，仅 Teach-a-Task 轨迹录制可用。",
        };
        return state as T;
      }
      case "teach.start": {
        const title = String(params.title ?? "新示教技能");
        const uri = `bb://scratch/demo-${Date.now()}.md`;
        return { id: "demo-1", title, skillSlug: "demo-skill", projectId: "personal-ops", traceUri: uri, steps: [] } as T;
      }
      case "teach.finish": {
        const skillUri = "bb://skills/demo-skill.md";
        this.entries.set(skillUri, {
          uri: skillUri,
          title: String(params.title ?? "示教沉淀技能"),
          body: "# 示教沉淀技能\n\n已由 LLM 从轨迹自动提炼为可复用技能。",
          tags: ["skill"],
          rev: 1,
          bbSeq: ++this.bbSeq,
          updatedBy: "focus:lead",
          updatedAt: Date.now(),
        });
        return { traceUri: String(params.traceUri ?? ""), skillUri, prompt: "distill" } as T;
      }
      default:
        throw new Error(`未知方法：${method}`);
    }
  }
}
