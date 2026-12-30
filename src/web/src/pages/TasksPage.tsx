// 任务台账页（/tasks 与 /projects/$projectId/tasks 复用）
// - 列表视图采用 @tanstack/react-table 驱动排序与列模型
// - 4 列看板视图容器内横向滚动，不撑破整页
// - 筛选栏使用 UIArc SearchField + FilterToolbar（零原生 <select>）
// - 行尾防挤占铁律：仅 in_review 显露「确认完成」，其余操作收进 DropdownMenu
import type { AgentRole, Project, Task } from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type ColumnDef,
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  type SortingState,
  useReactTable,
} from "@tanstack/react-table";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowUpDown,
  CheckCircle2,
  ExternalLink,
  Plus,
  Radio,
  Trash2,
} from "lucide-react";
import { useMemo, useState } from "react";
import { CreateTaskDialog } from "../components/CreateTaskDialog.tsx";
import { TaskDetailView } from "../components/TaskDetailView.tsx";
import { Badge } from "../components/arc/badge/badge.tsx";
import { Button } from "../components/arc/button/button.tsx";
import { Drawer, DrawerContent, useDrawerItem } from "../components/arc/drawer/drawer.tsx";
import { DropdownMenu } from "../components/arc/dropdown-menu/dropdown-menu.tsx";
import { EmptyState } from "../components/arc/empty-state/empty-state.tsx";
import {
  type FilterChip,
  type FilterField,
  FilterToolbar,
} from "../components/arc/filter-toolbar/filter-toolbar.tsx";
import { SearchField } from "../components/arc/search-field/search-field.tsx";
import SegmentedControl from "../components/arc/segmented-control/segmented-control.tsx";
import { Skeleton } from "../components/arc/skeleton/skeleton.tsx";
import { Tooltip } from "../components/arc/tooltip/tooltip.tsx";
import {
  formatCountdown,
  formatDateTime,
  formatRelativeTime,
  getTaskStatusMeta,
} from "../lib/format.ts";
import { api, qk } from "../lib/query.ts";
import { rpcCall } from "../lib/rpc.ts";

export interface TasksPageProps {
  /** 若传入则锁定该项目作用域 */
  lockedProjectId?: string;
}

