// 任务台账页（Coss UI Table + @tanstack/react-table + 4 列看板 + 右侧 Sheet 详情）
import type { AgentRole, Project, Task } from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  type ColumnDef,
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  type SortingState,
  useReactTable,
} from "@tanstack/react-table";
import {
  ArrowUpDown,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Link2,
  Lock,
  MoreHorizontal,
  Plus,
  Radio,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { Fragment, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardPanel } from "@/components/ui/card";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Frame, FramePanel } from "@/components/ui/frame";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@/components/ui/menu";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetHeader, SheetPanel, SheetPopup, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { toastManager } from "@/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { CreateTaskDialog } from "../components/CreateTaskDialog.tsx";
import { TaskDetailView } from "../components/TaskDetailView.tsx";
import {
  formatCountdown,
  formatDateTime,
  formatRelativeTime,
  getTaskStatusMeta,
} from "../lib/format.ts";
import { api, qk } from "../lib/query.ts";
import { rpcCall } from "../lib/rpc.ts";
import {
  buildTaskTree,
  computeChildProgress,
  summarizeTaskBlockers,
} from "../lib/workflows-view.ts";

export interface TasksPageProps {
  lockedProjectId?: string;
}

const STATUS_FILTER_ITEMS = [
  { value: "__all__", label: "全部状态" },
  { value: "todo", label: "待办" },
  { value: "doing", label: "执行中" },
  { value: "waiting", label: "等待中" },
  { value: "in_review", label: "待审" },
  { value: "done", label: "已完成" },
  { value: "cancelled", label: "已取消" },
];

