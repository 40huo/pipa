import { useLayoutEffect, useMemo, useRef, useState } from "react"
import { useNavigate } from "@tanstack/react-router"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { STATUSES, STATUS_LABEL } from "@server/web/contract.ts"
import { KanbanBoard } from "@/components/arc/blocks/kanban-board/kanban-board"
import type { KanbanCard, KanbanLabel, KanbanStatusKind } from "@/components/arc/blocks/kanban-board/kanban-board"
import { Alert } from "@/components/arc/alert/alert"
import { ScreenShellButton } from "@/components/arc/screen-shell/screen-shell"
import type { ScreenShellHeader } from "@/components/arc/screen-shell/screen-shell"
import { Dialog, DialogContent } from "@/components/arc/dialog/dialog"
import { post } from "@/lib/api.ts"
import { qk, useSnapshot } from "@/lib/queries.ts"
import { useSetShellHeader } from "./AppShell.tsx"
import { NewTaskForm } from "./NewTaskForm.tsx"

const kinds: Record<(typeof STATUSES)[number], KanbanStatusKind> = {
  candidate: "backlog",
  ready: "unstarted",
  running: "started",
  review: "review",
  waiting: "review",
  done: "done",
  blocked: "blocked",
  failed: "failed",
  dropped: "backlog",
}
const allColumns = STATUSES.map((id) => ({ id, name: STATUS_LABEL[id], kind: kinds[id] }))
const coreStatuses = new Set<string>(["candidate", "ready", "running", "review"])
const dynamicStatuses = new Set<string>(["waiting", "blocked", "failed"])
const closedStatuses = new Set<string>(["done", "dropped"])
const roleId = (role?: string) => role ? "role:" + encodeURIComponent(role) : "unassigned"
const priorityMap: Record<string, KanbanCard["priority"]> = { urgent: "urgent", high: "high", normal: "medium", medium: "medium", low: "low" }

function ShellHeaderSync({ header }: { header: ScreenShellHeader }) {
  const setHeader = useSetShellHeader()
  useLayoutEffect(() => {
    setHeader(header)
  })
  useLayoutEffect(() => () => setHeader(null), [setHeader])
  return null
}

/** 任务看板：聚焦态势总览、筛选与拖拽改状态；点开卡片直接进入独立全页任务与 Worker 执行工作台。 */
export function TaskBoard() {
  const { data: snap } = useSnapshot()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [newOpen, setNewOpen] = useState(false)
  const [showClosed, setShowClosed] = useState(false)
  const moving = useRef(false)
  const dialogOrigin = useRef<HTMLElement | null>(null)

  const runningSet = useMemo(
    () => new Set((snap?.assignments ?? []).filter((a) => a.status === "running").map((a) => a.taskId)),
    [snap?.assignments],
  )

  const board = useMemo(() => {
    const sources = new Set<string>()
    const roles = new Set<string>()
    const nonEmptyStatuses = new Set<string>()
    const cards: KanbanCard[] = (snap?.tasks ?? []).map((task) => {
      if (task.source) sources.add(task.source)
      if (task.role) roles.add(task.role)
      const col = Object.hasOwn(kinds, task.status) ? task.status : "candidate"
      nonEmptyStatuses.add(col)
      return {
        id: task.id,
        title: task.title,
        column: col,
        // 分组时给未分派的任务保留自己的泳道。
        assignee: roleId(task.role),
        labels: task.source ? [task.source] : [],
        priority: priorityMap[task.priority ?? ""],
        running: runningSet.has(task.id) || undefined,
        blockedCount: task.blockedBy?.length || undefined,
        planned: task.planned,
      }
    })
    const people = [...roles].map((name) => ({ id: roleId(name), name }))
    if (cards.some((card) => card.assignee === roleId())) people.push({ id: roleId(), name: "未分派" })
    const labels: KanbanLabel[] = [...sources].map((name) => ({ id: name, name, tone: "sky" }))
    const closedCount = cards.filter((card) => closedStatuses.has(card.column)).length
    return { cards, people, labels, closedCount, nonEmptyStatuses }
  }, [snap?.tasks, runningSet])

  const { closedCount, nonEmptyStatuses, ...boardData } = board
  // 核心 4 列始终展示；等待/阻塞/失败仅在非空时自动现身；已结束默认收起。
  const visibleColumnIds = useMemo(() => new Set<string>(allColumns.filter((column) => {
    if (coreStatuses.has(column.id)) return true
    if (showClosed) return true
    if (dynamicStatuses.has(column.id) && nonEmptyStatuses.has(column.id)) return true
    return false
  }).map((column) => column.id)), [showClosed, nonEmptyStatuses])

  const visibleColumns = allColumns.filter((column) => visibleColumnIds.has(column.id))
  const visibleCards = showClosed ? boardData.cards : boardData.cards.filter((card) => visibleColumnIds.has(card.column))
  const hiddenExtraCols = allColumns.length - visibleColumns.length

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
    return !moving.current && !runningSet.has(taskId)
  }

  function move(taskId: string, from: string, to: string) {
    const task = snap?.tasks.find((item) => item.id === taskId)
    if (!canMove(taskId) || to === from || (task && task.status !== from)) return
    moving.current = true
    status.mutate({ taskId, to })
  }

  function openTask(taskId: string | null) {
    if (taskId) void navigate({ to: "/tasks/$id", params: { id: taskId } })
  }

  return (
    <>
      <KanbanBoard
        columns={visibleColumns}
        {...boardData}
        cards={visibleCards}
        selectedId={null}
        onSelect={openTask}
        canMove={canMove}
        onMove={move}
        onNew={() => { dialogOrigin.current = document.activeElement as HTMLElement | null; setNewOpen(true) }}
        renderDetails={() => null}
        renderShell={(header, content) => {
          const toggleLabel = showClosed
            ? "收起已结束"
            : closedCount > 0
              ? `已结束 ${closedCount}`
              : hiddenExtraCols > 0
                ? "全部列"
                : null
          const merged: ScreenShellHeader = {
            ...header,
            actions: (
              <>
                {toggleLabel && (
                  <ScreenShellButton variant="secondary" onClick={() => setShowClosed((value) => !value)}>
                    {toggleLabel}
                  </ScreenShellButton>
                )}
                {header.actions}
              </>
            ),
          }
          return (
            <>
              <ShellHeaderSync header={merged} />
              {status.isError && (
                <div className="px-4 pt-3">
                  <Alert title="状态更新失败" tone="danger" onDismiss={status.reset}>{status.error.message}</Alert>
                </div>
              )}
              {content}
            </>
          )
        }}
      />
      <Dialog open={newOpen} onOpenChange={setNewOpen}>
        <DialogContent
          title="新建任务"
          description="填写要做的事，可选择立即派给 Worker。"
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            dialogOrigin.current?.focus()
          }}
        >
          <NewTaskForm
            defaultDispatch={false}
            onSuccess={(taskId) => {
              dialogOrigin.current = null
              setNewOpen(false)
              openTask(taskId)
            }}
          />
        </DialogContent>
      </Dialog>
    </>
  )
}
