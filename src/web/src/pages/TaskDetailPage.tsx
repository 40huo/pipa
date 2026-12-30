// 独立任务详情页（/tasks/$taskId · 深链接刷新完整恢复 Worker 实时与历史 Trace）
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { TaskDetailView } from "../components/TaskDetailView.tsx";
import { Breadcrumb } from "../components/arc/breadcrumb/breadcrumb.tsx";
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
    <div className="h-full overflow-y-auto pipa-scroll-thin">
      <div className="mx-auto max-w-[960px] space-y-5 px-4 py-6 sm:px-7">
        <Breadcrumb
          ariaLabel="任务路径"
          items={[
            { label: "任务台账", href: "/tasks" },
            { label: detailQuery.data?.task.title ?? taskId },
          ]}
        />
        <TaskDetailView
          taskId={taskId}
          projects={projectsQuery.data ?? []}
          roles={rolesQuery.data ?? []}
          highlightRunId={highlightRunId}
          onOpenDoc={(uri) => void navigate({ to: "/docs", search: { uri } })}
        />
      </div>
    </div>
  );
}
