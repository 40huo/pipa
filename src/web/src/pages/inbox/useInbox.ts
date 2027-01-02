import { errorMessage, indexById } from "@/lib/utils.ts";
import type {
  AgentRole,
  InboxItem,
  InboxPlan,
  InboxSource,
  InboxStatus,
  PlanAction,
  Project,
} from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { toastManager } from "@/components/ui/toast.tsx";
import type { MemoryProposalConflict } from "../../components/MemoryProposalCard.tsx";
import type { SkillProposalConflict } from "../../components/SkillProposalCard.tsx";
import { api, qk } from "../../lib/query.ts";
import { rpcCall } from "../../lib/rpc.ts";
import {
  buildPlanPromotionPayload,
  computeDecisionCount,
  computePlanSelectionStats,
  countEnabledCollectors,
  createPlanActionDraft,
  extractFirstHttpUrl,
  getEligiblePlanActions,
  type PlanActionDraft,
} from "../../lib/workflows-view.ts";

export interface InboxPageProps {
  view?: "plan" | "decisions";
  initialItemId?: string;
  initialPlanId?: string;
  initialCollectorsOpen?: boolean;
}

export function useInbox({
  view = "plan",
  initialItemId,
  initialPlanId,
  initialCollectorsOpen = false,
}: InboxPageProps) {
  const navigate = useNavigate();
  const qc = useQueryClient();

  const [mobilePane, setMobilePane] = useState<"queue" | "plan">("queue");
  const [collectorsOpen, setCollectorsOpen] = useState(initialCollectorsOpen);
  const [statusFilter, setStatusFilter] = useState<InboxStatus | "__all__">("new");
  const [sourceFilter, setSourceFilter] = useState<InboxSource | "__all__">("__all__");
  const [quickInput, setQuickInput] = useState("");
  const [expandedItemId, setExpandedItemId] = useState<string | null>(initialItemId ?? null);
  const [hoveredItemIds, setHoveredItemIds] = useState<Set<string>>(new Set());
  const [highlightedActionId, setHighlightedActionId] = useState<string | null>(null);
  const [selectedPlanId, setSelectedPlanId] = useState<string>(initialPlanId ?? "");
  const [selectedActionIds, setSelectedActionIds] = useState<Set<string>>(new Set());
  const [actionDrafts, setActionDrafts] = useState<Record<string, PlanActionDraft>>({});
  const [convertingItem, setConvertingItem] = useState<InboxItem | null>(null);
  const [memoryConflicts, setMemoryConflicts] = useState<Record<string, MemoryProposalConflict>>({});
  const [skillConflicts, setSkillConflicts] = useState<Record<string, SkillProposalConflict>>({});

  useEffect(() => {
    if (initialCollectorsOpen) setCollectorsOpen(true);
  }, [initialCollectorsOpen]);

  useEffect(() => {
    if (initialItemId) setExpandedItemId(initialItemId);
  }, [initialItemId]);

  useEffect(() => {
    if (initialPlanId) setSelectedPlanId(initialPlanId);
  }, [initialPlanId]);

  const nowQuery = useQuery({ queryKey: qk.now(), queryFn: api.now });
  const projectsQuery = useQuery({ queryKey: qk.projects(), queryFn: api.projects });
  const rolesQuery = useQuery({ queryKey: qk.roles(), queryFn: api.roles });
  const collectorsQuery = useQuery({
    queryKey: qk.inboxCollectors(),
    queryFn: api.inboxCollectors,
  });
  const itemsAllQuery = useQuery({
    queryKey: qk.inboxItems(),
    queryFn: () => api.inboxItems(),
  });
  const plansQuery = useQuery({
    queryKey: qk.inboxPlans(),
    queryFn: () => api.inboxPlans(),
  });

  const projects: Project[] = projectsQuery.data ?? [];
  const roles: AgentRole[] = rolesQuery.data ?? [];
  const allItems: InboxItem[] = itemsAllQuery.data ?? [];
  const plans: InboxPlan[] = plansQuery.data ?? [];
  const collectors = collectorsQuery.data ?? [];

  const enabledCollectorsCount = useMemo(
    () => countEnabledCollectors(collectors),
    [collectors],
  );
  const decisionCount = useMemo(() => computeDecisionCount(nowQuery.data), [nowQuery.data]);
  const newItemsCount = useMemo(
    () => allItems.filter((i) => i.status === "new").length,
    [allItems],
  );

  const projectMap = useMemo(() => indexById(projects), [projects]);

  const roleMap = useMemo(() => indexById(roles), [roles]);

  const itemMap = useMemo(() => indexById(allItems), [allItems]);

  const projectOptions = useMemo(
    () => projects.map((p) => ({ value: p.id, label: p.title })),
    [projects],
  );

  const enabledRoleOptions = useMemo(
    () =>
      roles
        .filter((r) => r.enabled)
        .map((r) => ({
          value: r.id,
          label: r.kind === "concierge" ? `${r.name}（总管家）` : r.name,
        })),
    [roles],
  );

  // 当前选中的规划（默认最新一条）
  const activePlan = useMemo<InboxPlan | null>(() => {
    if (plans.length === 0) return null;
    if (selectedPlanId) {
      const found = plans.find((p) => p.id === selectedPlanId);
      if (found) return found;
    }
    return plans[0] ?? null;
  }, [plans, selectedPlanId]);

  const planHistoryItems = useMemo(
    () =>
      plans.map((p) => ({
        value: p.id,
        label: `${p.planDate} · ${p.title}`,
      })),
    [plans],
  );

  // 构建条目 → 所属当前规划建议编号映射
  const itemToActionMeta = useMemo(() => {
    const map = new Map<string, { actionId: string; index: number }>();
    if (!activePlan) return map;
    activePlan.proposedActions.forEach((act, idx) => {
      for (const itemId of act.inboxItemIds) {
        map.set(itemId, { actionId: act.id, index: idx + 1 });
      }
    });
    return map;
  }, [activePlan]);

  // 切换规划或规划数据更新时，初始化未转化建议的草稿与默认全选
  useEffect(() => {
    if (!activePlan) {
      setActionDrafts({});
      setSelectedActionIds(new Set());
      return;
    }
    const nextDrafts: Record<string, PlanActionDraft> = {};
    const eligibleIds = new Set<string>();
    const fallbackProject = projects.find((p) => p.status === "active")?.id ?? "personal-ops";
    for (const action of activePlan.proposedActions) {
      nextDrafts[action.id] = createPlanActionDraft(action, itemMap, fallbackProject);
      if (!action.promotedTaskId) {
        eligibleIds.add(action.id);
      }
    }
    setActionDrafts(nextDrafts);
    setSelectedActionIds(eligibleIds);
  }, [activePlan?.id, activePlan?.updatedAt, projects.length]);

  const filteredItems = useMemo(() => {
    return allItems.filter((item) => {
      if (statusFilter !== "__all__" && item.status !== statusFilter) return false;
      if (sourceFilter !== "__all__" && item.sourceKind !== sourceFilter) return false;
      return true;
    });
  }, [allItems, statusFilter, sourceFilter]);

  const quickCreateMutation = useMutation({
    mutationFn: (rawText: string) => {
      const text = rawText.trim();
      const url = extractFirstHttpUrl(text);
      return rpcCall(
        "inbox.items.create",
        {
          title: text.slice(0, 120),
          bodyMd: text.length > 120 ? text : "",
          ...(url ? { externalUrl: url } : {}),
        },
        { mutate: true },
      );
    },
    onSuccess: () => {
      setQuickInput("");
      void qc.invalidateQueries({ queryKey: qk.inboxItemsAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      toastManager.add({ title: "已投入收件箱", type: "success" });
    },
    onError: (err) =>
      toastManager.add({
        title: errorMessage(err),
        type: "error",
      }),
  });

  const snoozeMutation = useMutation({
    mutationFn: (input: { id: string; snoozeUntil: number }) =>
      rpcCall("inbox.items.snooze", input, { mutate: true }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.inboxItemsAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      toastManager.add({ title: "已延后处理", type: "info" });
    },
  });

  const dismissMutation = useMutation({
    mutationFn: (id: string) => rpcCall("inbox.items.dismiss", { id }, { mutate: true }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.inboxItemsAll() });
      void qc.invalidateQueries({ queryKey: qk.inboxPlansAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      toastManager.add({ title: "已忽略该条线索（记录已保留）", type: "info" });
    },
  });

  const restoreMutation = useMutation({
    mutationFn: (id: string) =>
      rpcCall("inbox.items.updateStatus", { id, status: "new" }, { mutate: true }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.inboxItemsAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      toastManager.add({ title: "已恢复为待处理", type: "success" });
    },
  });

  const adoptMemoryMutation = useMutation({
    mutationFn: (item: InboxItem) =>
      rpcCall("inbox.memoryProposals.adopt", { id: item.id, actor: "human" }, { mutate: true }),
    onSuccess: (res, item) => {
      if (!res.ok) {
        setMemoryConflicts((prev) => ({ ...prev, [item.id]: res }));
        toastManager.add({
          title: "目标记忆文档存在版本冲突（OCC 保护）",
          description: `期望 ${res.expectedVersion}，当前 ${res.currentVersion}`,
          type: "warning",
        });
        return;
      }
      setMemoryConflicts((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      void qc.invalidateQueries({ queryKey: qk.inboxItemsAll() });
      void qc.invalidateQueries({ queryKey: qk.docsList() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      toastManager.add({
        title: "已采纳并写入记忆文档",
        description: `${res.entry.uri} (r${res.entry.rev})`,
        type: "success",
      });
    },
    onError: (err) => toastManager.add({ title: errorMessage(err), type: "error" }),
  });

  const dismissMemoryMutation = useMutation({
    mutationFn: (item: InboxItem) =>
      rpcCall("inbox.memoryProposals.dismiss", { id: item.id, actor: "human" }, { mutate: true }),
    onSuccess: (_res, item) => {
      setMemoryConflicts((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      void qc.invalidateQueries({ queryKey: qk.inboxItemsAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      toastManager.add({ title: "已忽略该记忆提案（留痕归档）", type: "info" });
    },
    onError: (err) => toastManager.add({ title: errorMessage(err), type: "error" }),
  });

  const adoptSkillMutation = useMutation({
    mutationFn: (input: { item: InboxItem; bindRoleIds?: string[] }) =>
      rpcCall(
        "inbox.skillProposals.adopt",
        { id: input.item.id, actor: "human", bindRoleIds: input.bindRoleIds },
        { mutate: true },
      ),
    onSuccess: (res, vars) => {
      if (!res.ok) {
        setSkillConflicts((prev) => ({ ...prev, [vars.item.id]: res }));
        toastManager.add({
          title: "目标技能文档存在版本冲突（OCC 保护）",
          description: `期望 ${res.expectedVersion}，当前 ${res.currentVersion}`,
          type: "warning",
        });
        return;
      }
      setSkillConflicts((prev) => {
        const next = { ...prev };
        delete next[vars.item.id];
        return next;
      });
      void qc.invalidateQueries({ queryKey: qk.inboxItemsAll() });
      void qc.invalidateQueries({ queryKey: qk.docsList() });
      void qc.invalidateQueries({ queryKey: qk.skills() });
      void qc.invalidateQueries({ queryKey: qk.roles() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      toastManager.add({
        title: "已采纳并写入技能库",
        description: `${res.entry.uri} (r${res.entry.rev})`,
        type: "success",
      });
    },
    onError: (err) => toastManager.add({ title: errorMessage(err), type: "error" }),
  });

  const dismissSkillMutation = useMutation({
    mutationFn: (item: InboxItem) =>
      rpcCall("inbox.skillProposals.dismiss", { id: item.id, actor: "human" }, { mutate: true }),
    onSuccess: (_res, item) => {
      setSkillConflicts((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      void qc.invalidateQueries({ queryKey: qk.inboxItemsAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      toastManager.add({ title: "已忽略该技能提案（留痕归档，不再重复打扰）", type: "info" });
    },
    onError: (err) => toastManager.add({ title: errorMessage(err), type: "error" }),
  });

  const generatePlanMutation = useMutation({
    mutationFn: () => rpcCall("inbox.plans.generate", {}, { mutate: true }),
    onSuccess: (job) => {
      void qc.invalidateQueries({ queryKey: qk.inboxPlansAll() });
      if (!job.queued) {
        toastManager.add({ title: "当前暂无新的待处理线索可规划", type: "info" });
        return;
      }
      toastManager.add({
        title: "已唤醒总管家生成今日规划",
        description: `正在整理 ${job.itemIds?.length ?? 0} 条线索，完成后自动更新`,
        type: "success",
      });
      setMobilePane("plan");
    },
    onError: (err) =>
      toastManager.add({
        title: errorMessage(err),
        type: "error",
      }),
  });

  const promoteMutation = useMutation({
    mutationFn: () => {
      if (!activePlan) throw new Error("暂无可转化的规划草案");
      const payload = buildPlanPromotionPayload(activePlan, actionDrafts, selectedActionIds);
      if (payload.actions.length === 0) throw new Error("请至少勾选一项建议");
      return rpcCall("inbox.plans.promote", payload, { mutate: true });
    },
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: qk.inboxPlansAll() });
      void qc.invalidateQueries({ queryKey: qk.inboxItemsAll() });
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      toastManager.add({
        title: `已转化并派发 ${res.tasks.length} 个任务`,
        description: "左侧对应线索已更新状态",
        type: "success",
      });
    },
    onError: (err) =>
      toastManager.add({
        title: "转化失败",
        description: errorMessage(err),
        type: "error",
      }),
  });

  const eligibleActions = useMemo(() => getEligiblePlanActions(activePlan), [activePlan]);
  const selectionStats = useMemo(
    () => computePlanSelectionStats(activePlan, actionDrafts, selectedActionIds),
    [activePlan, actionDrafts, selectedActionIds],
  );
  const allEligibleSelected =
    eligibleActions.length > 0 && selectionStats.selectedCount === eligibleActions.length;

  // 按项目聚类展示规划建议
  const groupedPlanActions = useMemo(() => {
    if (!activePlan) return [];
    const groups = new Map<string, PlanAction[]>();
    for (const action of activePlan.proposedActions) {
      const draftProj = actionDrafts[action.id]?.projectId;
      const pid = draftProj || action.projectId || "personal-ops";
      const arr = groups.get(pid) ?? [];
      arr.push(action);
      groups.set(pid, arr);
    }
    return [...groups.entries()].map(([projectId, actions]) => {
      const proj = projectMap.get(projectId);
      const lead = proj?.leadRoleId && proj.leadRoleId !== "concierge"
        ? (roleMap.get(proj.leadRoleId)?.name ?? proj.leadRoleId)
        : "总管家";
      return {
        projectId,
        projectTitle: proj?.title ?? projectId,
        leadName: lead,
        actions,
      };
    });
  }, [activePlan, actionDrafts, projectMap, roleMap]);

  const updateActionDraft = (actionId: string, updater: (prev: PlanActionDraft) => PlanActionDraft) => {
    setActionDrafts((prev) => {
      const cur = prev[actionId];
      if (!cur) return prev;
      return { ...prev, [actionId]: updater(cur) };
    });
  };

  const setView = (next: "plan" | "decisions") => {
    void navigate({ to: "/inbox", search: { view: next } });
  };

  const hasDraftPlan = activePlan?.status === "draft" || activePlan?.status === "partially_promoted";

  return {
    view, navigate, qc, mobilePane, setMobilePane, collectorsOpen, setCollectorsOpen,
    convertingItem, setConvertingItem, projects, roles, enabledCollectorsCount, decisionCount,
    filteredItems, generatePlanMutation, setView, hasDraftPlan,
    queue: {
      navigate, setMobilePane, setCollectorsOpen, statusFilter, setStatusFilter, sourceFilter,
      setSourceFilter, quickInput, setQuickInput, expandedItemId, setExpandedItemId, hoveredItemIds,
      setHighlightedActionId, setConvertingItem, itemsAllQuery, projectMap, itemToActionMeta,
      filteredItems, quickCreateMutation, snoozeMutation, dismissMutation, restoreMutation,
      memoryConflicts, adoptMemoryMutation, dismissMemoryMutation,
      roles, skillConflicts, adoptSkillMutation, dismissSkillMutation,
    },
    plan: {
      setMobilePane, setExpandedItemId, setHoveredItemIds, highlightedActionId, setSelectedPlanId,
      selectedActionIds, setSelectedActionIds, actionDrafts, plansQuery, plans, newItemsCount,
      roleMap, itemMap, projectOptions, enabledRoleOptions, activePlan, planHistoryItems,
      generatePlanMutation, promoteMutation, eligibleActions, selectionStats, allEligibleSelected,
      groupedPlanActions, updateActionDraft,
    },
  };
}
