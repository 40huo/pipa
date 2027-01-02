// Web 工作台共享格式化、状态标签与工具常量（纯展示映射，无业务逻辑）
import type {
  BlackboardAccess,
  CompactionTrigger,
  ConciergeMessageCategory,
  ExternalAccess,
  OriginChannel,
  PresenceState,
  ProjectPermissionMode,
  RoleCapabilities,
  RolePolicy,
  ShellAccess,
  SilentReason,
  Task,
  TaskRunStatus,
  TaskRunUsage,
  TaskStatus,
  UrlWatchStatus,
  WakeKind,
  WorkspaceAccess,
} from "@pipa/protocol";

export type StatusBadgeVariant = "secondary" | "outline" | "info" | "success" | "warning" | "error";

interface StatusMeta {
  label: string;
  variant: StatusBadgeVariant;
}

const TASK_STATUS_META: Record<TaskStatus, StatusMeta> = {
  todo: { label: "待办", variant: "secondary" },
  doing: { label: "执行中", variant: "info" },
  waiting: { label: "等待中", variant: "warning" },
  in_review: { label: "待审", variant: "warning" },
  done: { label: "已完成", variant: "success" },
  cancelled: { label: "已取消", variant: "secondary" },
};

/** v3.3 按任务状态与 waitReason 细化展示语义，区分人工介入、外部监听与执行受阻 */
export function getTaskStatusMeta(
  task: Pick<Task, "status" | "waitReason" | "activeWatchCount">,
): StatusMeta {
  if (task.status === "waiting") {
    switch (task.waitReason) {
      case "needs_human":
        return { label: "需你介入", variant: "error" };
      case "failed":
        return { label: "执行受阻", variant: "error" };
      case "watch_url":
        return { label: "等待外部事件", variant: "info" };
      case "action_gate":
        return { label: "等待审批", variant: "warning" };
      case "runner_offline":
        return { label: "节点离线", variant: "warning" };
      default:
        if ((task.activeWatchCount ?? 0) > 0) {
          return { label: "等待外部事件", variant: "info" };
        }
        return TASK_STATUS_META.waiting;
    }
  }
  return TASK_STATUS_META[task.status];
}

export const RUN_STATUS_META: Record<TaskRunStatus, StatusMeta> = {
  queued: { label: "排队中", variant: "warning" },
  running: { label: "运行中", variant: "info" },
  done: { label: "完成", variant: "success" },
  failed: { label: "失败", variant: "error" },
  cancelled: { label: "已取消", variant: "secondary" },
  retried: { label: "已重试", variant: "warning" },
};

export const PRESENCE_STATE_META: Record<
  PresenceState,
  { label: string; shortHint: string; tooltip: string; variant: StatusBadgeVariant }
> = {
  active: {
    label: "Active",
    shortHint: "免插播",
    tooltip: "在线专注（<1min）：避免插播普通进展，重要事项结束后合并汇报",
    variant: "info",
  },
  present: {
    label: "Present",
    shortHint: "按需合并",
    tooltip: "轻度在场：单任务及时反馈，多任务进展按需合并",
    variant: "success",
  },
  away: {
    label: "Away",
    shortHint: "回归汇总",
    tooltip: "离线静默（>30min）：暂缓推送，回归时触发 Catch-up 集中汇报",
    variant: "secondary",
  },
};

export const SILENT_REASON_TEXT: Record<SilentReason, string> = {
  holding_updates: "已记下进展，稍后与其他更新合并汇报",
  nothing_to_add: "总管家已阅，当前无新增需汇报内容",
  asked_to_be_quiet: "已按约定保持静默",
  not_for_me: "非本管家职责，已静默忽略",
};

export const WAKE_KIND_LABEL: Record<WakeKind, string> = {
  quiet: "停顿后合并汇报",
  time_limit: "10 分钟兜底汇报",
  catch_up: "回归集中汇报",
};

