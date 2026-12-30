// 项目详情外壳与概览页（/projects/$projectId/{overview,chat,tasks,docs}）
// - 统一顶栏：Breadcrumb + InlineEdit 项目名 + 状态切换 + 项目主管切换器（leadRoleId）
// - 4 个路由级子 Tab：概览与指令 / 对话 / 任务 / 文档
// - 人工锁定段落 <!-- human-locked --> 可视化标注 + 挂载知识文档索引
import type { AgentRole, ProjectStatus } from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  BookOpen,
  ExternalLink,
  FileText,
  MessageSquare,
  Plus,
} from "lucide-react";
import { useMemo, useState } from "react";
import { CreateTaskDialog } from "../components/CreateTaskDialog.tsx";
import { MarkdownRenderer } from "../components/MarkdownRenderer.tsx";
import { Alert } from "../components/arc/alert/alert.tsx";
import { Avatar } from "../components/arc/avatar/avatar.tsx";
import { Badge } from "../components/arc/badge/badge.tsx";
import { Breadcrumb } from "../components/arc/breadcrumb/breadcrumb.tsx";
import { Button } from "../components/arc/button/button.tsx";
import { Combobox } from "../components/arc/combobox/combobox.tsx";
import { InlineEdit } from "../components/arc/inline-edit/inline-edit.tsx";
import { MetricCard } from "../components/arc/metric-card/metric-card.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../components/arc/popover/popover.tsx";
import { Select } from "../components/arc/select/select.tsx";
import { Skeleton } from "../components/arc/skeleton/skeleton.tsx";
import { Textarea } from "../components/arc/textarea/textarea.tsx";
import { formatRelativeTime } from "../lib/format.ts";
import { api, qk, v34Rpc } from "../lib/query.ts";

