import { useMemo, useRef, useState } from "react"
import { useMatch, useNavigate, useRouter } from "@tanstack/react-router"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { STATUSES, STATUS_LABEL } from "@server/web/contract.ts"
import { KanbanBoard } from "@/components/arc/blocks/kanban-board/kanban-board"
import type { KanbanCard, KanbanLabel, KanbanStatusKind } from "@/components/arc/blocks/kanban-board/kanban-board"
import { Alert } from "@/components/arc/alert/alert"
import { ScreenShellButton } from "@/components/arc/screen-shell/screen-shell"
import { Dialog, DialogContent } from "@/components/arc/dialog/dialog"
import { post } from "@/lib/api.ts"
import { qk, useSnapshot } from "@/lib/queries.ts"
import { WorkspaceShell } from "./AppShell.tsx"
import { NewTaskForm } from "./NewTaskForm.tsx"
import { TaskDetails } from "./TaskDetails.tsx"

const kinds: Record<(typeof STATUSES)[number], KanbanStatusKind> = {
  candidate: "backlog", ready: "unstarted", running: "started", review: "review", waiting: "review",
  done: "done", blocked: "unstarted", failed: "unstarted", dropped: "backlog",
}
const allColumns = STATUSES.map((id) => ({ id, name: STATUS_LABEL[id], kind: kinds[id] }))
// 完成与放弃是终态，默认折叠成一个计数；失败和阻塞需要人处理，始终显示。
const closedStatuses = new Set<string>(["done", "dropped"])
const roleId = (role?: string) => role ? "role:" + encodeURIComponent(role) : "unassigned"
const priorityMap: Record<string, KanbanCard["priority"]> = { urgent: "urgent", high: "high", normal: "medium", medium: "medium", low: "low" }

export function TaskBoard() {
  const { data: snap } = useSnapshot()
  const id = useMatch({ from: "/_task-workspace/tasks/$id", shouldThrow: false, select: (match) => match.params.id }) ?? null
  const navigate = useNavigate()
  const router = useRouter()
  const qc = useQueryClient()
  const [newOpen, setNewOpen] = useState(false)
  const [showClosed, setShowClosed] = useState(false)
  const moving = useRef(false)
  const openedFromBoard = useRef(false)
  const dialogOrigin = useRef<HTMLElement | null>(null)
  const board = useMemo(() => {
    const sources = new Set<string>()
    const roles = new Set<string>()
    const cards: KanbanCard[] = (snap?.tasks ?? []).map((task) => {
      if (task.source) sources.add(task.source)
      if (task.role) roles.add(task.role)
      return {
        id: task.id, title: task.title, column: Object.hasOwn(kinds, task.status) ? task.status : "candidate",
        // 分组时给未分派的任务保留自己的泳道。
        assignee: roleId(task.role), labels: task.source ? [task.source] : [],
        priority: priorityMap[task.priority ?? ""],
      }
    })
    const people = [...roles].map((name) => ({ id: roleId(name), name }))
    if (cards.some((card) => card.assignee === roleId())) people.push({ id: roleId(), name: "未分派" })
    const labels: KanbanLabel[] = [...sources].map((name) => ({ id: name, name, tone: "sky" }))
    const closedCount = cards.filter((card) => closedStatuses.has(card.column)).length
    return { cards, people, labels, closedCount }
  }, [snap?.tasks])

  const { closedCount, ...boardData } = board
  const openStatus = id ? snap?.tasks.find((task) => task.id === id)?.status : undefined
  // 打开的任务在被折叠的列里时自动展开，否则详情面板找不到对应的卡片。
  const expanded = showClosed || (openStatus !== undefined && closedStatuses.has(openStatus))
  const visibleColumns = expanded ? allColumns : allColumns.filter((column) => !closedStatuses.has(column.id))
  const visibleCards = expanded ? boardData.cards : boardData.cards.filter((card) => !closedStatuses.has(card.column))

  const status = useMutation({
    mutationFn: ({ taskId, to }: { taskId: string; to: string }) => post(
      "/api/tasks/" + encodeURIComponent(taskId) + "/status", { status: to },
    ),
    onSettled: async (_, __, { taskId }) => {
      try {
        await Promise.all([
          qc.invalidateQueries({ queryKey: qk.state }),
          qc.invalidateQueries({ queryKey: qk.task(taskId) }),
        ])
      } finally { moving.current = false }
    },
  })

  function canMove(taskId: string) {
    return !moving.current && !snap?.assignments.some((a) => a.taskId === taskId && a.status === "running")
  }

  function move(taskId: string, from: string, to: string) {
    const task = snap?.tasks.find((item) => item.id === taskId)
    if (!canMove(taskId) || to === from || (task && task.status !== from)) return
    moving.current = true
    status.mutate({ taskId, to })
  }

  function select(taskId: string | null) {
    if (taskId) {
      if (!id) openedFromBoard.current = true
      void navigate({ to: "/tasks/$id", params: { id: taskId }, replace: id !== null })
    } else if (openedFromBoard.current) {
      openedFromBoard.current = false
      router.history.back()
    } else void navigate({ to: "/board", replace: true })
  }

  return (
    <>
      <KanbanBoard columns={visibleColumns} {...boardData} cards={visibleCards} selectedId={id} onSelect={select} canMove={canMove} onMove={move}
        onNew={() => { dialogOrigin.current = document.activeElement as HTMLElement | null; setNewOpen(true) }}
        renderDetails={(taskId) => <TaskDetails id={taskId} columns={allColumns}
          onStatusChange={(from, to) => move(taskId, from, to)} statusBusy={status.isPending}
        />}
        renderShell={(header, content) => <WorkspaceShell header={{ ...header, actions: <>
          {closedCount > 0 && (
            <ScreenShellButton variant="secondary" onClick={() => setShowClosed((value) => !value)}>
              {expanded ? "收起已结束" : "显示已结束 " + closedCount}
            </ScreenShellButton>
          )}
          {header.actions}
        </> }}>
          {status.isError && <Alert title="状态更新失败" tone="danger" onDismiss={status.reset}>{status.error.message}</Alert>}
          {content}
        </WorkspaceShell>}
      />
      <Dialog open={newOpen} onOpenChange={setNewOpen}>
        <DialogContent title="新建任务" description="填写要做的事，可选择立即派给 Worker。" onCloseAutoFocus={(event) => {
          event.preventDefault()
          dialogOrigin.current?.focus()
        }}>
          <NewTaskForm defaultDispatch={false} onSuccess={(taskId) => { dialogOrigin.current = null; setNewOpen(false); select(taskId) }} />
        </DialogContent>
      </Dialog>
    </>
  )
}

