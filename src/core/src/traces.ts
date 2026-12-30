import type { UnifiedDB } from "@pipa/platform";
import type { ConciergeMessageItem, ExecutionChunk, TaskRun, TraceData, TraceStep } from "@pipa/protocol";
import { ulid } from "ulid";

export type TraceTarget = { threadId: string; turnId: string } | { taskId: string; runId: string };
type Listener = (target: TraceTarget, chunk: ExecutionChunk, seq: number) => void;
type TraceRow = {
  seq: number; createdAt: number; data: string; messageId?: string;
  threadId: string | null; turnId: string | null; taskId: string | null; runId: string | null;
};

const hidden = "[已隐藏]";
const sensitive = /authorization|cookie|password|passwd|private[_-]?key|api[_-]?key|secret|token$|credential|signature/i;
const privateField = (name: string) => name !== "version_token" && sensitive.test(name);

export function redactTraceText(text: string, secrets: readonly string[] = []): string {
  for (const secret of secrets) if (secret) text = text.replaceAll(secret, hidden);
  return text
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[^]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, hidden)
    .replace(/\b(?:bearer|basic)\s+[\w.+/=-]+/gi, hidden)
    .replace(/\b(?:sk-[\w-]+|gh[pousr]_[\w-]+|github_pat_[\w-]+|AKIA[A-Z0-9]{16})/g, hidden)
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[已隐藏]@")
    .replace(/(\b([\w-]{0,60}(?:authorization|cookie|password|passwd|private[_-]?key|api[_-]?key|secret|token|credential|signature)[\w-]{0,60})["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s,;&}]+)/gi,
      (match, prefix, name) => privateField(name) ? prefix + hidden : match);
}

// 分片时保留未结束的凭证、带引号的值和最后一个英文词，避免持久化半个密钥。
function safePrefix(text: string, secrets: readonly string[]) {
  let end = text.length;
  while (end && /[\w.+=/@-]/.test(text[end - 1]!)) end--;
  const line = text.lastIndexOf("\n") + 1;
  const marker = text.slice(line).search(/(?:bearer|basic|authorization|cookie|password|passwd|private[_-]?key|api[_-]?key|secret|token|credential|signature)\b/i);
  if (marker >= 0) end = Math.min(end, line + marker);
  const privateKey = text.lastIndexOf("-----BEGIN ");
  if (privateKey > text.lastIndexOf("-----END ")) end = Math.min(end, privateKey);
  for (const secret of secrets) {
    if (!secret) continue;
    const start = Math.max(0, text.length - secret.length);
    for (let i = start; i < end; i++) {
      if (secret.startsWith(text.slice(i))) {
        end = i;
        break;
      }
    }
  }
  return end;
}

function redactJson(raw: string, clean: (s: string) => string): string {
  try {
    return JSON.stringify(JSON.parse(raw), (key, value) =>
      privateField(key) ? hidden : typeof value === "string" ? clean(value) : value);
  } catch {
    // 第三方工具也会返回非 JSON 的纯文本。
    return clean(raw);
  }
}

export class ExecutionTraceService {
  private readonly db: UnifiedDB;
  private readonly now: () => number;
  private readonly listeners = new Set<Listener>();
  private secrets: string[] = [];

  constructor(db: UnifiedDB, now: () => number) {
    this.db = db;
    this.now = now;
  }

  setSecrets(values: (string | undefined)[]) {
    this.secrets = values.filter((s): s is string => Boolean(s));
  }

  clean(value: string) { return redactTraceText(value, this.secrets); }

  subscribe(listener: Listener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  // 每轮独立计时、处理分片。写入成功后才发布，WS 与历史使用同一份脱敏数据和序号。
  recorder(target: TraceTarget, token?: () => string | undefined) {
    const calls = new Map<string, { name: string; start: number }>();
    let writes = Promise.resolve();
    let failure: unknown;
    let lastUsage = "";
    let lastState = "";
    let finished = false;
    let pending: { kind: "text_delta" | "thinking_delta"; text: string } | undefined;
    const secrets = () => [...this.secrets, token?.() ?? ""];
    const clean = (s: string) => redactTraceText(s, secrets());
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
    const flushText = (last: boolean) => {
      if (!pending) return;
      const { kind, text } = pending;
      const end = last ? text.length : safePrefix(text, secrets());
      const safe = clean(text.slice(0, end));
      pending = end < text.length ? { kind, text: text.slice(end) } : undefined;
      if (safe) save({ kind, text: safe }, { kind: kind === "thinking_delta" ? "thinking" : "text", text: safe }, this.now());
    };
    const record = (event: ExecutionChunk) => {
      if (finished) return;
      const ts = this.now();
      if (event.kind === "thinking_delta" || event.kind === "text_delta") {
        if (pending?.kind !== event.kind) flushText(true);
        pending = { kind: event.kind, text: (pending?.text ?? "") + event.text };
        flushText(false);
        return;
      }
      if (event.kind === "usage") {
        const key = JSON.stringify(event.usage);
        if (key !== lastUsage) save(event, event, ts);
        lastUsage = key;
        return;
      }
      if (event.kind === "state" && lastState === event.state) return;
      flushText(true);
      switch (event.kind) {
        case "state":
          lastState = event.state;
          return save(event, { kind: "status", state: event.state }, ts);
        case "tool_start": {
          const callId = clean(event.callId);
          const tool = clean(event.tool);
          calls.set(event.callId, { name: tool, start: ts });
          const argsJson = redactJson(event.argsJson ?? "{}", clean);
          const summary = clean(event.summary);
          return save({ kind: event.kind, callId, tool, argsJson, summary },
            { kind: event.kind, callId, toolName: tool, argsJson, summary }, ts);
        }
        case "tool_end": {
          const call = calls.get(event.callId);
          calls.delete(event.callId);
          const tool = call?.name ?? clean(event.tool ?? "");
          const full = redactJson(event.resultPreview ?? "", clean);
          const bbSpill = event.spillUri?.match(/^bb:\/\/scratch\/spill-[a-f0-9]+\.txt$/)?.[0];
          const spill = full.length > 4096 && !bbSpill ? full : undefined;
          const spillUri = spill ? "trace://" + ulid() : bbSpill;
          const detail = {
            kind: event.kind, callId: clean(event.callId), ok: event.ok,
            resultPreview: full.slice(0, 4096), spillUri,
            durationMs: Math.max(0, event.durationMs ?? ts - (call?.start ?? ts)),
            errorText: event.ok ? undefined : clean(event.errorText || full || "工具调用失败").slice(0, 4096),
          };
          return save({ ...detail, tool }, { ...detail, toolName: tool }, ts, spill);
        }
        case "finished": {
          const text = clean(event.text);
          for (const callId of calls.keys()) {
            record({ kind: "tool_end", callId, ok: false, errorText: "执行结束前未收到工具结果" });
          }
          if (event.status === "failed" || event.status === "cancelled")
            record({ kind: "error", errorText: text || "执行中止" });
          finished = true;
          const end = { ...event, text };
          return save(end, end, ts);
        }
        case "artifact": {
          const artifact = { ...event, uri: clean(event.uri) };
          return save(artifact, artifact, ts);
        }
        case "error": {
          const error = { ...event, errorText: clean(event.errorText) };
          return save(error, error, ts);
        }
      }
    };
    return {
      record, clean,
      async flush() {
        flushText(true);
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
