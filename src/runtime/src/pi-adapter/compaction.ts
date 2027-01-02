// 长会话上下文占用率测量、软/硬双阈值 Auto-Compaction 与结构化 Segment-Opening Handoff 引擎（PiPa v3.7 P0-4）
import type { ContextUsageLevel, TaskRunUsage, WorkingStateData } from "@pipa/protocol";
import { formatWorkingStateIndex, hasWorkingStateContent } from "@pipa/core";
import {
  calculateContextTokens,
  estimateMessageTokens,
  type CompactionPolicy,
  type ContextView,
  type EntryId,
  type Message,
  type Model,
  type Models,
  type ModelRef,
} from "../host.ts";
import { UNCONFIGURED_MODEL_REF } from "./models.ts";

export const DEFAULT_SOFT_THRESHOLD_RATIO = 0.7;
export const DEFAULT_HARD_THRESHOLD_RATIO = 0.85;
export const DEFAULT_KEEP_RECENT_RATIO = 0.15;
export const MAX_KEEP_RECENT_TOKENS = 20_000;

const TOOL_RESULT_PREVIEW_MAX_CHARS = 1800;
const SUMMARY_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const SUMMARY_SUFFIX = "\n</summary>";

const HANDOFF_SYSTEM_PROMPT = [
  "你是 PiPa 的长会话阶段交接（Segment-Opening Handoff）压缩器。",
  "你的任务是阅读早期已完成回合的对话记录，产出结构化、高信息密度的阶段交接摘要，供后续新分段无缝续接上下文。",
  "严禁继续回答对话中的问题，严禁调用任何工具，仅输出结构化 Markdown 交接摘要。",
].join("\n");

export interface CompactionThresholds {
  /** 是否启用自动压缩（默认 true；手动 `/compact` 不受此开关限制） */
  enabled?: boolean;
  /** 软阈值比例（默认 0.70，触达后 UI 轻提示并允许后台非阻塞压缩） */
  softThresholdRatio?: number;
  /** 硬阈值比例（默认 0.85，触达后下轮入模前强制阻塞压缩） */
  hardThresholdRatio?: number;
  /** 自动压缩时原样保留最近完整回合的目标占比（默认 0.15，上限 20k tokens） */
  keepRecentRatio?: number;
  /** 自动压缩保留最近回合的绝对 Token 上限（默认 20,000） */
  maxKeepRecentTokens?: number;
}

export interface ResolvedCompactionConfig {
  enabled: boolean;
  softThresholdRatio: number;
  hardThresholdRatio: number;
  keepRecentRatio: number;
  maxKeepRecentTokens: number;
}

export interface ActiveTaskBrief {
  id: string;
  title: string;
  status: string;
  waitReason?: string | null;
  docUri?: string;
}

export interface WorkingStateHandoffRef {
  uri: string;
  rev?: number;
  data: WorkingStateData;
}

export interface HandoffFacts {
  referencedUris: string[];
  activeTasks: ActiveTaskBrief[];
  workingState?: WorkingStateHandoffRef | null;
  focus?: string;
}

export interface ContextViewMeasurement {
  tokens: number;
  source: "measured" | "estimated";
  activeMessageCount: number;
  hasCompaction: boolean;
  lastTimestamp: number;
}

export type SegmentCutPlan =
  | { kind: "none" }
  | {
      kind: "slice";
      cutIndex: number;
      firstKept: EntryId;
      compactedMessages: Message[];
      keptMessages: Message[];
      compactedCount: number;
      keptCount: number;
    }
  | {
      kind: "reset";
      compactedMessages: Message[];
      compactedCount: number;
      keptCount: 0;
    };

function clampRatio(val: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, val));
}

