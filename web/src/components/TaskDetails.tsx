import { useEffect, useMemo, useState } from "react"
import type { ReactNode } from "react"
import { Link } from "@tanstack/react-router"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Download } from "lucide-react"
import type { Assignment, TranscriptItem } from "@server/web/contract.ts"
import { STATUS_LABEL } from "@server/web/contract.ts"
import { TranscriptToolGroup, transcriptTool } from "@/components/TranscriptToolGroup.tsx"
import { Markdown } from "@/components/arc/blocks/ai-chat/chat-markdown"
import { AgentRun } from "@/components/arc/blocks/agent-run/agent-run"
import { KanbanStatusPicker, type KanbanColumn } from "@/components/arc/blocks/kanban-board/kanban-board"
import { Alert } from "@/components/arc/alert/alert"
import { Button } from "@/components/arc/button/button"
import { Checkbox } from "@/components/arc/checkbox/checkbox"
import { Dialog, DialogContent, DialogTrigger } from "@/components/arc/dialog/dialog"
import { Input } from "@/components/arc/input/input"
import { Select } from "@/components/arc/select/select"
import { Textarea } from "@/components/arc/textarea/textarea"
import { Timeline, type TimelineEvent } from "@/components/arc/timeline/timeline"
import { downloadArtifact, post } from "@/lib/api.ts"
import { mergeTranscript } from "@/lib/transcript.ts"
import { qk, useSnapshot, useTaskDetail, useTranscript } from "@/lib/queries.ts"
import styles from "@/components/arc/blocks/kanban-board/kanban-board.module.css"

/** Worker 会话：人的插话、Worker 正文与工具调用，用 Arc 原件呈现。 */
function WorkerTranscript({ items }: { items: TranscriptItem[] }) {
  const { groups } = useMemo(() => mergeTranscript(items), [items])
  if (!items.length) return <p className="m-0 text-sm text-[color:var(--text-muted)]">还没有会话记录。</p>
  return (
    <div className="grid gap-3">
      {groups.map((group) => group.kind === "user" ? (
        <p key={group.index} className="m-0 whitespace-pre-wrap rounded-[var(--radius-control)] bg-[color:var(--surface-muted)] px-3 py-2 text-[length:var(--text-sm)]">
          {group.item.text}
        </p>
      ) : (
        <div key={group.index} className="grid gap-2">
          <TranscriptToolGroup tools={group.steps.flatMap((step) => step.calls.map(transcriptTool))} />
          {group.steps.map((step) => step.item.text && <Markdown key={step.index} source={step.item.text} />)}
        </div>
      ))}
    </div>
  )
}

