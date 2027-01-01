// 项目详情外壳与 4 子页（Coss UI · Breadcrumb + InlineTitleEdit + leadRoleId 切换 + Underline Tabs）
import type { AgentRole, ProjectRepoConfig, ProjectStatus } from "@pipa/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  AlertCircle,
  BookOpen,
  ExternalLink,
  FileText,
  MessageSquare,
  Plus,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx";
import { Avatar, AvatarFallback } from "@/components/ui/avatar.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Frame, FrameHeader, FramePanel, FrameTitle } from "@/components/ui/frame.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Skeleton } from "@/components/ui/skeleton.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { toastManager } from "@/components/ui/toast.tsx";
import { cn } from "@/lib/utils.ts";
import { CreateTaskDialog } from "../components/CreateTaskDialog.tsx";
import { InlineTitleEdit } from "../components/InlineTitleEdit.tsx";
import { MarkdownRenderer } from "../components/MarkdownRenderer.tsx";
import { WakeupList } from "../components/WakeupList.tsx";
import { formatRelativeTime } from "../lib/format.ts";
import { api, qk } from "../lib/query.ts";
import { rpcCall } from "../lib/rpc.ts";

const STATUS_ITEMS: Array<{ value: ProjectStatus; label: string }> = [
  { value: "active", label: "进行中" },
  { value: "paused", label: "已暂停" },
  { value: "archived", label: "已归档" },
];