export function resolveCompactionConfig(input?: CompactionThresholds): ResolvedCompactionConfig {
  const hardThresholdRatio = clampRatio(input?.hardThresholdRatio, DEFAULT_HARD_THRESHOLD_RATIO, 0.2, 0.98);
  const rawSoft = clampRatio(input?.softThresholdRatio, DEFAULT_SOFT_THRESHOLD_RATIO, 0.1, hardThresholdRatio);
  const softThresholdRatio = Math.min(rawSoft, hardThresholdRatio);
  const keepRecentRatio = clampRatio(input?.keepRecentRatio, DEFAULT_KEEP_RECENT_RATIO, 0.05, 0.5);
  const maxKeepRecentTokens =
    typeof input?.maxKeepRecentTokens === "number" && Number.isFinite(input.maxKeepRecentTokens) && input.maxKeepRecentTokens >= 1
      ? Math.floor(input.maxKeepRecentTokens)
      : MAX_KEEP_RECENT_TOKENS;
  return {
    enabled: input?.enabled !== false,
    softThresholdRatio,
    hardThresholdRatio,
    keepRecentRatio,
    maxKeepRecentTokens,
  };
}

/** 将软/硬双阈值比例映射为 pi-durable 原生 CompactionPolicy（严格保证非负整数） */
export function buildPiCompactionPolicy(
  contextWindow: number,
  input?: CompactionThresholds,
): CompactionPolicy {
  const cfg = resolveCompactionConfig(input);
  const safeWindow = Number.isFinite(contextWindow) && contextWindow > 0 ? Math.floor(contextWindow) : 128_000;
  const hardTokens = Math.max(1, Math.min(safeWindow - 1, Math.floor(safeWindow * cfg.hardThresholdRatio)));
  const softTokens = Math.max(0, Math.min(hardTokens, Math.floor(safeWindow * cfg.softThresholdRatio)));
  const reserveTokens = Math.max(1, safeWindow - hardTokens);
  const backgroundTokens = Math.max(0, hardTokens - softTokens);
  const keepRecentTokens = Math.max(
    1,
    Math.min(cfg.maxKeepRecentTokens, Math.floor(safeWindow * cfg.keepRecentRatio)),
  );
  return {
    enabled: cfg.enabled,
    reserveTokens,
    keepRecentTokens,
    backgroundTokens,
  };
}

export function classifyContextLevel(
  ratio: number,
  softThresholdRatio = DEFAULT_SOFT_THRESHOLD_RATIO,
  hardThresholdRatio = DEFAULT_HARD_THRESHOLD_RATIO,
): ContextUsageLevel {
  if (ratio >= hardThresholdRatio) return "hard_limit";
  if (ratio >= softThresholdRatio) return "soft_warn";
  return "normal";
}

/**
 * 测量当前活跃 ContextView 的实时上下文占用（与 pi-durable estimateContext 口径对齐）：
 * - 若最新 head marker 之后已有携带真实 usage 的 assistant 回复，以该实测值 + 其后新增消息估算为准（measured）；
 * - 否则（全新对话或刚完成分段交接尚未发新轮次）按当前活跃消息估算（estimated）。
 */
export function measureContextView(view: ContextView): ContextViewMeasurement {
  let measured: Extract<Message, { role: "assistant" }> | undefined;
  const after = view.head?.id ?? Number.NEGATIVE_INFINITY;
  for (let index = view.entries.length - 1; index >= 0 && measured === undefined; index--) {
    if (view.entries[index]!.id <= after) continue;
    const found = view.contributions[index]!.findLast(
      (message): message is Extract<Message, { role: "assistant" }> =>
        message.role === "assistant" && calculateContextTokens(message.usage) > 0,
    );
    if (found) measured = found;
  }

  let tokens = 0;
  let source: "measured" | "estimated";
  if (measured !== undefined) {
    source = "measured";
    tokens = calculateContextTokens(measured.usage);
    const from = view.messages.lastIndexOf(measured) + 1;
    for (const message of view.messages.slice(from)) {
      tokens += estimateMessageTokens(message);
    }
  } else {
    source = "estimated";
    for (const message of view.messages) {
      tokens += estimateMessageTokens(message);
    }
  }

  const activeMessageCount = view.messages.filter((m) => m.role !== "system").length;
  let lastTimestamp = 0;
  for (const m of view.messages) {
    if (typeof m.timestamp === "number" && Number.isFinite(m.timestamp) && m.timestamp > lastTimestamp) {
      lastTimestamp = m.timestamp;
    }
  }
  return {
    tokens: Math.max(0, Math.round(tokens)),
    source,
    activeMessageCount,
    hasCompaction: view.head !== undefined,
    lastTimestamp,
  };
}

