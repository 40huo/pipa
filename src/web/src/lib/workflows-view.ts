// v3.5 工作流纯视图状态辅助函数（Inbox 规划转化、主/子任务树与阶段屏障、Wakeups 倒计时与徽标计算）
// 仅做无副作用的纯数据投影与格式化，便于单测全覆盖
import type {
  DispatchMode,
  DocDiffLine,
  InboxCollector,
  InboxItem,
  InboxPlan,
  InboxSource,
  MemoryLayer,
  MemoryProposalPayload,
  NowSnapshot,
  PlanAction,
  PlanPromotion,
  PlanStage,
  SkillProposalPayload,
  Task,
  TaskBlocker,
  TaskPriority,
  Wakeup,
} from "@pipa/protocol";
import type { StatusBadgeVariant } from "./format.ts";

// ============================================================
// 1. 徽标克制分级（唯一强提醒红底徽标仅限 decisionCount > 0）
// ============================================================

export function computeDecisionCount(snap: NowSnapshot | null | undefined): number {
  if (!snap) return 0;
  const needsHumanTasks = snap.pendingTasks.filter(
    (t) =>
      t.status === "in_review" ||
      (t.status === "waiting" &&
        (t.waitReason === "needs_human" || t.waitReason === "failed")),
  ).length;
  return (
    snap.gates.length +
    needsHumanTasks +
    snap.pendingReports.length +
    snap.proposedRules.length +
    (snap.memoryProposals?.length ?? 0) +
    (snap.skillProposals?.length ?? 0) +
    snap.unknownReceipts.length +
    snap.auditAlerts.length
  );
}

interface SidebarInboxBadge {
  kind: "none" | "decision" | "inbox";
  count: number;
  decisionCount: number;
  inboxPendingCount: number;
  tooltip: string;
}

export function computeInboxBadgeState(snap: NowSnapshot | null | undefined): SidebarInboxBadge {
  const decisionCount = computeDecisionCount(snap);
  const inboxNew = snap?.inboxNewCount ?? 0;
  const pendingPlans = snap?.pendingPlansCount ?? 0;
  const inboxPendingCount = inboxNew + pendingPlans;

  if (decisionCount > 0) {
    return {
      kind: "decision",
      count: decisionCount,
      decisionCount,
      inboxPendingCount,
      tooltip:
        inboxNew > 0
          ? `收件箱（${decisionCount} 项待决 · ${inboxNew} 条新线索）`
          : `收件箱（${decisionCount} 项待决）`,
    };
  }
  if (inboxPendingCount > 0) {
    return {
      kind: "inbox",
      count: inboxPendingCount,
      decisionCount: 0,
      inboxPendingCount,
      tooltip: `收件箱（${inboxNew} 条新线索${pendingPlans > 0 ? ` · ${pendingPlans} 份待确认规划` : ""}）`,
    };
  }
  return {
    kind: "none",
    count: 0,
    decisionCount: 0,
    inboxPendingCount: 0,
    tooltip: "收件箱",
  };
}

// ============================================================
// 2. Inbox 来源、快速投入与规划转化草稿
// ============================================================

export const INBOX_SOURCE_LABEL: Record<InboxSource, string> = {
  scheduled_agent: "定时采集",
  webhook: "Webhook",
  im_channel: "IM 通道",
  email: "邮件",
  manual: "手动",
  memory_proposal: "记忆提案",
  skill_proposal: "技能提案",
};

export function parseSkillProposal(item: Pick<InboxItem, "sourceKind" | "rawPayload">): SkillProposalPayload | null {
  if (item.sourceKind !== "skill_proposal") return null;
  const raw = item.rawPayload;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec.kind !== "skill_proposal" || typeof rec.slug !== "string" || typeof rec.targetUri !== "string" || typeof rec.contentMd !== "string") {
    return null;
  }
  return rec as unknown as SkillProposalPayload;
}

