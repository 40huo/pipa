// 全端统一传输层：生产走 HTTP JSON-RPC + WebSocket，单测可注入 InMemoryFixtureTransport
import type {
  ActionGateItem,
  BbEntryItem,
  BbSearchHitItem,
  ChatMessageItem,
  LiveSessionState,
  NowSnapshot,
  ProjectItem,
  ScheduleItem,
  TaskItem,
} from "./types";

export interface PipaV2Transport {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  subscribe?(onDelta: () => void): () => void;
}

let reqSeq = 1;

export class HttpRpcTransport implements PipaV2Transport {
  private readonly baseUrl: string;
  private readonly token?: string;

  constructor(baseUrl = "http://127.0.0.1:7421", token?: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.token = token;
  }

  async call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = `r-${Date.now()}-${reqSeq++}`;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.token) headers["authorization"] = `Bearer ${this.token}`;
    const resp = await fetch(`${this.baseUrl}/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id, method, params, clientMutationId: id }),
    });
    const json = (await resp.json()) as {
      ok: boolean;
      result?: T;
      error?: { code: string; message: string };
    };
    if (!resp.ok || !json.ok) {
      throw new Error(json.error?.message ?? `RPC 失败（HTTP ${resp.status}）`);
    }
    return json.result as T;
  }
}

/** 确定性内存测试夹具（供 nsh test 无头 UI 验收与离线预览，零网络依赖） */
export class InMemoryFixtureTransport implements PipaV2Transport {
  private bbSeq = 2;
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
        const list = this.messages.get(pid) ?? [];
        const next: ChatMessageItem[] = [
          ...list,
          { id: `u-${Date.now()}`, role: "user", text, createdAt: Date.now() },
          {
            id: `a-${Date.now() + 1}`,
            role: "assistant",
            text: `收到：「${text}」。已纳入项目黑板并安排执行。`,
            createdAt: Date.now() + 1,
          },
        ];
        this.messages.set(pid, next);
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
      case "live.session": {
        const state: LiveSessionState = {
          available: true,
          sandboxId: String(params.sandboxId ?? "cloud-browser-1"),
          mode: "webrtc",
        };
        return state as T;
      }
      default:
        throw new Error(`未知方法：${method}`);
    }
  }
}
