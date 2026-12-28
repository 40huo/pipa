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
  configure,
  createRegistry,
  defineExtension,
  Harness,
  section,
  type Conversation,
  type ConversationId,
  type LiveState,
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

function extractAssistantBlocks(
  modelMessages: readonly { role: string; content?: unknown }[] | undefined,
): { text: string; thinking: string } {
  if (!modelMessages) return { text: "", thinking: "" };
  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  for (const m of modelMessages) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const c of m.content) {
      if (!c || typeof c !== "object") continue;
      const block = c as { type?: string; text?: unknown; thinking?: unknown };
      if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      } else if (block.type === "thinking" && typeof block.thinking === "string") {
        thinkingParts.push(block.thinking);
      }
    }
  }
  return { text: textParts.join("\n"), thinking: thinkingParts.join("\n") };
}

function extractAssistantText(
  modelMessages: readonly { role: string; content?: unknown }[] | undefined,
): string {
  return extractAssistantBlocks(modelMessages).text;
}

export class PipaFocusRuntime {
  private readonly opts: PipaFocusRuntimeOptions;
  private readonly defaultTimezone: string;
  private readonly toolsByName: Map<string, ReturnType<typeof createPipaTools>["all"][number]>;
  private readonly modelBox: { current: ModelRef };
  readonly harness: Harness;

  private constructor(
    opts: PipaFocusRuntimeOptions,
    harness: Harness,
    toolsByName: Map<string, ReturnType<typeof createPipaTools>["all"][number]>,
    modelBox: { current: ModelRef },
  ) {
    this.opts = opts;
    this.harness = harness;
    this.toolsByName = toolsByName;
    this.modelBox = modelBox;
    this.defaultTimezone = opts.defaultTimezone ?? "Asia/Shanghai";
  }

  static async open(opts: PipaFocusRuntimeOptions): Promise<PipaFocusRuntime> {
    const now = opts.now ?? (() => Date.now());
    const defaultTimezone = opts.defaultTimezone ?? "Asia/Shanghai";
    const modelBox = { current: opts.defaultModel };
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
      getDefaultModel: () => modelBox.current,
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
    return new PipaFocusRuntime(opts, harness, tools.byName, modelBox);
  }

  /** 热更新当前 Focus 及其后续子 Worker 使用的默认模型（无需重启服务或清空历史对话） */
  async setDefaultModel(model: ModelRef): Promise<void> {
    this.modelBox.current = model;
    const conv = await this.harness.root(BACKGROUND_CONTEXT);
    await conv.commit(async (tx) => {
      await configure(tx, conv.id, { model });
    }, BACKGROUND_CONTEXT);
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
        model: this.modelBox.current,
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
    // pi-durable 严格按 JSON schema 校验信号载荷，禁止出现值为 undefined 的属性键
    const cleanPayload: GateDecisionValue =
      value.resolution !== undefined
        ? {
            decision: value.decision,
            verifiedPayload: value.verifiedPayload,
            resolution: value.resolution,
          }
        : {
            decision: value.decision,
            verifiedPayload: value.verifiedPayload,
          };
    const res = await this.harness.signal(
      toTaskId(taskId),
      GateDecisionSignal,
      gateId,
      cleanPayload,
      BACKGROUND_CONTEXT,
    );
    if (res === "invalid") {
      throw new Error(`Action Gate 信号载荷校验失败（taskId=${taskId}, gateId=${gateId}）`);
    }
    return res;
  }

