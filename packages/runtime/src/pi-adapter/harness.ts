// @pipa/runtime 核心封装：围绕 pi-durable 的单点防腐层 PipaFocusRuntime
import type { FocusSpec, FocusStreamChunk } from "@pipa/protocol";
import type { BlobStore, EdgeHost, MessagingHost, SandboxHost, SecretProxy } from "@pipa/platform";
import {
  formatLocalWallClock,
  type ActionGateService,
  type AlarmMultiplexer,
  type UnifiedBlackboard,
  type WorkspaceService,
} from "@pipa/core";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineExtension,
  Harness,
  section,
  type Conversation,
  type ConversationId,
  type ModelRef,
  type SignalResult,
  type Storage,
  type TaskId,
  type Wake,
} from "@earendil-works/pi-durable";
import { FocusMetaDoc, GateDecisionSignal, type GateDecisionValue } from "./signals.ts";
import { createPipaTools, defaultToolsForKind } from "./tools.ts";

export interface PipaFocusRuntimeOptions {
  projectId: string;
  target: string; // 'hub' | 'project:<id>'
  storage: Storage;
  models: Models;
  defaultModel: ModelRef;
  defaultTimezone?: string;
  bb: UnifiedBlackboard;
  workspace: WorkspaceService;
  schedules: AlarmMultiplexer;
  gates: ActionGateService;
  blobs: BlobStore;
  sandbox: SandboxHost;
  edge?: EdgeHost;
  secrets?: SecretProxy;
  fetchImpl?: typeof fetch;
  messaging: MessagingHost;
  now?: () => number;
  onWake?: (wake: Wake) => void;
  executeExternalAction?: (payload: {
    action: string;
    params: Record<string, unknown>;
  }) => Promise<string>;
}

const AI_NATIVE_SYSTEM_GUIDE = [
  "你是 Pipa 个人超级 Agent 操作系统中的一个注意力纤维（Focus）。",
  "所有知识、记忆、项目宪章、任务证据与技能共享同一座用户级统一黑板（bb://）。",
  "协作原则：通过 bb_write/bb_read/bb_search 共享事实，必要时用 spawn_focus 派生隔离上下文的子 Worker，用 schedule 管理主动定时唤醒，用 watch_bb 订阅跨项目黑板变化。",
  "对外不可逆动作必须通过 external_action 接受 Action Gate 审批；保持克制，只用清晰简洁的中文向人类汇报关键信息。",
].join("\n");

function toConversationId(id: string): ConversationId {
  return Number(id) as unknown as ConversationId;
}

function toTaskId(id: string): TaskId {
  return Number(id) as unknown as TaskId;
}

function extractAssistantText(
  modelMessages: readonly { role: string; content?: unknown }[] | undefined,
): string {
  if (!modelMessages) return "";
  const parts: string[] = [];
  for (const m of modelMessages) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const c of m.content) {
      if (c && typeof c === "object" && (c as { type?: string }).type === "text") {
        const text = (c as { text?: unknown }).text;
        if (typeof text === "string") parts.push(text);
      }
    }
  }
  return parts.join("\n");
}

export class PipaFocusRuntime {
  private readonly opts: PipaFocusRuntimeOptions;
  private readonly defaultTimezone: string;
  private readonly toolsByName: Map<string, ReturnType<typeof createPipaTools>["all"][number]>;
  readonly harness: Harness;

  private constructor(
    opts: PipaFocusRuntimeOptions,
    harness: Harness,
    toolsByName: Map<string, ReturnType<typeof createPipaTools>["all"][number]>,
  ) {
    this.opts = opts;
    this.harness = harness;
    this.toolsByName = toolsByName;
    this.defaultTimezone = opts.defaultTimezone ?? "Asia/Shanghai";
  }

