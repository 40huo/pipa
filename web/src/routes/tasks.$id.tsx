import { createFileRoute } from "@tanstack/react-router"
import { TaskWorkbench } from "@/components/TaskWorkbench.tsx"

export const Route = createFileRoute("/tasks/$id")({ component: TaskPage })

function TaskPage() {
  const { id } = Route.useParams()
  return <TaskWorkbench id={id} />
}