function isSafeCutCandidate(contributions: readonly (readonly Message[])[], index: number): boolean {
  const first = contributions[index]?.[0];
  if (!first) return false;
  if (first.role === "assistant") return true;
  if (first.role !== "user") return false;

  // 不在未闭合的 toolCall / toolResult 之间切分，避免破坏模型协议
  let calls = new Set<string>();
  for (let before = index - 1; before >= 0; before--) {
    const assistant = contributions[before]!.findLast(
      (m): m is Extract<Message, { role: "assistant" }> => m.role === "assistant",
    );
    if (!assistant) continue;
    calls = new Set(
      assistant.content.flatMap((c) => (c.type === "toolCall" ? [c.id] : [])),
    );
    break;
  }
  if (calls.size === 0) return true;
  for (let after = index; after < contributions.length; after++) {
    for (const [pos, message] of contributions[after]!.entries()) {
      if (message.role === "assistant" && (after > index || pos > 0)) return true;
      if (message.role === "toolResult" && calls.has(message.toolCallId)) return false;
    }
  }
  return true;
}

function countNonSystemMessages(messages: readonly Message[]): number {
  let count = 0;
  for (const m of messages) {
    if (m.role !== "system") count += 1;
  }
  return count;
}

/**
 * 为分段压缩选择安全切分点（遵循 System Prompt & Tools -> Segment-Opening Handoff -> Recent Complete Turns）：
 * - 手动 `/compact`（compactAll: true）：将当前分段所有已完成回合折叠为新的 Segment-Opening Handoff（head: "self"）；
 * - 自动压缩：优先按 keepRecentTokens 保留最近完整回合，若总文本较短但实测占用已达硬阈值，则保底保留最近 1 个完整回合，单回合超限时兜底整段交接。
 */
export function selectSegmentCut(
  view: ContextView,
  keepRecentTokens: number,
  opts?: { compactAll?: boolean; allowSingleTurnReset?: boolean },
): SegmentCutPlan {
  const { entries, contributions } = view;
  const start = view.head === undefined ? 0 : 1;

  // 若最新 head marker 之后尚无任何非系统消息，则无需重复压缩
  const afterHeadMessages = contributions
    .slice(start)
    .flat()
    .filter((m) => m.role !== "system");
  if (afterHeadMessages.length === 0) {
    return { kind: "none" };
  }

  const allNonSystem = contributions.flat().filter((m) => m.role !== "system");
  if (opts?.compactAll) {
    return {
      kind: "reset",
      compactedMessages: allNonSystem,
      compactedCount: countNonSystemMessages(afterHeadMessages),
      keptCount: 0,
    };
  }

  const candidates: number[] = [];
  const userCandidates: number[] = [];
  for (let i = start; i < contributions.length; i++) {
    if (!isSafeCutCandidate(contributions, i)) continue;
    candidates.push(i);
    if (contributions[i]?.[0]?.role === "user") {
      userCandidates.push(i);
    }
  }

  let kept = 0;
  let cut: number | undefined;
  for (let i = contributions.length - 1; i >= start; i--) {
    for (const m of contributions[i]!) {
      if (m.role !== "system") kept += estimateMessageTokens(m);
    }
    if (kept < keepRecentTokens) continue;
    // 优先落在完整用户回合起点，保持 Recent Complete Turns 结构完整
    cut =
      userCandidates.find((c) => c >= i) ??
      candidates.find((c) => c >= i) ??
      userCandidates.at(-1) ??
      candidates.at(-1);
    break;
  }

  // 若按 keepRecentTokens 选出的切点无法压缩任何早期回合（例如命中首条消息或总文本低于 keepRecentTokens），
  // 且存在至少 2 个用户回合，则保底保留最近 1 个完整回合作为 Recent Complete Turns，压缩全部更早回合。
  const hasCompactedBeforeCut = (idx: number | undefined): idx is number =>
    idx !== undefined &&
    contributions.slice(start, idx).flat().some((m) => m.role !== "system");

  if (!hasCompactedBeforeCut(cut) && userCandidates.length >= 2) {
    cut = userCandidates[userCandidates.length - 1];
  }

  if (hasCompactedBeforeCut(cut)) {
    const compactedRaw = contributions.slice(0, cut).flat().filter((m) => m.role !== "system");
    const compactedNewAfterHead = contributions.slice(start, cut).flat().filter((m) => m.role !== "system");
    if (compactedNewAfterHead.length > 0 && compactedRaw.length > 0) {
      const keptMessages = contributions.slice(cut).flat().filter((m) => m.role !== "system");
      return {
        kind: "slice",
        cutIndex: cut,
        firstKept: entries[cut]!.id,
        compactedMessages: compactedRaw,
        keptMessages,
        compactedCount: compactedNewAfterHead.length,
        keptCount: keptMessages.length,
      };
    }
  }

  if (opts?.allowSingleTurnReset) {
    return {
      kind: "reset",
      compactedMessages: allNonSystem,
      compactedCount: countNonSystemMessages(afterHeadMessages),
      keptCount: 0,
    };
  }

  return { kind: "none" };
}

function contentToPlainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const item = block as { type?: string; text?: unknown };
    if (item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
    } else if (item.type === "image") {
      parts.push("[图片]");
    }
  }
  return parts.join("\n");
}

function stripTurnContextHeader(text: string): string {
  // 去掉 P0-1 注入在 UserInput 顶部的每轮动态帧头，避免污染 Handoff 摘要
  const lines = text.split("\n");
  let idx = 0;
  while (idx < lines.length) {
    const line = lines[idx]!.trim();
    if (
      line.startsWith("[NOW] ") ||
      line.startsWith("[TRIGGER] ") ||
      line.startsWith("[ORIGIN] ") ||
      line.startsWith("[PRESENCE] ")
    ) {
      idx += 1;
      continue;
    }
    if (idx > 0 && line === "") {
      idx += 1;
      break;
    }
    break;
  }
  return lines.slice(idx).join("\n").trim();
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n[...已截断 ${text.length - maxChars} 字符]`;
}

/** 从历史消息（文本、工具调用参数与工具结果）中确定性提取所有被引用的 bb:// URI */
export function extractReferencedBbUris(messages: readonly Message[]): string[] {
  const found = new Set<string>();
  const pattern = /bb:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+/g;
  const scan = (raw: string) => {
    for (const match of raw.matchAll(pattern)) {
      const cleaned = match[0].replace(/[.,;:!?)\]}>"'`、，。；：！？】）》]+$/g, "");
      if (cleaned.length > "bb://".length) found.add(cleaned);
    }
  };

  for (const m of messages) {
    if (m.role === "user" || m.role === "toolResult") {
      scan(contentToPlainText(m.content));
    } else if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const block of m.content) {
        if (block.type === "text") {
          scan(block.text);
        } else if (block.type === "toolCall") {
          try {
            scan(JSON.stringify(block.arguments));
          } catch {
            // 忽略不可序列化的参数对象
          }
        }
      }
    }
  }
  return [...found];
}

export function serializeMessagesForHandoff(messages: readonly Message[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      const text = stripTurnContextHeader(contentToPlainText(m.content));
      if (text) parts.push(`[User]: ${text}`);
    } else if (m.role === "assistant") {
      const texts: string[] = [];
      const calls: string[] = [];
      for (const block of m.content) {
        if (block.type === "text" && block.text.trim()) {
          texts.push(block.text.trim());
        } else if (block.type === "toolCall") {
          let args = "{}";
          try {
            args = JSON.stringify(block.arguments);
          } catch {
            args = "{}";
          }
          calls.push(`${block.name}(${truncateText(args, 400)})`);
        }
      }
      if (texts.length > 0) parts.push(`[Assistant]: ${texts.join("\n")}`);
      if (calls.length > 0) parts.push(`[Assistant tool calls]: ${calls.join("; ")}`);
    } else if (m.role === "toolResult") {
      const text = contentToPlainText(m.content).trim();
      if (text) parts.push(`[Tool result (${m.toolName})]: ${truncateText(text, TOOL_RESULT_PREVIEW_MAX_CHARS)}`);
    }
  }
  return parts.join("\n\n");
}

