// 全端 NSH+TSX 共享类型（对齐 @pipa/protocol，零宿主运行时依赖）

export type AppTab = "now" | "projects" | "schedules" | "blackboard" | "live";

export interface ProjectItem {
  id: string;
  slug: string;
  title: string;
  status: "active" | "paused" | "archived";
  charterUri: string;
  pulseText: string;
  updatedAt: number;
}

export interface TaskItem {
  id: string;
  projectId: string;
  title: string;
  status: "open" | "running" | "waiting" | "done";
  docUri: string;
  updatedAt: number;
}

export interface ActionGateItem {
  id: string;
  projectId: string;
  focusId: string;
  kind: "approve" | "takeover";
  title: string;
  preview: string;
  payloadHash: string;
  status: "pending" | "approved" | "rejected" | "expired";
  createdAt: number;
}

export interface ScheduleItem {
  id: string;
  target: string;
  title: string;
  kind: "at" | "every" | "cron" | "idle";
  expr: string;
  timezone: string;
  startAt: number | null;
  endAt: number | null;
  runsCount: number;
  nextFireAt: number | null;
  wakePrompt: string;
  status: "active" | "paused" | "completed" | "cancelled";
}

export interface BbEntryItem {
  uri: string;
  title: string;
  body: string;
  tags: string[];
  rev: number;
  bbSeq: number;
  updatedBy: string;
  updatedAt: number;
}

export interface BbSearchHitItem {
  uri: string;
  title: string;
  rev: number;
  tags: string[];
  snippet: string;
  score: number;
}

export interface ChatMessageItem {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: number;
}

export interface NowSnapshot {
  headEventSeq: number;
  headBbSeq: number;
  projects: ProjectItem[];
  gates: ActionGateItem[];
  activeSchedules: ScheduleItem[];
}

export interface LiveSessionState {
  available: boolean;
  streamConnected?: boolean;
  sandboxId: string;
  mode: string;
  note?: string;
}

export type FocusStreamChunkItem =
  | { kind: "text_delta"; text: string }
  | { kind: "thinking_delta"; text: string }
  | { kind: "tool_start"; callId: string; tool: string; summary: string }
  | { kind: "tool_end"; callId: string; ok: boolean; spillUri?: string }
  | { kind: "state"; state: "running" | "waiting_gate" | "idle" | "done" | "aborted" };

export interface ServerSettingsInfo {
  runtime: string;
  version: string;
  defaultModel: string;
  hasRealModel: boolean;
  onlineEdgeNodes: string[];
}

export type LlmApiProtocol =
  | "anthropic-messages"
  | "openai-completions"
  | "openai-responses"
  | "google-generative-ai";

export type LlmAuthMode = "api_key" | "oauth";

export interface LlmProviderProfileItem {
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

export interface LlmProviderUpsertPayload {
  id?: string;
  name: string;
  protocol: LlmApiProtocol;
  baseUrl: string;
  authMode?: LlmAuthMode;
  apiKey?: string;
  models: string[];
  defaultModel: string;
  setAsDefault?: boolean;
}

export interface LlmConfigSnapshotItem {
  providers: LlmProviderProfileItem[];
  activeProviderId: string | null;
  activeModel: string | null;
}

export interface LlmProbeResultItem {
  ok: boolean;
  latencyMs: number;
  message: string;
  discoveredModels?: string[];
}