function WorkerRunCard({ run, now, updatedAt, activity, artifacts, controls }: {
  run: Assignment; now?: string; updatedAt: number; activity: ReactNode; artifacts: ReactNode; controls: ReactNode
}) {
  const [observedAt, setObservedAt] = useState(Date.now)
  useEffect(() => {
    if (run.status !== "running") return
    const timer = window.setInterval(() => setObservedAt(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [run.status])

  const end = run.status === "running" ? now : run.endedAt
  // 派工和快照都用内核墙钟，浏览器只增加快照之后经过的时间。
  const age = run.status === "running" ? Math.max(0, observedAt - updatedAt) : 0
  const elapsed = end && run.startedAt ? Date.parse(end + "Z") - Date.parse(run.startedAt + "Z") + age : NaN
  const hasResult = run.reason || run.lastText || run.usage || artifacts
  return <AgentRun role={run.role} status={run.status} elapsedMs={Number.isFinite(elapsed) ? Math.max(0, elapsed) : undefined}
    activity={activity} controls={controls} result={hasResult && <>
      {run.reason && <p className="m-0 whitespace-pre-wrap text-[color:var(--text-secondary)]">{run.reason}</p>}
      {run.lastText && <details>
        <summary className="cursor-pointer font-medium">Worker 汇报</summary>
        <Markdown source={run.lastText} />
      </details>}
      {run.usage && <p className="m-0 text-xs text-[color:var(--text-muted)]">
        输入 {run.usage.input.toLocaleString()} · 输出 {run.usage.output.toLocaleString()} tokens
      </p>}
      {artifacts}
    </>} />
}

export function TaskDetails({ id, columns, onStatusChange, statusBusy }: {
  id: string
  columns: KanbanColumn[]
  onStatusChange: (from: string, to: string) => void
  statusBusy: boolean
}) {
  const { data: snap, dataUpdatedAt } = useSnapshot()
  const { data: detail, isError, error, refetch } = useTaskDetail(id)
  const { data: transcript, isError: transcriptError, refetch: retryTranscript } = useTranscript(id, detail?.running ?? false)
  const qc = useQueryClient()
  const [message, setMessage] = useState("")
  const [instructions, setInstructions] = useState("")
  const [role, setRole] = useState("")
  const [fresh, setFresh] = useState(false)
  const [stopOpen, setStopOpen] = useState(false)
  const endpoint = "/api/tasks/" + encodeURIComponent(id)

  const act = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => Promise.all([
      qc.invalidateQueries({ queryKey: qk.task(id) }),
      qc.invalidateQueries({ queryKey: qk.transcript(id) }),
      qc.invalidateQueries({ queryKey: qk.state }),
    ]),
  })
  const download = useMutation({ mutationFn: (path: string) => downloadArtifact(id, path) })

  if (!detail && isError) return <Alert tone="danger" title="无法打开任务">
    <p>{error.message}</p><Button size="sm" variant="ghost" onClick={() => void refetch()}>重试</Button>
  </Alert>
  if (!detail) return <p role="status">正在加载任务…</p>

  const status = String(detail.meta.status ?? "")
  const roles = snap?.system.roles ?? []
  const defaultRole = roles.find((option) => option.name === "generalist")?.name ?? roles[0]?.name ?? "generalist"
  const canDispatch = ["ready", "failed", "blocked", "review"].includes(status)
  const dependencies = Array.isArray(detail.meta.blocked_by)
    ? detail.meta.blocked_by.filter((item): item is string => typeof item === "string") : []
  const history: TimelineEvent[] = detail.assignments.map((run) => ({
    id: run.id, at: run.endedAt ?? run.createdAt, actor: run.role,
    title: STATUS_LABEL[run.status] ?? run.status,
    meta: run.reason,
    tone: run.status === "failed" ? "danger" : run.status === "done" ? "success" : "neutral",
    detail: run.usage ? "输入 " + run.usage.input.toLocaleString() + " · 输出 " + run.usage.output.toLocaleString() : undefined,
  }))
  const busy = act.isPending || statusBusy
  const run = detail.assignments.find((entry) => entry.status === "running") ?? detail.assignments[0]
  const activity = transcriptError ? (
    <Button size="sm" variant="ghost" onClick={() => void retryTranscript()}>重新加载会话</Button>
  ) : transcript ? <WorkerTranscript items={transcript.items} /> : <p role="status" className="m-0">正在读取会话…</p>
  const artifacts = detail.artifacts.length ? <div className="grid gap-2">
    <h4 className="m-0 font-medium">任务产物 <span className="text-[color:var(--text-muted)]">{detail.artifacts.length}</span></h4>
    {detail.artifacts.map((file) => (
      <Button key={file} variant="ghost" size="sm" disabled={download.isPending} onClick={() => download.mutate(file)}>
        <Download size={14} aria-hidden="true" /><span className="min-w-0 truncate" title={file}>{file}</span>
      </Button>
    ))}
    {download.isError && <Alert tone="danger" title="下载失败">{download.error.message}</Alert>}
  </div> : null

  const workerControls = detail.running && <form className="grid gap-3" onSubmit={(event) => {
    event.preventDefault()
    if (!message.trim() || busy) return
    act.mutate(async () => { await post(endpoint + "/message", { text: message.trim() }); setMessage("") })
  }}>
    <Input label="给 Worker 插句话" value={message} onChange={(event) => setMessage(event.target.value)} />
    <div className="flex flex-wrap gap-2">
      <Button type="submit" size="sm" loading={act.isPending} disabled={!message.trim() || busy}>发送补充</Button>
      <Dialog open={stopOpen} onOpenChange={setStopOpen}>
        <DialogTrigger asChild><Button type="button" size="sm" variant="danger" disabled={busy}>停止 Worker</Button></DialogTrigger>
        <DialogContent title="停止这个 Worker？" description="任务会标记为失败，Router 会收到通知。">
          <Button size="sm" variant="danger" loading={act.isPending} onClick={() => act.mutate(async () => {
            await post(endpoint + "/abort")
            setStopOpen(false)
          })}>确认停止</Button>
          {act.isError && <Alert tone="danger" title="停止失败">{act.error.message}</Alert>}
        </DialogContent>
      </Dialog>
    </div>
  </form>

  return (
    <>
      {run && <WorkerRunCard key={run.id} run={run} now={snap?.now} updatedAt={dataUpdatedAt}
        activity={activity} artifacts={artifacts} controls={workerControls} />}
      <dl className={styles.props}>
        <div><dt>状态</dt><dd>{detail.running ? STATUS_LABEL[status] ?? status :
          <KanbanStatusPicker columns={columns} value={status} disabled={busy}
            onChange={(value) => onStatusChange(status, value)} />}
        </dd></div>
        {detail.meta.role != null && <div><dt>角色</dt><dd>{String(detail.meta.role)}</dd></div>}
        {detail.meta.source != null && <div><dt>来源</dt><dd>{String(detail.meta.source)}{detail.meta.source_id != null && " · " + String(detail.meta.source_id)}</dd></div>}
        {dependencies.length > 0 && <div><dt>等待</dt><dd>{dependencies.map((taskId) => (
          <Link key={taskId} to="/tasks/$id" params={{ id: taskId }} replace className="mr-2 wrap-anywhere">{taskId}</Link>
        ))}</dd></div>}
        <div><dt>笔记</dt><dd><a href={"obsidian://open?path=" + encodeURIComponent(detail.path)} className="underline">在 Obsidian 中打开</a></dd></div>
      </dl>

      {act.isError && <Alert tone="danger" title="任务操作失败">{act.error.message}</Alert>}
      {!run && workerControls && <section className={styles.peekSection}>{workerControls}</section>}

      {!detail.running && canDispatch && <section className={styles.peekSection}>
        <div className={styles.sectionHead}><h3>派工</h3></div>
        <form className="grid gap-3" onSubmit={(event) => {
          event.preventDefault()
          if (busy) return
          act.mutate(() => post(endpoint + "/dispatch", { instructions: instructions.trim() || undefined, role: role || undefined, fresh }))
        }}>
          <Select label="派工角色" value={role || defaultRole} onValueChange={setRole}
            options={roles.length ? roles.map((option) => ({ value: option.name, label: option.name })) : [{ value: defaultRole, label: defaultRole }]} />
          <Textarea label="派工指令（可选）" value={instructions} onChange={(event) => setInstructions(event.target.value)} />
          <Checkbox label="新开会话" checked={fresh} onCheckedChange={(value) => setFresh(value === true)} />
          <Button type="submit" size="sm" loading={act.isPending} disabled={busy}>{history.length ? "再派一次" : "派给 Worker"}</Button>
        </form>
      </section>}

      <section className={styles.peekSection}>
        <div className={styles.sectionHead}><h3>笔记</h3></div>
        <Markdown source={detail.body} />
      </section>
      {!run && <section className={styles.peekSection}>
        <div className={styles.sectionHead}><h3>Worker 会话</h3></div>
        {activity}
        {artifacts}
      </section>}
      {!!history.length && <section className={styles.peekSection}>
        <div className={styles.sectionHead}><h3>派工记录</h3></div>
        <Timeline events={history} now={Date.now()} label="派工记录" locale="zh-CN" timeZone={Intl.DateTimeFormat().resolvedOptions().timeZone} />
      </section>}
    </>
  )
}
