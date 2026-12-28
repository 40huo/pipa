// @pipa/protocol — 零运行时依赖，前后端、Cloudflare Worker、Bun Daemon 与 NSH 客户端共享的唯一数据契约

export type IsoTimestamp = string;

// ============================================================
// 1. 用户级统一黑板（所有项目与任务共享）
// ============================================================

export interface BbEntry {
  uri: string;
  title: string;
  body: string;
  tags: string[];
  rev: number;
  bbSeq: number;
  contentHash: string;
  updatedBy: string;
  updatedAt: number;
}

export interface BbEntrySummary {
  uri: string;
  title: string;
  tags: string[];
  rev: number;
  bbSeq: number;
  updatedBy: string;
  updatedAt: number;
}

export interface BbSearchHit {
  uri: string;
  title: string;
  rev: number;
  tags: string[];
  snippet: string;
  score: number;
}

export interface BbWriteInput {
  uri: string;
  body: string;
  title?: string;
  tags?: string[];
  expectedRev?: number;
  updatedBy: string;
  /** 本地 Obsidian 批注唤醒标记 */
  humanAnnotation?: boolean;
}

export type BbWriteResult =
  | { ok: true; entry: BbEntry; backlinks: string[] }
  | {
      ok: false;
      conflict: true;
      uri: string;
      latestRev: number;
      latestBody: string;
      updatedBy: string;
    };

// ============================================================
// 2. 项目与任务（极简索引视图，详情全部在黑板里）
// ============================================================

export type ProjectStatus = "active" | "paused" | "archived";

export interface Project {
  id: string;
  slug: string;
  title: string;
  status: ProjectStatus;
  charterUri: string;
  pulseText: string;
  updatedAt: number;
}

export type TaskStatus = "open" | "running" | "waiting" | "done";

export interface Task {
  id: string;
  projectId: string;
  title: string;
  status: TaskStatus;
  docUri: string;
  updatedAt: number;
}

// ============================================================
// 3. 一等公民定时与主动唤醒（赋予 Agent 活人感）
// ============================================================

export type ScheduleKind = "at" | "every" | "cron" | "idle";
export type ScheduleStatus = "active" | "paused" | "completed" | "cancelled";
export type MisfirePolicy = "skip" | "fire_once_late";

export interface ScheduleSpec {
  title: string;
  kind: ScheduleKind;
  /** at: ISO时间 | every: '1m'/'1h' | cron: 五段cron | idle: '30m' */
  expr: string;
  /** IANA 时区，如 'Asia/Shanghai' */
  timezone: string;
  /** 可选绝对起效时刻 (ISO 或 epoch ms) */
  startAt?: string | number;
  /** 可选绝对截止时刻 (ISO 或 epoch ms) */
  endAt?: string | number;
  /** 可选每日允许窗口，如 '08:00-23:00' */
  activeWindow?: string;
  maxRuns?: number;
  misfirePolicy?: MisfirePolicy;
  graceSec?: number;
  /** 可选 0-Token 预检脚本黑板 URI */
  scriptUri?: string;
  taskId?: string;
  wakePrompt: string;
}

