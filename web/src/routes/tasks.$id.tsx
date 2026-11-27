import { useState } from "react"
import { createFileRoute, Link } from "@tanstack/react-router"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { ArrowLeftIcon, DownloadIcon, ExternalLinkIcon, SendIcon, SquareIcon, PlayIcon } from "lucide-react"
import { STATUSES, STATUS_LABEL } from "@server/web/contract.ts"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { toast } from "@/components/ui/toast"
import { useSnapshot, useTaskDetail, useTranscript, qk } from "@/lib/queries.ts"
import { downloadArtifact, post } from "@/lib/api.ts"
import { Pill } from "@/components/Pill.tsx"
import { Markdown } from "@/components/Markdown.tsx"
import { Transcript } from "@/components/Transcript.tsx"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"

export const Route = createFileRoute("/tasks/$id")({ component: TaskPage })

const fmt = (ts?: string) => (ts ? ts.slice(5, 16).replace("T", " ") : "")
const num = (v: unknown) => (typeof v === "number" ? v.toLocaleString("en-US") : "0")
/** frontmatter 里累计的 tokens。键是 snake_case，人可能手改过，所以逐个字段防御。 */
const tokensText = (value: unknown) => {
  const t = (value ?? {}) as Record<string, unknown>
  const cost = typeof t.cost === "number" && t.cost > 0 ? ` · 约 $${t.cost.toFixed(3)}` : ""
  return `输入 ${num(t.input)} · 输出 ${num(t.output)} · 缓存读 ${num(t.cache_read)} · 缓存写 ${num(t.cache_write)}${cost}`
}
const blockedBy = (value: unknown): string[] => (Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [])
const obsidianOpen = (path: string) => `obsidian://open?path=${encodeURIComponent(path)}`

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-sm font-medium text-muted-foreground">{title}</h2>
      {children}
    </section>
  )
}

