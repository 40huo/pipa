import { BellRing } from "lucide-react"
import { DropdownMenu } from "@/components/arc/dropdown-menu/dropdown-menu"
import { useNavigate } from "@tanstack/react-router"
import { markNotifsRead, useNotifications } from "@/lib/live.ts"
import { toast } from "@/lib/toast.ts"

export function NotifyBell() {
  const { list, unread } = useNotifications()
  const navigate = useNavigate()

  return (
    <DropdownMenu
      label={unread > 0 ? `通知（${unread}）` : "通知"}
      icon={unread > 0 ? <BellRing size={15} /> : undefined}
      items={list.length === 0 ? [{ label: "还没有通知。", disabled: true }] : [
        ...list.slice(0, 10).map((n) => ({
          label: `${n.title} · ${n.text}`.slice(0, 60),
          onSelect: () => {
            markNotifsRead()
            if (n.taskId) void navigate({ href: `/tasks/${n.taskId}` })
            else toast.add({ title: n.title, description: n.text })
          },
        })),
        { label: "全部标为已读", separatorBefore: true, onSelect: markNotifsRead },
      ]}
    />
  )
}
