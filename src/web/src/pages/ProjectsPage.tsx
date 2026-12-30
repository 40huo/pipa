// 项目列表空间（/projects · 对标 Claude Projects + Multica Project）
import type { AgentRole, Project, ProjectStatus } from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  Archive,
  FolderKanban,
  LayoutGrid,
  List,
  MessageSquare,
  Plus,
  RotateCcw,
} from "lucide-react";
import { useMemo, useState } from "react";
import { CreateProjectDialog } from "../components/CreateProjectDialog.tsx";
import { Avatar } from "../components/arc/avatar/avatar.tsx";
import { Badge } from "../components/arc/badge/badge.tsx";
import { Button } from "../components/arc/button/button.tsx";
import { DropdownMenu } from "../components/arc/dropdown-menu/dropdown-menu.tsx";
import { EmptyState } from "../components/arc/empty-state/empty-state.tsx";
import { SearchField } from "../components/arc/search-field/search-field.tsx";
import SegmentedControl from "../components/arc/segmented-control/segmented-control.tsx";
import { Skeleton } from "../components/arc/skeleton/skeleton.tsx";
import { ToggleGroup, ToggleGroupItem } from "../components/arc/toggle-group/toggle-group.tsx";
import { formatRelativeTime } from "../lib/format.ts";
import { api, qk, v34Rpc } from "../lib/query.ts";