export function ProjectDetailLayout({ projectId }: { projectId: string }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const [leadPopoverOpen, setLeadPopoverOpen] = useState(false);
  const [createTaskOpen, setCreateTaskOpen] = useState(false);
  const [leadHint, setLeadHint] = useState<string | null>(null);

  const detailQuery = useQuery({
    queryKey: qk.projectDetail(projectId),
    queryFn: () => api.projectDetail(projectId),
    enabled: Boolean(projectId),
  });
  const rolesQuery = useQuery({ queryKey: qk.roles(), queryFn: api.roles });
  const projectsQuery = useQuery({ queryKey: qk.projects(), queryFn: api.projects });

  const roles: AgentRole[] = rolesQuery.data ?? [];
  const projects = projectsQuery.data ?? [];
  const detail = detailQuery.data;

  const updateProjectMutation = useMutation({
    mutationFn: (fields: {
      title?: string;
      status?: ProjectStatus;
      leadRoleId?: string | null;
      description?: string;
      instructionsMd?: string;
    }) => v34Rpc("projects.update", { id: projectId, ...fields }, { mutate: true }),
    onSuccess: (updated, vars) => {
      void qc.invalidateQueries({ queryKey: qk.projectDetail(projectId) });
      void qc.invalidateQueries({ queryKey: qk.projects() });
      if (vars.leadRoleId !== undefined && updated) {
        const name =
          !updated.leadRoleId || updated.leadRoleId === "concierge"
            ? "总管家"
            : (roles.find((r) => r.id === updated.leadRoleId)?.name ?? updated.leadRoleId);
        setLeadHint(`后续本项目对话与自动派活将由「${name}」接管`);
        window.setTimeout(() => setLeadHint(null), 4000);
      }
    },
  });

  const leadOptions = useMemo(() => {
    const enabled = roles.filter((r) => r.enabled);
    const items = enabled.map((r) => ({
      value: r.kind === "concierge" ? "concierge" : r.id,
      label: r.kind === "concierge" ? `${r.name}（默认）` : r.name,
      keywords: [r.slug, r.description, r.kind],
    }));
    if (!enabled.some((r) => r.kind === "concierge")) {
      items.unshift({ value: "concierge", label: "总管家（默认）", keywords: ["concierge"] });
    }
    return items;
  }, [roles]);

  const activeTab: "overview" | "chat" | "tasks" | "docs" = pathname.includes("/chat")
    ? "chat"
    : pathname.includes("/tasks")
      ? "tasks"
      : pathname.includes("/docs")
        ? "docs"
        : "overview";

  if (detailQuery.isLoading) {
    return (
      <div className="p-6 space-y-4">
        <Skeleton lines={2} />
        <Skeleton lines={5} />
      </div>
    );
  }

  if (detailQuery.error || !detail) {
    return (
      <div className="p-6 max-w-xl">
        <Alert tone="danger" title="未找到该项目">
          {detailQuery.error instanceof Error ? detailQuery.error.message : "项目可能已被删除或地址无效"}
        </Alert>
        <div className="mt-4">
          <Button variant="secondary" onClick={() => void navigate({ to: "/projects" })}>
            返回项目列表
          </Button>
        </div>
      </div>
    );
  }

  const { project, leadRole, taskStats, threads, documents } = detail;
  const leadName = leadRole?.name ?? "总管家";
  const currentLeadValue =
    !project.leadRoleId || project.leadRoleId === "concierge" ? "concierge" : project.leadRoleId;

  const tabs = [
    { key: "overview", label: "概览与指令", to: "/projects/$projectId/overview" as const },
    { key: "chat", label: `对话 (${threads.length})`, to: "/projects/$projectId/chat" as const },
    { key: "tasks", label: `任务 (${taskStats.total})`, to: "/projects/$projectId/tasks" as const },
    { key: "docs", label: `文档 (${documents.length})`, to: "/projects/$projectId/docs" as const },
  ];

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {/* 统一项目顶栏 */}
      <header className="shrink-0 border-b border-[var(--border)] bg-[var(--surface)] px-4 pt-3 sm:px-6">
        <div className="space-y-2.5">
          <Breadcrumb
            ariaLabel="项目路径"
            items={[
              { label: "项目", href: "/projects" },
              { label: project.title },
            ]}
          />

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3">
              <div className="min-w-0">
                <InlineEdit
                  value={project.title}
                  label="项目名称"
                  as="h1"
                  variant="title"
                  onSave={async (next) => {
                    const trimmed = next.trim();
                    if (!trimmed) throw new Error("项目名称不能为空");
                    await updateProjectMutation.mutateAsync({ title: trimmed });
                  }}
                />
              </div>

              <div className="shrink-0">
                <Select
                  label="项目状态"
                  variant="inline"
                  value={project.status}
                  onValueChange={(v) =>
                    updateProjectMutation.mutate({ status: v as ProjectStatus })
                  }
                  options={[
                    { value: "active", label: "活跃" },
                    { value: "paused", label: "已暂停" },
                    { value: "archived", label: "已归档" },
                  ]}
                />
              </div>

              <Popover open={leadPopoverOpen} onOpenChange={setLeadPopoverOpen}>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    className="inline-flex cursor-pointer items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--surface-muted)] px-2.5 py-1 text-xs text-[var(--foreground)] transition-colors hover:border-[var(--border-strong)]"
                  >
                    <Avatar name={leadName} size="sm" />
                    <span className="truncate max-w-[140px]">主管：{leadName}</span>
                  </button>
                </PopoverTrigger>
                <PopoverContent align="start" className="w-72 p-3 space-y-2.5">
                  <div className="space-y-0.5">
                    <div className="text-xs font-medium text-[var(--foreground)]">切换项目主管</div>
                    <div className="text-xs text-[var(--text-muted)]">
                      项目对话与默认自动派活任务均路由至该角色
                    </div>
                  </div>
                  <Combobox
                    label="主管角色"
                    options={leadOptions}
                    value={currentLeadValue}
                    onValueChange={(val) => {
                      if (!val) return;
                      updateProjectMutation.mutate({ leadRoleId: val });
                      setLeadPopoverOpen(false);
                    }}
                    emptyMessage="未找到匹配角色"
                  />
                </PopoverContent>
              </Popover>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <Button variant="primary" size="sm" onClick={() => setCreateTaskOpen(true)}>
                <Plus className="h-3.5 w-3.5" />
                <span>新建任务</span>
              </Button>
            </div>
          </div>

          {leadHint ? (
            <Alert tone="success" title="项目主管已更新">
              {leadHint}
            </Alert>
          ) : null}

          {/* 4 路由级子 Tab */}
          <nav aria-label="项目视图切换" className="flex items-center gap-1 overflow-x-auto">
            {tabs.map((tab) => {
              const active = activeTab === tab.key;
              return (
                <Link
                  key={tab.key}
                  to={tab.to}
                  params={{ projectId }}
                  className={`pipa-num shrink-0 border-b-2 px-3 py-2 text-sm transition-colors no-underline ${
                    active
                      ? "border-[var(--accent)] font-medium text-[var(--foreground)]"
                      : "border-transparent text-[var(--text-secondary)] hover:text-[var(--foreground)]"
                  }`}
                >
                  {tab.label}
                </Link>
              );
            })}
          </nav>
        </div>
      </header>

      {/* 子路由内容 */}
      <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
        <Outlet />
      </div>

      <CreateTaskDialog
        open={createTaskOpen}
        onOpenChange={setCreateTaskOpen}
        projects={projects.length > 0 ? projects : [project]}
        roles={roles}
        defaultProjectId={projectId}
        onCreated={(task) => {
          void navigate({ to: "/tasks/$taskId", params: { taskId: task.id } });
        }}
      />
    </div>
  );
}

