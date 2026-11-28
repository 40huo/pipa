import { createFileRoute } from "@tanstack/react-router"
import { TaskBoard } from "@/components/TaskBoard.tsx"

export const Route = createFileRoute("/_task-workspace")({ component: TaskBoard })
