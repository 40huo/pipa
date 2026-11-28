import { useEffect, useId, useState } from "react"
import { createFileRoute, Link } from "@tanstack/react-router"
import { ChevronDown, ChevronRight, Plus } from "lucide-react"
import type { Assignment, Decision, StateSnapshot, TaskView } from "@server/web/contract.ts"
import { STATUS_LABEL } from "@server/web/contract.ts"
import { Badge, type BadgeTone } from "@/components/arc/badge/badge"
import { Button } from "@/components/arc/button/button"
import { Dialog, DialogContent, DialogTrigger } from "@/components/arc/dialog/dialog"
import { EmptyState } from "@/components/arc/empty-state/empty-state"
import { useSnapshot } from "@/lib/queries.ts"
import { DECISION_KIND_LABEL, DecisionCard } from "@/components/DecisionCard.tsx"
import { NewTaskForm } from "@/components/NewTaskForm.tsx"
import styles from "./today.module.css"

export const Route = createFileRoute("/")({ component: TodayPage })

const dateLabel = new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric", weekday: "long", timeZone: "UTC" })
const taskTones: Record<string, BadgeTone> = {
  running: "info", review: "warning", waiting: "warning", done: "success", blocked: "danger", failed: "danger",
}

function elapsed(snapshotAt: string, since: string, age: number): string {
  // 两个服务端时间都是 vault 时区的墙钟，用同一基准相减，避免受浏览器时区影响。
  const ms = Date.parse(snapshotAt + "Z") - Date.parse(since + "Z") + age
  if (!Number.isFinite(ms) || ms < 0) return ""
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return "运行不到 1 分钟"
  if (minutes < 60) return "已运行 " + minutes + " 分钟"
  const hours = Math.floor(minutes / 60)
  const remainder = minutes % 60
  return "已运行 " + hours + " 小时" + (remainder ? " " + remainder + " 分钟" : "")
}

function TaskRow({ task, run, runtime }: { task: TaskView; run?: Assignment; runtime?: string }) {
  const meta = [run?.role ?? task.role, task.source, runtime].filter(Boolean).join(" · ")
  return (
    <li>
      <Link to="/tasks/$id" params={{ id: task.id }} className={styles.taskRow}>
        <div className={styles.taskCopy}>
          <span className={styles.taskTitle}>{task.title}</span>
          {meta && <p className={styles.taskMeta}>{meta}</p>}
          {!!task.blockedBy?.length && <p className={styles.dependency}>等待 {task.blockedBy.join("、")}</p>}
        </div>
        <Badge size="sm" tone={taskTones[task.status] ?? "neutral"}>{STATUS_LABEL[task.status] ?? task.status}</Badge>
        <ChevronRight size={14} className={styles.taskArrow} aria-hidden="true" />
      </Link>
    </li>
  )
}

function DecisionRow({ decision, snap, open, onOpen }: {
  decision: Decision; snap: StateSnapshot; open: boolean; onOpen: () => void
}) {
  const id = useId()
  return (
    <div className={styles.decisionRow}>
      <h3 className={styles.decisionHeading}>
        <button type="button" className={styles.decisionTrigger} aria-expanded={open} aria-controls={id} onClick={onOpen}>
          <span className={styles.decisionCopy}>
            <span className={styles.decisionKind}>{DECISION_KIND_LABEL[decision.kind]}</span>
            <span className={styles.question}>{decision.question}</span>
          </span>
          <time dateTime={decision.createdAt}>{decision.createdAt.slice(11, 16)}</time>
          <ChevronDown size={16} aria-hidden="true" />
        </button>
      </h3>
      <div id={id} className={styles.decisionContent} hidden={!open}>
        <DecisionCard d={decision} snap={snap} inline />
      </div>
    </div>
  )
}

function TodayPage() {
  const { data: snap, dataUpdatedAt } = useSnapshot()
  const [newOpen, setNewOpen] = useState(false)
  const [selected, setSelected] = useState<string | null>()
  const [now, setNow] = useState(Date.now)
  const running = new Map(snap?.assignments.filter((a) => a.status === "running").map((run) => [run.taskId, run]))
  const hasRunning = running.size > 0
  useEffect(() => {
    if (!hasRunning) return
    const timer = window.setInterval(() => setNow(Date.now()), 15_000)
    return () => window.clearInterval(timer)
  }, [hasRunning])

  if (!snap) return null
  const pending = snap.decisions.filter((d) => d.status === "pending")
  const hasPending = pending.length > 0
  const current = selected === null ? undefined : pending.find((d) => d.id === selected) ?? pending[0]
  const selection = hasPending && selected === null ? null : current?.id
  // 新的待决项到达时，保留用户正在处理的事项或手动收起的状态。
  if (selection !== selected) setSelected(selection)
  const today = snap.tasks.filter((t) =>
    t.planned === snap.today || ["running", "waiting", "review"].includes(t.status) || running.has(t.id),
  )
  const age = Math.max(0, now - dataUpdatedAt)

  return (
    <main className={styles.page}>
      <header className={styles.intro}>
        <div>
          <h1>今日</h1>
          <time dateTime={snap.today}>{dateLabel.format(new Date(snap.today + "T00:00:00Z"))}</time>
        </div>
        <Dialog open={newOpen} onOpenChange={setNewOpen}>
          <DialogTrigger asChild>
            <Button variant={hasPending ? "secondary" : "primary"}><Plus size={16} aria-hidden="true" />新建任务</Button>
          </DialogTrigger>
          <DialogContent title="新建任务" description="填写要做的事，可选择立即派给 Worker。">
            <NewTaskForm onSuccess={() => setNewOpen(false)} />
          </DialogContent>
        </Dialog>
      </header>

      <div className={styles.columns} data-decisions={hasPending ? "" : undefined}>
        {hasPending && (
          <section className={styles.section} aria-labelledby="today-decisions">
            <h2 id="today-decisions">等你决定 <span>{pending.length}</span></h2>
            <div className={styles.panel}>
              {pending.map((decision) => (
                <DecisionRow key={decision.id} decision={decision} snap={snap} open={current?.id === decision.id}
                  onOpen={() => setSelected(current?.id === decision.id ? null : decision.id)} />
              ))}
            </div>
          </section>
        )}

        <section className={styles.section} aria-labelledby="today-tasks">
          <h2 id="today-tasks">今日任务 <span>{today.length}</span></h2>
          {today.length === 0 ? (
            <div className={styles.panel}>
              <EmptyState title="今天还没有安排" description="晨报之后，模型会提出今天做哪几项。" />
            </div>
          ) : (
            <ul className={styles.panel}>
              {today.map((task) => {
                const run = running.get(task.id)
                return <TaskRow key={task.id} task={task} run={run}
                  runtime={run && elapsed(snap.now, run.startedAt ?? run.createdAt, age)} />
              })}
            </ul>
          )}
        </section>
      </div>
    </main>
  )
}
