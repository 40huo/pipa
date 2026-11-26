import { Link } from "@tanstack/react-router"
import { HourglassIcon } from "lucide-react"
import { Card, CardContent } from "@/components/ui/card"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Badge } from "@/components/ui/badge"
import { createFileRoute } from "@tanstack/react-router"
import { useSnapshot } from "@/lib/queries.ts"
import { DecisionCard } from "@/components/DecisionCard.tsx"
import { NewTaskForm } from "@/components/NewTaskForm.tsx"
import { TaskCard } from "@/components/TaskCard.tsx"

export const Route = createFileRoute("/")({ component: TodayPage })

function Section({ title, count, children }: { title: string; count?: number; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
        {title}
        {count !== undefined && count > 0 && <Badge variant="secondary">{count}</Badge>}
      </h2>
      {children}
    </section>
  )
}

function TodayPage() {
  const { data: snap } = useSnapshot()
  if (!snap) return null

  const pending = snap.decisions.filter((d) => d.status === "pending")
  const today = snap.tasks.filter((t) => t.planned === snap.today || ["running", "waiting", "review"].includes(t.status))
  const running = snap.assignments.filter((a) => a.status === "running")
  const titleOf = (id: string) => snap.tasks.find((t) => t.id === id)?.title ?? id

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-8 p-6">
      {pending.length > 0 && (
        <Section title="等你决定" count={pending.length}>
          <div className="flex flex-col gap-3">
            {pending.map((d) => (
              <DecisionCard key={d.id} d={d} snap={snap} />
            ))}
          </div>
        </Section>
      )}

      <Section title={`今天（${snap.today}）`} count={today.length}>
        {today.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>今天还没有任务</EmptyTitle>
              <EmptyDescription>晨报之后，模型会提出今天做哪几项。</EmptyDescription>
            </EmptyHeader>
            <EmptyContent />
          </Empty>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-2">
            {today.map((t) => (
              <TaskCard key={t.id} t={t} />
            ))}
          </div>
        )}
      </Section>

      {running.length > 0 && (
        <Section title="正在跑" count={running.length}>
          <div className="flex flex-col gap-2">
            {running.map((a) => (
              <Link key={a.id} to="/tasks/$id" params={{ id: a.taskId }}>
                <Card className="gap-1.5 py-2.5 transition-colors hover:border-ring/50 hover:bg-muted/40">
                  <CardContent className="flex items-center gap-2 px-3 text-sm">
                    <HourglassIcon className="size-4 text-muted-foreground" />
                    <span className="truncate font-medium">{titleOf(a.taskId)}</span>
                    <span className="ml-auto font-mono text-[11px] text-muted-foreground">{a.role}</span>
                  </CardContent>
                </Card>
              </Link>
            ))}
          </div>
        </Section>
      )}

      <NewTaskForm />
    </div>
  )
}