export const COMPACTION_TRIGGER_LABEL: Record<CompactionTrigger, string> = {
  manual: "手动 /compact",
  soft_threshold: "软阈值自动压缩",
  hard_threshold: "硬阈值自动压缩",
  overflow: "超窗兜底压缩",
};

export function formatContextUsagePercent(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return "0%";
  const pct = Math.round(ratio * 100);
  return `${pct}%`;
}

export const CONCIERGE_CATEGORY_META: Record<ConciergeMessageCategory, StatusMeta | null> = {
  needs_you: { label: "需你拍板", variant: "warning" },
  finished: { label: "已完成交付", variant: "success" },
  failed: { label: "执行受阻", variant: "error" },
  general: null,
};

export const ORIGIN_CHANNEL_LABEL: Record<OriginChannel, string> = {
  web: "Web",
  feishu: "飞书",
  dingtalk: "钉钉",
  telegram: "Telegram",
  email: "邮件",
  webhook: "Webhook",
};

export const WATCH_STATUS_META: Record<UrlWatchStatus, StatusMeta> = {
  active: { label: "监听中", variant: "info" },
  triggered: { label: "已触发唤醒", variant: "success" },
  expired: { label: "已超时", variant: "warning" },
  cancelled: { label: "已退订", variant: "secondary" },
  failed: { label: "失败受阻", variant: "error" },
};

interface BuiltinToolOption {
  id: string;
  label: string;
  hint: string;
  conciergeOnly?: boolean;
}

export const BUILTIN_TOOL_OPTIONS: BuiltinToolOption[] = [
  { id: "bb_read", label: "bb_read", hint: "读取黑板文档" },
  { id: "bb_list", label: "bb_list", hint: "列出黑板文档" },
  { id: "bb_search", label: "bb_search", hint: "检索知识与文档库" },
  { id: "bb_write", label: "bb_write", hint: "写入黑板文档（手改段落保护）" },
  { id: "bb_append", label: "bb_append", hint: "追加黑板文档内容" },
  { id: "bb_patch", label: "bb_patch", hint: "局部修改黑板文档（手改段落保护）" },
  { id: "repo_list", label: "repo_list", hint: "列出授权项目仓库目录" },
  { id: "repo_read", label: "repo_read", hint: "读取授权项目仓库文本" },
  { id: "repo_search", label: "repo_search", hint: "检索授权项目仓库文本" },
  { id: "repo_write", label: "repo_write", hint: "在隔离 Worktree 写入文件" },
  { id: "repo_edit", label: "repo_edit", hint: "在隔离 Worktree 局部编辑文件" },
  { id: "sandbox_exec", label: "sandbox_exec", hint: "受控命令执行（随命令行档位生效）" },
  { id: "http_request", label: "http_request", hint: "发起 HTTP 只读请求" },
  { id: "watch_url", label: "watch_url", hint: "跨 Turn 外部 URL 只读轮询订阅" },
  { id: "unwatch_url", label: "unwatch_url", hint: "取消外部 URL 监听" },
  { id: "external_action", label: "external_action", hint: "外部写动作（强制过 Action Gate）" },
  { id: "read_origin_intent", label: "read_origin_intent", hint: "只读回溯原始需求意图" },
  { id: "notify", label: "notify", hint: "发送通知提醒" },
  { id: "manage_task", label: "manage_task", hint: "创建与更新任务（禁标 done）" },
  { id: "schedule", label: "schedule", hint: "维护定时日程", conciergeOnly: true },
  { id: "watch_bb", label: "watch_bb", hint: "订阅文档变更", conciergeOnly: true },
  { id: "manage_project", label: "manage_project", hint: "维护项目信息", conciergeOnly: true },
  {
    id: "conversation_search",
    label: "conversation_search",
    hint: "只读检索历史原话（仅总管家/主管）",
    conciergeOnly: true,
  },
  {
    id: "dispatch_task",
    label: "dispatch_task",
    hint: "派发 Worker 角色（仅总管家可用）",
    conciergeOnly: true,
  },
];

