import { useMemo } from "react"
import { useState } from "react"
import { Link } from "@tanstack/react-router"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Download, Wrench } from "lucide-react"
import type { TranscriptItem } from "@server/web/contract.ts"
import { STATUS_LABEL } from "@server/web/contract.ts"
import { ToolCall } from "@/components/arc/tool-call/tool-call"
import type { ToolCallInput } from "@/components/arc/tool-call/tool-call-types"
import { Markdown } from "@/components/arc/blocks/ai-chat/chat-markdown"
import { Alert } from "@/components/arc/alert/alert"
import { Button } from "@/components/arc/button/button"
import { Checkbox } from "@/components/arc/checkbox/checkbox"
import { Dialog, DialogContent, DialogTrigger } from "@/components/arc/dialog/dialog"
import { Input } from "@/components/arc/input/input"
import { Select } from "@/components/arc/select/select"
import { Textarea } from "@/components/arc/textarea/textarea"
import { Timeline, type TimelineEvent } from "@/components/arc/timeline/timeline"
import { downloadArtifact, post } from "@/lib/api.ts"
import { argsSummary, mergeTranscript, toolLabel } from "@/lib/transcript.ts"
import { qk, useSnapshot, useTaskDetail, useTranscript } from "@/lib/queries.ts"
import styles from "@/components/arc/blocks/kanban-board/kanban-board.module.css"

function parseArgs(args: string): ToolCallInput {
  try {
    const parsed = JSON.parse(args) as unknown
    return (parsed && typeof parsed === "object" ? parsed : { input: args }) as ToolCallInput
  } catch {
    return { input: args }
  }
}

/** Worker 会话：人的插话、Worker 正文与工具调用，用 Arc 原件呈现。 */
function WorkerTranscript({ items }: { items: TranscriptItem[] }) {
  const { groups } = useMemo(() => mergeTranscript(items), [items])
  if (!items.length) return <p className="m-0 text-sm text-[color:var(--text-muted)]">还没有会话记录。</p>
  return (
    <div className="grid gap-3">
      {groups.map((group) => group.kind === "user" ? (
        <p key={group.index} className="m-0 whitespace-pre-wrap rounded-[var(--radius-control)] bg-[color:var(--surface-muted)] px-3 py-2 text-[13px]">
          {group.item.text}
        </p>
      ) : (
        <div key={group.index} className="grid gap-2">
          {group.steps.map((step) => (
            <div key={step.index} className="grid gap-2">
              {step.item.text && <Markdown source={step.item.text} />}
              {step.calls.map((call) => (
                <ToolCall
                  key={call.id}
                  id={call.id}
                  tool={{ name: toolLabel(call.name), mark: <Wrench size={13} strokeWidth={1.75} aria-hidden="true" /> }}
                  title={toolLabel(call.name)}
                  summary={argsSummary(call.args) || undefined}
                  status={call.result?.isError ? "error" : "success"}
                  message={call.result?.isError ? call.result.text.slice(0, 300) : undefined}
                  input={parseArgs(call.args)}
                  output={{ type: "text", text: call.result?.text.slice(0, 1200) ?? "" }}
                />
              ))}
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

import { KanbanStatusPicker, type KanbanColumn } from "@/components/arc/blocks/kanban-board/kanban-board"

export function TaskDetails({ id, columns, onStatusChange, statusBusy }: {
  id: string
  columns: KanbanColumn[]
  onStatusChange: (from: string, to: string) => void
  statusBusy: boolean
}) {
  const { data: snap } = useSnapshot()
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

  return (
    <>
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
      {detail.running && <section className={styles.peekSection}>
        <form className="grid gap-3" onSubmit={(event) => {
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
      </section>}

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
      {!!detail.artifacts.length && <section className={styles.peekSection}>
        <div className={styles.sectionHead}><h3>产物</h3></div>
        <div className="grid gap-2">
          {detail.artifacts.map((file) => (
            <Button key={file} variant="ghost" size="sm" disabled={download.isPending} onClick={() => download.mutate(file)}>
              <Download size={14} /><span className="min-w-0 truncate" title={file}>{file}</span>
            </Button>
          ))}
          {download.isError && <Alert tone="danger" title="下载失败">{download.error.message}</Alert>}
        </div>
      </section>}
      <section className={styles.peekSection}>
        <div className={styles.sectionHead}><h3>Worker 会话</h3></div>
        {transcriptError ? <Button size="sm" variant="ghost" onClick={() => void retryTranscript()}>重新加载会话</Button>
          : <WorkerTranscript items={transcript?.items ?? []} />}
      </section>
      {!!history.length && <section className={styles.peekSection}>
        <div className={styles.sectionHead}><h3>派工记录</h3></div>
        <Timeline events={history} now={Date.now()} label="派工记录" locale="zh-CN" timeZone={Intl.DateTimeFormat().resolvedOptions().timeZone} />
      </section>}
    </>
  )
}
