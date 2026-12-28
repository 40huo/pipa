// Web 工作台共享格式化、状态标签与工具常量（纯展示映射，无业务逻辑）
import type { TaskRunStatus, TaskStatus } from "@pipa/protocol";
import type { BadgeTone } from "../components/arc/badge/badge.tsx";

export interface StatusMeta {
  label: string;
  tone: BadgeTone;
}

export const TASK_STATUS_META: Record<TaskStatus, StatusMeta> = {
  todo: { label: "待办", tone: "neutral" },
  doing: { label: "执行中", tone: "info" },
  waiting: { label: "等待中", tone: "warning" },
  in_review: { label: "待审", tone: "warning" },
  done: { label: "已完成", tone: "success" },
  cancelled: { label: "已取消", tone: "neutral" },
};

export const RUN_STATUS_META: Record<TaskRunStatus, StatusMeta> = {
  running: { label: "运行中", tone: "info" },
  done: { label: "完成", tone: "success" },
  failed: { label: "失败", tone: "danger" },
  cancelled: { label: "已取消", tone: "neutral" },
  retried: { label: "已重试", tone: "warning" },
};

export interface BuiltinToolOption {
  id: string;
  label: string;
  hint: string;
  conciergeOnly?: boolean;
}

export const BUILTIN_TOOL_OPTIONS: BuiltinToolOption[] = [
  { id: "bb_read", label: "bb_read", hint: "读取黑板文档" },
  { id: "bb_write", label: "bb_write", hint: "写入黑板文档（手改段落保护）" },
  { id: "bb_search", label: "bb_search", hint: "检索知识与文档库" },
  { id: "http_request", label: "http_request", hint: "发起 HTTP 只读请求" },
  { id: "notify", label: "notify", hint: "发送通知提醒" },
  { id: "schedule", label: "schedule", hint: "维护定时日程" },
  { id: "watch_bb", label: "watch_bb", hint: "订阅文档变更" },
  { id: "manage_project", label: "manage_project", hint: "维护项目信息" },
  { id: "manage_task", label: "manage_task", hint: "创建与更新任务（禁标 done）" },
  {
    id: "dispatch_task",
    label: "dispatch_task",
    hint: "派发 Worker 角色（仅总管家可用）",
    conciergeOnly: true,
  },
  { id: "external_action", label: "external_action", hint: "外部写动作（强制过 Action Gate）" },
  { id: "sandbox_exec", label: "sandbox_exec", hint: "受控命令执行（需策略开启 Shell）" },
];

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

export function formatShortDate(ts: number | null | undefined): string {
  if (!ts) return "-";
  try {
    const d = new Date(ts);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  } catch {
    return "-";
  }
}

export function formatDuration(startedAt: number, endedAt: number | null): string {
  if (!endedAt || endedAt < startedAt) return "进行中";
  const sec = Math.max(0, Math.round((endedAt - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

/** 从对话文本中提取去重后的黑板文档 URI（bb://...），供一键跳转到 Docs */
export function extractBbUris(text: string): string[] {
  const matches = text.match(/bb:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+/g);
  if (!matches) return [];
  const cleaned = matches.map((u) => u.replace(/[),.;:`'"\]>}]+$/, ""));
  return [...new Set(cleaned.filter((u) => u.length > 5))];
}
