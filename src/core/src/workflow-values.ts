import type { TaskPriority } from "@pipa/protocol";
import { assertTimezone, computeNextFireAt } from "./schedules.ts";
import type { WorkflowStore } from "./workflow-store.ts";

export function required(value: unknown, field: string, limit = 256): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit || value.includes("\0"))
    throw new Error(`${field}不能为空或超过 ${limit} 字符`);
  return value.trim();
}

export function flag(value: unknown): boolean {
  if (value !== true && value !== false) throw new Error("开关必须是布尔值");
  return value;
}

export function positive(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new Error(`${field}必须为正整数`);
  return Number(value);
}

export function priority(value: TaskPriority = "none") {
  if (!["urgent", "high", "medium", "low", "none"].includes(value)) throw new Error("优先级无效");
  return value;
}

export function nextCron(expr: string, timezone: string, ts: number) {
  assertTimezone(timezone);
  if (required(expr, "Cron 表达式").split(/\s+/).length !== 5) throw new Error("请使用五段式 Cron 表达式");
  try {
    const next = computeNextFireAt({ kind: "cron", expr, timezone, startAt: null, endAt: null,
      activeWindow: null, maxRuns: null, runsCount: 0, createdAt: ts }, ts);
    if (next !== null) return next;
  } catch {
    // Croner 的异常可能含完整输入，统一返回可操作的中文错误。
  }
  throw new Error("Cron 表达式无效或没有下一次执行时间");
}

export function roleRef(db: WorkflowStore, ref: string) {
  const role = ref === "concierge"
    ? db.get<{ id: string; kind: string }>("SELECT id,kind FROM agent_roles WHERE kind='concierge' AND enabled=1")
    : db.get<{ id: string; kind: string }>("SELECT id,kind FROM agent_roles WHERE (id=? OR slug=?) AND enabled=1 ORDER BY id=? DESC", ref, ref, ref);
  if (!role) throw new Error("角色不存在或已停用");
  return role;
}
