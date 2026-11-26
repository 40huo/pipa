import { useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { CheckIcon, CornerDownLeftIcon } from "lucide-react"
import type { Decision, StateSnapshot } from "@server/web/contract.ts"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Field, FieldGroup } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { toast } from "@/components/ui/toast"
import { post } from "@/lib/api.ts"
import { qk } from "@/lib/queries.ts"

const KIND_LABEL: Record<string, string> = { triage: "晨报筛选", feedback: "日报反馈", question: "提问", other: "提问" }

const fmt = (ts?: string) => (ts ? ts.slice(5, 16).replace("T", " ") : "")

function titlesOf(snap: StateSnapshot): Record<string, string> {
  return Object.fromEntries(snap.tasks.map((t) => [t.id, t.title]))
}

/** 模型发来的待决项：筛选清单 / 单选 / 自由回答。 */
export function DecisionCard({ d, snap }: { d: Decision; snap: StateSnapshot }) {
  const qc = useQueryClient()
  const titles = titlesOf(snap)

  const answer = useMutation({
    mutationFn: (answer: unknown) => post(`/api/decisions/${d.id}/answer`, { answer }),
    onSuccess: () => {
      toast.add({ title: "已回答" })
      void qc.invalidateQueries({ queryKey: qk.state })
    },
    onError: (e) => toast.add({ title: "回答失败", description: e instanceof Error ? e.message : String(e) }),
  })

  return (
    <Card className="border-ring/40">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-sm">
          <Badge variant="secondary">{KIND_LABEL[d.kind] ?? "提问"}</Badge>
          <span className="ml-auto font-mono text-[11px] font-normal text-muted-foreground">{fmt(d.createdAt)}</span>
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <p className="text-sm whitespace-pre-wrap">{d.question}</p>
        {d.multi && d.options ? (
          <MultiChoice d={d} titles={titles} onSubmit={(v) => answer.mutate(v)} busy={answer.isPending} />
        ) : d.options ? (
          <div className="flex flex-wrap gap-2">
            {d.options.map((opt) => (
              <Button key={opt} variant="secondary" disabled={answer.isPending} onClick={() => answer.mutate(opt)}>
                {titles[opt] ?? opt}
              </Button>
            ))}
          </div>
        ) : (
          <FreeText onSubmit={(v) => answer.mutate(v)} busy={answer.isPending} />
        )}
      </CardContent>
    </Card>
  )
}

function MultiChoice({
  d,
  titles,
  onSubmit,
  busy,
}: {
  d: Decision
  titles: Record<string, string>
  onSubmit: (value: { selected: string[]; dropRest: boolean }) => void
  busy: boolean
}) {
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [dropRest, setDropRest] = useState(false)
  const toggle = (opt: string, checked: boolean) => {
    const next = new Set(picked)
    if (checked) next.add(opt)
    else next.delete(opt)
    setPicked(next)
  }
  return (
    <div className="flex flex-col gap-3">
      <FieldGroup>
        {d.options!.map((opt) => (
          <Field key={opt} className="items-start rounded-md border-border/60 p-2">
            <div className="flex items-start gap-2.5">
              <Checkbox id={`${d.id}-${opt}`} onCheckedChange={(checked) => toggle(opt, checked === true)} />
              <label htmlFor={`${d.id}-${opt}`} className="grid gap-0.5 text-sm leading-snug">
                <span className="font-mono text-xs text-muted-foreground">{opt}</span>
                <span>{titles[opt] ?? ""}</span>
              </label>
            </div>
          </Field>
        ))}
      </FieldGroup>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          <Checkbox id={`drop-${d.id}`} checked={dropRest} onCheckedChange={(c) => setDropRest(c === true)} />
          其余的今天不做（置为已取消）
        </label>
        <Button size="sm" disabled={busy || picked.size === 0} onClick={() => onSubmit({ selected: [...picked], dropRest })}>
          <CheckIcon data-icon="inline-start" />
          确认
        </Button>
      </div>
    </div>
  )
}

function FreeText({ onSubmit, busy }: { onSubmit: (v: string) => void; busy: boolean }) {
  const [text, setText] = useState("")
  return (
    <form
      className="flex gap-2"
      onSubmit={(e) => {
        e.preventDefault()
        if (text.trim()) {
          onSubmit(text.trim())
          setText("")
        }
      }}
    >
      <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="回答…" disabled={busy} className="flex-1" />
      <Button type="submit" size="sm" variant="secondary" disabled={busy || !text.trim()}>
        <CornerDownLeftIcon data-icon="inline-end" />
        回答
      </Button>
    </form>
  )
}
