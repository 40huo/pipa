// 项目列表空间（/projects · Coss UI 高密度卡片网格 + 列表切换）
import type { AgentRole, Project, ProjectStatus } from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  Archive,
  FolderKanban,
  GitBranch,
  LayoutGrid,
  List,
  MessageSquare,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Search,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Avatar, AvatarFallback } from "@/components/ui/avatar.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Card, CardFooter, CardHeader, CardPanel, CardTitle } from "@/components/ui/card.tsx";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty.tsx";
import { Frame, FramePanel } from "@/components/ui/frame.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group.tsx";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@/components/ui/menu.tsx";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { toastManager } from "@/components/ui/toast.tsx";
import { CreateProjectDialog } from "../components/CreateProjectDialog.tsx";
import { formatRelativeTime } from "../lib/format.ts";
import { api, qk } from "../lib/query.ts";
import { rpcCall } from "../lib/rpc.ts";

const STATUS_META: Record<ProjectStatus, { label: string; variant: "success" | "warning" | "secondary" }> = {
  active: { label: "进行中", variant: "success" },
  paused: { label: "已暂停", variant: "warning" },
  archived: { label: "已归档", variant: "secondary" },
};

function RepoBadge({ config }: { config: Project["repoConfig"] }) {
  if (!config) return null;
  return (
    <Badge size="sm" variant="outline" className="max-w-full font-mono text-muted-foreground"
      title={config.localPath || config.repoRef}>
      <GitBranch /><span className="truncate">{config.repoRef}</span>
    </Badge>
  );
}