export interface CapabilityOption<T extends string> {
  value: T;
  label: string;
  shortLabel: string;
  description: string;
  badgeVariant?: StatusBadgeVariant;
}

export const WORKSPACE_ACCESS_OPTIONS: CapabilityOption<WorkspaceAccess>[] = [
  {
    value: "none",
    label: "无访问",
    shortLabel: "无代码",
    description: "不访问项目代码，也不挂载 repo_* 工具",
    badgeVariant: "outline",
  },
  {
    value: "read_only",
    label: "只读项目代码",
    shortLabel: "代码只读",
    description: "直读主仓库（repo_list / repo_read / repo_search）",
    badgeVariant: "secondary",
  },
  {
    value: "worktree_write",
    label: "隔离 Worktree 可写",
    shortLabel: "Worktree 可写",
    description: "全套 repo_* 工具 + 任务独立分支与工作树",
    badgeVariant: "info",
  },
];

export const SHELL_ACCESS_OPTIONS: CapabilityOption<ShellAccess>[] = [
  {
    value: "none",
    label: "禁用",
    shortLabel: "无命令",
    description: "不挂载 sandbox_exec，禁止运行本地命令",
    badgeVariant: "outline",
  },
  {
    value: "readonly_checks",
    label: "仅只读检查与测试",
    shortLabel: "只读检查",
    description: "允许只读排查、类型检查与本地测试命令",
    badgeVariant: "secondary",
  },
  {
    value: "worktree_dev",
    label: "Worktree 研发命令",
    shortLabel: "研发命令",
    description: "允许在独立工作树构建与测试（高危仍过 Gate）",
    badgeVariant: "info",
  },
];

export const EXTERNAL_ACCESS_OPTIONS: CapabilityOption<ExternalAccess>[] = [
  {
    value: "none",
    label: "禁用",
    shortLabel: "无外网",
    description: "禁止外部 HTTP 请求、URL 监听与外部写动作",
    badgeVariant: "outline",
  },
  {
    value: "readonly_http",
    label: "仅只读 HTTP 与监听",
    shortLabel: "只读 HTTP",
    description: "允许只读 http_request 与 watch_url 轮询",
    badgeVariant: "secondary",
  },
  {
    value: "gated_write",
    label: "允许外部写动作",
    shortLabel: "外写过 Gate",
    description: "含 external_action，执行前强制过 Action Gate",
    badgeVariant: "warning",
  },
];

export const BLACKBOARD_ACCESS_OPTIONS: CapabilityOption<BlackboardAccess>[] = [
  {
    value: "read",
    label: "仅只读",
    shortLabel: "黑板只读",
    description: "仅允许读取、列举与检索黑板文档",
    badgeVariant: "outline",
  },
  {
    value: "write",
    label: "可读写",
    shortLabel: "黑板读写",
    description: "支持写入与局部修订（保留人工段落保护）",
    badgeVariant: "secondary",
  },
];

export const PROJECT_PERMISSION_MODE_OPTIONS: Array<{
  value: ProjectPermissionMode;
  label: string;
  shortLabel: string;
  description: string;
  badgeVariant: StatusBadgeVariant;
}> = [
  {
    value: "standard",
    label: "标准研发（推荐）",
    shortLabel: "标准研发",
    description: "允许授权角色只读主仓库、允许研发角色在独立 Worktree 修改代码与跑本地检查。",
    badgeVariant: "success",
  },
  {
    value: "read_only",
    label: "只读保护",
    shortLabel: "只读保护",
    description: "本项目内所有角色强制降级为最高只读，禁止创建 Worktree 或写本地代码。",
    badgeVariant: "info",
  },
  {
    value: "strict",
    label: "严格审批",
    shortLabel: "严格审批",
    description: "强制人工确认派工与本地写命令审批。",
    badgeVariant: "warning",
  },
];