const STATUS_META: Record<ProjectStatus, { label: string; tone: "success" | "warning" | "neutral" }> = {
  active: { label: "活跃", tone: "success" },
  paused: { label: "已暂停", tone: "warning" },
  archived: { label: "已归档", tone: "neutral" },
};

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
      v34Rpc("projects.update", { id: input.id, status: input.status }, { mutate: true }),
    onSuccess: (updated) => {
      void qc.invalidateQueries({ queryKey: qk.projects() });
      if (updated) void qc.invalidateQueries({ queryKey: qk.projectDetail(updated.id) });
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
    <div className="h-full overflow-y-auto pipa-scroll-thin">
      <div className="mx-auto max-w-[1160px] space-y-5 px-4 py-6 sm:px-7">
        {/* 页头 */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5">
            <h1 className="font-[var(--font-display)] text-xl font-medium text-[var(--foreground)]">
              项目空间
            </h1>
            <p className="text-sm text-[var(--text-secondary)]">
              每个项目拥有独立主管、独立对话流、任务台账与知识文档
            </p>
          </div>
          <Button variant="primary" onClick={() => setCreateOpen(true)}>
            <Plus className="h-4 w-4" />
            <span>新建项目</span>
          </Button>
        </div>

        {/* 检索与切换栏 */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5">
            <div className="w-full sm:w-[260px]">
              <SearchField
                label="搜索项目"
                value={search}
                onValueChange={setSearch}
                placeholder="搜索项目名称或说明…"
              />
            </div>
            <SegmentedControl
              label="项目状态筛选"
              options={[
                { value: "active", label: "活跃" },
                { value: "paused", label: "已暂停" },
                { value: "archived", label: "已归档" },
                { value: "all", label: "全部" },
              ]}
              value={statusFilter}
              onValueChange={(v) => setStatusFilter(v as ProjectStatus | "all")}
            />
          </div>

          <ToggleGroup
            type="single"
            size="sm"
            label="视图切换"
            value={viewMode}
            onValueChange={(v) => v && setViewMode(v as "grid" | "list")}
          >
            <ToggleGroupItem value="grid" label="卡片网格">
              <LayoutGrid className="h-3.5 w-3.5" />
            </ToggleGroupItem>
            <ToggleGroupItem value="list" label="列表">
              <List className="h-3.5 w-3.5" />
            </ToggleGroupItem>
          </ToggleGroup>
        </div>

        {/* 内容区 */}
        {projectsQuery.isLoading ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5">
              <Skeleton lines={3} avatar />
            </div>
            <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5">
              <Skeleton lines={3} avatar />
            </div>
            <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5">
              <Skeleton lines={3} avatar />
            </div>
          </div>
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={<FolderKanban className="h-5 w-5" />}
            title={search ? "未找到匹配的项目" : "当前分类下暂无项目"}
            description={search ? "尝试更换关键词或清空筛选条件。" : "创建你的第一个项目空间，配置专属主管与独立对话。"}
            action={
              <Button variant="primary" onClick={() => setCreateOpen(true)}>
                <Plus className="h-4 w-4" />
                <span>新建项目</span>
              </Button>
            }
          />
        ) : viewMode === "grid" ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {filtered.map((proj) => {
              const sm = STATUS_META[proj.status];
              const lead = resolveLead(proj.leadRoleId);
              const activeTasks = statsMap.taskCounts.get(proj.id) ?? 0;
              const docCount = statsMap.docCounts.get(proj.id) ?? 0;
              return (
                <article
                  key={proj.id}
                  className="flex flex-col justify-between gap-4 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 transition-colors hover:border-[var(--border-strong)]"
                >
                  <Link
                    to="/projects/$projectId/overview"
                    params={{ projectId: proj.id }}
                    className="block space-y-2.5 no-underline text-inherit min-w-0"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <h2 className="min-w-0 truncate text-base font-medium text-[var(--foreground)]">
                        {proj.title}
                      </h2>
                      <Badge size="sm" tone={sm.tone}>
                        {sm.label}
                      </Badge>
                    </div>
                    <p className="line-clamp-2 min-h-[2.6em] text-sm text-[var(--text-secondary)]">
                      {proj.description || "暂无项目说明"}
                    </p>
                    <div className="flex items-center gap-2 pt-1">
                      <Avatar name={lead.name} size="sm" />
                      <span className="min-w-0 truncate text-xs text-[var(--text-secondary)]">
                        主管：{lead.name}
                      </span>
                      {!lead.isDefault ? (
                        <Badge size="sm" tone="info">
                          专属
                        </Badge>
                      ) : null}
                    </div>
                  </Link>

                  <div className="flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-3">
                    <span className="pipa-num truncate text-xs text-[var(--text-muted)]">
                      {activeTasks} 活跃任务 · {docCount} 文档 · {formatRelativeTime(proj.updatedAt)}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() =>
                          void navigate({
                            to: "/projects/$projectId/chat",
                            params: { projectId: proj.id },
                          })
                        }
                      >
                        <MessageSquare className="h-3.5 w-3.5" />
                        <span>对话</span>
                      </Button>
                      <DropdownMenu
                        label="操作"
                        items={[
                          {
                            label: "打开项目概览",
                            onSelect: () =>
                              void navigate({
                                to: "/projects/$projectId/overview",
                                params: { projectId: proj.id },
                              }),
                          },
                          proj.status === "archived"
                            ? {
                                label: "恢复为活跃",
                                icon: <RotateCcw className="h-3.5 w-3.5" />,
                                onSelect: () =>
                                  updateStatusMutation.mutate({ id: proj.id, status: "active" }),
                              }
                            : {
                                label: "归档项目",
                                icon: <Archive className="h-3.5 w-3.5" />,
                                separatorBefore: true,
                                onSelect: () =>
                                  updateStatusMutation.mutate({ id: proj.id, status: "archived" }),
                              },
                        ]}
                      />
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <div className="divide-y divide-[var(--border-subtle)] rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
            {filtered.map((proj) => {
              const sm = STATUS_META[proj.status];
              const lead = resolveLead(proj.leadRoleId);
              const activeTasks = statsMap.taskCounts.get(proj.id) ?? 0;
              const docCount = statsMap.docCounts.get(proj.id) ?? 0;
              return (
                <div
                  key={proj.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
                >
                  <Link
                    to="/projects/$projectId/overview"
                    params={{ projectId: proj.id }}
                    className="flex min-w-0 flex-1 items-center gap-3 no-underline text-inherit"
                  >
                    <Avatar name={lead.name} size="sm" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-[var(--foreground)]">
                          {proj.title}
                        </span>
                        <Badge size="sm" tone={sm.tone}>
                          {sm.label}
                        </Badge>
                      </div>
                      <div className="truncate text-xs text-[var(--text-secondary)]">
                        主管：{lead.name} · {proj.description || "暂无项目说明"}
                      </div>
                    </div>
                  </Link>

                  <div className="flex shrink-0 items-center gap-3">
                    <span className="pipa-num hidden text-xs text-[var(--text-muted)] md:inline">
                      {activeTasks} 任务 · {docCount} 文档 · {formatRelativeTime(proj.updatedAt)}
                    </span>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() =>
                        void navigate({
                          to: "/projects/$projectId/chat",
                          params: { projectId: proj.id },
                        })
                      }
                    >
                      进入对话
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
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