export function ProjectsPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [statusFilter, setStatusFilter] = useState<ProjectStatus | "all">("active");
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [search, setSearch] = useState("");
  const [createOpen, setCreateOpen] = useState(false);

  const projectsQuery = useQuery({ queryKey: qk.projects(), queryFn: api.projects });
  const rolesQuery = useQuery({ queryKey: qk.roles(), queryFn: api.roles });
  const tasksQuery = useQuery({ queryKey: qk.tasks(), queryFn: () => api.tasks() });
  const docsQuery = useQuery({ queryKey: qk.docsList(), queryFn: api.docsList });

  const projects: Project[] = projectsQuery.data ?? [];
  const roles: AgentRole[] = rolesQuery.data ?? [];

  const updateStatusMutation = useMutation({
    mutationFn: (input: { id: string; status: ProjectStatus }) =>
      rpcCall("projects.update", { id: input.id, status: input.status }, { mutate: true }),
    onSuccess: (updated) => {
      void qc.invalidateQueries({ queryKey: qk.projects() });
      if (updated) {
        void qc.invalidateQueries({ queryKey: qk.projectDetail(updated.id) });
        toastManager.add({
          title: updated.status === "archived" ? "已归档项目" : "已恢复项目",
          type: "success",
        });
      }
    },
  });

  const statsMap = useMemo(() => {
    const taskCounts = new Map<string, number>();
    const docCounts = new Map<string, number>();
    for (const t of tasksQuery.data ?? []) {
      if (t.status === "done" || t.status === "cancelled") continue;
      taskCounts.set(t.projectId, (taskCounts.get(t.projectId) ?? 0) + 1);
    }
    for (const d of docsQuery.data ?? []) {
      if (!d.projectId) continue;
      docCounts.set(d.projectId, (docCounts.get(d.projectId) ?? 0) + 1);
    }
    return { taskCounts, docCounts };
  }, [tasksQuery.data, docsQuery.data]);

  const resolveLead = (leadRoleId: string | null) => {
    if (!leadRoleId || leadRoleId === "concierge") {
      const c = roles.find((r) => r.kind === "concierge");
      return { name: c?.name ?? "总管家", isDefault: true };
    }
    const found = roles.find((r) => r.id === leadRoleId || r.slug === leadRoleId);
    return { name: found?.name ?? leadRoleId, isDefault: false };
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return [...projects]
      .filter((p) => (statusFilter === "all" ? true : p.status === statusFilter))
      .filter(
        (p) =>
          !q ||
          p.title.toLowerCase().includes(q) ||
          p.slug.toLowerCase().includes(q) ||
          p.description.toLowerCase().includes(q),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [projects, statusFilter, search]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* 顶栏 44px 齐平 */}
      <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-border px-4 sm:px-5">
        <div className="flex items-center gap-2">
          <h1 className="text-sm font-semibold tracking-tight text-foreground">项目</h1>
          <Badge variant="secondary" size="sm" className="font-mono tabular-nums">
            {filtered.length}
          </Badge>
        </div>
        <div className="flex items-center gap-2">
          <div className="hidden w-52 sm:block">
            <InputGroup className="h-7">
              <InputGroupAddon align="inline-start">
                <Search className="size-3.5 text-muted-foreground" />
              </InputGroupAddon>
              <InputGroupInput
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索项目…"
                aria-label="搜索项目"
                className="h-7 text-xs"
              />
            </InputGroup>
          </div>
          <Button size="sm" onClick={() => setCreateOpen(true)}>
            <Plus />
            <span>新建项目</span>
          </Button>
        </div>
      </header>

      {/* 状态与视图切换栏 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2 sm:px-5">
        <SegmentedControl size="sm">
          {(
            [
              ["active", "进行中"],
              ["paused", "已暂停"],
              ["archived", "已归档"],
              ["all", "全部"],
            ] as const
          ).map(([val, label]) => (
            <SegmentedControlItem
              key={val}
              aria-pressed={statusFilter === val}
              data-pressed={statusFilter === val ? "" : undefined}
              onClick={() => setStatusFilter(val)}
            >
              {label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>

        <SegmentedControl size="sm">
          <SegmentedControlItem
            aria-label="卡片网格"
            aria-pressed={viewMode === "grid"}
            data-pressed={viewMode === "grid" ? "" : undefined}
            onClick={() => setViewMode("grid")}
          >
            <LayoutGrid />
          </SegmentedControlItem>
          <SegmentedControlItem
            aria-label="列表视图"
            aria-pressed={viewMode === "list"}
            data-pressed={viewMode === "list" ? "" : undefined}
            onClick={() => setViewMode("list")}
          >
            <List />
          </SegmentedControlItem>
        </SegmentedControl>
      </div>

      {/* 内容区 */}
      <div className="pipa-scroll-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">
        {projectsQuery.isLoading ? (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            <Skeleton className="h-36 rounded-xl" />
            <Skeleton className="h-36 rounded-xl" />
            <Skeleton className="h-36 rounded-xl" />
          </div>
        ) : filtered.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <FolderKanban />
              </EmptyMedia>
              <EmptyTitle>{search ? "未找到匹配的项目" : "当前分类下暂无项目"}</EmptyTitle>
              <EmptyDescription>
                {search
                  ? "尝试更换关键词或切换筛选状态。"
                  : "创建第一个项目空间，配置专属主管与独立对话。"}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button onClick={() => setCreateOpen(true)}>
                <Plus />
                <span>新建项目</span>
              </Button>
            </EmptyContent>
          </Empty>
        ) : viewMode === "grid" ? (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {filtered.map((proj) => {
              const sm = STATUS_META[proj.status];
              const lead = resolveLead(proj.leadRoleId);
              const activeTasks = statsMap.taskCounts.get(proj.id) ?? 0;
              const docCount = statsMap.docCounts.get(proj.id) ?? 0;
              return (
                <Card key={proj.id} className="justify-between gap-3 py-4 transition-colors hover:border-input">
                  <Link
                    to="/projects/$projectId/overview"
                    params={{ projectId: proj.id }}
                    className="flex min-w-0 flex-col gap-2 text-inherit no-underline"
                  >
                    <CardHeader className="py-0">
                      <div className="flex items-start justify-between gap-2">
                        <CardTitle className="min-w-0 truncate text-sm font-semibold">
                          {proj.title}
                        </CardTitle>
                        <Badge size="sm" variant={sm.variant}>
                          {sm.label}
                        </Badge>
                      </div>
                    </CardHeader>
                    <CardPanel className="py-0">
                      <p className="line-clamp-2 min-h-[2.6em] text-xs text-muted-foreground">
                        {proj.description || "暂无项目说明"}
                      </p>
                      <RepoBadge config={proj.repoConfig} />
                    </CardPanel>
                  </Link>
                  <CardFooter className="flex-wrap justify-between gap-2 border-t border-border pt-3 pb-0">
                    <div className="flex min-w-0 items-center gap-2">
                      <Avatar className="size-5 text-[10px]">
                        <AvatarFallback>{lead.name.slice(0, 1)}</AvatarFallback>
                      </Avatar>
                      <span className="truncate text-xs text-muted-foreground">{lead.name}</span>
                      <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                        {activeTasks}任务 · {docCount}文档
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                          void navigate({
                            to: "/projects/$projectId/chat",
                            params: { projectId: proj.id },
                          })
                        }
                      >
                        <MessageSquare />
                        <span>对话</span>
                      </Button>
                      <Menu>
                        <MenuTrigger
                          render={<Button variant="ghost" size="icon-xs" aria-label="项目操作" />}
                        >
                          <MoreHorizontal />
                        </MenuTrigger>
                        <MenuPopup align="end">
                          <MenuItem
                            onClick={() =>
                              void navigate({
                                to: "/projects/$projectId/overview",
                                params: { projectId: proj.id },
                              })
                            }
                          >
                            打开项目概览
                          </MenuItem>
                          <MenuSeparator />
                          {proj.status === "archived" ? (
                            <MenuItem
                              onClick={() =>
                                updateStatusMutation.mutate({ id: proj.id, status: "active" })
                              }
                            >
                              <RotateCcw />
                              <span>恢复为进行中</span>
                            </MenuItem>
                          ) : (
                            <MenuItem
                              onClick={() =>
                                updateStatusMutation.mutate({ id: proj.id, status: "archived" })
                              }
                            >
                              <Archive />
                              <span>归档项目</span>
                            </MenuItem>
                          )}
                        </MenuPopup>
                      </Menu>
                    </div>
                  </CardFooter>
                </Card>
              );
            })}
          </div>
        ) : (
          <Frame>
            <FramePanel className="divide-y divide-border p-0">
              {filtered.map((proj) => {
                const sm = STATUS_META[proj.status];
                const lead = resolveLead(proj.leadRoleId);
                const activeTasks = statsMap.taskCounts.get(proj.id) ?? 0;
                const docCount = statsMap.docCounts.get(proj.id) ?? 0;
                return (
                  <div
                    key={proj.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 transition-colors hover:bg-accent/40"
                  >
                    <Link
                      to="/projects/$projectId/overview"
                      params={{ projectId: proj.id }}
                      className="flex min-w-0 flex-1 items-center gap-3 text-inherit no-underline"
                    >
                      <Avatar className="size-6 text-[11px]">
                        <AvatarFallback>{lead.name.slice(0, 1)}</AvatarFallback>
                      </Avatar>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm font-medium text-foreground">
                            {proj.title}
                          </span>
                          <Badge size="sm" variant={sm.variant}>
                            {sm.label}
                          </Badge>
                        </div>
                        <div className="truncate text-xs text-muted-foreground">
                          主管：{lead.name} · {proj.description || "暂无项目说明"}
                        </div>
                        <RepoBadge config={proj.repoConfig} />
                      </div>
                    </Link>

                    <div className="flex shrink-0 items-center gap-3">
                      <span className="hidden font-mono text-xs tabular-nums text-muted-foreground md:inline">
                        {activeTasks} 任务 · {docCount} 文档 · {formatRelativeTime(proj.updatedAt)}
                      </span>
                      <Button
                        variant="outline"
                        size="xs"
                        onClick={() =>
                          void navigate({
                            to: "/projects/$projectId/chat",
                            params: { projectId: proj.id },
                          })
                        }
                      >
                        项目对话
                      </Button>
                    </div>
                  </div>
                );
              })}
            </FramePanel>
          </Frame>
        )}
      </div>

      <CreateProjectDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        roles={roles}
        onCreated={(proj) => {
          void navigate({ to: "/projects/$projectId/overview", params: { projectId: proj.id } });
        }}
      />
    </div>
  );
}
