import { useState } from "react"
import { createFileRoute, Link } from "@tanstack/react-router"
import { Plus } from "lucide-react"
import type { Assignment, TaskView as TaskT } from "@server/web/contract.ts"
import { STATUS_LABEL } from "@server/web/contract.ts"
import { Badge } from "@/components/arc/badge/badge"
import { Button } from "@/components/arc/button/button"
import { Dialog, DialogContent } from "@/components/arc/dialog/dialog"
import { EmptyState } from "@/components/arc/empty-state/empty-state"
import { useSnapshot } from "@/lib/queries.ts"
import { DecisionCard } from "@/components/DecisionCard.tsx"
import { NewTaskForm } from "@/components/NewTaskForm.tsx"

export const Route = createFileRoute("/")({ component: TodayPage })

function elapsed(since?: string): string {
  if (!since) return ""
  const ms = Date.now() - new Date(since).getTime()
  if (ms < 0) return ""
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`
}

function Section({ title, count, hint, action, children }: {
  title: string
  count?: number
  hint?: string
  action?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <section className="grid gap-3">
      <div className="flex items-baseline gap-2">
        <h2 className="m-0 text-base font-medium">{title}</h2>
        {count !== undefined && count > 0 && (
          <span className="text-sm tabular-nums text-[color:var(--text-muted)]">{count}</span>
        )}
        {hint && <span className="text-xs text-[color:var(--text-muted)]">{hint}</span>}
        {action && <div className="ml-auto">{action}</div>}
      </div>
      {children}
    </section>
  )
}

/** 今日任务卡：状态、角色与依赖一眼可读，整卡进入详情。 */
function TaskCard({ t }: { t: TaskT }) {
  const meta = [t.role, t.source].filter(Boolean) as string[]
  return (
    <Link to="/tasks/$id" params={{ id: t.id }} className="block no-underline">
      <div className="grid gap-1.5 rounded-[var(--radius-control)] border border-[color:var(--border)] bg-[color:var(--surface)] p-3 transition-colors hover:border-[color:var(--border-strong)]">
        <div className="flex items-center gap-2">
          <span className="text-xs tabular-nums text-[color:var(--text-muted)]">{t.id.slice(-2)}</span>
          <Badge size="sm" className="ml-auto">{STATUS_LABEL[t.status] ?? t.status}</Badge>
        </div>
        <p className="m-0 line-clamp-2 text-[13px] font-medium leading-snug">{t.title}</p>
        {(meta.length > 0 || (t.blockedBy?.length ?? 0) > 0) && (
          <p className="m-0 flex items-center gap-1.5 border-t border-[color:var(--border-subtle)] pt-1.5 text-xs text-[color:var(--text-muted)]">
            <span className="min-w-0 truncate">{meta.join(" · ")}</span>
            {(t.blockedBy?.length ?? 0) > 0 && (
              <span className="ml-auto shrink-0 text-[color:var(--danger)]">等 {t.blockedBy!.join("、")}</span>
            )}
          </p>
        )}
      </div>
    </Link>
  )
}

function RunningRow({ run, titleOf }: { run: Assignment; titleOf: (id: string) => string }) {
  return (
    <Link to="/tasks/$id" params={{ id: run.taskId }} className="block no-underline">
      <div className="flex items-center gap-2 rounded-[var(--radius-control)] border border-[color:var(--border)] bg-[color:var(--surface)] px-3 py-2 text-[13px] transition-colors hover:border-[color:var(--border-strong)]">
        <span className="text-[color:var(--success)]">●</span>
        <span className="min-w-0 truncate font-medium">{titleOf(run.taskId)}</span>
        <span className="ml-auto shrink-0 text-xs tabular-nums text-[color:var(--text-muted)]">
          {run.role} · {elapsed(run.createdAt)}
        </span>
      </div>
    </Link>
  )
}

function TodayPage() {
  const { data: snap } = useSnapshot()
  const [newOpen, setNewOpen] = useState(false)
  if (!snap) return null

  const pending = snap.decisions.filter((d) => d.status === "pending")
  const today = snap.tasks.filter(
    (t) => t.planned === snap.today || ["running", "waiting", "review"].includes(t.status),
  )
  const running = snap.assignments.filter((a) => a.status === "running")
  const titleOf = (id: string) => snap.tasks.find((t) => t.id === id)?.title ?? id

  return (
    <div className="mx-auto grid max-w-4xl gap-6 px-4 pb-8 pt-5 sm:px-5">
      {pending.length > 0 && (
        <Section title="等你决定" count={pending.length} hint="决定后自动派给 Worker">
          <div className="grid gap-3">
            {pending.map((d) => (
              <DecisionCard key={d.id} d={d} snap={snap} />
            ))}
          </div>
        </Section>
      )}

      <Section
        title="今天"
        count={today.length}
        action={
          <Button size="sm" variant="secondary" onClick={() => setNewOpen(true)}>
            <Plus size={14} />新建任务
          </Button>
        }
      >
        {today.length === 0 ? (
          <EmptyState
            title="今天还没有安排"
            description="晨报之后，模型会提出今天做哪几项。"
          />
        ) : (
          <div className="grid gap-2.5 [grid-template-columns:repeat(auto-fill,minmax(228px,1fr))]">
            {today.map((t) => (
              <TaskCard key={t.id} t={t} />
            ))}
          </div>
        )}
      </Section>

      {running.length > 0 && (
        <Section title="正在跑" count={running.length}>
          <div className="grid gap-2">
            {running.map((a) => (
              <RunningRow key={a.id} run={a} titleOf={titleOf} />
            ))}
          </div>
        </Section>
      )}

      <Dialog open={newOpen} onOpenChange={setNewOpen}>
        <DialogContent title="新建任务" description="填写要做的事，可选择立即派给 Worker。">
          <NewTaskForm onSuccess={() => setNewOpen(false)} />
        </DialogContent>
      </Dialog>
    </div>
  )
}
