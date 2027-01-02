import { errorMessage, indexById } from "@/lib/utils.ts";
import type { AgentRole, Project, Task } from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  type ColumnDef,
  getCoreRowModel,
  getSortedRowModel,
  type SortingState,
  useReactTable,
} from "@tanstack/react-table";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Link2,
  Lock,
  MoreHorizontal,
  Radio,
  Trash2,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { AutonomyBadge } from "@/components/task/TaskAutonomy.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "@/components/ui/menu.tsx";
import { toastManager } from "@/components/ui/toast.tsx";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip.tsx";
import {
  formatCountdown,
  formatDateTime,
  formatRelativeTime,
  getTaskStatusMeta,
} from "../../lib/format.ts";
import { api, qk } from "../../lib/query.ts";
import { rpcCall } from "../../lib/rpc.ts";
import {
  buildTaskTree,
  computeChildProgress,
  summarizeTaskBlockers,
} from "../../lib/workflows-view.ts";

export interface TasksPageProps {
  lockedProjectId?: string;
}

export function useTasks({ lockedProjectId }: TasksPageProps) {
  const navigate = useNavigate();
  const qc = useQueryClient();

  const [viewMode, setViewMode] = useState<"list" | "board">("list");
  const [search, setSearch] = useState("");
  const [projectFilter, setProjectFilter] = useState("__all__");
  const [statusFilter, setStatusFilter] = useState("__all__");
  const [roleFilter, setRoleFilter] = useState("__all__");
  const [sorting, setSorting] = useState<SortingState>([{ id: "updatedAt", desc: true }]);
  const [createOpen, setCreateOpen] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [expandedParentIds, setExpandedParentIds] = useState<Set<string>>(new Set());
  const [showSubtasksOnBoard, setShowSubtasksOnBoard] = useState(false);

  const tasksQuery = useQuery({
    queryKey: qk.tasks({ projectId: lockedProjectId }),
    queryFn: () => api.tasks({ projectId: lockedProjectId }),
  });
  const projectsQuery = useQuery({ queryKey: qk.projects(), queryFn: api.projects });
  const rolesQuery = useQuery({ queryKey: qk.roles(), queryFn: api.roles });

  const tasks: Task[] = tasksQuery.data ?? [];
  const projects: Project[] = projectsQuery.data ?? [];
  const roles: AgentRole[] = rolesQuery.data ?? [];

  const projectMap = useMemo(() => indexById(projects), [projects]);

  const roleMap = useMemo(() => indexById(roles), [roles]);

  const projectFilterItems = useMemo(
    () => [
      { value: "__all__", label: "全部项目" },
      ...projects.map((p) => ({ value: p.id, label: p.title })),
    ],
    [projects],
  );

  const roleFilterItems = useMemo(
    () => [
      { value: "__all__", label: "全部角色" },
      ...roles.map((r) => ({ value: r.id, label: r.name })),
    ],
    [roles],
  );

  const completeMutation = useMutation({
    mutationFn: (id: string) =>
      rpcCall("tasks.complete", { id, actor: "human" }, { mutate: true }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      toastManager.add({ title: "已确认完成任务", type: "success" });
    },
    onError: err => toastManager.add({ title: errorMessage(err), type: "error" }),
  });

  const cancelMutation = useMutation({
    mutationFn: (id: string) =>
      rpcCall("tasks.update", { id, status: "cancelled", actor: "human" }, { mutate: true }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
      toastManager.add({ title: "已取消任务", type: "info" });
    },
  });

  const hasFilters =
    Boolean(search.trim()) ||
    projectFilter !== "__all__" ||
    statusFilter !== "__all__" ||
    roleFilter !== "__all__";

  const tree = useMemo(
    () =>
      buildTaskTree(tasks, {
        search,
        projectId: projectFilter,
        status: statusFilter,
        roleId: roleFilter,
      }),
    [tasks, search, projectFilter, statusFilter, roleFilter],
  );

  const taskMap = useMemo(() => indexById(tasks), [tasks]);

  const progressByParentId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof computeChildProgress>>();
    for (const entry of tree.entries) {
      if (entry.progress) map.set(entry.task.id, entry.progress);
    }
    return map;
  }, [tree.entries]);

  const childrenByParentId = useMemo(() => {
    const map = new Map<string, Task[]>();
    for (const entry of tree.entries) {
      if (entry.children.length > 0) map.set(entry.task.id, entry.children);
    }
    return map;
  }, [tree.entries]);

  const matchedChildIdsByParent = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const entry of tree.entries) {
      if (entry.matchedChildIds.size > 0) map.set(entry.task.id, entry.matchedChildIds);
    }
    return map;
  }, [tree.entries]);

  const topLevelFilteredTasks = useMemo(() => tree.entries.map((e) => e.task), [tree.entries]);

  const filteredTasks = useMemo(() => {
    const q = search.trim().toLowerCase();
    return tasks.filter((t) => {
      if (projectFilter !== "__all__" && t.projectId !== projectFilter) return false;
      if (statusFilter !== "__all__" && t.status !== statusFilter) return false;
      if (roleFilter !== "__all__" && t.roleId !== roleFilter) return false;
      if (q) {
        const hitTitle = t.title.toLowerCase().includes(q);
        const hitNote = (t.note ?? "").toLowerCase().includes(q);
        const hitReq = (t.requestText ?? "").toLowerCase().includes(q);
        if (!hitTitle && !hitNote && !hitReq) return false;
      }
      return true;
    });
  }, [tasks, projectFilter, statusFilter, roleFilter, search]);

  const isParentExpanded = (id: string) =>
    expandedParentIds.has(id) || tree.autoExpandIds.has(id);

  const toggleParentExpand = (id: string) => {
    setExpandedParentIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const columns = useMemo<ColumnDef<Task>[]>(
    () => [
      {
        id: "status",
        header: "状态",
        accessorKey: "status",
        size: 108,
        cell: ({ row }) => {
          const meta = getTaskStatusMeta(row.original);
          return (
            <Badge size="sm" variant={meta.variant}>
              {meta.label}
            </Badge>
          );
        },
      },
      {
        id: "title",
        header: "任务",
        accessorKey: "title",
        cell: ({ row }) => {
          const t = row.original;
          const proj = projectMap.get(t.projectId);
          const isFailed = t.waitReason === "failed";
          const hasWatch = (t.activeWatchCount ?? 0) > 0;
          const kids = childrenByParentId.get(t.id) ?? [];
          const prog = progressByParentId.get(t.id);
          const blockerSummary = summarizeTaskBlockers(t);
          const expanded = kids.length > 0 && isParentExpanded(t.id);

          return (
            <div className="flex min-w-0 items-center gap-1.5">
              {kids.length > 0 ? (
                <button
                  type="button"
                  aria-label={expanded ? "收起子任务" : "展开子任务"}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleParentExpand(t.id);
                  }}
                  className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  {expanded ? (
                    <ChevronDown className="size-3.5" />
                  ) : (
                    <ChevronRight className="size-3.5" />
                  )}
                </button>
              ) : (
                <span className="w-5 shrink-0" aria-hidden="true" />
              )}
              <span className="truncate text-[13px] font-medium text-foreground">
                {t.title}
              </span>
              <AutonomyBadge task={t} />
              {prog ? (
                <Badge
                  size="sm"
                  variant={prog.allFinished ? "success" : "secondary"}
                  className="shrink-0 font-mono tabular-nums"
                >
                  {prog.inReview > 0 ? (
                    <span className="size-1.5 rounded-full bg-warning" />
                  ) : null}
                  <span>{prog.badgeText}</span>
                </Badge>
              ) : null}
              {blockerSummary.stageLabel ? (
                <Badge size="sm" variant="warning" className="shrink-0">
                  <Lock className="size-3" />
                  <span>{blockerSummary.stageLabel}</span>
                </Badge>
              ) : blockerSummary.manualLabel ? (
                <Badge size="sm" variant="warning" className="shrink-0">
                  <Link2 className="size-3" />
                  <span>{blockerSummary.manualLabel}</span>
                </Badge>
              ) : null}
              {!lockedProjectId && proj ? (
                <Badge size="sm" variant="outline" className="hidden shrink-0 md:inline-flex">
                  {proj.title}
                </Badge>
              ) : null}
              {isFailed && t.lastFailureSummary ? (
                <span className="hidden truncate text-xs text-destructive-foreground xl:inline">
                  {t.lastFailureSummary}
                </span>
              ) : hasWatch ? (
                <span className="hidden shrink-0 items-center gap-1 text-xs text-info-foreground lg:inline-flex">
                  <Radio className="size-3" />
                  <span className="font-mono tabular-nums">
                    {t.nextWatchAt ? formatCountdown(t.nextWatchAt) : "监听中"}
                  </span>
                </span>
              ) : null}
            </div>
          );
        },
      },
      {
        id: "role",
        header: "角色",
        accessorFn: (row) => (row.roleId ? (roleMap.get(row.roleId)?.name ?? row.roleId) : ""),
        size: 132,
        cell: ({ row }) => {
          const role = row.original.roleId ? roleMap.get(row.original.roleId) : null;
          return (
            <span className="truncate text-xs text-muted-foreground">
              {role?.name ?? "待派"}
            </span>
          );
        },
      },
      {
        id: "updatedAt",
        header: "更新",
        accessorKey: "updatedAt",
        size: 112,
        cell: ({ row }) => (
          <Tooltip>
            <TooltipTrigger
              render={
                <span className="font-mono text-xs tabular-nums text-muted-foreground" />
              }
            >
              {formatRelativeTime(row.original.updatedAt)}
            </TooltipTrigger>
            <TooltipPopup>{formatDateTime(row.original.updatedAt)}</TooltipPopup>
          </Tooltip>
        ),
      },
      {
        id: "actions",
        header: "操作",
        enableSorting: false,
        size: 116,
        cell: ({ row }) => {
          const t = row.original;
          return (
            <div
              className="flex items-center justify-end gap-1"
              onClick={(e) => e.stopPropagation()}
            >
              {t.status === "in_review" ? (
                <Button
                  variant="outline"
                  size="xs"
                  loading={completeMutation.isPending && completeMutation.variables === t.id}
                  onClick={() => completeMutation.mutate(t.id)}
                >
                  <CheckCircle2 />
                  <span>确认完成</span>
                </Button>
              ) : null}
              <Menu>
                <MenuTrigger
                  render={<Button variant="ghost" size="icon-xs" aria-label="任务操作" />}
                >
                  <MoreHorizontal />
                </MenuTrigger>
                <MenuPopup align="end">
                  <MenuItem onClick={() => setSelectedTaskId(t.id)}>
                    查看详情与 Trace
                  </MenuItem>
                  <MenuItem
                    onClick={() =>
                      void navigate({ to: "/tasks/$taskId", params: { taskId: t.id } })
                    }
                  >
                    <ExternalLink />
                    <span>独立页打开</span>
                  </MenuItem>
                  {t.docUri ? (
                    <MenuItem
                      onClick={() => void navigate({ to: "/docs", search: { uri: t.docUri } })}
                    >
                      打开任务文档
                    </MenuItem>
                  ) : null}
                  {t.status !== "cancelled" && t.status !== "done" ? (
                    <>
                      <MenuSeparator />
                      <MenuItem
                        variant="destructive"
                        onClick={() => cancelMutation.mutate(t.id)}
                      >
                        <Trash2 />
                        <span>取消任务</span>
                      </MenuItem>
                    </>
                  ) : null}
                </MenuPopup>
              </Menu>
            </div>
          );
        },
      },
    ],
    [
      projectMap,
      roleMap,
      lockedProjectId,
      completeMutation,
      cancelMutation,
      navigate,
      childrenByParentId,
      progressByParentId,
      expandedParentIds,
      tree.autoExpandIds,
    ],
  );

  const table = useReactTable({
    data: topLevelFilteredTasks,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });

  // 严格 4 列看板：todo / doing / waiting+in_review / done（默认隐藏子任务防刷屏）
  const boardSourceTasks = useMemo(
    () =>
      showSubtasksOnBoard
        ? filteredTasks
        : filteredTasks.filter((t) => !t.parentTaskId),
    [filteredTasks, showSubtasksOnBoard],
  );

  const boardColumns = useMemo(
    () => [
      { key: "todo", title: "待办", items: boardSourceTasks.filter((t) => t.status === "todo") },
      { key: "doing", title: "执行中", items: boardSourceTasks.filter((t) => t.status === "doing") },
      {
        key: "wait_review",
        title: "等待与待审",
        items: boardSourceTasks.filter((t) => t.status === "waiting" || t.status === "in_review"),
      },
      { key: "done", title: "已完成", items: boardSourceTasks.filter((t) => t.status === "done") },
    ],
    [boardSourceTasks],
  );

  const handleOpenDoc = (uri: string) => {
    setSelectedTaskId(null);
    void navigate({ to: "/docs", search: { uri } });
  };

  return {
    lockedProjectId, viewMode, setViewMode, search, setSearch, projectFilter, setProjectFilter,
    statusFilter, setStatusFilter, roleFilter, setRoleFilter, createOpen, setCreateOpen,
    selectedTaskId, setSelectedTaskId, showSubtasksOnBoard, setShowSubtasksOnBoard, tasksQuery,
    projects, roles, projectFilterItems, roleFilterItems, hasFilters, filteredTasks, handleOpenDoc,
    list: {
      navigate, setSelectedTaskId, roleMap, completeMutation, childrenByParentId,
      matchedChildIdsByParent, isParentExpanded, table,
    },
    board: {
      setSelectedTaskId, projectMap, roleMap, completeMutation, taskMap, progressByParentId,
      boardColumns,
    },
  };
}
