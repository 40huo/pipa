import { createFileRoute } from "@tanstack/react-router"
import { Inbox } from "lucide-react"
import { EmptyState } from "@/components/arc/empty-state/empty-state"

export const Route = createFileRoute("/inbox")({ component: InboxPage })

function InboxPage() {
  return (
    <div className="grid min-h-full place-items-center p-6">
      <EmptyState icon={<Inbox size={24} strokeWidth={1.5} />} title="暂无消息" description="Agent 消息将在这里显示。" />
    </div>
  )
}
