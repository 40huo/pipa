import { Markdown, wrapTextWithAnsi, type Component } from "../host.ts";
import type { TranscriptItem } from "../transcript.ts";
import { createMarkdownTheme, type TuiTheme } from "./theme.ts";

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const WRITE_TOOLS = new Set(["dispatch", "set_task", "ask", "notify", "write", "edit", "bash"]);

export interface LiveToolCall {
  id: string;
  name: string;
  args?: unknown;
  done?: boolean;
  isError?: boolean;
  durationMs?: number;
  output?: string;
}

export interface LiveTurnState {
  active: boolean;
  thinking: string;
  text: string;
  tools: LiveToolCall[];
}

export interface SystemNotice {
  id: string;
  at: string;
  title?: string;
  text: string;
  level?: "info" | "warn" | "error";
}

interface ParsedToolStep {
  id: string;
  name: string;
  argsText: string;
  isError?: boolean;
  durationMs?: number;
}

interface TurnGroup {
  kind: "human" | "wake";
  label: string;
  userText: string;
  at?: string;
  thinking: string[];
  tools: ParsedToolStep[];
  finalText: string;
  durationMs: number;
  tokens: number;
  outcome?: "stop" | "error" | "aborted";
}

/** 识别内核带时间戳头的唤醒消息，如 `2026-12-02T08:45:00（Wed）\n\n[晨报]...`。 */
const STAMP_HEADER_RE = /^(\d{4}-\d{2}-\d{2}T(\d{2}:\d{2}):\d{2})（[^）]+）\n\n([\s\S]*)$/;

function classifyUserPrompt(raw: string): { kind: "human" | "wake"; label: string; body: string; hm?: string } {
  const m = STAMP_HEADER_RE.exec(raw);
  if (!m) return { kind: "human", label: "你", body: raw.trim() };
  const rawBody = m[3].trim();
  const tagMatch = /^\[([^\]]+)\]\s*([\s\S]*)$/.exec(rawBody);
  if (!tagMatch) return { kind: "wake", label: "系统", body: rawBody, hm: m[2] };
  const label = tagMatch[1];
  const body = tagMatch[2].trim() || rawBody;
  return { kind: "wake", label, body, hm: m[2] };
}

function summarizeArgs(name: string, args: unknown): string {
  if (!args) return "";
  let obj: Record<string, unknown> | undefined;
  if (typeof args === "string") {
    try {
      obj = JSON.parse(args) as Record<string, unknown>;
    } catch {
      return args.slice(0, 60);
    }
  } else if (typeof args === "object" && !Array.isArray(args)) {
    obj = args as Record<string, unknown>;
  }
  if (!obj) return "";
  if (name === "dispatch") return `${String(obj.id ?? "")}${obj.role ? ` → ${String(obj.role)}` : ""}${obj.fresh ? " (新会话)" : ""}`;
  if (name === "set_task") {
    const parts = [obj.id, obj.status, obj.role].filter(Boolean).map(String);
    return parts.join(" · ");
  }
  if (name === "ask") return String(obj.question ?? "").slice(0, 48);
  if (name === "notify") return String(obj.title ?? obj.text ?? "").slice(0, 48);
  if (name === "read" || name === "write" || name === "edit") return String(obj.path ?? "");
  if (name === "grep" || name === "find") return `${String(obj.pattern ?? "")}${obj.path ? ` (${String(obj.path)})` : ""}`;
  if (name === "bash") return String(obj.command ?? "").slice(0, 60);
  return "";
}

/** 将扁平转录按用户/唤醒轮次分组。纯函数，便于测试。 */
export function groupTranscript(items: TranscriptItem[]): TurnGroup[] {
  const groups: TurnGroup[] = [];
  let current: TurnGroup | undefined;
  const toolIndex = new Map<string, ParsedToolStep>();

  for (const item of items) {
    if (item.role === "user") {
      const parsed = classifyUserPrompt(item.text);
      current = {
        kind: parsed.kind,
        label: parsed.hm ? `${parsed.hm} ${parsed.label}` : parsed.label,
        userText: parsed.body,
        at: item.at,
        thinking: [],
        tools: [],
        finalText: "",
        durationMs: 0,
        tokens: 0,
      };
      groups.push(current);
      continue;
    }
    if (!current) {
      current = { kind: "wake", label: "会话", userText: "", thinking: [], tools: [], finalText: "", durationMs: 0, tokens: 0 };
      groups.push(current);
    }
    if (item.role === "assistant") {
      if (item.thinking) current.thinking.push(item.thinking);
      if (item.calls?.length) {
        for (const call of item.calls) {
          const step: ParsedToolStep = { id: call.id, name: call.name, argsText: summarizeArgs(call.name, call.args) };
          current.tools.push(step);
          if (call.id) toolIndex.set(call.id, step);
        }
      }
      if (item.text.trim()) current.finalText = item.text.trim();
      if (item.durationMs) current.durationMs += item.durationMs;
      if (item.usage) current.tokens += item.usage.input + item.usage.output;
      if (item.outcome) current.outcome = item.outcome;
    } else if (item.role === "toolResult" && item.toolCallId) {
      const target = toolIndex.get(item.toolCallId);
      if (target) {
        target.isError = item.isError;
        target.durationMs = item.durationMs;
      }
    }
  }
  return groups;
}