export function TasksPage({ lockedProjectId }: TasksPageProps) {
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

  const projectMap = useMemo(() => {
    const map = new Map<string, Project>();
    for (const p of projects) map.set(p.id, p);
    return map;
  }, [projects]);

  const roleMap = useMemo(() => {
    const map = new Map<string, AgentRole>();
    for (const r of roles) map.set(r.id, r);
    return map;
  }, [roles]);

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

  const taskMap = useMemo(() => {
    const map = new Map<string, Task>();
    for (const t of tasks) map.set(t.id, t);
    return map;
  }, [tasks]);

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

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* 顶栏 44px 齐平 */}
      {!lockedProjectId ? (
        <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-4 sm:px-5">
          <div className="flex items-center gap-2">
            <h1 className="text-sm font-semibold tracking-tight text-foreground">任务</h1>
            <Badge variant="secondary" size="sm" className="font-mono tabular-nums">
              {filteredTasks.length}
            </Badge>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <SegmentedControl size="sm">
              <SegmentedControlItem
                aria-pressed={viewMode === "list"}
                data-pressed={viewMode === "list" ? "" : undefined}
                onClick={() => setViewMode("list")}
              >
                列表
              </SegmentedControlItem>
              <SegmentedControlItem
                aria-pressed={viewMode === "board"}
                data-pressed={viewMode === "board" ? "" : undefined}
                onClick={() => setViewMode("board")}
              >
                看板
              </SegmentedControlItem>
            </SegmentedControl>
            <Button size="sm" onClick={() => setCreateOpen(true)}>
              <Plus />
              <span>新建任务</span>
            </Button>
          </div>
        </header>
      ) : null}

      {/* 紧凑单行筛选条 */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2 sm:px-5">
        <div className="w-full sm:w-56">
          <InputGroup className="h-7">
            <InputGroupAddon align="inline-start">
              <Search className="size-3.5 text-muted-foreground" />
            </InputGroupAddon>
            <InputGroupInput
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索任务标题或备注…"
              aria-label="搜索任务"
              className="h-7 text-xs"
            />
          </InputGroup>
        </div>

        {!lockedProjectId ? (
          <div className="w-36 shrink-0">
            <Select
              items={projectFilterItems}
              value={projectFilter}
              onValueChange={(v) => {
                if (v) setProjectFilter(v);
              }}
            >
              <SelectTrigger size="sm" aria-label="按项目筛选" className="min-w-0">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {projectFilterItems.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        ) : null}

        <div className="w-28 shrink-0">
          <Select
            items={STATUS_FILTER_ITEMS}
            value={statusFilter}
            onValueChange={(v) => {
              if (v) setStatusFilter(v);
            }}
          >
            <SelectTrigger size="sm" aria-label="按状态筛选" className="min-w-0">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {STATUS_FILTER_ITEMS.map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>

        <div className="w-32 shrink-0">
          <Select
            items={roleFilterItems}
            value={roleFilter}
            onValueChange={(v) => {
              if (v) setRoleFilter(v);
            }}
          >
            <SelectTrigger size="sm" aria-label="按角色筛选" className="min-w-0">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {roleFilterItems.map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>

        {viewMode === "board" ? (
          <label className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
            <Switch
              checked={showSubtasksOnBoard}
              aria-label="在看板显示子任务"
              onCheckedChange={setShowSubtasksOnBoard}
            />
            <span>显示子任务</span>
          </label>
        ) : null}

        {hasFilters ? (
          <Button
            variant="ghost"
            size="xs"
            onClick={() => {
              setSearch("");
              setProjectFilter("__all__");
              setStatusFilter("__all__");
              setRoleFilter("__all__");
            }}
          >
            <X />
            <span>清除筛选</span>
          </Button>
        ) : null}

        {lockedProjectId ? (
          <div className="ms-auto flex items-center gap-2">
            <SegmentedControl size="sm">
              <SegmentedControlItem
                aria-pressed={viewMode === "list"}
                data-pressed={viewMode === "list" ? "" : undefined}
                onClick={() => setViewMode("list")}
              >
                列表
              </SegmentedControlItem>
              <SegmentedControlItem
                aria-pressed={viewMode === "board"}
                data-pressed={viewMode === "board" ? "" : undefined}
                onClick={() => setViewMode("board")}
              >
                看板
              </SegmentedControlItem>
            </SegmentedControl>
          </div>
        ) : null}
      </div>

      {/* 内容区 */}
      <div className="pipa-scroll-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
        {tasksQuery.isLoading ? (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full" />
          </div>
        ) : filteredTasks.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>当前筛选下暂无任务</EmptyTitle>
              <EmptyDescription>
                你可以新建任务并交由项目主管自动派活，或清除筛选查看全部记录。
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              {viewMode === "board" ? (
          <label className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
            <Switch
              checked={showSubtasksOnBoard}
              aria-label="在看板显示子任务"
              onCheckedChange={setShowSubtasksOnBoard}
            />
            <span>显示子任务</span>
          </label>
        ) : null}

        {hasFilters ? (
                <Button
                  variant="outline"
                  onClick={() => {
                    setSearch("");
                    setProjectFilter("__all__");
                    setStatusFilter("__all__");
                    setRoleFilter("__all__");
                  }}
                >
                  清除筛选
                </Button>
              ) : (
                <Button onClick={() => setCreateOpen(true)}>
                  <Plus />
                  <span>新建任务</span>
                </Button>
              )}
            </EmptyContent>
          </Empty>
        ) : viewMode === "list" ? (
          <Frame>
            <FramePanel className="overflow-x-auto p-0">
              <Table className="min-w-[680px]">
                <TableHeader>
                  {table.getHeaderGroups().map((hg) => (
                    <TableRow key={hg.id}>
                      {hg.headers.map((header) => (
                        <TableHead
                          key={header.id}
                          className={cn(
                            header.id === "status" && "w-[108px]",
                            header.id === "role" && "w-[132px]",
                            header.id === "updatedAt" && "w-[112px] text-right",
                            header.id === "actions" && "w-[120px] text-right",
                          )}
                        >
                          {header.column.getCanSort() ? (
                            <button
                              type="button"
                              onClick={header.column.getToggleSortingHandler()}
                              className="inline-flex cursor-pointer items-center gap-1 hover:text-foreground"
                            >
                              {flexRender(header.column.columnDef.header, header.getContext())}
                              <ArrowUpDown className="size-3 opacity-60" />
                            </button>
                          ) : (
                            flexRender(header.column.columnDef.header, header.getContext())
                          )}
                        </TableHead>
                      ))}
                    </TableRow>
                  ))}
                </TableHeader>
                <TableBody>
                  {table.getRowModel().rows.map((row) => {
                    const kids = childrenByParentId.get(row.original.id) ?? [];
                    const expanded = kids.length > 0 && isParentExpanded(row.original.id);
                    const matchedKids = matchedChildIdsByParent.get(row.original.id);

                    return (
                      <Fragment key={row.id}>
                        <TableRow
                          onClick={() => setSelectedTaskId(row.original.id)}
                          className="h-10 cursor-pointer"
                        >
                          {row.getVisibleCells().map((cell) => (
                            <TableCell
                              key={cell.id}
                              className={cn(
                                "py-1.5",
                                cell.column.id === "title" && "max-w-[440px]",
                                cell.column.id === "updatedAt" && "text-right whitespace-nowrap",
                                cell.column.id === "actions" && "text-right whitespace-nowrap",
                              )}
                            >
                              {flexRender(cell.column.columnDef.cell, cell.getContext())}
                            </TableCell>
                          ))}
                        </TableRow>
                        {expanded
                          ? kids.map((child) => {
                              const cm = getTaskStatusMeta(child);
                              const cRole = child.roleId ? roleMap.get(child.roleId) : null;
                              const cBlock = summarizeTaskBlockers(child);
                              const isMatched = matchedKids?.has(child.id);
                              return (
                                <TableRow
                                  key={child.id}
                                  onClick={() => setSelectedTaskId(child.id)}
                                  className={cn(
                                    "h-9 cursor-pointer bg-muted/20 hover:bg-accent/40",
                                    isMatched && "bg-info/6",
                                  )}
                                >
                                  <TableCell className="py-1">
                                    <Badge size="sm" variant={cm.variant}>
                                      {cm.label}
                                    </Badge>
                                  </TableCell>
                                  <TableCell className="max-w-[440px] py-1">
                                    <div className="flex min-w-0 items-center gap-1.5 border-l border-border pl-4 ml-2.5">
                                      {typeof child.stage === "number" ? (
                                        <Badge
                                          size="sm"
                                          variant="outline"
                                          className="shrink-0 font-mono"
                                        >
                                          S{child.stage}
                                        </Badge>
                                      ) : null}
                                      <span className="truncate text-[13px] text-foreground">
                                        {child.title}
                                      </span>
                                      {cBlock.stageLabel ? (
                                        <Tooltip>
                                          <TooltipTrigger
                                            render={
                                              <Badge size="sm" variant="warning" className="shrink-0">
                                                <Lock className="size-3" />
                                                <span>{cBlock.stageLabel}</span>
                                              </Badge>
                                            }
                                          />
                                          <TooltipPopup>
                                            {cBlock.stageBlockers.map((b) => b.title).join(" · ")}
                                          </TooltipPopup>
                                        </Tooltip>
                                      ) : cBlock.manualLabel ? (
                                        <Badge size="sm" variant="warning" className="shrink-0">
                                          <Link2 className="size-3" />
                                          <span>{cBlock.manualLabel}</span>
                                        </Badge>
                                      ) : null}
                                      {child.requiresHumanReview ? (
                                        <Badge size="sm" variant="outline" className="shrink-0">
                                          <ShieldCheck className="size-3" />
                                          <span>人工卡点</span>
                                        </Badge>
                                      ) : null}
                                    </div>
                                  </TableCell>
                                  <TableCell className="py-1">
                                    <span className="truncate text-xs text-muted-foreground">
                                      {cRole?.name ?? "待派"}
                                    </span>
                                  </TableCell>
                                  <TableCell className="py-1 text-right whitespace-nowrap">
                                    <span className="font-mono text-xs tabular-nums text-muted-foreground">
                                      {formatRelativeTime(child.updatedAt)}
                                    </span>
                                  </TableCell>
                                  <TableCell
                                    className="py-1 text-right whitespace-nowrap"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    <div className="flex items-center justify-end gap-1">
                                      {child.status === "in_review" ? (
                                        <Button
                                          variant={child.requiresHumanReview ? "default" : "outline"}
                                          size="xs"
                                          loading={
                                            completeMutation.isPending &&
                                            completeMutation.variables === child.id
                                          }
                                          onClick={() => completeMutation.mutate(child.id)}
                                        >
                                          <CheckCircle2 />
                                          <span>确认完成</span>
                                        </Button>
                                      ) : null}
                                      <Menu>
                                        <MenuTrigger
                                          render={
                                            <Button variant="ghost" size="icon-xs" aria-label="子任务操作" />
                                          }
                                        >
                                          <MoreHorizontal />
                                        </MenuTrigger>
                                        <MenuPopup align="end">
                                          <MenuItem onClick={() => setSelectedTaskId(child.id)}>
                                            查看详情与 Trace
                                          </MenuItem>
                                          <MenuItem
                                            onClick={() =>
                                              void navigate({
                                                to: "/tasks/$taskId",
                                                params: { taskId: child.id },
                                              })
                                            }
                                          >
                                            <ExternalLink />
                                            <span>独立页打开</span>
                                          </MenuItem>
                                        </MenuPopup>
                                      </Menu>
                                    </div>
                                  </TableCell>
                                </TableRow>
                              );
                            })
                          : null}
                      </Fragment>
                    );
                  })}
                </TableBody>
              </Table>
            </FramePanel>
          </Frame>
        ) : (
          <div className="pipa-scroll-thin overflow-x-auto pb-2">
            <div className="flex min-w-[1160px] gap-3">
              {boardColumns.map((col) => (
                <Frame key={col.key} className="min-w-[280px] flex-1 bg-muted/50 p-2">
                  <div className="mb-2 flex items-center justify-between px-1.5 pt-0.5">
                    <span className="text-xs font-medium text-muted-foreground">{col.title}</span>
                    <Badge size="sm" variant="secondary" className="font-mono tabular-nums">
                      {col.items.length}
                    </Badge>
                  </div>
                  <div className="flex flex-col gap-2">
                    {col.items.map((t) => {
                      const sm = getTaskStatusMeta(t);
                      const proj = projectMap.get(t.projectId);
                      const role = t.roleId ? roleMap.get(t.roleId) : null;
                      const prog = progressByParentId.get(t.id);
                      const parent = t.parentTaskId ? taskMap.get(t.parentTaskId) : null;
                      return (
                        <Card
                          key={t.id}
                          onClick={() => setSelectedTaskId(t.id)}
                          className="cursor-pointer gap-2 py-2.5 transition-colors hover:border-input"
                        >
                          <CardPanel className="flex flex-col gap-1.5 py-0">
                            {parent ? (
                              <div className="truncate text-[11px] text-muted-foreground">
                                ↳ {parent.title}
                                {typeof t.stage === "number" ? ` · S${t.stage}` : ""}
                              </div>
                            ) : null}
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-[11px] text-muted-foreground">
                                {proj?.title ?? t.projectId}
                              </span>
                              <Badge size="sm" variant={sm.variant}>
                                {sm.label}
                              </Badge>
                            </div>
                            <div className="line-clamp-2 text-[13px] font-medium text-foreground">
                              {t.title}
                            </div>
                            {prog ? (
                              <div className="flex flex-col gap-1 pt-0.5">
                                <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
                                  <div
                                    className="h-full rounded-full bg-foreground/70 transition-all"
                                    style={{
                                      width: `${prog.total > 0 ? Math.round((prog.done / prog.total) * 100) : 0}%`,
                                    }}
                                  />
                                </div>
                                <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                                  {prog.badgeText}
                                </span>
                              </div>
                            ) : null}
                            <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                              <span className="truncate">{role?.name ?? "待派"}</span>
                              <span className="shrink-0 font-mono tabular-nums">
                                {formatRelativeTime(t.updatedAt)}
                              </span>
                            </div>
                            {t.status === "in_review" ? (
                              <Button
                                variant="outline"
                                size="xs"
                                className="mt-1 w-full"
                                loading={
                                  completeMutation.isPending && completeMutation.variables === t.id
                                }
                                onClick={(e) => {
                                  e.stopPropagation();
                                  completeMutation.mutate(t.id);
                                }}
                              >
                                <CheckCircle2 />
                                <span>确认完成</span>
                              </Button>
                            ) : null}
                          </CardPanel>
                        </Card>
                      );
                    })}
                  </div>
                </Frame>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* 右侧详情 Sheet（宽抽屉 sm:max-w-3xl 舒展呈现分阶段流水线与唤醒规则） */}
      <Sheet open={Boolean(selectedTaskId)} onOpenChange={(o) => !o && setSelectedTaskId(null)}>
        <SheetPopup side="right" className="w-full sm:max-w-3xl">
          <SheetHeader className="border-b border-border pb-3">
            <SheetTitle>任务详情与执行轨迹</SheetTitle>
          </SheetHeader>
          <SheetPanel className="pt-4">
            {selectedTaskId ? (
              <TaskDetailView
                taskId={selectedTaskId}
                projects={projects}
                roles={roles}
                inDrawer
                onOpenDoc={handleOpenDoc}
                onCloseDrawer={() => setSelectedTaskId(null)}
                onSelectTask={(nextId) => setSelectedTaskId(nextId)}
              />
            ) : null}
          </SheetPanel>
        </SheetPopup>
      </Sheet>

      <CreateTaskDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        projects={projects}
        roles={roles}
        defaultProjectId={lockedProjectId}
        onCreated={(task) => setSelectedTaskId(task.id)}
      />
    </div>
  );
}