export function buildHandoffSummarizationMessages(input: {
  messages: readonly Message[];
  facts: HandoffFacts;
  nowMs: number;
}): Message[] {
  const transcript = serializeMessagesForHandoff(input.messages);
  const hintLines: string[] = [];
  if (input.facts.referencedUris.length > 0) {
    hintLines.push(`已检测到的 bb:// 文档引用：${input.facts.referencedUris.join(", ")}`);
  }
  if (input.facts.activeTasks.length > 0) {
    hintLines.push(
      "当前活跃任务参考：\n" +
        input.facts.activeTasks
          .map(
            (t) =>
              `- [${t.status}] ${t.title} (id=${t.id}${t.waitReason ? `, wait=${t.waitReason}` : ""}${t.docUri ? `, doc=${t.docUri}` : ""})`,
          )
          .join("\n"),
    );
  }
  if (input.facts.workingState && hasWorkingStateContent(input.facts.workingState.data)) {
    const wsIndex = formatWorkingStateIndex(
      input.facts.workingState.uri,
      input.facts.workingState.data,
    );
    if (wsIndex) {
      hintLines.push(`当前工作状态账本（Working State，换段必须保留关键索引）：\n${wsIndex}`);
    }
  }
  const focusBlock = input.facts.focus?.trim()
    ? `\n\n定向压缩关注焦点：${input.facts.focus.trim()}（请优先保留与该焦点直接相关的决策、约束、证据与下一步）。`
    : "";

  const userPrompt = [
    "<conversation>",
    transcript,
    "</conversation>",
    ...(hintLines.length > 0 ? ["", "<factual_anchors>", ...hintLines, "</factual_anchors>"] : []),
    "",
    "请将以上已完成回合压缩为结构化的 Segment-Opening Handoff 摘要。若对话开头已有早期摘要，请合并保留其中仍有效的目标、决策、bb:// 引用与未决事项。",
    "严格使用以下标题结构（内容简洁、保留精确 URI/ID/约束）：",
    "",
    "[Segment-Opening Handoff]",
    "## 当前目标",
    "- ...",
    "",
    "## 已拍板决策",
    "- ...",
    "",
    "## 已引用文档（bb://）",
    "- ...",
    "",
    "## 活跃任务与未决事项",
    "- ...",
    "",
    "## 关键上下文与约束",
    "- ...",
    "",
    "## 工作状态索引（Working State）",
    "- ...",
    focusBlock,
  ].join("\n");

  return [
    { role: "system", content: HANDOFF_SYSTEM_PROMPT, timestamp: input.nowMs },
    { role: "user", content: [{ type: "text", text: userPrompt }], timestamp: input.nowMs },
  ];
}

/**
 * 校验并补齐模型产出的 Handoff 结构：
 * 确保必需分段标题齐全，且任何在历史中出现过的 bb:// URI 或活跃任务绝不丢失。
 */