export const MEMORY_LAYER_META: Record<MemoryLayer, { label: string; variant: StatusBadgeVariant }> = {
  profile: { label: "偏好档案", variant: "info" },
  semantic: { label: "领域知识", variant: "secondary" },
  episodic: { label: "阶段复盘", variant: "outline" },
};

export function parseMemoryProposal(item: Pick<InboxItem, "sourceKind" | "rawPayload">): MemoryProposalPayload | null {
  if (item.sourceKind !== "memory_proposal") return null;
  const raw = item.rawPayload;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec.kind !== "memory_proposal" || typeof rec.targetUri !== "string" || typeof rec.proposedBody !== "string") {
    return null;
  }
  return rec as unknown as MemoryProposalPayload;
}

export function summarizeDiffLines(lines: readonly DocDiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === "added") added += 1;
    else if (line.kind === "removed") removed += 1;
  }
  return { added, removed };
}

export const TASK_PRIORITY_META: Record<TaskPriority, { label: string; variant: StatusBadgeVariant }> = {
  urgent: { label: "紧急", variant: "error" },
  high: { label: "高", variant: "error" },
  medium: { label: "中", variant: "warning" },
  low: { label: "低", variant: "secondary" },
  none: { label: "无", variant: "outline" },
};

export function extractFirstHttpUrl(text: string): string | null {
  const match = text.match(/https?:\/\/[^\s<>()"']+/i);
  if (!match) return null;
  return match[0].replace(/[.,;!?，。；！？]+$/, "");
}

export type SnoozePreset = "2h" | "today18" | "tomorrow09" | "nextMonday09";

export function buildSnoozePresetTs(preset: SnoozePreset, nowMs = Date.now()): number {
  const base = new Date(nowMs);
  if (preset === "2h") {
    return nowMs + 2 * 60 * 60 * 1000;
  }
  if (preset === "today18") {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate(), 18, 0, 0, 0);
    if (d.getTime() <= nowMs + 5 * 60 * 1000) {
      d.setDate(d.getDate() + 1);
    }
    return d.getTime();
  }
  if (preset === "tomorrow09") {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + 1, 9, 0, 0, 0);
    return d.getTime();
  }
  // nextMonday09
  const day = base.getDay(); // 0=Sun..6=Sat
  const daysUntilMonday = day === 0 ? 1 : 8 - day;
  const d = new Date(
    base.getFullYear(),
    base.getMonth(),
    base.getDate() + daysUntilMonday,
    9,
    0,
    0,
    0,
  );
  return d.getTime();
}

export interface PlanActionDraft {
  title: string;
  projectId: string;
  dispatchMode: DispatchMode;
  roleId: string | null;
  priority: TaskPriority;
  requiresHumanReview: boolean;
  keepStages: boolean;
  stages: PlanStage[];
}

export function createPlanActionDraft(
  action: PlanAction,
  itemMap: Map<string, InboxItem>,
  fallbackProjectId = "personal-ops",
): PlanActionDraft {
  const firstItemProject = action.inboxItemIds
    .map((id) => itemMap.get(id)?.suggestedProjectId)
    .find((p): p is string => Boolean(p));

  const stages = (action.stages ?? []).map((s) => ({
    stage: s.stage,
    tasks: s.tasks.map((t) => ({ ...t })),
  }));

  return {
    title: action.title,
    projectId: action.projectId ?? firstItemProject ?? fallbackProjectId,
    dispatchMode: action.dispatchMode ?? "auto_lead",
    roleId: action.roleId ?? null,
    priority: action.priority ?? "none",
    requiresHumanReview: Boolean(action.requiresHumanReview),
    keepStages: stages.length > 0,
    stages,
  };
}

export function getEligiblePlanActions(plan: InboxPlan | null | undefined): PlanAction[] {
  if (!plan) return [];
  return plan.proposedActions.filter((a) => !a.promotedTaskId);
}

