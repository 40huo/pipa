import { useEffect, useState } from "react"
import { Link } from "@tanstack/react-router"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Check, ChevronLeft, ChevronRight, CornerDownLeft } from "lucide-react"
import type { Decision, StateSnapshot, TaskView } from "@server/web/contract.ts"
import { Badge, type BadgeTone } from "@/components/arc/badge/badge"
import { Button } from "@/components/arc/button/button"
import { Checkbox } from "@/components/arc/checkbox/checkbox"
import { Kbd } from "@/components/arc/kbd/kbd"
import { RadioCards } from "@/components/arc/radio-cards/radio-cards"
import { Switch } from "@/components/arc/switch/switch"
import { Textarea } from "@/components/arc/textarea/textarea"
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

const KIND_TONE: Record<string, BadgeTone> = {
  triage: "info",
  feedback: "neutral",
  question: "warning",
  other: "neutral",
}

const PRIORITY_LABEL: Record<string, string> = {
  urgent: "紧急",
  high: "高",
  normal: "中",
  medium: "中",
  low: "低",
}

const fmt = (ts?: string) => (ts ? ts.slice(11, 16) : "")

function taskMapOf(snap: StateSnapshot): Map<string, TaskView> {
  return new Map(snap.tasks.map((t) => [t.id, t]))
}

/** 模型发来的待决项：多选筛选 / RadioCards 单选 / 自由答复，全部显式提交避免误触。 */
export function DecisionCard({ d, snap, inline = false }: { d: Decision; snap: StateSnapshot; inline?: boolean }) {
  const qc = useQueryClient()
  const tasks = taskMapOf(snap)

  const answer = useMutation({
    mutationFn: (payload: unknown) => post(`/api/decisions/${d.id}/answer`, { answer: payload }),
    onSuccess: () => {
      toast.add({ title: "已提交回答" })
      void qc.invalidateQueries({ queryKey: qk.state })
    },
    onError: (e) =>
      toast.add({ title: "提交失败", description: e instanceof Error ? e.message : String(e), type: "error" }),
  })

  const input = d.multi && d.options ? (
    <MultiChoice key={d.id} d={d} tasks={tasks} onSubmit={(v) => answer.mutate(v)} busy={answer.isPending} />
  ) : d.options ? (
    <SingleChoice key={d.id} d={d} tasks={tasks} onSubmit={(v) => answer.mutate(v)} busy={answer.isPending} />
  ) : (
    <FreeText key={d.id} onSubmit={(v) => answer.mutate(v)} busy={answer.isPending} />
  )

  if (inline) return input

  const kindLabel = DECISION_KIND_LABEL[d.kind] ?? "提问"
  const task = d.taskId ? tasks.get(d.taskId) : undefined

  return (
    <section className={styles.card} aria-label={kindLabel}>
      <header className={styles.cardHead}>
        <Badge size="sm" tone={KIND_TONE[d.kind] ?? "neutral"}>{kindLabel}</Badge>
        {d.taskId && (
          <Link
            to="/tasks/$id"
            params={{ id: d.taskId }}
            className="font-mono-code text-xs text-[color:var(--text-secondary)] hover:text-[color:var(--foreground)]"
          >
            {task ? `${d.taskId} · ${task.title}` : d.taskId}
          </Link>
        )}
        <time className={styles.cardTime} dateTime={d.createdAt}>{fmt(d.createdAt)}</time>
      </header>
      <p className={styles.question}>{d.question}</p>
      {input}
    </section>
  )
}

function MultiChoice({
  d,
  tasks,
  onSubmit,
  busy,
}: {
  d: Decision
  tasks: Map<string, TaskView>
  onSubmit: (value: { selected: string[]; dropRest: boolean }) => void
  busy: boolean
}) {
  const options = d.options ?? []
  const [picked, setPicked] = useState<Set<string>>(() => new Set())
  const [dropRest, setDropRest] = useState(false)

  const toggle = (opt: string, checked: boolean) => {
    const next = new Set(picked)
    if (checked) next.add(opt)
    else next.delete(opt)
    setPicked(next)
  }

  const allSelected = options.length > 0 && picked.size === options.length
  const toggleAll = () => {
    setPicked(allSelected ? new Set() : new Set(options))
  }

  return (
    <div className="grid min-w-0 gap-3">
      <div className={styles.choiceHeader}>
        <span>已选 {picked.size} / {options.length} 项</span>
        {options.length > 1 && (
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={toggleAll}>
            {allSelected ? "清空" : "全选"}
          </Button>
        )}
      </div>

      <div className={styles.choices}>
        {options.map((opt) => {
          const task = tasks.get(opt)
          const prio = task?.priority ? PRIORITY_LABEL[task.priority] : undefined
          return (
            <div key={opt} className={styles.choice}>
              <Checkbox
                label={task?.title ?? opt}
                checked={picked.has(opt)}
                disabled={busy}
                onCheckedChange={(checked) => toggle(opt, checked === true)}
              />
              {task && (
                <div className={styles.choiceMeta}>
                  <span className="font-mono-code">{opt}</span>
                  {prio && <span>{prio}优先级</span>}
                  {task.source && <span>{task.source}</span>}
                </div>
              )}
            </div>
          )
        })}
      </div>

      <div className={styles.choiceFooter}>
        <Switch
          label="其余今天不做"
          checked={dropRest}
          disabled={busy}
          onCheckedChange={(checked) => setDropRest(Boolean(checked))}
        />
        <Button
          type="button"
          size="sm"
          variant="primary"
          loading={busy}
          disabled={busy || (picked.size === 0 && !dropRest)}
          onClick={() => onSubmit({ selected: [...picked], dropRest })}
        >
          <Check size={14} aria-hidden="true" />
          {picked.size > 0 ? `确认这 ${picked.size} 项` : dropRest ? "今天全部不做" : "确认安排"}
        </Button>
      </div>
    </div>
  )
}