  static async open(opts: PipaFocusRuntimeOptions): Promise<PipaFocusRuntime> {
    const now = opts.now ?? (() => Date.now());
    const defaultTimezone = opts.defaultTimezone ?? "Asia/Shanghai";
    let harnessRef: Harness | null = null;

    const tools = createPipaTools({
      projectId: opts.projectId,
      target: opts.target,
      bb: opts.bb,
      workspace: opts.workspace,
      schedules: opts.schedules,
      gates: opts.gates,
      blobs: opts.blobs,
      sandbox: opts.sandbox,
      edge: opts.edge,
      secrets: opts.secrets,
      fetchImpl: opts.fetchImpl,
      messaging: opts.messaging,
      defaultModel: opts.defaultModel,
      defaultTimezone,
      getHarness: () => {
        if (!harnessRef) throw new Error("Harness 尚未初始化完成");
        return harnessRef;
      },
      executeExternalAction: opts.executeExternalAction,
    });

    const registry = createRegistry();
    registry.install(
      defineExtension({
        name: "pipa.core",
        tools: tools.all,
        sections: [
          section(
            "pipa-frame",
            async (input, ctx) => {
              const meta = await input.read.snapshot(FocusMetaDoc, input.conversationId, ctx);
              const tz = meta?.timezone || defaultTimezone;
              const nowHeader = formatLocalWallClock(now(), tz);
              const lines = [
                AI_NATIVE_SYSTEM_GUIDE,
                "",
                `[NOW] ${nowHeader}`,
                `[FOCUS] kind=${meta?.kind || "project_lead"} project=${meta?.projectId || opts.projectId} max_cost=$${meta?.maxCostUsd ?? 5}`,
                meta?.lastTrigger ? `[TRIGGER] ${meta.lastTrigger}` : `[TRIGGER] direct`,
              ];

              const mountUris = meta?.mountUris ?? [];
              if (mountUris.length > 0) {
                lines.push("", "--- 初始挂载黑板条目 ---");
                for (const uri of mountUris) {
                  const doc = await opts.bb.read(uri);
                  if (doc) {
                    lines.push(`### ${uri} (rev=${doc.entry.rev})`, doc.entry.body);
                  }
                }
              }
              return lines.join("\n");
            },
            { tag: false },
          ),
        ],
      }),
    );

    const harness = await Harness.open(
      opts.storage,
      {
        models: opts.models,
        registry,
        now,
        onWake: opts.onWake,
        settings: {
          toolExecution: "parallel",
        },
      },
      BACKGROUND_CONTEXT,
    );
    harnessRef = harness;
    return new PipaFocusRuntime(opts, harness, tools.byName);
  }

  /** 确保根 Focus（项目主管或总控 Concierge）存在，幂等写入其 FocusSpec */
  async ensureRootFocus(spec: Omit<FocusSpec, "id">): Promise<Conversation> {
    const toolNames =
      spec.allowedTools.length > 0 ? spec.allowedTools : defaultToolsForKind(spec.kind);
    const selectedTools = toolNames
      .map((n) => this.toolsByName.get(n))
      .filter((t): t is NonNullable<typeof t> => Boolean(t));

    const conv = await this.harness.root(BACKGROUND_CONTEXT, {
      agent: {
        model: this.opts.defaultModel,
        tools: selectedTools,
      },
      init: async (tx, convId) => {
        const doc = await tx.doc(FocusMetaDoc, convId);
        doc.focusId = String(convId);
        doc.kind = spec.kind;
        doc.projectId = spec.projectId ?? this.opts.projectId;
        doc.parentFocusId = spec.parentFocusId ?? "";
        doc.objective = spec.objective;
        doc.mountUris = [...spec.mountUris];
        doc.allowedTools = [...toolNames];
        doc.readonlyPrefixes = [...(spec.readonlyPrefixes ?? ["bb://profile/policies.yaml"])];
        doc.maxCostUsd = spec.maxCostUsd;
        doc.timezone = spec.timezone ?? this.defaultTimezone;
      },
    });
    return conv;
  }