const CAPABILITY_BB_READ = ["bb_read", "bb_list", "bb_search"] as const;
const CAPABILITY_BB_WRITE = ["bb_write", "bb_append", "bb_patch"] as const;
const CAPABILITY_REPO_READ = ["repo_list", "repo_read", "repo_search"] as const;
const CAPABILITY_REPO_WRITE = ["repo_write", "repo_edit"] as const;
const CAPABILITY_HTTP = ["watch_url", "unwatch_url", "http_request"] as const;

const ALL_CAPABILITY_MANAGED_TOOLS = new Set<string>([
  ...CAPABILITY_BB_READ,
  ...CAPABILITY_BB_WRITE,
  ...CAPABILITY_REPO_READ,
  ...CAPABILITY_REPO_WRITE,
  "sandbox_exec",
  ...CAPABILITY_HTTP,
  "external_action",
]);

/** 仅用于前端展示与编辑回显，与后端 normalizeRolePolicy 的默认值保持对齐。 */
export function resolveUiRoleCapabilities(policy: Partial<RolePolicy>): RoleCapabilities {
  return {
    workspaceAccess: policy.workspaceAccess ?? "none",
    shellAccess: policy.shellAccess ?? (policy.allowShell ? "worktree_dev" : "none"),
    externalAccess: policy.externalAccess ?? (policy.allowExternalActions ? "gated_write" : "readonly_http"),
    blackboardAccess: policy.blackboardAccess ?? "write",
  };
}

/** 列出指定四维能力档位对应的标准内置工具集合。 */
export function capabilityToolsForProfile(caps: RoleCapabilities): string[] {
  const tools: string[] = [...CAPABILITY_BB_READ];
  if (caps.blackboardAccess === "write") tools.push(...CAPABILITY_BB_WRITE);
  if (caps.workspaceAccess === "read_only" || caps.workspaceAccess === "worktree_write") {
    tools.push(...CAPABILITY_REPO_READ);
  }
  if (caps.workspaceAccess === "worktree_write") tools.push(...CAPABILITY_REPO_WRITE);
  if (caps.shellAccess !== "none") tools.push("sandbox_exec");
  if (caps.externalAccess !== "none") tools.push(...CAPABILITY_HTTP);
  if (caps.externalAccess === "gated_write") tools.push("external_action");
  return tools;
}

/** 切换单一能力维度时同步更新受该维度托管的工具，保留统筹工具与其他维度设置。 */
export function syncToolsForCapabilityChange(
  currentTools: string[],
  nextCaps: RoleCapabilities,
  changedDim: keyof RoleCapabilities,
): string[] {
  const dimManaged = new Set<string>(
    changedDim === "workspaceAccess"
      ? [...CAPABILITY_REPO_READ, ...CAPABILITY_REPO_WRITE]
      : changedDim === "shellAccess"
        ? ["sandbox_exec"]
        : changedDim === "externalAccess"
          ? [...CAPABILITY_HTTP, "external_action"]
          : [...CAPABILITY_BB_READ, ...CAPABILITY_BB_WRITE],
  );
  const kept = currentTools.filter((t) => !dimManaged.has(t));
  const added = capabilityToolsForProfile(nextCaps).filter((t) => dimManaged.has(t));
  return [...new Set([...kept, ...added])];
}

export function isCapabilityManagedTool(toolId: string): boolean {
  return ALL_CAPABILITY_MANAGED_TOOLS.has(toolId);
}