function TaskPage() {
  const { id } = Route.useParams()
  const { data: snap } = useSnapshot()
  const { data: detail } = useTaskDetail(id)
  const running = detail?.running ?? false
  const { data: transcript } = useTranscript(id, running)
  const qc = useQueryClient()

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: qk.task(id) })
    void qc.invalidateQueries({ queryKey: qk.transcript(id) })
    void qc.invalidateQueries({ queryKey: qk.state })
  }

  const act = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => {
      toast.add({ title: "已执行" })
      invalidate()
    },
    onError: (e) => toast.add({ title: "失败", description: e instanceof Error ? e.message : String(e) }),
  })

  const download = useMutation({
    mutationFn: (path: string) => downloadArtifact(id, path),
    onError: (e) => toast.add({ title: "下载失败", description: e instanceof Error ? e.message : String(e) }),
  })

  if (!detail) {
    return (
      <div className="mx-auto flex max-w-3xl flex-col gap-3 p-6">
        <Skeleton className="h-8 w-2/3" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    )
  }

  const status = String(detail.meta.status ?? "")
  const title = String(detail.meta.title ?? id)
  const canDispatch = ["ready", "failed", "blocked", "review"].includes(status)

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6 p-6">
      <Card>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Link to="/board" className="text-muted-foreground">
              <Button variant="ghost" size="icon-sm" aria-label="返回看板">
                <ArrowLeftIcon />
              </Button>
            </Link>
            <h1 className="min-w-0 flex-1 truncate text-base font-semibold">{title}</h1>
            <Pill status={status} />
            <a href={obsidianOpen(detail.path)} target="_blank" rel="noreferrer">
              <Button variant="ghost" size="sm">
                <ExternalLinkIcon data-icon="inline-start" />
                Obsidian
              </Button>
            </a>
          </div>
          <p className="font-mono text-xs text-muted-foreground">
            {id}
            {detail.meta.source ? ` · 来源 ${String(detail.meta.source)}${detail.meta.source_id ? ` / ${String(detail.meta.source_id)}` : ""}` : ""}
            {detail.meta.role ? ` · 角色 ${String(detail.meta.role)}` : ""}
            {blockedBy(detail.meta.blocked_by).length > 0 ? ` · 等待 ${blockedBy(detail.meta.blocked_by).join("、")}` : ""}
          </p>
          {typeof detail.meta.tokens === "object" && detail.meta.tokens !== null && (
            <p className="font-mono text-xs text-muted-foreground">累计用量 {tokensText(detail.meta.tokens)}</p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {running ? (
              <RunningControls taskId={id} onAct={(fn) => act.mutate(fn)} busy={act.isPending} />
            ) : (
              <>
                <StatusSelect
                  value={status}
                  onChange={(s) => act.mutate(() => post(`/api/tasks/${id}/status`, { status: s }))}
                />
                {canDispatch && <DispatchControls taskId={id} snap={snap} onAct={(fn) => act.mutate(fn)} busy={act.isPending} hasHistory={detail.assignments.length > 0} />}
              </>
            )}
          </div>
        </CardContent>
      </Card>

      <Section title="笔记">
        <Card>
          <CardContent>
            <Markdown text={detail.body} />
          </CardContent>
        </Card>
      </Section>

      {detail.artifacts.length > 0 && (
        <Section title="产物">
          <Card>
            <CardContent className="flex flex-col gap-1">
              {detail.artifacts.map((f) => (
                <Button key={f} variant="outline" size="sm" className="justify-start" disabled={download.isPending} onClick={() => download.mutate(f)}>
                  <DownloadIcon data-icon="inline-start" />
                  <span className="truncate">{f}</span>
                </Button>
              ))}
            </CardContent>
          </Card>
        </Section>
      )}

      <Section title="Worker 会话">
        <Card>
          <CardContent>
            <Transcript items={transcript?.items ?? []} />
          </CardContent>
        </Card>
      </Section>

      {detail.assignments.length > 0 && (
        <Section title="派工记录">
          <Card>
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>时间</TableHead>
                    <TableHead>角色</TableHead>
                    <TableHead>状态</TableHead>
                    <TableHead>说明</TableHead>
                    <TableHead className="text-right">用量（输入 / 输出）</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {detail.assignments.map((a) => (
                    <TableRow key={a.id}>
                      <TableCell className="font-mono text-xs">
                        {fmt(a.createdAt)} → {fmt(a.endedAt) || "…"}
                      </TableCell>
                      <TableCell>{a.role}</TableCell>
                      <TableCell className="font-mono text-xs">{a.status}</TableCell>
                      <TableCell className="text-muted-foreground">{a.reason ?? ""}</TableCell>
                      <TableCell className="text-right font-mono text-xs text-muted-foreground">
                        {a.usage ? `${num(a.usage.input)} / ${num(a.usage.output)}` : "—"}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </Section>
      )}
    </div>
  )
}

function RunningControls({ taskId, onAct, busy }: { taskId: string; onAct: (fn: () => Promise<unknown>) => void; busy: boolean }) {
  const [msg, setMsg] = useState("")
  const send = () => {
    const text = msg.trim()
    if (!text) return
    onAct(() => post(`/api/tasks/${taskId}/message`, { text }).then(() => setMsg("")))
  }
  return (
    <>
      <AlertDialog>
        <AlertDialogTrigger render={<Button variant="destructive" size="sm" disabled={busy}><SquareIcon data-icon="inline-start" />停止</Button>} />
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>停止这个 Worker？</AlertDialogTitle>
            <AlertDialogDescription>任务会置为 failed，Router 会收到失败通知并决定是否重派。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>再想想</AlertDialogCancel>
            <AlertDialogAction onClick={() => onAct(() => post(`/api/tasks/${taskId}/abort`))}>停止</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Input
        value={msg}
        onChange={(e) => setMsg(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") send()
        }}
        placeholder="给 Worker 插句话…"
        className="max-w-80"
      />
      <Button variant="secondary" size="sm" disabled={busy || !msg.trim()} onClick={send}>
        <SendIcon data-icon="inline-start" />
        插话
      </Button>
    </>
  )
}

function StatusSelect({ value, onChange }: { value: string; onChange: (status: string) => void }) {
  return (
    <Select value={value} onValueChange={(v) => v && onChange(v as string)}>
      <SelectTrigger size="sm" className="w-32">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          <SelectLabel>状态</SelectLabel>
          {STATUSES.map((s) => (
            <SelectItem key={s} value={s}>
              {STATUS_LABEL[s]}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  )
}

function DispatchControls({
  taskId,
  snap,
  onAct,
  busy,
  hasHistory,
}: {
  taskId: string
  snap: ReturnType<typeof useSnapshot>["data"]
  onAct: (fn: () => Promise<unknown>) => void
  busy: boolean
  hasHistory: boolean
}) {
  const [instructions, setInstructions] = useState("")
  const [role, setRole] = useState("")
  const [fresh, setFresh] = useState(false)
  const defaultRole = snap?.system.roles.find((r) => r.name === "generalist")?.name ?? "generalist"

  return (
    <div className="flex w-full flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          disabled={busy}
          onClick={() =>
            onAct(() =>
              post(`/api/tasks/${taskId}/dispatch`, {
                instructions: instructions.trim() || undefined,
                role: role || undefined,
                fresh,
              }),
            )
          }
        >
          <PlayIcon data-icon="inline-start" />
          {hasHistory ? "再派一次" : "派给 Worker"}
        </Button>
        <Select value={role || defaultRole} onValueChange={(v) => setRole(v as string)}>
          <SelectTrigger size="sm" className="w-56">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              <SelectLabel>角色</SelectLabel>
              {(snap?.system.roles ?? [{ name: defaultRole }]).map((r) => (
                <SelectItem key={r.name} value={r.name}>
                  {r.name}
                  {r.description ? `：${r.description}` : ""}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <Checkbox id={`fresh-${taskId}`} checked={fresh} onCheckedChange={(c) => setFresh(c === true)} />
          新开会话（不沿用上次）
        </label>
      </div>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor={`dispatch-${taskId}`} className="text-xs text-muted-foreground">
            派工指令（留空则让 Worker 先读任务笔记）
          </FieldLabel>
          <Textarea
            id={`dispatch-${taskId}`}
            className="min-h-16"
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
          />
        </Field>
      </FieldGroup>
    </div>
  )
}