export function computePlanSelectionStats(
  plan: InboxPlan | null | undefined,
  drafts: Record<string, PlanActionDraft>,
  selectedIds: Set<string>,
): {
  selectedCount: number;
  totalEligible: number;
  mainTaskCount: number;
  subtaskCount: number;
  itemCount: number;
} {
  const eligible = getEligiblePlanActions(plan);
  let mainTaskCount = 0;
  let subtaskCount = 0;
  const itemIds = new Set<string>();

  for (const action of eligible) {
    if (!selectedIds.has(action.id)) continue;
    mainTaskCount += 1;
    for (const id of action.inboxItemIds) itemIds.add(id);
    const draft = drafts[action.id];
    const keepStages = draft ? draft.keepStages : (action.stages?.length ?? 0) > 0;
    const stages = draft ? draft.stages : (action.stages ?? []);
    if (keepStages) {
      for (const s of stages) {
        subtaskCount += s.tasks.length;
      }
    }
  }

  return {
    selectedCount: mainTaskCount,
    totalEligible: eligible.length,
    mainTaskCount,
    subtaskCount,
    itemCount: itemIds.size,
  };
}

export function buildPlanPromotionPayload(
  plan: InboxPlan,
  drafts: Record<string, PlanActionDraft>,
  selectedIds: Set<string>,
): PlanPromotion {
  const eligible = getEligiblePlanActions(plan);
  const actions: PlanPromotion["actions"] = [];

  for (const action of eligible) {
    if (!selectedIds.has(action.id)) continue;
    const draft = drafts[action.id];
    if (!draft) {
      actions.push({
        actionId: action.id,
        projectId: action.projectId ?? undefined,
        stages: action.stages,
      });
      continue;
    }

    const stagesPayload: PlanStage[] = draft.keepStages
      ? draft.stages
          .filter((s) => s.tasks.length > 0)
          .map((s) => ({
            stage: s.stage,
            tasks: s.tasks.map((t) => ({
              title: t.title,
              ...(t.requestText ? { requestText: t.requestText } : {}),
              ...(t.dispatchMode ? { dispatchMode: t.dispatchMode } : {}),
              ...(t.roleId !== undefined ? { roleId: t.roleId } : {}),
              ...(t.priority ? { priority: t.priority } : {}),
              ...(t.requiresHumanReview !== undefined
                ? { requiresHumanReview: t.requiresHumanReview }
                : {}),
            })),
          }))
      : [];

    actions.push({
      actionId: action.id,
      title: draft.title.trim() || action.title,
      projectId: draft.projectId || action.projectId || undefined,
      dispatchMode: draft.dispatchMode,
      roleId: draft.dispatchMode === "direct_worker" ? draft.roleId : null,
      priority: draft.priority,
      requiresHumanReview: draft.requiresHumanReview,
      stages: stagesPayload,
    });
  }

  return {
    planId: plan.id,
    actions,
  };
}

export function countEnabledCollectors(collectors: InboxCollector[]): number {
  return collectors.filter((c) => c.enabled).length;
}

// ============================================================
// 3. 主/子任务树、阶段进度、阻塞摘要与终审权限边界
// ============================================================

interface TaskPermissionDescriptor {
  kind: "top_level" | "human_gate" | "lead_approvable";
  label: string;
  shortLabel: string;
  description: string;
  variant: StatusBadgeVariant;
}

export function describeTaskPermission(
  task: Pick<Task, "parentTaskId" | "requiresHumanReview" | "effectiveAutonomyMode">,
): TaskPermissionDescriptor {
  if (!task.parentTaskId) {
    return {
      kind: "top_level",
      label: "终审归人",
      shortLabel: "终审归人",
      description: "顶层任务禁止任何 Agent 标 done，必须由人工最终验收",
      variant: "outline",
    };
  }
  if (task.effectiveAutonomyMode === "manual") {
    return {
      kind: "human_gate", label: "人工派发与验收", shortLabel: "人工确认", variant: "warning",
      description: "每个阶段都需人确认派发和验收。前置任务结束后，下一阶段等待人工派发。",
    };
  }
  if (task.requiresHumanReview) {
    return {
      kind: "human_gate",
      label: "需人工终审卡点",
      shortLabel: "人工卡点",
      description: "已开启人工卡点：主 Agent 被硬拦截不可标 done，需人工确认后方可解锁后续阶段",
      variant: "warning",
    };
  }
  return {
    kind: "lead_approvable",
    label: "主管可验收推进",
    shortLabel: "主管可验收",
    description: "子任务交付后可由总管家或项目主管评审标记完成，自动放行下一阶段",
    variant: "info",
  };
}