export interface ScheduleRecord {
  id: string;
  target: string; // 'hub' | 'project:<id>'
  taskId: string | null;
  title: string;
  kind: ScheduleKind;
  expr: string;
  timezone: string;
  startAt: number | null;
  endAt: number | null;
  activeWindow: string | null;
  maxRuns: number | null;
  runsCount: number;
  nextFireAt: number | null;
  lastFiredAt: number | null;
  misfirePolicy: MisfirePolicy;
  graceSec: number;
  scriptUri: string | null;
  wakePrompt: string;
  status: ScheduleStatus;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface ScheduleFireMeta {
  scheduleId: string;
  title: string;
  scheduledFor: number;
  firedAt: number;
  lagMs: number;
  runIndex: number;
  estimatedTotal?: number;
  isFinal: boolean;
  startAt: number | null;
  endAt: number | null;
  timezone: string;
  wakePrompt: string;
  precheckSummary?: string;
}

// ============================================================
// 4. 安全门控 Action Gate（L2 审批 / L3 接管）
// ============================================================

export type ActionGateKind = "approve" | "takeover";
export type ActionGateStatus = "pending" | "approved" | "rejected" | "expired";

export interface ActionGate {
  id: string;
  projectId: string;
  focusId: string;
  /** pi-durable 挂起工具任务 ID，供批准后精确 signal 唤醒 */
  taskId?: string;
  kind: ActionGateKind;
  title: string;
  preview: string;
  payloadJson: string;
  payloadHash: string;
  status: ActionGateStatus;
  resolution: string | null;
  createdAt: number;
  resolvedAt: number | null;
}

// ============================================================
// 5. 事件与黑板跨项目订阅
// ============================================================

export type DomainEventType =
  | "human.msg"
  | "bb.written"
  | "external.in"
  | "schedule.fired"
  | "focus.done"
  | "gate.created"
  | "gate.resolved"
  | "edge.online";

export interface DomainEvent<TPayload = Record<string, unknown>> {
  seq?: number;
  id: string;
  type: DomainEventType;
  target: string | null;
  idempotencyKey?: string;
  payload: TPayload;
  createdAt: number;
}

export interface Subscription {
  id: string;
  target: string; // 'hub' | 'project:<id>'
  /** URI 前缀（如 'bb://knowledge/btc'）或标签（'tag:travel'） */
  pattern: string;
  reason: string;
  createdAt: number;
}

// ============================================================
// 6. 注意力纤维 Focus 规格
// ============================================================

export type FocusKind = "concierge" | "project_lead" | "worker";
export type NotifyUrgency = "silent" | "normal" | "critical";

export interface FocusSpec {
  id: string;
  kind: FocusKind;
  projectId?: string;
  parentFocusId?: string;
  objective: string;
  mountUris: string[];
  allowedTools: string[];
  readonlyPrefixes?: string[];
  modelHint?: "fast" | "strong";
  maxCostUsd: number;
  timezone?: string;
}

export type FocusStreamChunk =
  | { kind: "text_delta"; text: string }
  | { kind: "thinking_delta"; text: string }
  | { kind: "tool_start"; callId: string; tool: string; summary: string }
  | { kind: "tool_end"; callId: string; ok: boolean; spillUri?: string }
  | { kind: "state"; state: "running" | "waiting_gate" | "idle" | "done" | "aborted" };

// ============================================================
// 7. 全端 JSON-RPC & Hibernating WebSocket 协议帧
// ============================================================

export interface RpcRequest {
  id: string;
  method: string;
  params?: Record<string, unknown>;
  clientMutationId?: string;
}

export type RpcResponse =
  | { id: string; ok: true; result: unknown }
  | { id: string; ok: false; error: { code: string; message: string; detail?: unknown } };

export type ClientFrame =
  | { type: "hello"; lastEventSeq: number; lastBbSeq: number; deviceId: string }
  | { type: "watch.focus"; projectId: string; focusId?: string }
  | { type: "unwatch.focus"; projectId: string; focusId?: string }
  | { type: "steer"; projectId: string; focusId: string; text: string }
  | { type: "ping"; ts: number };

export type ServerFrame =
  | { type: "welcome"; headEventSeq: number; headBbSeq: number }
  | { type: "delta.events"; events: DomainEvent[]; hasMore: boolean }
  | { type: "delta.bb"; entries: BbEntrySummary[]; headBbSeq: number }
  | { type: "gate.created"; gate: ActionGate }
  | { type: "gate.resolved"; gateId: string; status: ActionGateStatus }
  | { type: "notification"; notification: PushNotification }
  | { type: "focus.stream"; projectId: string; focusId: string; seq: number; chunk: FocusStreamChunk }
  | { type: "pong"; ts: number };

export interface PushNotification {
  title: string;
  body: string;
  urgency: NotifyUrgency;
  projectId?: string;
  gateId?: string;
  payloadHash?: string;
}

// ============================================================
// 8. Local Edge Node 出站反向隧道协议（零公网端口暴露）
// ============================================================

export type EdgeRpcMethod = "fs.read" | "fs.write" | "fs.list" | "shell.exec";

export interface EdgeCapabilities {
  obsidianVault: boolean;
  allowedRoots: string[];
  shellEnabled: boolean;
  macosAutomation: boolean;
}

export interface EdgeRegisterFrame {
  type: "edge.register";
  nodeId: string;
  os: "macos" | "linux";
  capabilities: EdgeCapabilities;
}

export interface CloudToEdgeRpc {
  type: "edge.rpc";
  callId: string;
  projectId: string;
  method: EdgeRpcMethod;
  params: Record<string, unknown>;
  timeoutMs: number;
}

export interface EdgeToCloudResult {
  type: "edge.rpc.result";
  callId: string;
  ok: boolean;
  output?: string;
  error?: string;
}

// ============================================================
// 9. 产品内置 LLM API 配置（端点、协议、密钥、模型 + 预留 OAuth 扩展）
// ============================================================

export type LlmApiProtocol =
  | "anthropic-messages"
  | "openai-completions"
  | "openai-responses"
  | "google-generative-ai";

export type LlmAuthMode = "api_key" | "oauth";

/** 面向前端与日志的安全脱敏视图（绝不回传明文 API Key） */
export interface LlmProviderProfile {
  id: string;
  name: string;
  protocol: LlmApiProtocol;
  baseUrl: string;
  authMode: LlmAuthMode;
  hasApiKey: boolean;
  apiKeyHint: string;
  models: string[];
  defaultModel: string;
  isDefault: boolean;
  updatedAt: number;
}

export interface LlmProviderUpsertInput {
  id?: string;
  name: string;
  protocol: LlmApiProtocol;
  baseUrl: string;
  authMode?: LlmAuthMode;
  /** 编辑已有供应商时留空表示保留原密钥 */
  apiKey?: string;
  models: string[];
  defaultModel: string;
  setAsDefault?: boolean;
}

export interface LlmConfigSnapshot {
  providers: LlmProviderProfile[];
  activeProviderId: string | null;
  activeModel: string | null;
}

export interface LlmProbeResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  discoveredModels?: string[];
}

