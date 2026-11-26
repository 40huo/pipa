import { useEffect, useRef } from "react"
import { BellIcon, BellRingIcon } from "lucide-react"
import { motion, useAnimationControls, useReducedMotion } from "motion/react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useNavigate } from "@tanstack/react-router"
import { markNotifsRead, useNotifications } from "@/lib/live.ts"
import { toast } from "@/components/ui/toast"

/** 新通知进来时铃铛晃一下；尊重系统的减弱动态偏好。 */
function BellButton({ unread }: { unread: number }) {
  const controls = useAnimationControls()
  const reduce = useReducedMotion()
  const prev = useRef(unread)
  useEffect(() => {
    if (!reduce && unread > prev.current) {
      void controls.start({ rotate: [0, -12, 10, -6, 0], transition: { duration: 0.45 } })
    }
    prev.current = unread
  }, [unread, controls, reduce])
  return (
    <motion.span animate={controls}>
      <Button variant="ghost" size="icon" className="relative" aria-label="通知">
        {unread > 0 ? <BellRingIcon /> : <BellIcon />}
        {unread > 0 && (
          <span className="absolute -top-0.5 -right-0.5 grid size-4 place-items-center rounded-full bg-primary text-[10px] leading-none font-medium text-primary-foreground tabular-nums">
            {unread > 9 ? "9+" : unread}
          </span>
        )}
      </Button>
    </motion.span>
  )
}

export function NotifyBell() {
  const { list, unread } = useNotifications()
  const navigate = useNavigate()

  return (
    <DropdownMenu onOpenChange={(open) => open && markNotifsRead()}>
      <DropdownMenuTrigger render={<BellButton unread={unread} />} />
      <DropdownMenuContent align="end" className="w-80">
        <DropdownMenuGroup>
          <DropdownMenuLabel>最近通知</DropdownMenuLabel>
          {list.length === 0 && (
            <DropdownMenuItem disabled>还没有通知。</DropdownMenuItem>
          )}
          {list.slice(0, 10).map((n) => (
            <DropdownMenuItem
              key={n.id}
              onClick={() => (n.taskId ? void navigate({ href: `/tasks/${n.taskId}` }) : toast.add({ title: n.title, description: n.text }))}
            >
              <div className="flex min-w-0 flex-col gap-0.5">
                <div className="flex items-center gap-2">
                  <span className="truncate text-xs font-medium">{n.title}</span>
                  <span className="ml-auto font-mono text-[10px] text-muted-foreground">{n.at}</span>
                </div>
                <p className="truncate text-xs text-muted-foreground">{n.text}</p>
              </div>
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        {list.length > 10 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled>更早的 {list.length - 10} 条已略过</DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