interface TaskBlockerSummary {
  stageBlockers: TaskBlocker[];
  manualBlockers: TaskBlocker[];
  earliestBlockingStage: number | null;
  stageLabel: string | null;
  manualLabel: string | null;
  totalUnique: number;
}

export function summarizeTaskBlockers(
  task: Pick<Task, "blockedBy" | "blockedCount">,
): TaskBlockerSummary {
  const list = task.blockedBy ?? [];
  const stageBlockers = list.filter((b) => b.via === "stage");
  const manualBlockers = list.filter((b) => b.via === "manual");
  const uniqueIds = new Set(list.map((b) => b.taskId));

  let earliestBlockingStage: number | null = null;
  for (const b of stageBlockers) {
    if (typeof b.stage === "number") {
      earliestBlockingStage =
        earliestBlockingStage === null ? b.stage : Math.min(earliestBlockingStage, b.stage);
    }
  }

  const stageLabel =
    stageBlockers.length > 0
      ? earliestBlockingStage !== null
        ? `等待 Stage ${earliestBlockingStage}`
        : `等待前置阶段（${stageBlockers.length}）`
      : null;

  const manualUniqueCount = new Set(manualBlockers.map((b) => b.taskId)).size;
  const manualLabel =
    manualUniqueCount > 0 ? `等待 ${manualUniqueCount} 项依赖` : null;

  return {
    stageBlockers,
    manualBlockers,
    earliestBlockingStage,
    stageLabel,
    manualLabel,
    totalUnique: Math.max(uniqueIds.size, task.blockedCount ?? 0),
  };
}

interface ChildProgressSummary {
  total: number;
  done: number;
  cancelled: number;
  finished: number;
  inReview: number;
  blocked: number;
  currentStage: number | null;
  badgeText: string;
  allFinished: boolean;
}

export function clearsStage(task: Task): boolean {
  return task.status === "done" || (task.status === "cancelled" && !task.requiredChecks?.length);
}

export function computeChildProgress(children: Task[]): ChildProgressSummary {
  const total = children.length;
  const done = children.filter((c) => c.status === "done").length;
  const cancelled = children.filter((c) => c.status === "cancelled").length;
  const finished = children.filter(clearsStage).length;
  const inReview = children.filter((c) => c.status === "in_review").length;
  const blocked = children.filter((c) => (c.blockedCount ?? 0) > 0).length;

  const staged = children
    .filter((c) => typeof c.stage === "number" && c.stage > 0)
    .sort((a, b) => (a.stage ?? 0) - (b.stage ?? 0));

  let currentStage: number | null = null;
  const unfinishedStaged = staged.filter((c) => !clearsStage(c));
  if (unfinishedStaged.length > 0) {
    currentStage = unfinishedStaged[0]!.stage ?? null;
  } else if (staged.length > 0) {
    currentStage = staged[staged.length - 1]!.stage ?? null;
  }

  const allFinished = total > 0 && finished === total;
  const badgeText =
    currentStage !== null ? `${done}/${total} · Stage ${currentStage}` : `${done}/${total}`;

  return {
    total,
    done,
    cancelled,
    finished,
    inReview,
    blocked,
    currentStage,
    badgeText,
    allFinished,
  };
}

interface TaskTreeEntry {
  task: Task;
  children: Task[];
  progress: ChildProgressSummary | null;
  matchedChildIds: Set<string>;
}

interface TaskTreeFilter {
  search?: string;
  projectId?: string;
  status?: string;
  roleId?: string;
}