  /** 挂接 pi-durable Conversation.watch()，实时差分输出 text_delta / thinking_delta / tool_start / tool_end / state */
  async watchFocus(
    focusId: string | undefined,
    onChunk: (chunk: FocusStreamChunk) => void,
  ): Promise<() => Promise<void>> {
    const conv = focusId
      ? (await this.harness.conversation(toConversationId(focusId), BACKGROUND_CONTEXT)) ??
        (await this.harness.root(BACKGROUND_CONTEXT))
      : await this.harness.root(BACKGROUND_CONTEXT);

    let initialized = false;
    let activeRunTaskId: string | null = null;
    let emittedText = "";
    let emittedThinking = "";
    let lastState: "running" | "waiting_gate" | "idle" | "done" | "aborted" | null = null;
    const seenEntries = new Set<string>();
    const startedTools = new Set<string>();
    const endedTools = new Set<string>();

    const emitState = (next: "running" | "waiting_gate" | "idle" | "done" | "aborted") => {
      if (lastState === next) return;
      lastState = next;
      onChunk({ kind: "state", state: next });
    };

    const handle = await conv.watch(BACKGROUND_CONTEXT);
    handle.start(async (call) => {
      if (call.kind !== "value") return;
      const view = call.value;
      const live = view.docs["pi.live"] as LiveState | undefined;

      // 首帧只记录历史已落盘 entry ID，避免把旧对话重播为增量 chunk
      if (!initialized) {
        initialized = true;
        for (const e of view.entries) {
          seenEntries.add(String(e.id));
        }
      } else {
        // 检查新落盘的助手消息，补发节流窗口末尾尚未推出的剩余文本
        for (const e of view.entries) {
          const eid = String(e.id);
          if (seenEntries.has(eid)) continue;
          seenEntries.add(eid);
          const blocks = extractAssistantBlocks(e.model as readonly { role: string; content?: unknown }[] | undefined);
          if (blocks.thinking.length > 0) {
            const tailThink = blocks.thinking.startsWith(emittedThinking)
              ? blocks.thinking.slice(emittedThinking.length)
              : blocks.thinking;
            if (tailThink) onChunk({ kind: "thinking_delta", text: tailThink });
            emittedThinking = "";
          }
          if (blocks.text.length > 0) {
            const tailText = blocks.text.startsWith(emittedText)
              ? blocks.text.slice(emittedText.length)
              : blocks.text;
            if (tailText) onChunk({ kind: "text_delta", text: tailText });
            emittedText = "";
          }
        }
      }

      const runTaskId = live?.run ? String(live.run.taskId) : null;
      if (runTaskId !== activeRunTaskId) {
        activeRunTaskId = runTaskId;
        emittedText = "";
        emittedThinking = "";
        startedTools.clear();
        endedTools.clear();
      }

      // 1. 增量提取在途生成内容（pi.live.generation.message）
      const partialMsg = live?.generation?.message as
        | { role: string; content?: unknown }
        | undefined;
      if (partialMsg) {
        const blocks = extractAssistantBlocks([partialMsg]);
        if (blocks.thinking.length > 0) {
          if (blocks.thinking.startsWith(emittedThinking)) {
            const delta = blocks.thinking.slice(emittedThinking.length);
            if (delta) onChunk({ kind: "thinking_delta", text: delta });
          } else {
            onChunk({ kind: "thinking_delta", text: blocks.thinking });
          }
          emittedThinking = blocks.thinking;
        }
        if (blocks.text.length > 0) {
          if (blocks.text.startsWith(emittedText)) {
            const delta = blocks.text.slice(emittedText.length);
            if (delta) onChunk({ kind: "text_delta", text: delta });
          } else {
            onChunk({ kind: "text_delta", text: blocks.text });
          }
          emittedText = blocks.text;
        }
      }

      // 2. 增量提取工具执行槽位状态（tool_start / tool_end）
      const tools = live?.tools ?? [];
      for (const slot of tools) {
        if (slot.status !== "pending" && !startedTools.has(slot.callId)) {
          startedTools.add(slot.callId);
          onChunk({
            kind: "tool_start",
            callId: slot.callId,
            tool: slot.name,
            summary:
              slot.status === "waiting" || slot.status === "sleeping"
                ? `${slot.name}（等待确认）`
                : slot.name,
          });
        }
        if (slot.status === "done" && !endedTools.has(slot.callId)) {
          endedTools.add(slot.callId);
          onChunk({
            kind: "tool_end",
            callId: slot.callId,
            ok: Boolean(slot.entry),
          });
        }
      }

      // 3. 推导生命周期状态机
      const isWaitingGate = tools.some((t) => t.status === "waiting" || t.status === "sleeping");
      if (isWaitingGate) {
        emitState("waiting_gate");
      } else if (live?.run) {
        emitState("running");
      } else if (live?.runFailure?.reason === "aborted") {
        emitState("aborted");
      } else if (lastState === "running" || lastState === "waiting_gate") {
        emitState("done");
        emitState("idle");
      } else {
        emitState("idle");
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
