import { useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { CheckIcon } from "lucide-react"
import type { Decision } from "@server/web/contract.ts"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { toast } from "@/components/ui/toast"
import {
  Questionnaire,
  QuestionnaireActions,
  QuestionnaireChoice,
  QuestionnaireChoices,
  QuestionnaireDescription,
  QuestionnaireError,
  QuestionnaireInput,
  QuestionnaireItem,
  QuestionnaireSubmit,
  QuestionnaireTitle,
} from "@/components/ui/questionnaire"
import { post } from "@/lib/api.ts"
import { qk, useSnapshot } from "@/lib/queries.ts"

/**
 * Router 挂在对话里的问题：官方 chatbot 模板的悬浮 QuestionCard 范式——
 * sticky 卡片浮在输入框上方（bg-popover + 圆角 + 投影），里面是官方 Questionnaire。
 * 单选/自由答走 Questionnaire；晨报筛选（多选 + “其余不做”）保留勾选清单。
 */
export function AskCard({ d }: { d: Decision }) {
  const qc = useQueryClient()
  const { data: snap } = useSnapshot()
  const titles = Object.fromEntries((snap?.tasks ?? []).map((t) => [t.id, t.title]))
  const optionLabel = (opt: string) => titles[opt] ?? opt

  const answer = useMutation({
    mutationFn: (answer: unknown) => post(`/api/decisions/${d.id}/answer`, { answer }),
    onSuccess: () => {
      toast.add({ title: "已回答" })
      void qc.invalidateQueries({ queryKey: qk.state })
    },
    onError: (e) => toast.add({ title: "回答失败", description: e instanceof Error ? e.message : String(e) }),
  })

  const timeout = d.timeoutAt ? `等回答（超时 ${d.timeoutAt.slice(5, 16).replace("T", " ")}）` : "等回答"

  return (
    <div className="sticky bottom-2 isolate z-50 mx-auto w-full max-w-2xl px-6 pt-2">
      {/* 高度封顶：问题再长也不许吞掉消息区（短窗口下整个屏都会被它占满）。 */}
      <div className="scrollbar-thin max-h-[45vh] w-full overflow-y-auto rounded-3xl bg-popover p-4 text-sm text-popover-foreground shadow-lg ring-1 ring-foreground/5 dark:ring-foreground/10">
        {d.multi && d.options ? (
          <MultiChoice id={d.id} question={d.question} options={d.options} optionLabel={optionLabel} timeout={timeout} onSubmit={(v) => answer.mutate(v)} busy={answer.isPending} />
        ) : (
          <Questionnaire
            key={d.id}
            defaultItem="q0"
            items={[{ name: "q0", required: true, disabled: answer.isPending, choices: d.options?.map((opt) => ({ value: opt })) }]}
            onSubmit={(event) => {
              event.preventDefault()
              const value = String(new FormData(event.currentTarget).get("q0") ?? "").trim()
              if (value) answer.mutate(value)
            }}
          >
            <QuestionnaireItem name="q0" required disabled={answer.isPending}>
              <QuestionnaireTitle>{d.question}</QuestionnaireTitle>
              <QuestionnaireDescription>{timeout}</QuestionnaireDescription>
              <QuestionnaireChoices>
                {d.options?.map((opt) => (
                  <QuestionnaireChoice key={opt} value={opt} disabled={answer.isPending}>
                    {optionLabel(opt)}
                  </QuestionnaireChoice>
                ))}
                <QuestionnaireInput aria-label="自己写一句回答" placeholder="或输入其他回答…" disabled={answer.isPending} />
              </QuestionnaireChoices>
              <QuestionnaireError />
            </QuestionnaireItem>
            <QuestionnaireActions>
              <QuestionnaireSubmit disabled={answer.isPending}>回答</QuestionnaireSubmit>
            </QuestionnaireActions>
          </Questionnaire>
        )}
      </div>
    </div>
  )
}

function MultiChoice({
  id,
  question,
  options,
  optionLabel,
  timeout,
  onSubmit,
  busy,
}: {
  id: string
  question: string
  options: string[]
  optionLabel: (opt: string) => string
  timeout: string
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
      <p className="text-base leading-snug font-medium text-pretty">{question}</p>
      <p className="text-xs text-muted-foreground">{timeout}</p>
      {options.map((opt) => (
        <label key={opt} htmlFor={`${id}-${opt}`} className="flex min-h-11 cursor-pointer items-start gap-2.5 rounded-lg border border-input px-3 py-2.5 text-start text-sm leading-snug transition-colors hover:bg-muted/50 dark:bg-input/20">
          <Checkbox id={`${id}-${opt}`} className="mt-0.5" disabled={busy} onCheckedChange={(checked) => toggle(opt, checked === true)} />
          <span>{optionLabel(opt)}</span>
        </label>
      ))}
      <div className="flex flex-wrap items-center gap-3 pt-1">
        <Button size="sm" disabled={busy || picked.size === 0} onClick={() => onSubmit({ selected: [...picked], dropRest })}>
          <CheckIcon data-icon="inline-start" />
          确认
        </Button>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <Checkbox id={`drop-${id}`} checked={dropRest} disabled={busy} onCheckedChange={(c) => setDropRest(c === true)} />
          其余的今天不做（置为已取消）
        </label>
      </div>
    </div>
  )
}
