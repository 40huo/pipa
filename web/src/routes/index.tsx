import { useEffect, useState } from "react"
import { createFileRoute, Link } from "@tanstack/react-router"
import { ChevronRight, Plus } from "lucide-react"
import type { Assignment, TaskView } from "@server/web/contract.ts"
import { STATUS_LABEL } from "@server/web/contract.ts"
import { AnimatedCounter } from "@/components/arc/animated-counter/animated-counter"
import { Badge, type BadgeTone } from "@/components/arc/badge/badge"
import { Button } from "@/components/arc/button/button"
import { EmptyState } from "@/components/arc/empty-state/empty-state"
import { useOpenNewTask } from "@/components/AppShell.tsx"
import { DecisionQueue } from "@/components/DecisionCard.tsx"
import { PageContainer, PageHeader, PageSkeleton } from "@/components/Page.tsx"
import { useSnapshot } from "@/lib/queries.ts"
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
  const isRunning = Boolean(run) || task.status === "running"
  const meta = [run?.role ?? task.role, task.source, runtime].filter(Boolean).join(" · ")
  return (
    <li>
      <Link to="/tasks/$id" params={{ id: task.id }} className={styles.taskRow} data-running={isRunning ? "" : undefined}>
        <div className={styles.taskCopy}>
          <div className={styles.taskHead}>
            {isRunning && <span className={styles.runningDot} aria-hidden="true" />}
            <span className={styles.taskTitle}>{task.title}</span>
          </div>
          {meta && <p className={styles.taskMeta}>{meta}</p>}
          {!!task.blockedBy?.length && <p className={styles.dependency}>等待 <span className="font-mono-code">{task.blockedBy.join("、")}</span></p>}
        </div>
        <Badge size="sm" tone={taskTones[task.status] ?? "neutral"}>{STATUS_LABEL[task.status] ?? task.status}</Badge>
        <ChevronRight size={14} className={styles.taskArrow} aria-hidden="true" />
      </Link>
    </li>
  )
}

function TodayPage() {
  const { data: snap, dataUpdatedAt } = useSnapshot()
  const openNewTask = useOpenNewTask()
  const [now, setNow] = useState(Date.now)
  const running = new Map(snap?.assignments.filter((a) => a.status === "running").map((run) => [run.taskId, run]))
  const hasRunning = running.size > 0

  useEffect(() => {
    if (!hasRunning) return
    const timer = window.setInterval(() => setNow(Date.now()), 15_000)
    return () => window.clearInterval(timer)
  }, [hasRunning])

  if (!snap) return <PageSkeleton label="正在加载今日" />

  const pending = snap.decisions.filter((d) => d.status === "pending")
  const hasPending = pending.length > 0
  const today = snap.tasks.filter((t) =>
    t.planned === snap.today || ["running", "waiting", "review"].includes(t.status) || running.has(t.id),
  )
  const age = Math.max(0, now - dataUpdatedAt)
  const delivered = snap.assignments.filter((a) => a.status === "done" && a.endedAt?.startsWith(snap.today)).length
  const reviewing = today.filter((t) => !running.has(t.id) && t.status !== "running" && (t.status === "review" || t.status === "waiting"))

  // 同一件任务只进一组：有活跃派工或任务状态为 running 的进「运行中」。
  const groups = [
    { id: "running", title: "运行中", tasks: today.filter((t) => running.has(t.id) || t.status === "running") },
    { id: "waiting", title: "验收与等待", tasks: reviewing },
    { id: "planned", title: "计划中", tasks: today.filter((t) => !running.has(t.id) && t.status !== "running" && !reviewing.includes(t)) },
  ].filter((group) => group.tasks.length > 0)

  return (
    <PageContainer reading={!hasPending}>
      <PageHeader
        title="今日"
        description={<time dateTime={snap.today}>{dateLabel.format(new Date(snap.today + "T00:00:00Z"))}</time>}
        actions={
          <Button variant={hasPending ? "secondary" : "primary"} onClick={openNewTask}>
            <Plus size={16} aria-hidden="true" />新建任务
          </Button>
        }
      />

      <div className={styles.statusStrip} role="region" aria-label="运行概况">
        <a href="#today-tasks" className={styles.stripCell}>
          <span className={styles.stripLabel}>运行中</span>
          <div className={styles.stripRow}>
            <span className={styles.stripValue}><AnimatedCounter value={running.size} /></span>
            <span className={styles.stripSub}>/ {snap.system.maxWorkers} 槽位</span>
          </div>
        </a>
        <a href={hasPending ? "#today-decisions" : "#today-tasks"} className={styles.stripCell}>
          <span className={styles.stripLabel}>等你决定</span>
          <div className={styles.stripRow}>
            <span className={styles.stripValue}><AnimatedCounter value={pending.length} /></span>
            <span className={styles.stripSub}>{pending.length ? "待处理" : "已清空"}</span>
          </div>
        </a>
        <Link to="/board" className={styles.stripCell}>
          <span className={styles.stripLabel}>今日任务</span>
          <div className={styles.stripRow}>
            <span className={styles.stripValue}><AnimatedCounter value={today.length} /></span>
            <span className={styles.stripSub}>{reviewing.length ? `${reviewing.length} 项待验收` : "全部在看板"}</span>
          </div>
        </Link>
        <Link to="/board" className={styles.stripCell}>
          <span className={styles.stripLabel}>今日交付</span>
          <div className={styles.stripRow}>
            <span className={styles.stripValue}><AnimatedCounter value={delivered} /></span>
            <span className={styles.stripSub}>已完成派工</span>
          </div>
        </Link>
      </div>

      <div className={styles.columns} data-decisions={hasPending ? "" : undefined}>
        {hasPending && (
          <section id="today-decisions" className={styles.section} aria-labelledby="today-decisions-head">
            <h2 id="today-decisions-head">等你决定 <span>{pending.length}</span></h2>
            <DecisionQueue decisions={pending} snap={snap} />
          </section>
        )}

        <section id="today-tasks" className={styles.section} aria-labelledby="today-tasks-head">
          <h2 id="today-tasks-head">今日任务 <span>{today.length}</span></h2>
          {today.length === 0 ? (
            <div className={styles.panel}>
              <EmptyState title="今天还没有安排" description="晨报之后，模型会提出今天做哪几项，也可点右上角随时记下一件。" />
            </div>
          ) : (
            <div className={styles.groups}>
              {groups.map((group) => (
                <div key={group.id} role="group" aria-labelledby={"today-group-" + group.id}>
                  <h3 id={"today-group-" + group.id} className={styles.groupTitle}>{group.title} <span>{group.tasks.length}</span></h3>
                  <ul className={styles.panel}>
                    {group.tasks.map((task) => {
                      const run = running.get(task.id)
                      return (
                        <TaskRow
                          key={task.id}
                          task={task}
                          run={run}
                          runtime={run && elapsed(snap.now, run.startedAt ?? run.createdAt, age)}
                        />
                      )
                    })}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </PageContainer>
  )
}
