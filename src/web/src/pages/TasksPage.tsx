import { Plus, Search, X } from "lucide-react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group.tsx";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control.tsx";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Sheet, SheetHeader, SheetPanel, SheetPopup, SheetTitle } from "@/components/ui/sheet.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { CreateTaskDialog } from "../components/CreateTaskDialog.tsx";
import { TaskDetailView } from "../components/TaskDetailView.tsx";
import { useTasks, type TasksPageProps } from "./tasks/useTasks.tsx";
import { TaskList } from "./tasks/TaskList.tsx";
import { TaskBoard } from "./tasks/TaskBoard.tsx";

const STATUS_FILTER_ITEMS = [
  { value: "__all__", label: "全部状态" },
  { value: "todo", label: "待办" },
  { value: "doing", label: "执行中" },
  { value: "waiting", label: "等待中" },
  { value: "in_review", label: "待审" },
  { value: "done", label: "已完成" },
  { value: "cancelled", label: "已取消" },
];

export function TasksPage(props: TasksPageProps) {
  const {
    lockedProjectId, viewMode, setViewMode, search, setSearch, projectFilter, setProjectFilter,
    statusFilter, setStatusFilter, roleFilter, setRoleFilter, createOpen, setCreateOpen,
    selectedTaskId, setSelectedTaskId, showSubtasksOnBoard, setShowSubtasksOnBoard, tasksQuery,
    projects, roles, projectFilterItems, roleFilterItems, hasFilters, filteredTasks, handleOpenDoc,
    list, board,
  } = useTasks(props);

  const viewSwitcher = (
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
  );
  const subtaskToggle = viewMode === "board" ? (
    <label className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
      <Switch
        checked={showSubtasksOnBoard}
        aria-label="在看板显示子任务"
        onCheckedChange={setShowSubtasksOnBoard}
      />
      <span>显示子任务</span>
    </label>
  ) : null;
  const clearFilters = () => {
    setSearch("");
    setProjectFilter("__all__");
    setStatusFilter("__all__");
    setRoleFilter("__all__");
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
            {viewSwitcher}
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

        {subtaskToggle}

        {hasFilters ? (
          <Button variant="ghost" size="xs" onClick={clearFilters}>
            <X />
            <span>清除筛选</span>
          </Button>
        ) : null}

        {lockedProjectId ? (
          <div className="ms-auto flex items-center gap-2">
            {viewSwitcher}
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
              {subtaskToggle}
              {hasFilters ? (
                <Button variant="outline" onClick={clearFilters}>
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
          <TaskList {...list} />
        ) : (
          <TaskBoard {...board} />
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
