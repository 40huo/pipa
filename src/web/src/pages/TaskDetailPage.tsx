// 独立任务详情页（/tasks/$taskId · 深链接刷新完整恢复 Worker 实时与历史 Trace）
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb.tsx";
import { TaskDetailView } from "../components/TaskDetailView.tsx";
import { api, qk } from "../lib/query.ts";

export function TaskDetailPage({
  taskId,
  highlightRunId,
}: {
  taskId: string;
  highlightRunId?: string;
}) {
  const navigate = useNavigate();
  const projectsQuery = useQuery({ queryKey: qk.projects(), queryFn: api.projects });
  const rolesQuery = useQuery({ queryKey: qk.roles(), queryFn: api.roles });
  const detailQuery = useQuery({
    queryKey: qk.taskDetail(taskId),
    queryFn: () => api.taskDetail(taskId),
    enabled: Boolean(taskId),
  });

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex h-11 shrink-0 items-center border-b border-border px-4 sm:px-5">
        <Breadcrumb className="min-w-0 flex-1">
          <BreadcrumbList className="min-w-0 flex-nowrap">
            <BreadcrumbItem className="shrink-0">
              <BreadcrumbLink render={<Link to="/tasks" />}>任务</BreadcrumbLink>
            </BreadcrumbItem>
            <BreadcrumbSeparator className="shrink-0" />
            <BreadcrumbItem className="min-w-0 flex-1">
              <BreadcrumbPage className="block truncate">
                {detailQuery.data?.task.title ?? taskId}
              </BreadcrumbPage>
            </BreadcrumbItem>
          </BreadcrumbList>
        </Breadcrumb>
      </header>
      <div className="pipa-scroll-thin min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-4xl px-4 py-5 sm:px-6">
          <TaskDetailView
            taskId={taskId}
            projects={projectsQuery.data ?? []}
            roles={rolesQuery.data ?? []}
            highlightRunId={highlightRunId}
            onOpenDoc={(uri) => void navigate({ to: "/docs", search: { uri } })}
          />
        </div>
      </div>
    </div>
  );
}