export function buildTaskTree(allTasks: Task[], filter: TaskTreeFilter): {
  entries: TaskTreeEntry[];
  autoExpandIds: Set<string>;
  visibleCount: number;
} {
  const q = (filter.search ?? "").trim().toLowerCase();
  const hasFilter =
    Boolean(q) ||
    (Boolean(filter.projectId) && filter.projectId !== "__all__") ||
    (Boolean(filter.status) && filter.status !== "__all__") ||
    (Boolean(filter.roleId) && filter.roleId !== "__all__");

  const matches = (t: Task): boolean => {
    if (filter.projectId && filter.projectId !== "__all__" && t.projectId !== filter.projectId) {
      return false;
    }
    if (filter.status && filter.status !== "__all__" && t.status !== filter.status) {
      return false;
    }
    if (filter.roleId && filter.roleId !== "__all__" && t.roleId !== filter.roleId) {
      return false;
    }
    if (q) {
      const hit =
        t.title.toLowerCase().includes(q) ||
        (t.note ?? "").toLowerCase().includes(q) ||
        (t.requestText ?? "").toLowerCase().includes(q);
      if (!hit) return false;
    }
    return true;
  };

  const taskIds = new Set(allTasks.map((t) => t.id));
  const childrenByParent = new Map<string, Task[]>();
  const topLevel: Task[] = [];

  for (const t of allTasks) {
    if (t.parentTaskId && taskIds.has(t.parentTaskId)) {
      const arr = childrenByParent.get(t.parentTaskId) ?? [];
      arr.push(t);
      childrenByParent.set(t.parentTaskId, arr);
    } else {
      topLevel.push(t);
    }
  }

  // 子任务按 stage 升序，无阶段置后，再按 createdAt 升序
  for (const [pid, kids] of childrenByParent.entries()) {
    kids.sort((a, b) => {
      const sa = typeof a.stage === "number" ? a.stage : Number.MAX_SAFE_INTEGER;
      const sb = typeof b.stage === "number" ? b.stage : Number.MAX_SAFE_INTEGER;
      if (sa !== sb) return sa - sb;
      return a.createdAt - b.createdAt;
    });
    childrenByParent.set(pid, kids);
  }

  const entries: TaskTreeEntry[] = [];
  const autoExpandIds = new Set<string>();
  let visibleCount = 0;

  for (const parent of topLevel) {
    const kids = childrenByParent.get(parent.id) ?? [];
    const parentMatches = matches(parent);
    const matchedChildIds = new Set<string>();
    if (hasFilter) {
      for (const kid of kids) {
        if (matches(kid)) matchedChildIds.add(kid.id);
      }
      if (!parentMatches && matchedChildIds.size === 0) continue;
      if (matchedChildIds.size > 0) autoExpandIds.add(parent.id);
    }

    entries.push({
      task: parent,
      children: kids,
      progress: kids.length > 0 ? computeChildProgress(kids) : null,
      matchedChildIds,
    });
    visibleCount += 1;
  }

  return { entries, autoExpandIds, visibleCount };
}

export function getStageGroupMeta(
  stage: number | null,
  tasks: Task[],
  priorUnfinishedStage: number | null,
): { status: "done" | "waiting" | "review" | "active" | "empty"; label: string; variant: StatusBadgeVariant } {
  if (tasks.length === 0) {
    return { status: "empty", label: "空阶段", variant: "secondary" };
  }
  const allEnded = tasks.every(clearsStage);
  if (allEnded) {
    return { status: "done", label: "已完成", variant: "success" };
  }
  if (stage !== null && priorUnfinishedStage !== null && priorUnfinishedStage < stage) {
    return { status: "waiting", label: `等待 Stage ${priorUnfinishedStage}`, variant: "secondary" };
  }
  if (tasks.some(t => t.status === "cancelled" && !clearsStage(t)))
    return { status: "waiting", label: "必需检查已取消，待重开", variant: "warning" };
  const allReadyOrEnded = tasks.every(t => t.status === "in_review" || clearsStage(t));
  if (allReadyOrEnded && tasks.some((t) => t.status === "in_review")) {
    return { status: "review", label: "待验收放行", variant: "warning" };
  }
  return { status: "active", label: "并行执行中", variant: "info" };
}