export function ProjectOverviewView({ projectId }: { projectId: string }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [editingInstructions, setEditingInstructions] = useState(false);
  const [instructionsDraft, setInstructionsDraft] = useState("");
  const [descDraft, setDescDraft] = useState("");

  const detailQuery = useQuery({
    queryKey: qk.projectDetail(projectId),
    queryFn: () => api.projectDetail(projectId),
  });
  const charterQuery = useQuery({
    queryKey: qk.docDetail(detailQuery.data?.project.charterUri ?? ""),
    queryFn: () => api.docGet(detailQuery.data!.project.charterUri),
    enabled: Boolean(detailQuery.data?.project.charterUri),
  });

  const saveMutation = useMutation({
    mutationFn: (fields: { description?: string; instructionsMd?: string }) =>
      v34Rpc("projects.update", { id: projectId, ...fields }, { mutate: true }),
    onSuccess: () => {
      setEditingInstructions(false);
      void qc.invalidateQueries({ queryKey: qk.projectDetail(projectId) });
      void qc.invalidateQueries({ queryKey: qk.projects() });
    },
  });

  const detail = detailQuery.data;
  if (!detail) return null;

  const { project, leadRole, taskStats, documents } = detail;
  const leadName = leadRole?.name ?? "总管家";
  const activeTaskCount =
    taskStats.todo + taskStats.doing + taskStats.waiting + taskStats.in_review;

  return (
    <div className="h-full overflow-y-auto pipa-scroll-thin">
      <div className="mx-auto grid max-w-[1160px] grid-cols-1 gap-6 px-4 py-6 sm:px-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        {/* 左主栏：指令与活简报 */}
        <div className="min-w-0 space-y-5">
          <section className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-medium text-[var(--foreground)]">项目指令与简介</h2>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  if (!editingInstructions) {
                    setDescDraft(project.description);
                    setInstructionsDraft(project.instructionsMd);
                    setEditingInstructions(true);
                  } else {
                    setEditingInstructions(false);
                  }
                }}
              >
                {editingInstructions ? "取消编辑" : "编辑指令"}
              </Button>
            </div>

            {editingInstructions ? (
              <div className="space-y-3">
                <Textarea
                  label="项目简介"
                  value={descDraft}
                  onChange={(e) => setDescDraft(e.target.value)}
                  rows={2}
                />
                <Textarea
                  label="项目专属指令（自动注入独立对话上下文）"
                  value={instructionsDraft}
                  onChange={(e) => setInstructionsDraft(e.target.value)}
                  rows={6}
                  className="pipa-mono text-xs"
                />
                <div className="flex justify-end gap-2">
                  <Button
                    variant="primary"
                    size="sm"
                    loading={saveMutation.isPending}
                    onClick={() =>
                      saveMutation.mutate({
                        description: descDraft,
                        instructionsMd: instructionsDraft,
                      })
                    }
                  >
                    保存指令
                  </Button>
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <p className="text-sm text-[var(--text-secondary)]">
                  {project.description || "暂无项目简介，点击「编辑指令」补充背景目标。"}
                </p>
                {project.instructionsMd ? (
                  <div className="border-t border-[var(--border-subtle)] pt-3">
                    <MarkdownRenderer
                      content={project.instructionsMd}
                      onOpenDoc={(uri) => void navigate({ to: "/docs", search: { uri } })}
                    />
                  </div>
                ) : null}
              </div>
            )}
          </section>

          <section className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h2 className="text-base font-medium text-[var(--foreground)]">活简报（Charter）</h2>
                {charterQuery.data ? (
                  <Badge size="sm" tone="neutral">
                    <span className="pipa-mono">
                      {charterQuery.data.versionToken ?? `v${charterQuery.data.rev}`}
                    </span>
                  </Badge>
                ) : null}
              </div>
              {project.charterUri ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    void navigate({ to: "/docs", search: { uri: project.charterUri } })
                  }
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  <span>在 Docs 编辑</span>
                </Button>
              ) : null}
            </div>
            {charterQuery.data?.body ? (
              <MarkdownRenderer
                content={charterQuery.data.body}
                highlightHumanLocked
                onOpenDoc={(uri) => void navigate({ to: "/docs", search: { uri } })}
              />
            ) : (
              <p className="text-sm text-[var(--text-muted)]">
                暂无活简报内容，可在 Docs 中编辑并添加 `{"<!-- human-locked -->"}` 锁定人工段落。
              </p>
            )}
          </section>
        </div>

        {/* 右侧边栏 */}
        <aside className="space-y-4">
          <section className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3">
            <div className="flex items-center gap-3">
              <Avatar name={leadName} size="md" />
              <div className="min-w-0">
                <div className="truncate text-sm font-medium text-[var(--foreground)]">
                  {leadName}
                </div>
                <div className="text-xs text-[var(--text-muted)]">项目主管</div>
              </div>
            </div>
            <p className="text-xs text-[var(--text-secondary)]">
              负责本项目独立对话统筹与默认 `auto_lead` 任务自动派活。
            </p>
            <Button
              variant="secondary"
              size="sm"
              className="w-full"
              onClick={() =>
                void navigate({
                  to: "/projects/$projectId/chat",
                  params: { projectId },
                })
              }
            >
              <MessageSquare className="h-3.5 w-3.5" />
              <span>打开项目对话</span>
            </Button>
          </section>

          <div className="grid grid-cols-2 gap-3">
            <MetricCard
              label="活跃任务"
              value={activeTaskCount}
              context={`共 ${taskStats.total} 项`}
            />
            <MetricCard
              label="待审验收"
              value={taskStats.in_review}
              context={`已完成 ${taskStats.done}`}
            />
            <MetricCard
              label="知识文档"
              value={documents.length}
              context="自动注入对话"
            />
            <MetricCard
              label="执行中"
              value={taskStats.doing}
              context={`等待中 ${taskStats.waiting}`}
            />
          </div>

          <section className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-medium text-[var(--foreground)]">挂载的知识文档</h3>
              <Link
                to="/projects/$projectId/docs"
                params={{ projectId }}
                className="text-xs text-[var(--text-secondary)] hover:text-[var(--foreground)] no-underline"
              >
                全部
              </Link>
            </div>
            {documents.length === 0 ? (
              <p className="text-xs text-[var(--text-muted)]">暂无项目文档</p>
            ) : (
              <div className="divide-y divide-[var(--border-subtle)]">
                {documents.slice(0, 8).map((doc) => (
                  <button
                    key={doc.uri}
                    type="button"
                    onClick={() => void navigate({ to: "/docs", search: { uri: doc.uri } })}
                    className="flex w-full cursor-pointer items-center justify-between gap-2 py-2 text-left text-xs hover:text-[var(--foreground)]"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      {doc.docKind === "charter" ? (
                        <BookOpen className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                      ) : (
                        <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      )}
                      <span className="truncate text-[var(--foreground)]">
                        {doc.title || doc.uri}
                      </span>
                    </span>
                    <span className="pipa-mono shrink-0 text-[var(--text-muted)]">
                      {formatRelativeTime(doc.updatedAt)}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
}