export function ensureStructuredHandoff(rawSummary: string, facts: HandoffFacts): string {
  let text = rawSummary.trim();
  const focus = facts.focus?.trim();
  const hasHeader = text.startsWith("[Segment-Opening Handoff]");
  const hasGoal = /##\s*当前目标/.test(text);
  const hasDecisions = /##\s*已拍板决策/.test(text);
  const hasRefs = /##\s*已引用文档/.test(text);
  const hasTasks = /##\s*活跃任务与未决事项/.test(text);
  const hasWorkingState = /##\s*工作状态索引/.test(text);
  const wsIndexText =
    facts.workingState && hasWorkingStateContent(facts.workingState.data)
      ? formatWorkingStateIndex(facts.workingState.uri, facts.workingState.data)
      : "";

  if (!hasHeader && !hasGoal && !hasDecisions) {
    const blocks = ["[Segment-Opening Handoff]"];
    if (focus) blocks.push(`> 关注焦点：${focus}`);
    blocks.push("## 当前目标", text || "- （延续当前对话目标）");
    blocks.push("## 已拍板决策", "- （见上方摘要）");
    blocks.push(
      "## 已引用文档（bb://）",
      facts.referencedUris.length > 0
        ? facts.referencedUris.map((u) => `- ${u}`).join("\n")
        : "- （无）",
    );
    blocks.push(
      "## 活跃任务与未决事项",
      facts.activeTasks.length > 0
        ? facts.activeTasks
            .map(
              (t) =>
                `- [${t.status}] ${t.title}（${t.id}${t.waitReason ? ` · ${t.waitReason}` : ""}）`,
            )
            .join("\n")
        : "- （无）",
    );
    if (wsIndexText) {
      blocks.push("## 工作状态索引（Working State）", wsIndexText);
    }
    return blocks.join("\n\n");
  }

  const parts: string[] = [];
  if (!hasHeader) parts.push("[Segment-Opening Handoff]");
  if (focus && !text.includes(focus)) parts.push(`> 关注焦点：${focus}`);
  parts.push(text);

  const missingUris = facts.referencedUris.filter((uri) => !text.includes(uri));
  if (!hasRefs) {
    parts.push(
      [
        "## 已引用文档（bb://）",
        ...(facts.referencedUris.length > 0
          ? facts.referencedUris.map((u) => `- ${u}`)
          : ["- （无）"]),
      ].join("\n"),
    );
  } else if (missingUris.length > 0) {
    parts.push(
      [
        "### 补充保留的 bb:// 引用",
        ...missingUris.map((u) => `- ${u}`),
      ].join("\n"),
    );
  }

  const missingTasks = facts.activeTasks.filter(
    (t) => !text.includes(t.id) && !text.includes(t.title),
  );
  if (!hasTasks) {
    parts.push(
      [
        "## 活跃任务与未决事项",
        ...(facts.activeTasks.length > 0
          ? facts.activeTasks.map(
              (t) =>
                `- [${t.status}] ${t.title}（${t.id}${t.waitReason ? ` · ${t.waitReason}` : ""}）`,
            )
          : ["- （无）"]),
      ].join("\n"),
    );
  } else if (missingTasks.length > 0) {
    parts.push(
      [
        "### 补充保留的活跃任务",
        ...missingTasks.map(
          (t) =>
            `- [${t.status}] ${t.title}（${t.id}${t.waitReason ? ` · ${t.waitReason}` : ""}）`,
        ),
      ].join("\n"),
    );
  }

  if (wsIndexText) {
    const ws = facts.workingState!;
    const keyEntries = [
      ...ws.data.userCorrections,
      ...ws.data.longTermConstraints,
      ...ws.data.openQuestions,
      ...ws.data.knownGaps,
    ];
    const missingWsItems = keyEntries.filter((entry) => !text.includes(entry));
    if (!hasWorkingState) {
      parts.push(`## 工作状态索引（Working State）\n${wsIndexText}`);
    } else if (!text.includes(ws.uri) || missingWsItems.length > 0) {
      parts.push(`### 补充保留的工作状态索引\n${wsIndexText}`);
    }
  }

  if (!hasDecisions) {
    parts.push("## 已拍板决策\n- （待补充）");
  }
  if (!hasGoal) {
    parts.push("## 当前目标\n- （延续当前会话主线）");
  }

  return parts.join("\n\n").trim();
}