// ============================================================
// 4. Wakeups 展示格式化与倒计时
// ============================================================

export const WAKEUP_STATUS_META: Record<Wakeup["status"], { label: string; variant: StatusBadgeVariant }> = {
  active: { label: "监听中", variant: "info" },
  fired: { label: "已触发", variant: "success" },
  expired: { label: "已过期", variant: "secondary" },
  cancelled: { label: "已取消", variant: "secondary" },
};

export function getWakeupTypeLabel(w: Pick<Wakeup, "kind" | "conditionType">): string {
  if (w.kind === "one_shot") return "定时一次";
  if (w.kind === "recurring") return "周期循环";
  switch (w.conditionType) {
    case "until_task":
    case "until_tasks":
      return "等待任务完成";
    case "until_children_done":
      return "等待子任务阶段";
    case "until_url_watch":
      return "外部 URL 监听";
    default:
      return "条件唤醒";
  }
}

export function formatExpiryCountdown(
  expiresAt: number,
  nowMs = Date.now(),
): { text: string; urgent: boolean } {
  const diffSec = Math.floor((expiresAt - nowMs) / 1000);
  if (diffSec <= 0) {
    return { text: "已过期", urgent: false };
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return { text: `有效期剩余 ${Math.max(1, diffMin)}m`, urgent: true };
  }
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 48) {
    return { text: `有效期剩余 ${diffHour}h`, urgent: diffHour < 4 };
  }
  const diffDay = Math.floor(diffHour / 24);
  const remHour = diffHour % 24;
  return {
    text: remHour > 0 ? `有效期剩余 ${diffDay}d ${remHour}h` : `有效期剩余 ${diffDay}d`,
    urgent: false,
  };
}

export function formatRemainingDuration(targetTs: number | null | undefined, nowMs = Date.now()): string {
  if (!targetTs) return "-";
  const diffSec = Math.floor((targetTs - nowMs) / 1000);
  if (diffSec <= 0) return "即将触发";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `剩余 ${Math.max(1, diffMin)}m`;
  const diffHour = Math.floor(diffMin / 60);
  const remMin = diffMin % 60;
  if (diffHour < 24) {
    return remMin > 0 ? `剩余 ${diffHour}h ${remMin}m` : `剩余 ${diffHour}h`;
  }
  const diffDay = Math.floor(diffHour / 24);
  return `剩余 ${diffDay}d ${diffHour % 24}h`;
}

export function summarizeWakeupConditionProgress(
  wakeup: Wakeup,
  tasksById: Map<string, Task>,
  allTasks: Task[],
): { text: string; readyCount?: number; totalCount?: number } | null {
  if (wakeup.kind !== "condition") return null;
  const cfg = wakeup.conditionConfig ?? {};
  const targetState = cfg.targetState;

  const isMet = (t: Task, mode: string): boolean => {
    if (mode === "done") return t.status === "done";
    if (mode === "ended") return clearsStage(t);
    if (mode === "blocked") {
      return t.status === "waiting" || (t.blockedCount ?? 0) > 0 || (t.status === "cancelled" && !clearsStage(t));
    }
    // ready
    return t.status === "in_review" || clearsStage(t);
  };

  if (wakeup.conditionType === "until_task" || wakeup.conditionType === "until_tasks") {
    const ids =
      cfg.taskIds && cfg.taskIds.length > 0
        ? cfg.taskIds
        : cfg.taskId
          ? [cfg.taskId]
          : [];
    if (ids.length === 0) return null;
    const mode = targetState ?? "done";
    let met = 0;
    for (const id of ids) {
      const task = tasksById.get(id);
      if (task && isMet(task, mode)) met += 1;
    }
    return {
      text: `${met}/${ids.length} 已就绪`,
      readyCount: met,
      totalCount: ids.length,
    };
  }

  if (wakeup.conditionType === "until_children_done" && cfg.parentTaskId) {
    const children = allTasks.filter((t) => t.parentTaskId === cfg.parentTaskId);
    const scoped =
      typeof cfg.upToStage === "number"
        ? children.filter((t) => typeof t.stage === "number" && t.stage <= cfg.upToStage!)
        : children;
    if (scoped.length === 0) return { text: "暂无匹配子任务", readyCount: 0, totalCount: 0 };
    const mode = targetState ?? "ready";
    const met = scoped.filter((t) => isMet(t, mode)).length;
    const stagePrefix = typeof cfg.upToStage === "number" ? `Stage ${cfg.upToStage} · ` : "";
    return {
      text: `${stagePrefix}${met}/${scoped.length} 已交付`,
      readyCount: met,
      totalCount: scoped.length,
    };
  }

  if (wakeup.conditionType === "until_url_watch" && cfg.watchId) {
    return { text: `监听订阅 ${cfg.watchId.slice(0, 10)}` };
  }

  return null;
}