function formatReadSummary(tools: ParsedToolStep[]): string {
  const counts = new Map<string, number>();
  for (const t of tools) counts.set(t.name, (counts.get(t.name) ?? 0) + 1);
  const breakdown = [...counts.entries()].map(([name, n]) => `${name}×${n}`).join(", ");
  const totalMs = tools.reduce((sum, t) => sum + (t.durationMs ?? 0), 0);
  const timePart = totalMs > 0 ? ` · ${(totalMs / 1000).toFixed(1)}s` : "";
  return `已查阅 ${tools.length} 项 (${breakdown})${timePart}`;
}

function formatTokens(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k tok`;
  return `${tokens} tok`;
}

export class StreamState {
  transcript: TranscriptItem[] = [];
  live: LiveTurnState = { active: false, thinking: "", text: "", tools: [] };
  notices: SystemNotice[] = [];
  expandWakeTurns = false;
  spinnerFrame = "⠋";
  vaultName = "";
  modelLabel?: string;

  resetLive(): void {
    this.live = { active: false, thinking: "", text: "", tools: [] };
  }

  addNotice(notice: Omit<SystemNotice, "id">): void {
    this.notices.push({ id: crypto.randomUUID(), ...notice });
    if (this.notices.length > 40) this.notices.splice(0, this.notices.length - 40);
  }
}

/** 单轴高密度轨迹渲染器，接入 ScrollView 作为主内容。 */
export class StreamComponent implements Component {
  private readonly state: StreamState;
  private readonly theme: TuiTheme;
  private readonly markdownTheme: ReturnType<typeof createMarkdownTheme>;

  constructor(state: StreamState, theme: TuiTheme) {
    this.state = state;
    this.theme = theme;
    this.markdownTheme = createMarkdownTheme(theme);
  }

  invalidate(): void {}

  private renderMarkdownLines(text: string, width: number, indent = "  "): string[] {
    if (!text.trim()) return [];
    const innerWidth = Math.max(10, width - indent.length);
    const md = new Markdown(text, 0, 0, this.markdownTheme);
    return md.render(innerWidth).map((line) => `${indent}${line}`);
  }

  private renderToolGroups(tools: ParsedToolStep[], width: number): string[] {
    const out: string[] = [];
    let readBatch: ParsedToolStep[] = [];
    const flushReads = () => {
      if (!readBatch.length) return;
      const anyErr = readBatch.some((t) => t.isError);
      const badge = anyErr ? this.theme.danger("✗") : this.theme.success("✓");
      for (const l of wrapTextWithAnsi(`  ${badge} ${this.theme.muted(formatReadSummary(readBatch))}`, width)) out.push(l);
      readBatch = [];
    };

    for (const tool of tools) {
      if (READ_ONLY_TOOLS.has(tool.name) && !tool.isError) {
        readBatch.push(tool);
        continue;
      }
      flushReads();
      const icon = tool.isError
        ? this.theme.danger("✗")
        : WRITE_TOOLS.has(tool.name)
          ? this.theme.accent("⚡")
          : this.theme.success("✓");
      const detail = tool.argsText ? ` ${this.theme.text(tool.argsText)}` : "";
      const dur = tool.durationMs ? this.theme.dim(` · ${(tool.durationMs / 1000).toFixed(1)}s`) : "";
      const line = `  ${icon} ${this.theme.accent(tool.name)}${detail}${dur}`;
      for (const l of wrapTextWithAnsi(line, width)) out.push(l);
    }
    flushReads();
    return out;
  }

  private renderTurn(turn: TurnGroup, width: number): string[] {
    const lines: string[] = [];
    if (turn.kind === "wake" && !this.state.expandWakeTurns) {
      const summary = (turn.finalText || turn.userText).replace(/\s+/g, " ").trim().slice(0, Math.max(16, width - 24));
      const writeCount = turn.tools.filter((t) => WRITE_TOOLS.has(t.name)).length;
      const actionNote = writeCount > 0 ? this.theme.accent(` · ${writeCount} 动作`) : "";
      const raw = `  ${this.theme.dim(`[${turn.label}]`)} ${this.theme.muted(summary || "已完成")}${actionNote}`;
      for (const l of wrapTextWithAnsi(raw, width)) lines.push(l);
      return lines;
    }

    const prefix = turn.kind === "human" ? this.theme.brand("▸ 你：") : this.theme.accent(`[${turn.label}] `);
    const promptText = turn.userText.replace(/\n+/g, " ").trim();
    if (promptText) {
      for (const l of wrapTextWithAnsi(`${prefix}${this.theme.text(promptText)}`, width)) lines.push(l);
    }

    if (turn.thinking.length) {
      const preview = turn.thinking[turn.thinking.length - 1].replace(/\s+/g, " ").trim().slice(0, 90);
      if (preview) {
        for (const l of wrapTextWithAnsi(`  ${this.theme.think(`~ 思考：${preview}`)}`, width)) lines.push(l);
      }
    }

    if (turn.tools.length) {
      lines.push(...this.renderToolGroups(turn.tools, width));
    }

    if (turn.finalText) {
      lines.push(...this.renderMarkdownLines(turn.finalText, width));
    }

    const metaParts: string[] = [];
    if (turn.durationMs > 0) metaParts.push(`${(turn.durationMs / 1000).toFixed(1)}s`);
    if (turn.tokens > 0) metaParts.push(formatTokens(turn.tokens));
    if (turn.outcome === "aborted") metaParts.push("已中止");
    if (turn.outcome === "error") metaParts.push("异常");
    if (metaParts.length) {
      lines.push(`  ${this.theme.dim(metaParts.join(" · "))}`);
    }
    lines.push("");
    return lines;
  }

  render(width: number): string[] {
    const safeWidth = Math.max(20, width);
    const lines: string[] = [""];
    const groups = groupTranscript(this.state.transcript);
    const visibleGroups = groups.slice(-30);

    if (visibleGroups.length === 0 && !this.state.live.active && this.state.notices.length === 0) {
      lines.push(`  ${this.theme.brand("pipa TUI 控制室")} ${this.theme.dim(`· ${this.state.vaultName}`)}`);
      lines.push(`  ${this.theme.muted("直接输入消息与 Router 对话，或输入 /help 查看命令与快捷键。")}`);
      lines.push(`  ${this.theme.dim("常用命令：/status 状态  /tasks 任务  /model 切模型  /schedules 日程  /logs 日志  /quit 退出")}`);
      lines.push("");
    }

    for (const group of visibleGroups) {
      lines.push(...this.renderTurn(group, safeWidth));
    }

    if (this.state.live.active) {
      const spin = this.theme.warn(this.state.spinnerFrame);
      if (this.state.live.thinking.trim()) {
        const previewLines = this.state.live.thinking.trim().split("\n").slice(-2).map((s) => s.trim()).filter(Boolean);
        lines.push(`  ${this.theme.think(`~ think ${spin}`)}`);
        for (const p of previewLines) {
          for (const l of wrapTextWithAnsi(`    ${this.theme.dim(p)}`, safeWidth)) lines.push(l);
        }
      } else if (!this.state.live.text && this.state.live.tools.length === 0) {
        lines.push(`  ${spin} ${this.theme.muted("Router 正在思考…")}`);
      }

      for (const tool of this.state.live.tools) {
        const icon = !tool.done ? spin : tool.isError ? this.theme.danger("✗") : this.theme.success("✓");
        const args = summarizeArgs(tool.name, tool.args);
        const dur = tool.durationMs ? this.theme.dim(` · ${(tool.durationMs / 1000).toFixed(1)}s`) : "";
        const line = `  ${icon} ${this.theme.accent(tool.name)}${args ? ` ${this.theme.text(args)}` : ""}${dur}`;
        for (const l of wrapTextWithAnsi(line, safeWidth)) lines.push(l);
      }

      if (this.state.live.text.trim()) {
        lines.push(...this.renderMarkdownLines(this.state.live.text, safeWidth));
      }
      lines.push("");
    }

    for (const notice of this.state.notices.slice(-12)) {
      const style = notice.level === "error" ? this.theme.danger : notice.level === "warn" ? this.theme.warn : this.theme.accent;
      const head = `  ${style("▪")} ${this.theme.dim(notice.at)} ${notice.title ? style(notice.title) : ""}`;
      for (const l of wrapTextWithAnsi(head.trimEnd(), safeWidth)) lines.push(l);
      for (const row of notice.text.split("\n")) {
        for (const l of wrapTextWithAnsi(`    ${this.theme.text(row)}`, safeWidth)) lines.push(l);
      }
    }

    if (lines.length === 1) lines.push("");
    return lines;
  }
}
