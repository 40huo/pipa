// ADE 级统一执行轨迹（Trace）适配器与归约器
// 同时兼容：
// 1. 实时 WebSocket 流 ExecutionChunk（tool_start / tool_end 字段为 `tool`）
// 2. 持久化账本 TraceStep（tool_start / tool_end 字段为 `toolName`）
// 3. 按 seq 全局递增合并去重，按时间顺序交错产出 thinking / toolGroup / error / text 分段。
import type { ExecutionChunk, TaskRunUsage, TraceStep } from "@pipa/protocol";

export interface NormalizedToolStep {
  callId: string;
  toolName: string;
  summary: string;
  argsJson: string;
  parsedInput: Record<string, unknown> | null;
  status: "running" | "success" | "error";
  resultPreview?: string;
  errorText?: string;
  durationMs?: number;
  spillUri?: string;
  startedSeq: number;
  endedSeq?: number;
  createdAt: number;
}

export type TraceSegment =
  | {
      kind: "thinking";
      id: string;
      text: string;
      status: "thinking" | "done" | "stopped" | "error";
      durationSec?: number;
      startAt: number;
      endAt: number;
    }
  | {
      kind: "tools";
      id: string;
      calls: NormalizedToolStep[];
    }
  | {
      kind: "error";
      id: string;
      text: string;
      createdAt: number;
    };

export interface TraceViewModel {
  segments: TraceSegment[];
  text: string;
  usage: TaskRunUsage | null;
  artifacts: string[];
  state: "idle" | "running" | "waiting_gate" | "done" | "aborted" | "failed" | "cancelled" | "retried";
  totalDurationMs: number;
  toolCount: number;
  hasError: boolean;
}

export interface StreamTraceState {
  steps: TraceStep[];
  seenSeqs: Set<number>;
}

export function createEmptyStreamTrace(): StreamTraceState {
  return { steps: [], seenSeqs: new Set() };
}

/** 将实时 ExecutionChunk 归一化为统一 TraceStep（屏蔽 tool vs toolName 差异） */
export function chunkToTraceStep(
  chunk: ExecutionChunk,
  seq: number,
  meta?: { threadId?: string; turnId?: string; taskId?: string; runId?: string; createdAt?: number },
): TraceStep {
  const base = {
    seq,
    createdAt: meta?.createdAt ?? Date.now(),
    ...(meta?.threadId ? { threadId: meta.threadId } : {}),
    ...(meta?.turnId ? { turnId: meta.turnId } : {}),
    ...(meta?.taskId ? { taskId: meta.taskId } : {}),
    ...(meta?.runId ? { runId: meta.runId } : {}),
  };

  switch (chunk.kind) {
    case "thinking_delta":
      return { ...base, kind: "thinking", text: chunk.text };
    case "text_delta":
      return { ...base, kind: "text", text: chunk.text };
    case "state":
      return { ...base, kind: "status", state: chunk.state };
    case "tool_start":
      return {
        ...base,
        kind: "tool_start",
        callId: chunk.callId,
        toolName: chunk.tool,
        argsJson: chunk.argsJson ?? "{}",
        summary: chunk.summary || chunk.tool,
      };
    case "tool_end":
      return {
        ...base,
        kind: "tool_end",
        callId: chunk.callId,
        toolName: chunk.tool ?? "",
        ok: chunk.ok,
        resultPreview: chunk.resultPreview ?? "",
        durationMs: chunk.durationMs ?? 0,
        ...(chunk.spillUri ? { spillUri: chunk.spillUri } : {}),
        ...(chunk.errorText ? { errorText: chunk.errorText } : {}),
      };
    case "usage":
      return { ...base, kind: "usage", usage: chunk.usage };
    case "artifact":
      return { ...base, kind: "artifact", uri: chunk.uri };
    case "error":
      return { ...base, kind: "error", errorText: chunk.errorText };
    case "finished":
      return { ...base, kind: "finished", status: chunk.status, text: chunk.text };
  }
}