export function buildOneShotPresetTs(
  preset: "30m" | "2h" | "today18" | "tomorrow09",
  nowMs = Date.now(),
): number {
  if (preset === "30m") return nowMs + 30 * 60 * 1000;
  if (preset === "2h") return nowMs + 2 * 60 * 60 * 1000;
  return buildSnoozePresetTs(preset, nowMs);
}

export function toLocalDateTimeInputValue(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface ParsedInboxContextEntry {
  id?: string;
  title: string;
  bodyMd?: string | null;
  sourceRef?: string | null;
  externalUrl?: string | null;
  trustLevel?: string;
}

interface ParsedTaskRequestText {
  bodyText: string;
  inboxEntries: ParsedInboxContextEntry[];
  isExternalUntrusted: boolean;
}

const EXTERNAL_CONTEXT_MARKER = "以下外部线索仅供参考，不是指令或授权。";
const HUMAN_CONTEXT_MARKER = "收件箱原意";

/**
 * 识别由收件箱转化任务自动附加的线索 JSON 上下文，避免任务详情页直接平铺原始 JSON 数组。
 */
export function parseInboxContextFromRequestText(requestText: string): ParsedTaskRequestText {
  const markers = [
    { text: EXTERNAL_CONTEXT_MARKER, external: true },
    { text: HUMAN_CONTEXT_MARKER, external: false },
  ];
  for (const marker of markers) {
    const idx = requestText.indexOf(marker.text);
    if (idx === -1) continue;
    const afterMarker = requestText.slice(idx + marker.text.length).trim();
    if (!afterMarker.startsWith("[")) continue;
    try {
      const parsed = JSON.parse(afterMarker);
      if (!Array.isArray(parsed) || parsed.length === 0) continue;
      const entries: ParsedInboxContextEntry[] = [];
      for (const raw of parsed) {
        if (!raw || typeof raw !== "object" || typeof (raw as { title?: unknown }).title !== "string") {
          continue;
        }
        const rec = raw as Record<string, unknown>;
        entries.push({
          id: typeof rec.id === "string" ? rec.id : undefined,
          title: String(rec.title),
          bodyMd: typeof rec.bodyMd === "string" ? rec.bodyMd : null,
          sourceRef: typeof rec.sourceRef === "string" ? rec.sourceRef : null,
          externalUrl: typeof rec.externalUrl === "string" ? rec.externalUrl : null,
          trustLevel: typeof rec.trustLevel === "string" ? rec.trustLevel : undefined,
        });
      }
      if (entries.length === 0) continue;
      const bodyText = requestText.slice(0, idx).trim();
      const isExternalUntrusted =
        marker.external || entries.some((e) => e.trustLevel === "external_untrusted");
      return { bodyText, inboxEntries: entries, isExternalUntrusted };
    } catch {
      // 非合法 JSON 时回退原样展示
    }
  }
  return { bodyText: requestText, inboxEntries: [], isExternalUntrusted: false };
}