  /** 向 Focus 投递唤醒消息（幂等、支持 steer/followUp），可选等待完成 */
  async enqueue(input: {
    focusId?: string;
    idempotencyKey: string;
    text: string;
    triggerHeader?: string;
    mode?: "queue" | "steer";
    wait?: boolean;
  }): Promise<{ submissionId: string; status?: "done" | "unanswered"; answerText?: string }> {
    const conv = input.focusId
      ? (await this.harness.conversation(toConversationId(input.focusId), BACKGROUND_CONTEXT)) ??
        (await this.harness.root(BACKGROUND_CONTEXT))
      : await this.harness.root(BACKGROUND_CONTEXT);

    if (input.triggerHeader) {
      await conv.commit(async (tx) => {
        const doc = await tx.doc(FocusMetaDoc, conv.id);
        doc.lastTrigger = input.triggerHeader!;
      }, BACKGROUND_CONTEXT);
    }

    const sub = await conv.submit(
      {
        type: "input",
        content: input.text,
        requestId: input.idempotencyKey,
        whenBusy: input.mode === "steer" ? "steer" : "followUp",
      },
      BACKGROUND_CONTEXT,
    );

    if (!input.wait) {
      return { submissionId: String(sub.id) };
    }

    const settled = await sub.wait(BACKGROUND_CONTEXT);
    let answerText: string | undefined;
    if (settled.status === "done" && settled.answer) {
      const page = await conv.entries({}, 10, undefined, BACKGROUND_CONTEXT);
      const ans = page.items.find((e) => e.id === settled.answer);
      if (ans) {
        answerText = extractAssistantText(ans.model);
      }
    }
    return {
      submissionId: String(sub.id),
      status: settled.status,
      answerText,
    };
  }

  /** 将人类在 Action Gate 的批准/拒绝信号精确投递到挂起的 pi-durable 工具任务 */
  async signalGate(
    taskId: string,
    gateId: string,
    value: GateDecisionValue,
  ): Promise<SignalResult> {
    return this.harness.signal(
      toTaskId(taskId),
      GateDecisionSignal,
      gateId,
      value,
      BACKGROUND_CONTEXT,
    );
  }

  /** 挂接 pi-durable Conversation.watch() 输出轻量 FocusStreamChunk */
  async watchFocus(
    focusId: string | undefined,
    onChunk: (chunk: FocusStreamChunk) => void,
  ): Promise<() => Promise<void>> {
    const conv = focusId
      ? (await this.harness.conversation(toConversationId(focusId), BACKGROUND_CONTEXT)) ??
        (await this.harness.root(BACKGROUND_CONTEXT))
      : await this.harness.root(BACKGROUND_CONTEXT);

    const handle = await conv.watch(BACKGROUND_CONTEXT);
    handle.start(async (call) => {
      if (call.kind !== "value") return;
      const live = call.value.docs["pi.live"] as { run?: unknown } | undefined;
      if (live?.run) {
        onChunk({ kind: "state", state: "running" });
      } else {
        onChunk({ kind: "state", state: "idle" });
      }
    });

    return async () => {
      await handle.stop();
    };
  }

  /** 读取某 Focus 的最近对话消息列表（供全端 ProjectsView 渲染主管直连对话） */
  async listMessages(
    focusId?: string,
    limit = 50,
  ): Promise<Array<{ id: string; role: "user" | "assistant"; text: string; createdAt: number }>> {
    const conv = focusId
      ? (await this.harness.conversation(toConversationId(focusId), BACKGROUND_CONTEXT)) ??
        (await this.harness.root(BACKGROUND_CONTEXT))
      : await this.harness.root(BACKGROUND_CONTEXT);
    const page = await conv.entries({ order: "ascending" }, limit, undefined, BACKGROUND_CONTEXT);
    const out: Array<{ id: string; role: "user" | "assistant"; text: string; createdAt: number }> = [];
    for (const entry of page.items) {
      if (!entry.model) continue;
      for (const m of entry.model) {
        if (m.role === "user") {
          const text =
            typeof m.content === "string"
              ? m.content
              : Array.isArray(m.content)
                ? m.content
                    .filter((c): c is { type: "text"; text: string } => c.type === "text")
                    .map((c) => c.text)
                    .join("\n")
                : "";
          const ts = (m as { timestamp?: number }).timestamp ?? this.opts.now?.() ?? Date.now();
          if (text) out.push({ id: String(entry.id), role: "user", text, createdAt: ts });
        } else if (m.role === "assistant") {
          const text = extractAssistantText([m]);
          const ts = (m as { timestamp?: number }).timestamp ?? this.opts.now?.() ?? Date.now();
          if (text) {
            out.push({ id: String(entry.id), role: "assistant", text, createdAt: ts });
          }
        }
      }
    }
    return out;
  }

  async waitForIdle(): Promise<void> {
    await this.harness.waitForIdle(BACKGROUND_CONTEXT);
  }

  async close(): Promise<void> {
    await this.harness.close(BACKGROUND_CONTEXT);
  }
}