/** 追加实时帧，按 seq 严格去重并保持有序 */
export function appendStreamChunk(
  prev: StreamTraceState,
  seq: number,
  chunk: ExecutionChunk,
  meta?: { threadId?: string; turnId?: string; taskId?: string; runId?: string; createdAt?: number },
): StreamTraceState {
  if (prev.seenSeqs.has(seq)) return prev;
  const nextSeen = new Set(prev.seenSeqs);
  nextSeen.add(seq);
  const step = chunkToTraceStep(chunk, seq, meta);
  const nextSteps = [...prev.steps, step];
  if (prev.steps.length > 0 && seq < prev.steps[prev.steps.length - 1]!.seq) {
    nextSteps.sort((a, b) => a.seq - b.seq);
  }
  return { steps: nextSteps, seenSeqs: nextSeen };
}

/** 合并持久化 TraceStep 与实时流，按 seq 去重升序排列 */
export function mergeTraceSteps(
  persisted: TraceStep[] | undefined,
  live: TraceStep[] | undefined,
): TraceStep[] {
  const bySeq = new Map<number, TraceStep>();
  for (const s of persisted ?? []) bySeq.set(s.seq, s);
  for (const s of live ?? []) {
    if (!bySeq.has(s.seq)) bySeq.set(s.seq, s);
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

function tryParseArgsObject(argsJson: string): Record<string, unknown> | null {
  if (!argsJson || !argsJson.trim()) return null;
  try {
    const val = JSON.parse(argsJson) as unknown;
    if (val && typeof val === "object" && !Array.isArray(val)) {
      return val as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/** 将统一 TraceStep[] 归约为可直接渲染的有序分段模型（实时与历史 100% 同构） */
export function reduceTraceSteps(
  rawSteps: TraceStep[],
  opts?: { isLive?: boolean },
): TraceViewModel {
  const steps = [...rawSteps].sort((a, b) => a.seq - b.seq);
  const segments: TraceSegment[] = [];
  const toolIndex = new Map<string, NormalizedToolStep>();
  const artifacts = new Set<string>();
  let usage: TaskRunUsage | null = null;
  let state: TraceViewModel["state"] = opts?.isLive ? "running" : "done";
  let text = "";
  let totalDurationMs = 0;
  let toolCount = 0;
  let hasError = false;
  let seenFinished = false;

  const pushThinking = (chunkText: string, seq: number, createdAt: number) => {
    if (!chunkText) return;
    const last = segments[segments.length - 1];
    if (last && last.kind === "thinking") {
      last.text += chunkText;
      last.endAt = createdAt;
      last.durationSec = Math.max(0, Math.round((last.endAt - last.startAt) / 1000));
    } else {
      segments.push({
        kind: "thinking",
        id: `think-${seq}`,
        text: chunkText,
        status: "thinking",
        durationSec: 0,
        startAt: createdAt,
        endAt: createdAt,
      });
    }
  };

  const pushTool = (call: NormalizedToolStep, seq: number) => {
    const last = segments[segments.length - 1];
    if (last && last.kind === "tools") {
      last.calls.push(call);
    } else {
      segments.push({
        kind: "tools",
        id: `tools-${seq}`,
        calls: [call],
      });
    }
  };

  for (const step of steps) {
    switch (step.kind) {
      case "thinking":
        pushThinking(step.text, step.seq, step.createdAt);
        break;
      case "text":
        text += step.text;
        break;
      case "status":
        if (
          step.state === "running" ||
          step.state === "waiting_gate" ||
          step.state === "idle" ||
          step.state === "done" ||
          step.state === "aborted"
        ) {
          state = step.state;
        }
        break;
      case "tool_start": {
        const existing = toolIndex.get(step.callId);
        if (existing) {
          existing.toolName = step.toolName || existing.toolName;
          existing.summary = step.summary || existing.summary;
          existing.argsJson = step.argsJson || existing.argsJson;
          existing.parsedInput = tryParseArgsObject(existing.argsJson);
        } else {
          const item: NormalizedToolStep = {
            callId: step.callId,
            toolName: step.toolName || "tool",
            summary: step.summary || step.toolName || "tool",
            argsJson: step.argsJson || "{}",
            parsedInput: tryParseArgsObject(step.argsJson || "{}"),
            status: "running",
            startedSeq: step.seq,
            createdAt: step.createdAt,
          };
          toolIndex.set(step.callId, item);
          toolCount += 1;
          pushTool(item, step.seq);
        }
        break;
      }
      case "tool_end": {
        const existing = toolIndex.get(step.callId);
        const durationMs = Math.max(0, step.durationMs ?? 0);
        if (existing) {
          existing.status = step.ok ? "success" : "error";
          existing.resultPreview = step.resultPreview;
          existing.errorText = step.errorText;
          existing.durationMs = durationMs;
          existing.spillUri = step.spillUri;
          existing.endedSeq = step.seq;
          if (!existing.toolName && step.toolName) existing.toolName = step.toolName;
        } else {
          const orphan: NormalizedToolStep = {
            callId: step.callId,
            toolName: step.toolName || "tool",
            summary: step.toolName || "工具调用",
            argsJson: "{}",
            parsedInput: null,
            status: step.ok ? "success" : "error",
            resultPreview: step.resultPreview,
            errorText: step.errorText,
            durationMs,
            spillUri: step.spillUri,
            startedSeq: step.seq,
            endedSeq: step.seq,
            createdAt: step.createdAt,
          };
          toolIndex.set(step.callId, orphan);
          toolCount += 1;
          pushTool(orphan, step.seq);
        }
        totalDurationMs += durationMs;
        if (!step.ok) hasError = true;
        break;
      }
      case "usage":
        usage = step.usage;
        break;
      case "artifact":
        if (step.uri) artifacts.add(step.uri);
        break;
      case "error":
        hasError = true;
        segments.push({
          kind: "error",
          id: `err-${step.seq}`,
          text: step.errorText,
          createdAt: step.createdAt,
        });
        break;
      case "finished":
        seenFinished = true;
        state = step.status;
        if (step.status === "failed") hasError = true;
        if (!text && step.text) text = step.text;
        break;
    }
  }

  const stillRunning = Boolean(opts?.isLive) && !seenFinished && (state === "running" || state === "waiting_gate");

  // 结算推理段状态：只有仍在实时运行中的最后一段保持 "thinking"，其余全部收口避免永转
  segments.forEach((seg, idx) => {
    if (seg.kind !== "thinking") return;
    const isLast = idx === segments.length - 1;
    if (stillRunning && isLast) {
      seg.status = "thinking";
    } else if (state === "aborted" || state === "cancelled") {
      seg.status = isLast ? "stopped" : "done";
    } else if (state === "failed") {
      seg.status = isLast ? "error" : "done";
    } else {
      seg.status = "done";
    }
  });

  // 历史回放时若某工具因进程异常中断缺少 tool_end，不让 UI 永久转圈
  if (!stillRunning) {
    for (const seg of segments) {
      if (seg.kind !== "tools") continue;
      for (const call of seg.calls) {
        if (call.status === "running") {
          call.status = state === "failed" || state === "cancelled" || state === "aborted" ? "error" : "success";
          if (!call.errorText && call.status === "error") {
            call.errorText = "执行已中断，未收到结束回执";
          }
        }
      }
    }
  }

  return {
    segments,
    text,
    usage,
    artifacts: [...artifacts],
    state,
    totalDurationMs,
    toolCount,
    hasError,
  };
}

/** 按 URI 前缀分流外溢全文读取协议 */
export function resolveSpillUriKind(uri: string): "trace" | "bb" | "unknown" {
  if (uri.startsWith("trace://")) return "trace";
  if (uri.startsWith("bb://")) return "bb";
  return "unknown";
}