export function ProjectDetailLayout({ projectId }: { projectId: string }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const [createTaskOpen, setCreateTaskOpen] = useState(false);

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
    }) => rpcCall("projects.update", { id: projectId, ...fields }, { mutate: true }),
    onSuccess: (updated, vars) => {
      void qc.invalidateQueries({ queryKey: qk.projectDetail(projectId) });
      void qc.invalidateQueries({ queryKey: qk.projects() });
      if (vars.leadRoleId !== undefined && updated) {
        const name =
          !updated.leadRoleId || updated.leadRoleId === "concierge"
            ? "总管家"
            : (roles.find((r) => r.id === updated.leadRoleId)?.name ?? updated.leadRoleId);
        toastManager.add({
          title: "项目主管已更新",
          description: `后续本项目对话与自动派活将由「${name}」接管`,
          type: "success",
        });
      }
    },
  });

  const leadOptions = useMemo(() => {
    const enabled = roles.filter((r) => r.enabled);
    const items = enabled.map((r) => ({
      value: r.kind === "concierge" ? "concierge" : r.id,
      label: r.kind === "concierge" ? `${r.name}（默认）` : r.name,
    }));
    if (!enabled.some((r) => r.kind === "concierge")) {
      items.unshift({ value: "concierge", label: "总管家（默认）" });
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
      <div className="flex flex-col gap-3 p-6">
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-32 w-full" />
      </div>
    );
  }

  if (detailQuery.error || !detail) {
    return (
      <div className="flex max-w-xl flex-col gap-4 p-6">
        <Alert variant="error">
          <AlertCircle />
          <AlertTitle>未找到该项目</AlertTitle>
          <AlertDescription>
            {detailQuery.error instanceof Error
              ? detailQuery.error.message
              : "项目可能已被删除或地址无效"}
          </AlertDescription>
        </Alert>
        <div>
          <Button variant="outline" onClick={() => void navigate({ to: "/projects" })}>
            返回项目列表
          </Button>
        </div>
      </div>
    );
  }

  const { project, taskStats, threads, documents } = detail;
  const currentLeadValue =
    !project.leadRoleId || project.leadRoleId === "concierge" ? "concierge" : project.leadRoleId;

  const tabs = [
    { key: "overview", label: "概览与指令", to: "/projects/$projectId/overview" as const },
    {
      key: "chat",
      label: "独立对话",
      count: threads.length,
      to: "/projects/$projectId/chat" as const,
    },
    {
      key: "tasks",
      label: "任务",
      count: taskStats.todo + taskStats.doing + taskStats.waiting + taskStats.in_review,
      to: "/projects/$projectId/tasks" as const,
    },
    {
      key: "docs",
      label: "文档",
      count: documents.length,
      to: "/projects/$projectId/docs" as const,
    },
  ];

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <header className="shrink-0 bg-background">
        {/* 顶栏 44px 与左侧栏底线严格齐平 */}
        <div className="flex min-h-11 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-1.5 sm:px-5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Breadcrumb>
              <BreadcrumbList>
                <BreadcrumbItem>
                  <BreadcrumbLink render={<Link to="/projects" />}>项目</BreadcrumbLink>
                </BreadcrumbItem>
                <BreadcrumbSeparator />
                <BreadcrumbItem>
                  <BreadcrumbPage className="sr-only">{project.title}</BreadcrumbPage>
                </BreadcrumbItem>
              </BreadcrumbList>
            </Breadcrumb>
            <InlineTitleEdit
              value={project.title}
              ariaLabel="项目名称"
              className="text-base"
              onSave={(next) => updateProjectMutation.mutate({ title: next })}
            />
            <div className="w-24 shrink-0">
              <Select
                items={STATUS_ITEMS}
                value={project.status}
                onValueChange={(v) => {
                  if (v) updateProjectMutation.mutate({ status: v as ProjectStatus });
                }}
              >
                <SelectTrigger size="sm" aria-label="项目状态" className="min-w-0">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {STATUS_ITEMS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5">
              <span className="text-xs text-muted-foreground">主管</span>
              <div className="w-36">
                <Select
                  items={leadOptions}
                  value={currentLeadValue}
                  onValueChange={(val) => {
                    if (val) updateProjectMutation.mutate({ leadRoleId: val });
                  }}
                >
                  <SelectTrigger size="sm" aria-label="项目主管" className="min-w-0">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {leadOptions.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            </div>
            <Button size="sm" onClick={() => setCreateTaskOpen(true)}>
              <Plus />
              <span>新建任务</span>
            </Button>
          </div>
        </div>

        {/* 路由级 underline 子 Tab */}
        <nav
          aria-label="项目视图切换"
          className="flex items-center gap-1 overflow-x-auto border-b border-border px-4 sm:px-5"
        >
          {tabs.map((tab) => {
            const active = activeTab === tab.key;
            return (
              <Link
                key={tab.key}
                to={tab.to}
                params={{ projectId }}
                className={cn(
                  "inline-flex shrink-0 items-center gap-1.5 border-b-2 px-2.5 py-2 text-[13px] no-underline transition-colors",
                  active
                    ? "border-primary font-medium text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                <span>{tab.label}</span>
                {tab.count !== undefined ? (
                  <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                    {tab.count}
                  </span>
                ) : null}
              </Link>
            );
          })}
        </nav>
      </header>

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
  const [editingRepo, setEditingRepo] = useState(false);
  const [repoDraft, setRepoDraft] = useState({
    repoRef: "",
    localPath: "",
    defaultBranch: "",
    defaultBaseSha: "",
    trustedRunnersText: "",
  });

  const detailQuery = useQuery({
    queryKey: qk.projectDetail(projectId),
    queryFn: () => api.projectDetail(projectId),
  });
  const projectsQuery = useQuery({ queryKey: qk.projects(), queryFn: api.projects });
  const rolesQuery = useQuery({ queryKey: qk.roles(), queryFn: api.roles });
  const tasksQuery = useQuery({
    queryKey: qk.tasks({ projectId }),
    queryFn: () => api.tasks({ projectId }),
  });
  const charterQuery = useQuery({
    queryKey: qk.docDetail(detailQuery.data?.project.charterUri ?? ""),
    queryFn: () => api.docGet(detailQuery.data!.project.charterUri),
    enabled: Boolean(detailQuery.data?.project.charterUri),
  });

  const saveMutation = useMutation({
    mutationFn: (fields: {
      description?: string;
      instructionsMd?: string;
      repoConfig?: ProjectRepoConfig | null;
    }) => rpcCall("projects.update", { id: projectId, ...fields }, { mutate: true }),
    onSuccess: (_data, vars) => {
      if (vars.repoConfig !== undefined) {
        setEditingRepo(false);
        toastManager.add({ title: "项目仓库配置已保存", type: "success" });
      } else {
        setEditingInstructions(false);
        toastManager.add({ title: "项目指令已保存", type: "success" });
      }
      void qc.invalidateQueries({ queryKey: qk.projectDetail(projectId) });
      void qc.invalidateQueries({ queryKey: qk.projects() });
    },
    onError: (err) => {
      toastManager.add({
        title: "保存失败",
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      });
    },
  });

  const detail = detailQuery.data;
  if (!detail) return null;

  const { project, leadRole, taskStats, documents } = detail;
  const leadName = leadRole?.name ?? "总管家";
  const activeTaskCount =
    taskStats.todo + taskStats.doing + taskStats.waiting + taskStats.in_review;

  return (
    <div className="pipa-scroll-thin h-full overflow-y-auto">
      <div className="mx-auto grid max-w-6xl grid-cols-1 gap-5 px-4 py-5 sm:px-5 lg:grid-cols-[minmax(0,1fr)_320px]">
        {/* 左主栏：活简报（Charter）与人工锁定段落 */}
        <div className="flex min-w-0 flex-col gap-4">
          <Frame>
            <FrameHeader className="flex-row items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <FrameTitle>活简报（Charter）</FrameTitle>
                {charterQuery.data ? (
                  <Badge size="sm" variant="outline" className="font-mono">
                    {charterQuery.data.versionToken ?? `v${charterQuery.data.rev}`}
                  </Badge>
                ) : null}
              </div>
              {project.charterUri ? (
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() =>
                    void navigate({ to: "/docs", search: { uri: project.charterUri } })
                  }
                >
                  <ExternalLink />
                  <span>在 Docs 编辑</span>
                </Button>
              ) : null}
            </FrameHeader>
            <FramePanel>
              {charterQuery.isLoading ? (
                <Skeleton className="h-24 w-full" />
              ) : charterQuery.data?.body ? (
                <MarkdownRenderer
                  content={charterQuery.data.body}
                  highlightHumanLocked
                  onOpenDoc={(uri) => void navigate({ to: "/docs", search: { uri } })}
                />
              ) : (
                <p className="text-sm text-muted-foreground">
                  暂无活简报内容，可在 Docs 中编辑并添加 `{"<!-- human-locked -->"}` 锁定人工段落。
                </p>
              )}
            </FramePanel>
          </Frame>
        </div>

        {/* 右侧栏：指令、统计、挂载文档 */}
        <aside className="flex flex-col gap-4">
          <Frame>
            <FrameHeader className="flex-row items-center justify-between gap-2">
              <FrameTitle>项目指令</FrameTitle>
              <Button
                variant="ghost"
                size="xs"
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
                {editingInstructions ? "取消" : "编辑"}
              </Button>
            </FrameHeader>
            <FramePanel className="flex flex-col gap-3">
              <div className="flex items-center gap-2.5">
                <Avatar className="size-6 text-xs">
                  <AvatarFallback>{leadName.slice(0, 1)}</AvatarFallback>
                </Avatar>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-medium text-foreground">{leadName}</div>
                  <div className="text-[11px] text-muted-foreground">项目主管</div>
                </div>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() =>
                    void navigate({
                      to: "/projects/$projectId/chat",
                      params: { projectId },
                    })
                  }
                >
                  <MessageSquare />
                  <span>对话</span>
                </Button>
              </div>

              {editingInstructions ? (
                <div className="flex flex-col gap-2.5">
                  <Textarea
                    aria-label="项目简介"
                    value={descDraft}
                    onChange={(e) => setDescDraft(e.target.value)}
                    rows={2}
                    placeholder="项目简介"
                  />
                  <Textarea
                    aria-label="项目专属指令"
                    value={instructionsDraft}
                    onChange={(e) => setInstructionsDraft(e.target.value)}
                    rows={5}
                    placeholder="自动注入独立对话上下文"
                    className="font-mono text-xs"
                  />
                  <div className="flex justify-end">
                    <Button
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
                <div className="flex flex-col gap-2">
                  <p className="text-xs text-muted-foreground">
                    {project.description || "暂无项目简介，点击「编辑」补充背景目标。"}
                  </p>
                  {project.instructionsMd ? (
                    <div className="border-t border-border pt-2">
                      <MarkdownRenderer
                        content={project.instructionsMd}
                        onOpenDoc={(uri) => void navigate({ to: "/docs", search: { uri } })}
                      />
                    </div>
                  ) : null}
                </div>
              )}
            </FramePanel>
          </Frame>

          <Frame>
            <FrameHeader className="flex-row items-center justify-between gap-2">
              <FrameTitle>代码仓库与隔离</FrameTitle>
              <Button
                variant="ghost"
                size="xs"
                onClick={() => {
                  if (!editingRepo) {
                    const rc = project.repoConfig;
                    setRepoDraft({
                      repoRef: rc?.repoRef ?? "",
                      localPath: rc?.localPath ?? "",
                      defaultBranch: rc?.defaultBranch ?? "",
                      defaultBaseSha: rc?.defaultBaseSha ?? "",
                      trustedRunnersText: rc?.trustedRunners?.join(", ") ?? "",
                    });
                    setEditingRepo(true);
                  } else {
                    setEditingRepo(false);
                  }
                }}
              >
                {editingRepo ? "取消" : project.repoConfig ? "编辑" : "配置"}
              </Button>
            </FrameHeader>
            <FramePanel className="flex flex-col gap-2.5 text-xs">
              {editingRepo ? (
                <div className="flex flex-col gap-2">
                  <Input
                    size="sm"
                    value={repoDraft.repoRef}
                    onChange={(e) => setRepoDraft({ ...repoDraft, repoRef: e.target.value })}
                    placeholder="仓库标识，如 github.com/org/repo"
                    className="font-mono text-xs"
                  />
                  <Input
                    size="sm"
                    value={repoDraft.localPath}
                    onChange={(e) => setRepoDraft({ ...repoDraft, localPath: e.target.value })}
                    placeholder="本地路径或 workdirs 目录别名"
                    className="font-mono text-xs"
                  />
                  <div className="grid grid-cols-2 gap-2">
                    <Input
                      size="sm"
                      value={repoDraft.defaultBranch}
                      onChange={(e) => setRepoDraft({ ...repoDraft, defaultBranch: e.target.value })}
                      placeholder="基线分支，如 feature/v3"
                      className="font-mono text-xs"
                    />
                    <Input
                      size="sm"
                      value={repoDraft.defaultBaseSha}
                      onChange={(e) => setRepoDraft({ ...repoDraft, defaultBaseSha: e.target.value })}
                      placeholder="可选固定 SHA"
                      className="font-mono text-xs"
                    />
                  </div>
                  <Input
                    size="sm"
                    value={repoDraft.trustedRunnersText}
                    onChange={(e) =>
                      setRepoDraft({ ...repoDraft, trustedRunnersText: e.target.value })
                    }
                    placeholder="受信 Runner（逗号分隔，如 server, laptop）"
                    className="font-mono text-xs"
                  />
                  <div className="flex items-center justify-between gap-2 pt-1">
                    {project.repoConfig ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={saveMutation.isPending}
                        onClick={() => saveMutation.mutate({ repoConfig: null })}
                      >
                        清除绑定
                      </Button>
                    ) : <span />}
                    <Button
                      size="sm"
                      loading={saveMutation.isPending}
                      onClick={() => {
                        const ref = repoDraft.repoRef.trim();
                        if (!ref) {
                          saveMutation.mutate({ repoConfig: null });
                          return;
                        }
                        const runners = repoDraft.trustedRunnersText
                          .split(/[,\s]+/)
                          .map((s) => s.trim())
                          .filter(Boolean);
                        saveMutation.mutate({
                          repoConfig: {
                            repoRef: ref,
                            localPath: repoDraft.localPath.trim() || null,
                            defaultBranch: repoDraft.defaultBranch.trim() || null,
                            defaultBaseSha: repoDraft.defaultBaseSha.trim() || null,
                            ...(runners.length > 0 ? { trustedRunners: runners } : { trustedRunners: [] }),
                          },
                        });
                      }}
                    >
                      保存仓库配置
                    </Button>
                  </div>
                </div>
              ) : project.repoConfig ? (
                <div className="flex flex-col gap-1.5 font-mono text-[11px] text-muted-foreground">
                  <div className="truncate text-foreground" title={project.repoConfig.repoRef}>
                    {project.repoConfig.repoRef}
                  </div>
                  {project.repoConfig.localPath ? (
                    <div className="truncate" title={project.repoConfig.localPath}>
                      路径/别名：{project.repoConfig.localPath}
                    </div>
                  ) : null}
                  <div>
                    基线：{project.repoConfig.defaultBaseSha
                      ? project.repoConfig.defaultBaseSha.slice(0, 12)
                      : project.repoConfig.defaultBranch || "HEAD"}
                  </div>
                  {project.repoConfig.trustedRunners && project.repoConfig.trustedRunners.length > 0 ? (
                    <div>受信节点：{project.repoConfig.trustedRunners.join(", ")}</div>
                  ) : null}
                </div>
              ) : (
                <p className="text-muted-foreground">
                  非研发项目无需绑定；配置后可为每个可写任务自动创建固定 SHA 独立 worktree 与分支。
                </p>
              )}
            </FramePanel>
          </Frame>

          <Frame>
            <FrameHeader>
              <FrameTitle>任务概览</FrameTitle>
            </FrameHeader>
            <FramePanel className="grid grid-cols-2 gap-3">
              <div>
                <div className="text-[11px] text-muted-foreground">活跃任务</div>
                <div className="font-mono text-lg font-semibold tabular-nums text-foreground">
                  {activeTaskCount}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-muted-foreground">待审验收</div>
                <div className="font-mono text-lg font-semibold tabular-nums text-foreground">
                  {taskStats.in_review}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-muted-foreground">执行中</div>
                <div className="font-mono text-lg font-semibold tabular-nums text-foreground">
                  {taskStats.doing}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-muted-foreground">已完成</div>
                <div className="font-mono text-lg font-semibold tabular-nums text-foreground">
                  {taskStats.done}
                </div>
              </div>
            </FramePanel>
          </Frame>

          <Frame>
            <FrameHeader className="flex-row items-center justify-between gap-2">
              <FrameTitle>挂载知识文档</FrameTitle>
              <Link
                to="/projects/$projectId/docs"
                params={{ projectId }}
                className="text-xs text-muted-foreground no-underline hover:text-foreground"
              >
                全部
              </Link>
            </FrameHeader>
            <FramePanel className="divide-y divide-border p-0">
              {documents.length === 0 ? (
                <p className="px-4 py-3 text-xs text-muted-foreground">暂无项目文档</p>
              ) : (
                documents.slice(0, 8).map((doc) => (
                  <button
                    key={doc.uri}
                    type="button"
                    onClick={() => void navigate({ to: "/docs", search: { uri: doc.uri } })}
                    className="flex w-full cursor-pointer items-center justify-between gap-2 px-4 py-2 text-left text-xs transition-colors hover:bg-accent/40"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      {doc.docKind === "charter" ? (
                        <BookOpen className="size-3.5 shrink-0 text-info-foreground" />
                      ) : (
                        <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span className="truncate text-foreground">{doc.title || doc.uri}</span>
                    </span>
                    <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                      {formatRelativeTime(doc.updatedAt)}
                    </span>
                  </button>
                ))
              )}
            </FramePanel>
          </Frame>

          <Frame>
            <FramePanel className="p-3.5">
              <WakeupList
                scope={{ projectId }}
                compact
                projects={projectsQuery.data ?? [project]}
                roles={rolesQuery.data ?? []}
                tasks={tasksQuery.data ?? []}
              />
            </FramePanel>
          </Frame>
        </aside>
      </div>
    </div>
  );
}
