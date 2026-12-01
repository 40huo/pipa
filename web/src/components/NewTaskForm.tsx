import { useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Alert } from "@/components/arc/alert/alert"
import { Button } from "@/components/arc/button/button"
import { Checkbox } from "@/components/arc/checkbox/checkbox"
import { Input } from "@/components/arc/input/input"
import { Textarea } from "@/components/arc/textarea/textarea"
import { toast } from "@/lib/toast.ts"
import { post } from "@/lib/api.ts"
import { qk } from "@/lib/queries.ts"

interface NewTaskFormProps {
  onSuccess?: (id: string) => void
  defaultDispatch?: boolean
}

export function NewTaskForm({ onSuccess, defaultDispatch = true }: NewTaskFormProps = {}) {
  const qc = useQueryClient()
  const [title, setTitle] = useState("")
  const [instructions, setInstructions] = useState("")
  const [dispatch, setDispatch] = useState(defaultDispatch)
  const [allowWorkerDone, setAllowWorkerDone] = useState(false)
  const finish = (id: string) => {
    toast.add({ title: "已记下" })
    onSuccess?.(id)
  }

  const start = useMutation({
    mutationFn: ({ id, instructions }: { id: string; instructions?: string }) => post(
      `/api/tasks/${encodeURIComponent(id)}/dispatch`,
      { instructions: instructions || "请先读任务笔记，完成它。", fresh: true },
    ),
    onSuccess: (_, { id }) => finish(id),
    onSettled: (_, __, { id }) => {
      void qc.invalidateQueries({ queryKey: qk.state })
      void qc.invalidateQueries({ queryKey: qk.task(id) })
    },
  })
  const create = useMutation({
    // 派工失败时任务已经落盘，重试只派工，避免再建一件同名任务。
    mutationFn: (input: { title: string; instructions?: string; dispatch: boolean; allowWorkerDone: boolean }) =>
      post<{ id: string }>("/api/tasks", { title: input.title, instructions: input.instructions, ...(input.allowWorkerDone ? { allowWorkerDone: true } : {}) }),
    onSuccess: ({ id }, input) => {
      void qc.invalidateQueries({ queryKey: qk.state })
      if (input.dispatch) start.mutate({ id, instructions: input.instructions })
      else finish(id)
    },
  })
  const busy = create.isPending || start.isPending

  if (start.isError && start.variables) {
    const request = start.variables
    return (
      <div className="grid gap-3">
        <Alert title="任务已建，派工失败" tone="warning">{start.error.message}</Alert>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => start.mutate(request)}>重试派工</Button>
          <Button size="sm" variant="secondary" onClick={() => finish(request.id)}>完成</Button>
        </div>
      </div>
    )
  }

  return (
    <form className="grid gap-4" onSubmit={(event) => {
      event.preventDefault()
      if (!title.trim() || busy || create.isSuccess) return
      create.mutate({ title: title.trim(), instructions: instructions.trim() || undefined, dispatch, allowWorkerDone })
    }}>
      <Input label="要做什么" value={title} onChange={(event) => setTitle(event.target.value)} disabled={busy} required />
      <Textarea label="怎么算完成（可选）" value={instructions} onChange={(event) => setInstructions(event.target.value)} disabled={busy} />
      <Checkbox label="建完立刻派给 Worker" checked={dispatch} disabled={busy} onCheckedChange={(value) => setDispatch(value === true)} />
      <Checkbox label="允许 Worker 直接标为已完成（跳过验收）" checked={allowWorkerDone} disabled={busy} onCheckedChange={(value) => setAllowWorkerDone(value === true)} />
      {create.isError && <Alert tone="danger" title="提交任务失败">{create.error.message}</Alert>}
      <Button type="submit" disabled={!title.trim() || create.isSuccess} loading={busy}>新建任务</Button>
    </form>
  )
}
