import type { UnifiedDB } from "@pipa/platform";
import type { ConciergeMessageItem, ExecutionChunk, TaskRun, TraceData, TraceStep } from "@pipa/protocol";
import { ulid } from "ulid";

export type TraceTarget = { threadId: string; turnId: string } | { taskId: string; runId: string };
type Listener = (target: TraceTarget, chunk: ExecutionChunk, seq: number) => void;
type TraceRow = {
  seq: number; createdAt: number; data: string; messageId?: string;
  threadId: string | null; turnId: string | null; taskId: string | null; runId: string | null;
};

export class ExecutionTraceService {
  private readonly db: UnifiedDB;
  private readonly now: () => number;
  private readonly listeners = new Set<Listener>();

  constructor(db: UnifiedDB, now: () => number) {
    this.db = db;
    this.now = now;
  }

  subscribe(listener: Listener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  // 写入成功后才发布，确保 SSE 与历史使用相同的分片和序号。
  recorder(target: TraceTarget) {
    const calls = new Map<string, { name: string; start: number }>();
    let writes = Promise.resolve();
    let failure: unknown;
    let lastUsage = "";
    let lastState = "";
    let finished = false;
    const save = (chunk: ExecutionChunk, data: TraceData, ts: number, spill?: string) => {
      const chat = "threadId" in target;
      writes = writes.then(async () => {
        const result = await this.db.run(
          "INSERT INTO execution_traces(thread_id,turn_id,task_id,run_id,kind,data_json,created_at,spill_uri,spill_text) VALUES (?,?,?,?,?,?,?,?,?)",
          [chat ? target.threadId : null, chat ? target.turnId : null, chat ? null : target.taskId,
            chat ? null : target.runId, data.kind, JSON.stringify(data), ts,
            spill && chunk.kind === "tool_end" ? chunk.spillUri : null, spill ?? null],
        );
        for (const listener of this.listeners) listener(target, chunk, result.lastRowId!);
      }).catch(err => { failure ??= err; });
    };
    const record = (event: ExecutionChunk) => {
      if (finished) return;
      const ts = this.now();
      switch (event.kind) {
        case "thinking_delta":
        case "text_delta":
          if (!event.text) return;
          return save(event, { kind: event.kind === "thinking_delta" ? "thinking" : "text", text: event.text }, ts);
        case "usage": {
          const key = JSON.stringify(event.usage);
          if (key === lastUsage) return;
          lastUsage = key;
          return save(event, event, ts);
        }
        case "state":
          if (lastState === event.state) return;
          lastState = event.state;
          return save(event, { kind: "status", state: event.state }, ts);
        case "tool_start": {
          const { kind, callId, tool, summary, argsJson = "{}" } = event;
          calls.set(callId, { name: tool, start: ts });
          return save({ kind, callId, tool, argsJson, summary }, { kind, callId, toolName: tool, argsJson, summary }, ts);
        }
        case "tool_end": {
          const call = calls.get(event.callId);
          calls.delete(event.callId);
          const tool = call?.name ?? event.tool ?? "";
          const full = event.resultPreview ?? "";
          const bbSpill = event.spillUri?.match(/^bb:\/\/scratch\/spill-[a-f0-9]+\.txt$/)?.[0];
          const spill = full.length > 4096 && !bbSpill ? full : undefined;
          const spillUri = spill ? "trace://" + ulid() : bbSpill;
          const detail = {
            kind: event.kind, callId: event.callId, ok: event.ok,
            resultPreview: full.slice(0, 4096), spillUri,
            durationMs: Math.max(0, event.durationMs ?? ts - (call?.start ?? ts)),
            errorText: event.ok ? undefined : (event.errorText || full || "工具调用失败").slice(0, 4096),
          };
          return save({ ...detail, tool }, { ...detail, toolName: tool }, ts, spill);
        }
        case "finished":
          for (const callId of calls.keys()) {
            record({ kind: "tool_end", callId, ok: false, errorText: "执行结束前未收到工具结果" });
          }
          if (event.status === "failed" || event.status === "cancelled")
            record({ kind: "error", errorText: event.text || "执行中止" });
          finished = true;
          return save(event, event, ts);
        case "retry":
        case "steer":
        case "artifact":
        case "error":
          return save(event, event, ts);
      }
    };
    return {
      record,
      async flush() {
        await writes;
        if (failure) throw failure;
      },
    };
  }

  private async read(where: string, params: string[], messages = false): Promise<TraceStep[]> {
    const rows = await this.db.query<TraceRow>(
      "SELECT e.seq,e.created_at AS createdAt,e.data_json AS data,e.thread_id AS threadId," +
      "e.turn_id AS turnId,e.task_id AS taskId,e.run_id AS runId" +
      (messages ? ", m.id AS messageId" : "") + " FROM execution_traces e " +
      (messages ? "JOIN concierge_messages m ON e.thread_id=m.thread_id AND e.turn_id=m.turn_id " : "") +
      "WHERE " + where + " ORDER BY e.seq", params,
    );
    return rows.map(({ data, ...row }) => {
      const target: TraceTarget = row.threadId
        ? { threadId: row.threadId, turnId: row.turnId! }
        : { taskId: row.taskId!, runId: row.runId! };
      return { ...target, seq: row.seq, createdAt: row.createdAt, messageId: row.messageId, ...JSON.parse(data) };
    });
  }

  byRun(id: string) { return this.read("e.run_id=?", [id]); }
  byMessage(id: string) { return this.read("m.id=?", [id], true); }
  byTurn(threadId: string, turnId: string) {
    return this.read("e.thread_id=? AND e.turn_id=?", [threadId, turnId]);
  }
  async spill(uri: string) {
    return this.db.first<{ text: string }>("SELECT spill_text AS text FROM execution_traces WHERE spill_uri=?", [uri]);
  }

  async withMessages(items: ConciergeMessageItem[]) {
    const ids = items.filter(m => m.role !== "user" && m.turnId).map(m => m.id);
    if (!ids.length) return items;
    const steps = await this.read("m.id IN (SELECT value FROM json_each(?))", [JSON.stringify(ids)], true);
    const grouped = Map.groupBy(steps, s => s.messageId);
    return items.map(m => m.role === "user" ? m : { ...m, traceSteps: grouped.get(m.id) ?? [] });
  }

  async withRuns(items: TaskRun[]) {
    if (!items.length) return items;
    const steps = await this.read("e.run_id IN (SELECT value FROM json_each(?))", [JSON.stringify(items.map(r => r.id))]);
    const grouped = Map.groupBy(steps, s => s.runId);
    return items.map(r => ({ ...r, traceSteps: grouped.get(r.id) ?? [] }));
  }
}
