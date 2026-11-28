import { useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Check, CornerDownLeft } from "lucide-react"
import type { Decision, StateSnapshot } from "@server/web/contract.ts"
import { Button } from "@/components/arc/button/button"
import { Checkbox } from "@/components/arc/checkbox/checkbox"
import { Input } from "@/components/arc/input/input"
import { RadioGroup } from "@/components/arc/radio-group/radio-group"
import { toast } from "@/lib/toast.ts"
import { post } from "@/lib/api.ts"
import { qk } from "@/lib/queries.ts"
import styles from "./DecisionCard.module.css"

export const DECISION_KIND_LABEL: Record<string, string> = {
  triage: "晨报",
  feedback: "日报反馈",
  question: "提问",
  other: "提问",
}

const fmt = (ts?: string) => (ts ? ts.slice(11, 16) : "")

function titlesOf(snap: StateSnapshot): Record<string, string> {
  return Object.fromEntries(snap.tasks.map((t) => [t.id, t.title]))
}

/** 模型发来的待决项：筛选清单 / 单选 / 自由回答。控件全部来自 Arc。 */
export function DecisionCard({ d, snap, inline = false }: { d: Decision; snap: StateSnapshot; inline?: boolean }) {
  const qc = useQueryClient()
  const titles = titlesOf(snap)

  const answer = useMutation({
    mutationFn: (answer: unknown) => post(`/api/decisions/${d.id}/answer`, { answer }),
    onSuccess: () => {
      toast.add({ title: "已回答" })
      void qc.invalidateQueries({ queryKey: qk.state })
    },
    onError: (e) =>
      toast.add({ title: "回答失败", description: e instanceof Error ? e.message : String(e), type: "error" }),
  })

  const input = d.multi && d.options ? (
    <MultiChoice d={d} titles={titles} onSubmit={(v) => answer.mutate(v)} busy={answer.isPending} compact={inline} />
  ) : d.options ? (
    <RadioGroup
      label="选择一项"
      value=""
      options={d.options.map((opt) => ({ value: opt, label: titles[opt] ?? opt }))}
      onValueChange={(value) => answer.mutate(value)}
    />
  ) : (
    <FreeText onSubmit={(v) => answer.mutate(v)} busy={answer.isPending} />
  )
  if (inline) return input

  return (
    <section
      className="grid gap-3 rounded-[var(--radius-panel)] border border-[color:var(--border)] bg-[color:var(--surface-raised)] p-4 shadow-[var(--shadow-resting)]"
      aria-label={DECISION_KIND_LABEL[d.kind] ?? "提问"}
    >
      <header className="flex items-baseline gap-2">
        <b className="text-[13px] font-medium">{DECISION_KIND_LABEL[d.kind] ?? "提问"}</b>
        <time className="ml-auto text-xs tabular-nums text-[color:var(--text-muted)]">{fmt(d.createdAt)}</time>
      </header>
      <p className="m-0 whitespace-pre-wrap text-sm leading-relaxed">{d.question}</p>
      {input}
    </section>
  )
}

function MultiChoice({
  d,
  titles,
  onSubmit,
  busy,
  compact,
}: {
  d: Decision
  titles: Record<string, string>
  onSubmit: (value: { selected: string[]; dropRest: boolean }) => void
  busy: boolean
  compact: boolean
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
    <div className="grid gap-2">
      <div className={compact ? styles.compactChoices : "grid gap-2"}>
        {d.options!.map((opt) => (
          <div key={opt} className={compact ? styles.choice : "grid gap-1"}>
            <Checkbox
              label={titles[opt] ?? opt}
              checked={picked.has(opt)}
              disabled={busy}
              title={compact && titles[opt] ? opt : undefined}
              onCheckedChange={(checked) => toggle(opt, checked === true)}
            />
            {!compact && <p className="m-0 pl-6 text-xs tabular-nums text-[color:var(--text-muted)]">{opt}</p>}
          </div>
        ))}
      </div>

      <div className={compact ? "flex flex-wrap items-center gap-x-3" : "mt-1 flex flex-wrap items-center gap-3"}>
        <Button
          size="sm"
          className={compact ? styles.confirm : undefined}
          disabled={busy || picked.size === 0}
          onClick={() => onSubmit({ selected: [...picked], dropRest })}
        >
          <Check size={14} aria-hidden="true" />
          {compact && picked.size === 0 ? "确认安排" : `确认这 ${picked.size} 项`}
        </Button>
        <Checkbox
          label="其余今天不做"
          checked={dropRest}
          disabled={busy}
          onCheckedChange={(checked) => setDropRest(checked === true)}
        />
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
      <Input
        value={text}
        onChange={(e) => setText(e.target.value)}
        label="回答"
        placeholder="回答…"
        disabled={busy}
        className="flex-1"
      />
      <div className="flex items-end">
        <Button type="submit" size="sm" variant="secondary" disabled={busy || !text.trim()}>
          <CornerDownLeft size={14} />
          回答
        </Button>
      </div>
    </form>
  )
}
