import { createFileRoute, Link } from "@tanstack/react-router"
import { Bell, ClipboardCheck, ListChecks, MessageCircleQuestion, PackageCheck } from "lucide-react"
import { DECISION_KIND_LABEL, DecisionCard } from "@/components/DecisionCard.tsx"
import { CatchUp, type CatchUpItem } from "@/components/arc/blocks/catch-up/catch-up"
import { markInboxRead, useInboxUpdates } from "@/lib/live.ts"
import { useSnapshot } from "@/lib/queries.ts"
import { PageContainer, PageHeader, PageSkeleton } from "@/components/Page.tsx"

export const Route = createFileRoute("/inbox")({ component: InboxPage })

function TaskLink({ id }: { id: string }) {
  return (
    <Link
      to="/tasks/$id"
      params={{ id }}
      className="inline-flex h-7 items-center whitespace-nowrap rounded-[7px] px-2 text-xs font-medium text-[color:var(--text-secondary)] transition-colors hover:bg-[color:var(--surface-muted)] hover:text-[color:var(--foreground)]"
    >
      查看任务
    </Link>
  )
}

const time = (stamp?: string) => stamp?.slice(11, 16) ?? ""
const meta = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ")

function InboxPage() {
  const { data: snap } = useSnapshot()
  const { notifications, read } = useInboxUpdates()
  if (!snap) return <PageSkeleton label="正在加载收件箱" narrow />

  const tasks = new Map(snap.tasks.map((task) => [task.id, task]))
  const decisions = new Set(snap.decisions.map((decision) => decision.id))
  const items: CatchUpItem[] = []

  for (const decision of snap.decisions) {
    const task = decision.taskId ? tasks.get(decision.taskId) : undefined
    const action = task && <TaskLink id={task.id} />
    if (decision.status === "pending") {
      items.push({
        id: "pending:" + decision.id, section: "needs-you", title: decision.question,
        meta: meta(DECISION_KIND_LABEL[decision.kind], task?.title, time(decision.createdAt)),
        icon: decision.kind === "triage" ? <ListChecks size={16} /> : <MessageCircleQuestion size={16} />,
        details: <DecisionCard d={decision} snap={snap} inline />, action,
      })
    } else if (decision.status === "answered" && decision.answeredAt?.startsWith(snap.today)) {
      items.push({
        id: "answered:" + decision.id, section: "decisions", title: decision.question,
        meta: meta(DECISION_KIND_LABEL[decision.kind], task?.title, time(decision.answeredAt)),
        icon: <ClipboardCheck size={16} />, canMarkRead: true, action,
      })
    }
  }

  for (const run of snap.assignments) {
    if (run.status !== "done" || !run.endedAt?.startsWith(snap.today)) continue
    const task = tasks.get(run.taskId)
    items.push({
      id: "delivery:" + run.id, section: "shipped", title: task?.title ?? run.taskId,
      meta: meta(run.role, time(run.endedAt)), icon: <PackageCheck size={16} />,
      canMarkRead: true, action: task && <TaskLink id={task.id} />,
    })
  }

  for (const notice of notifications) {
    if (notice.decisionId && decisions.has(notice.decisionId)) continue
    const task = notice.taskId ? tasks.get(notice.taskId) : undefined
    items.push({
      id: "notification:" + notice.id, section: "fyi", title: notice.title,
      meta: meta(notice.level === "urgent" ? "紧急" : undefined, task?.title, notice.at),
      icon: <Bell size={16} />, canMarkRead: true, action: task && <TaskLink id={task.id} />,
      details: notice.text && <p className="m-0 whitespace-pre-wrap">{notice.text}</p>,
    })
  }

  return <PageContainer narrow>
    <PageHeader title="收件箱" description="需要你决定的事、今天的交付和通知。" />
    <CatchUp items={items} read={read} onMarkRead={markInboxRead} />
  </PageContainer>
}