/** 兜底确定性摘要：当模型未配置或摘要请求异常时，仍无损保留目标、近期要点、bb:// URI 与活跃任务 */
export function buildFallbackHandoff(messages: readonly Message[], facts: HandoffFacts): string {
  const userLines: string[] = [];
  const assistantLines: string[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      const cleaned = stripTurnContextHeader(contentToPlainText(m.content));
      if (cleaned && !cleaned.startsWith("The conversation history before this point")) {
        userLines.push(truncateText(cleaned.replace(/\s+/g, " "), 200));
      }
    } else if (m.role === "assistant") {
      const text = m.content
        .flatMap((c) => (c.type === "text" ? [c.text.trim()] : []))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      if (text) assistantLines.push(truncateText(text, 220));
    }
  }

  const recentGoals = userLines.slice(-4);
  const recentConclusions = assistantLines.slice(-4);
  const sections = ["[Segment-Opening Handoff]"];
  if (facts.focus?.trim()) {
    sections.push(`> 关注焦点：${facts.focus.trim()}`);
  }
  sections.push(
    [
      "## 当前目标",
      ...(recentGoals.length > 0 ? recentGoals.map((g) => `- ${g}`) : ["- （延续当前会话目标）"]),
    ].join("\n"),
  );
  sections.push(
    [
      "## 已拍板决策",
      ...(recentConclusions.length > 0
        ? recentConclusions.map((c) => `- ${c}`)
        : ["- （暂无显式决策记录）"]),
    ].join("\n"),
  );
  sections.push(
    [
      "## 已引用文档（bb://）",
      ...(facts.referencedUris.length > 0
        ? facts.referencedUris.map((u) => `- ${u}`)
        : ["- （无）"]),
    ].join("\n"),
  );
  sections.push(
    [
      "## 活跃任务与未决事项",
      ...(facts.activeTasks.length > 0
        ? facts.activeTasks.map(
            (t) =>
              `- [${t.status}] ${t.title}（${t.id}${t.waitReason ? ` · ${t.waitReason}` : ""}）`,
          )
        : ["- （无）"]),
    ].join("\n"),
  );
  if (facts.workingState && hasWorkingStateContent(facts.workingState.data)) {
    const wsIndex = formatWorkingStateIndex(facts.workingState.uri, facts.workingState.data);
    if (wsIndex) {
      sections.push(`## 工作状态索引（Working State）\n${wsIndex}`);
    }
  }
  return sections.join("\n\n");
}

export function wrapSegmentOpeningHandoff(summary: string): string {
  return `${SUMMARY_PREFIX}${summary.trim()}${SUMMARY_SUFFIX}`;
}

export async function summarizeForHandoff(input: {
  models: Models;
  modelRef: ModelRef;
  thinkingLevel?: "off" | "low" | "medium" | "high";
  messages: readonly Message[];
  facts: HandoffFacts;
  nowMs: number;
  signal?: AbortSignal;
}): Promise<{ summary: string; usage: Required<TaskRunUsage> | null }> {
  const model: Model<never> | undefined = input.models.getModel(
    input.modelRef.provider,
    input.modelRef.modelId,
  ) as Model<never> | undefined;

  if (!model || input.modelRef.provider === UNCONFIGURED_MODEL_REF.provider) {
    return {
      summary: buildFallbackHandoff(input.messages, input.facts),
      usage: null,
    };
  }

  try {
    const promptMessages = buildHandoffSummarizationMessages({
      messages: input.messages,
      facts: input.facts,
      nowMs: input.nowMs,
    });
    const response = await input.models.completeSimple(
      model,
      { messages: promptMessages },
      {
        cacheRetention: "none",
        signal: input.signal,
        ...(input.thinkingLevel && input.thinkingLevel !== "off"
          ? { reasoning: input.thinkingLevel }
          : {}),
      },
    );
    const usage: Required<TaskRunUsage> = {
      inputTokens: response.usage.input ?? 0,
      outputTokens: response.usage.output ?? 0,
      cacheReadTokens: response.usage.cacheRead ?? 0,
      cacheWriteTokens: response.usage.cacheWrite ?? 0,
      costUsd: response.usage.cost?.total ?? 0,
    };
    const hasToolCalls = response.content.some((c) => c.type === "toolCall");
    const rawText = response.content
      .flatMap((c) => (c.type === "text" ? [c.text] : []))
      .join("\n")
      .trim();
    if (response.stopReason === "stop" && !hasToolCalls && rawText.length > 0) {
      return {
        summary: ensureStructuredHandoff(rawText, input.facts),
        usage,
      };
    }
    return {
      summary: buildFallbackHandoff(input.messages, input.facts),
      usage,
    };
  } catch {
    return {
      summary: buildFallbackHandoff(input.messages, input.facts),
      usage: null,
    };
  }
}