function SingleChoice({
  d,
  tasks,
  onSubmit,
  busy,
}: {
  d: Decision
  tasks: Map<string, TaskView>
  onSubmit: (value: string) => void
  busy: boolean
}) {
  const [selected, setSelected] = useState<string>("")
  const options = (d.options ?? []).map((opt) => {
    const task = tasks.get(opt)
    return {
      value: opt,
      label: task?.title ?? opt,
      meta: task ? opt : undefined,
      description: task?.source ? `来源 ${task.source}` : undefined,
    }
  })

  return (
    <div className="grid min-w-0 gap-3">
      <RadioCards
        layout="list"
        options={options}
        value={selected || null}
        disabled={busy}
        onValueChange={setSelected}
      />
      <div className={styles.submitRow}>
        <Button
          type="button"
          size="sm"
          variant="primary"
          loading={busy}
          disabled={busy || !selected}
          onClick={() => selected && onSubmit(selected)}
        >
          <Check size={14} aria-hidden="true" />
          确认选择
        </Button>
      </div>
    </div>
  )
}

function FreeText({ onSubmit, busy }: { onSubmit: (v: string) => void; busy: boolean }) {
  const [text, setText] = useState("")
  const send = () => {
    const trimmed = text.trim()
    if (!trimmed || busy) return
    onSubmit(trimmed)
    setText("")
  }

  return (
    <form
      className="grid min-w-0 gap-2"
      onSubmit={(e) => {
        e.preventDefault()
        send()
      }}
    >
      <Textarea
        label="答复内容"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="输入你的判断或补充要求…"
        rows={3}
        disabled={busy}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault()
            send()
          }
        }}
      />
      <div className={styles.submitRow}>
        <span className={styles.shortcutHint}>⌘ + Enter 提交</span>
        <Button type="submit" size="sm" variant="primary" loading={busy} disabled={busy || !text.trim()}>
          <CornerDownLeft size={14} aria-hidden="true" />
          提交
        </Button>
      </div>
    </form>
  )
}

/** 聚焦待决队列：当前只展开处理一张重点卡，有多条待决时附带底部快速切换条（支持 j/k）。 */
export function DecisionQueue({ decisions, snap }: { decisions: Decision[]; snap: StateSnapshot }) {
  const [activeId, setActiveId] = useState<string | undefined>(decisions[0]?.id)
  const index = Math.max(0, decisions.findIndex((d) => d.id === activeId))
  const active = decisions[index] ?? decisions[0]

  useEffect(() => {
    if (decisions.length <= 1) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(target.tagName) || target.closest("[role=dialog], [role=menu]"))) return
      if (event.key === "j") {
        event.preventDefault()
        const next = decisions[(index + 1) % decisions.length]
        if (next) setActiveId(next.id)
      } else if (event.key === "k") {
        event.preventDefault()
        const prev = decisions[(index - 1 + decisions.length) % decisions.length]
        if (prev) setActiveId(prev.id)
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [decisions, index])

  if (!active) return null

  return (
    <div className={styles.queueWrap}>
      <DecisionCard d={active} snap={snap} />
      {decisions.length > 1 && (
        <div className={styles.queueBar} role="navigation" aria-label="待决队列切换">
          <div className={styles.queueMeta}>
            <span>{index + 1} / {decisions.length}</span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-label="上一条待决"
              onClick={() => setActiveId(decisions[(index - 1 + decisions.length) % decisions.length].id)}
            >
              <ChevronLeft size={14} aria-hidden="true" />
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-label="下一条待决"
              onClick={() => setActiveId(decisions[(index + 1) % decisions.length].id)}
            >
              <ChevronRight size={14} aria-hidden="true" />
            </Button>
          </div>
          <div className={styles.queueStrip}>
            {decisions.map((item) => (
              <button
                key={item.id}
                type="button"
                className={styles.queueItem}
                data-active={item.id === active.id ? "" : undefined}
                onClick={() => setActiveId(item.id)}
              >
                <span className={styles.queueLabel}>{DECISION_KIND_LABEL[item.kind] ?? "提问"} · {item.question}</span>
              </button>
            ))}
          </div>
          <span className={styles.queueKeys} aria-hidden="true">
            <Kbd size="sm">J</Kbd>/<Kbd size="sm">K</Kbd>
          </span>
        </div>
      )}
    </div>
  )
}