export function TasksPage({ lockedProjectId }: TasksPageProps) {
  const navigate = useNavigate();
  const qc = useQueryClient();

  const [scope, setScope] = useState<"active" | "done" | "all">("active");
  const [viewMode, setViewMode] = useState<"list" | "board">("list");
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<FilterChip[]>([]);
  const [sorting, setSorting] = useState<SortingState>([{ id: "updatedAt", desc: true }]);
  const [createOpen, setCreateOpen] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const drawerTaskId = useDrawerItem(selectedTaskId);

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

  const completeMutation = useMutation({
    mutationFn: (id: string) =>
      rpcCall("tasks.complete", { id, actor: "human" }, { mutate: true }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
    },
  });

  const cancelMutation = useMutation({
    mutationFn: (id: string) =>
      rpcCall("tasks.update", { id, status: "cancelled", actor: "human" }, { mutate: true }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.tasksAll() });
      void qc.invalidateQueries({ queryKey: qk.now() });
    },
  });

  const filterFields = useMemo<FilterField[]>(() => {
    const fields: FilterField[] = [
      {
        id: "status",
        label: "状态",
        options: ["待办", "执行中", "等待中", "待审", "已完成", "已取消"],
      },
      {
        id: "role",
        label: "负责角色",
        options: roles.map((r) => r.name),
      },
    ];
    if (!lockedProjectId && projects.length > 0) {
      fields.unshift({
        id: "project",
        label: "项目",
        options: projects.map((p) => p.title),
      });
    }
    return fields;
  }, [lockedProjectId, projects, roles]);

  const statusLabelToKey: Record<string, Task["status"]> = {
    待办: "todo",
    执行中: "doing",
    等待中: "waiting",
    待审: "in_review",
    已完成: "done",
    已取消: "cancelled",
  };

  const filteredTasks = useMemo(() => {
    const q = search.trim().toLowerCase();
    return tasks.filter((t) => {
      if (scope === "active" && (t.status === "done" || t.status === "cancelled")) return false;
      if (scope === "done" && t.status !== "done") return false;
      if (q) {
        const hitTitle = t.title.toLowerCase().includes(q);
        const hitNote = (t.note ?? "").toLowerCase().includes(q);
        const hitReq = (t.requestText ?? "").toLowerCase().includes(q);
        if (!hitTitle && !hitNote && !hitReq) return false;
      }
      for (const chip of filters) {
        if (chip.id === "status" && chip.value && t.status !== statusLabelToKey[chip.value]) return false;
        if (chip.id === "project" && chip.value) {
          const p = projectMap.get(t.projectId);
          if (p?.title !== chip.value) return false;
        }
        if (chip.id === "role" && chip.value) {
          const r = t.roleId ? roleMap.get(t.roleId) : null;
          if (r?.name !== chip.value) return false;
        }
      }
      return true;
    });
  }, [tasks, scope, search, filters, projectMap, roleMap]);

  const columns = useMemo<ColumnDef<Task>[]>(
    () => [
      {
        id: "status",
        header: "状态",
        accessorKey: "status",
        cell: ({ row }) => {
          const meta = getTaskStatusMeta(row.original);
          return (
            <Badge size="sm" tone={meta.tone} dot>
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
          const isFailed = t.waitReason === "failed";
          const hasWatch = (t.activeWatchCount ?? 0) > 0;
          return (
            <button
              type="button"
              onClick={() => setSelectedTaskId(t.id)}
              className="block w-full min-w-0 cursor-pointer text-left"
            >
              <div className="truncate text-sm font-medium text-[var(--foreground)] hover:underline">
                {t.title}
              </div>
              {isFailed && t.lastFailureSummary ? (
                <div className="truncate text-xs text-[var(--danger)]">{t.lastFailureSummary}</div>
              ) : hasWatch ? (
                <div className="inline-flex items-center gap-1 text-xs text-[var(--info)]">
                  <Radio className="h-3 w-3 shrink-0" />
                  <span className="pipa-num">
                    监听中{t.nextWatchAt ? ` · ${formatCountdown(t.nextWatchAt)}` : ""}
                  </span>
                </div>
              ) : t.note ? (
                <div className="truncate text-xs text-[var(--text-muted)]">{t.note}</div>
              ) : null}
            </button>
          );
        },
      },
      {
        id: "owner",
        header: "项目与角色",
        accessorFn: (row) => `${projectMap.get(row.projectId)?.title ?? ""} ${row.roleId ?? ""}`,
        cell: ({ row }) => {
          const t = row.original;
          const proj = projectMap.get(t.projectId);
          const role = t.roleId ? roleMap.get(t.roleId) : null;
          return (
            <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
              {!lockedProjectId && proj ? (
                <span className="truncate max-w-[120px] text-[var(--text-secondary)]">
                  {proj.title}
                </span>
              ) : null}
              <Badge size="sm" tone="neutral">
                {role?.name ?? "待派"}
              </Badge>
            </div>
          );
        },
      },
      {
        id: "updatedAt",
        header: "更新时间",
        accessorKey: "updatedAt",
        cell: ({ row }) => (
          <Tooltip content={formatDateTime(row.original.updatedAt)}>
            <span className="pipa-num text-xs text-[var(--text-muted)]">
              {formatRelativeTime(row.original.updatedAt)}
            </span>
          </Tooltip>
        ),
      },
      {
        id: "actions",
        header: "操作",
        enableSorting: false,
        cell: ({ row }) => {
          const t = row.original;
          return (
            <div className="flex items-center justify-end gap-1.5">
              {t.status === "in_review" ? (
                <Button
                  variant="secondary"
                  size="sm"
                  loading={completeMutation.isPending && completeMutation.variables === t.id}
                  onClick={() => completeMutation.mutate(t.id)}
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  <span>确认完成</span>
                </Button>
              ) : null}
              <DropdownMenu
                label="更多"
                items={[
                  {
                    label: "查看详情与 Trace",
                    onSelect: () => setSelectedTaskId(t.id),
                  },
                  {
                    label: "独立页打开",
                    icon: <ExternalLink className="h-3.5 w-3.5" />,
                    onSelect: () => void navigate({ to: "/tasks/$taskId", params: { taskId: t.id } }),
                  },
                  ...(t.status !== "cancelled" && t.status !== "done"
                    ? [
                        {
                          label: "取消任务",
                          icon: <Trash2 className="h-3.5 w-3.5" />,
                          destructive: true,
                          separatorBefore: true,
                          onSelect: () => cancelMutation.mutate(t.id),
                        },
                      ]
                    : []),
                ]}
              />
            </div>
          );
        },
      },
    ],
    [projectMap, roleMap, lockedProjectId, completeMutation, cancelMutation, navigate],
  );

  const table = useReactTable({
    data: filteredTasks,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });

  const boardColumns = useMemo(
    () => [
      { key: "todo", title: "待办", items: filteredTasks.filter((t) => t.status === "todo") },
      {
        key: "active",
        title: "执行中 · 等待",
        items: filteredTasks.filter((t) => t.status === "doing" || t.status === "waiting"),
      },
      {
        key: "in_review",
        title: "待审",
        items: filteredTasks.filter((t) => t.status === "in_review"),
      },
      { key: "done", title: "已完成", items: filteredTasks.filter((t) => t.status === "done") },
    ],
    [filteredTasks],
  );

  const handleOpenDoc = (uri: string) => {
    setSelectedTaskId(null);
    void navigate({ to: "/docs", search: { uri } });
  };

  return (
    <div className="h-full overflow-y-auto pipa-scroll-thin">
      <div className={`mx-auto space-y-4 px-4 py-5 sm:px-6 ${lockedProjectId ? "max-w-[1160px]" : "max-w-[1240px]"}`}>
        {/* 页头 */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            {!lockedProjectId ? (
              <h1 className="font-[var(--font-display)] text-xl font-medium text-[var(--foreground)]">
                任务台账
              </h1>
            ) : null}
            <SegmentedControl
              label="任务范围"
              options={[
                { value: "active", label: "活跃" },
                { value: "done", label: "已完成" },
                { value: "all", label: "全部" },
              ]}
              value={scope}
              onValueChange={(v) => setScope(v as "active" | "done" | "all")}
            />
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <SegmentedControl
              label="任务视图"
              options={[
                { value: "list", label: "列表" },
                { value: "board", label: "看板" },
              ]}
              value={viewMode}
              onValueChange={(v) => setViewMode(v as "list" | "board")}
            />
            {!lockedProjectId ? (
              <Button variant="primary" size="sm" onClick={() => setCreateOpen(true)}>
                <Plus className="h-3.5 w-3.5" />
                <span>新建任务</span>
              </Button>
            ) : null}
          </div>
        </div>

        {/* 检索与多维筛选 */}
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="w-full sm:w-[260px]">
            <SearchField
              label="搜索任务"
              value={search}
              onValueChange={setSearch}
              placeholder="搜索标题或备注…"
            />
          </div>
          <div className="min-w-0 flex-1">
            <FilterToolbar
              filters={filters}
              onRemove={(id) => setFilters((prev) => prev.filter((f) => f.id !== id))}
              onClearAll={() => setFilters([])}
              addFilter={{
                label: "添加筛选",
                fields: filterFields,
                onAdd: (chip) => {
                  setFilters((prev) => [
                    ...prev.filter((f) => f.id !== chip.id),
                    chip,
                  ]);
                },
              }}
            />
          </div>
        </div>

        {/* 内容区 */}
        {tasksQuery.isLoading ? (
          <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5">
            <Skeleton lines={6} />
          </div>
        ) : filteredTasks.length === 0 ? (
          <EmptyState
            title="当前筛选下暂无任务"
            description="你可以新建任务并交由项目主管自动派活，或清空筛选查看全部记录。"
            action={
              filters.length > 0 || search ? (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setFilters([]);
                    setSearch("");
                  }}
                >
                  清空筛选
                </Button>
              ) : (
                <Button variant="primary" onClick={() => setCreateOpen(true)}>
                  <Plus className="h-4 w-4" />
                  <span>新建任务</span>
                </Button>
              )
            }
          />
        ) : viewMode === "list" ? (
          <div className="overflow-x-auto rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
            <table className="w-full min-w-[680px] border-collapse text-left">
              <thead>
                {table.getHeaderGroups().map((hg) => (
                  <tr
                    key={hg.id}
                    className="border-b border-[var(--border)] bg-[var(--surface-muted)]"
                  >
                    {hg.headers.map((header) => (
                      <th
                        key={header.id}
                        className={`px-4 py-2.5 text-xs font-medium text-[var(--text-secondary)] ${
                          header.id === "actions" || header.id === "updatedAt" ? "text-right" : ""
                        }`}
                      >
                        {header.column.getCanSort() ? (
                          <button
                            type="button"
                            onClick={header.column.getToggleSortingHandler()}
                            className="inline-flex cursor-pointer items-center gap-1 hover:text-[var(--foreground)]"
                          >
                            {flexRender(header.column.columnDef.header, header.getContext())}
                            <ArrowUpDown className="h-3 w-3 opacity-60" />
                          </button>
                        ) : (
                          flexRender(header.column.columnDef.header, header.getContext())
                        )}
                      </th>
                    ))}
                  </tr>
                ))}
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {table.getRowModel().rows.map((row) => (
                  <tr
                    key={row.id}
                    className="transition-colors hover:bg-[var(--surface-muted)]/50"
                  >
                    {row.getVisibleCells().map((cell) => (
                      <td
                        key={cell.id}
                        className={`px-4 py-3 align-middle ${
                          cell.column.id === "title" ? "max-w-[420px]" : ""
                        } ${cell.column.id === "updatedAt" ? "text-right whitespace-nowrap" : ""} ${
                          cell.column.id === "actions" ? "text-right whitespace-nowrap" : ""
                        }`}
                      >
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="overflow-x-auto pb-2">
            <div className="grid min-w-[1060px] grid-cols-4 gap-4">
              {boardColumns.map((col) => (
                <div
                  key={col.key}
                  className="flex flex-col gap-2.5 rounded-2xl border border-[var(--border)] bg-[var(--surface-muted)]/50 p-3"
                >
                  <div className="flex items-center justify-between px-1">
                    <span className="text-xs font-medium text-[var(--text-secondary)]">
                      {col.title}
                    </span>
                    <Badge size="sm" tone="neutral">
                      <span className="pipa-num">{col.items.length}</span>
                    </Badge>
                  </div>
                  <div className="space-y-2.5">
                    {col.items.map((t) => {
                      const sm = getTaskStatusMeta(t);
                      const proj = projectMap.get(t.projectId);
                      const role = t.roleId ? roleMap.get(t.roleId) : null;
                      return (
                        <article
                          key={t.id}
                          className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 space-y-2 transition-colors hover:border-[var(--border-strong)]"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-xs text-[var(--text-muted)]">
                              {proj?.title ?? t.projectId}
                            </span>
                            <Badge size="sm" tone={sm.tone} dot>
                              {sm.label}
                            </Badge>
                          </div>
                          <button
                            type="button"
                            onClick={() => setSelectedTaskId(t.id)}
                            className="line-clamp-2 w-full cursor-pointer text-left text-sm font-medium text-[var(--foreground)] hover:underline"
                          >
                            {t.title}
                          </button>
                          <div className="flex items-center justify-between gap-2 text-xs text-[var(--text-muted)]">
                            <span className="truncate">{role?.name ?? "待派"}</span>
                            <span className="pipa-num shrink-0">
                              {formatRelativeTime(t.updatedAt)}
                            </span>
                          </div>
                          {t.status === "in_review" ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              className="w-full"
                              loading={completeMutation.isPending && completeMutation.variables === t.id}
                              onClick={() => completeMutation.mutate(t.id)}
                            >
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              <span>确认完成</span>
                            </Button>
                          ) : null}
                        </article>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* 右侧任务详情宽抽屉 */}
      <Drawer open={Boolean(selectedTaskId)} onOpenChange={(o) => !o && setSelectedTaskId(null)}>
        <DrawerContent
          title="任务详情与执行轨迹"
          side="right"
          className="w-full sm:max-w-[720px]"
        >
          {drawerTaskId ? (
            <div className="h-full overflow-y-auto px-1 pb-6 pipa-scroll-thin">
              <TaskDetailView
                taskId={drawerTaskId}
                projects={projects}
                roles={roles}
                inDrawer
                onOpenDoc={handleOpenDoc}
                onCloseDrawer={() => setSelectedTaskId(null)}
              />
            </div>
          ) : null}
        </DrawerContent>
      </Drawer>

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