export function getCapabilityBadges(
  policy: Partial<RolePolicy>,
): Array<{ label: string; variant: StatusBadgeVariant; shield?: boolean }> {
  const caps = resolveUiRoleCapabilities(policy);
  const ws = WORKSPACE_ACCESS_OPTIONS.find((o) => o.value === caps.workspaceAccess);
  const sh = SHELL_ACCESS_OPTIONS.find((o) => o.value === caps.shellAccess);
  const ext = EXTERNAL_ACCESS_OPTIONS.find((o) => o.value === caps.externalAccess);
  const bb = BLACKBOARD_ACCESS_OPTIONS.find((o) => o.value === caps.blackboardAccess);
  const badges: Array<{ label: string; variant: StatusBadgeVariant; shield?: boolean }> = [];
  if (ws) badges.push({ label: ws.shortLabel, variant: ws.badgeVariant ?? "secondary" });
  if (sh && sh.value !== "none") {
    badges.push({ label: sh.shortLabel, variant: sh.badgeVariant ?? "secondary" });
  }
  if (ext && ext.value !== "none") {
    badges.push({
      label: ext.shortLabel,
      variant: ext.badgeVariant ?? "secondary",
      shield: ext.value === "gated_write",
    });
  }
  if (bb) badges.push({ label: bb.shortLabel, variant: bb.badgeVariant ?? "secondary" });
  return badges;
}

export function formatDateTime(ts: number | null | undefined): string {
  if (!ts) return "-";
  try {
    return new Date(ts).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "-";
  }
}

export function formatRelativeTime(ts: number | null | undefined, nowMs = Date.now()): string {
  if (!ts) return "-";
  const diffSec = Math.floor((nowMs - ts) / 1000);
  if (diffSec < 0) return formatDateTime(ts);
  if (diffSec < 45) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay} 天前`;
  return formatDateTime(ts);
}

export function formatCountdown(targetTs: number | null | undefined, nowMs = Date.now()): string {
  if (!targetTs) return "-";
  const diffSec = Math.floor((targetTs - nowMs) / 1000);
  if (diffSec <= 0) return "即将检查";
  if (diffSec < 60) return `${diffSec}s 后`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m 后`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h 后`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay} 天后`;
}

export function formatDuration(startedAt: number, endedAt: number | null): string {
  if (!endedAt || endedAt < startedAt) return "进行中";
  const sec = Math.max(0, Math.round((endedAt - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

export function formatContextWindow(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "-";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return String(Math.round(tokens));
}

export function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
  if (amount >= 10) return `$${amount.toFixed(2)}`;
  if (amount >= 0.01) return `$${amount.toFixed(3)}`;
  return `$${amount.toFixed(4)}`;
}

export interface CacheUsageSummary {
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalPromptTokens: number;
  hitRate: number;
  label: string;
  title: string;
}

/**
 * 格式化 Prompt Cache 命中摘要：
 * 仅在存在正向 cacheReadTokens 时返回轻量化标签（旧数据无该字段时返回 null，不破坏既有展示）。
 */
export function formatCacheUsageSummary(usage: TaskRunUsage | null | undefined): CacheUsageSummary | null {
  const cacheRead = usage?.cacheReadTokens;
  if (typeof cacheRead !== "number" || !Number.isFinite(cacheRead) || cacheRead <= 0) {
    return null;
  }
  const input =
    typeof usage?.inputTokens === "number" && Number.isFinite(usage.inputTokens) && usage.inputTokens > 0
      ? usage.inputTokens
      : 0;
  const cacheWrite =
    typeof usage?.cacheWriteTokens === "number" && Number.isFinite(usage.cacheWriteTokens) && usage.cacheWriteTokens > 0
      ? usage.cacheWriteTokens
      : 0;
  const totalPromptTokens = input + cacheRead + cacheWrite;
  const hitRate = totalPromptTokens > 0 ? Math.min(1, cacheRead / totalPromptTokens) : 0;
  const hitPct = Math.round(hitRate * 100);
  const label = `缓存 ${formatCompactTokens(cacheRead)} (${hitPct}%)`;
  const detailParts = [
    `缓存命中 ${cacheRead.toLocaleString()} tok (${hitPct}%)`,
    ...(cacheWrite > 0 ? [`写入 ${cacheWrite.toLocaleString()} tok`] : []),
    `总输入 ${totalPromptTokens.toLocaleString()} tok`,
  ];
  return {
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    totalPromptTokens,
    hitRate,
    label,
    title: detailParts.join(" · "),
  };
}
