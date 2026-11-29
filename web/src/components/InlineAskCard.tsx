import { useEffect, useMemo, useState } from "react"
import { ArrowUp, Check } from "lucide-react"
import type { Decision, TaskView } from "@server/web/contract.ts"
import { CodeText, ModelMark, RiskTag, ToolMark } from "@/components/arc/blocks/agent-approvals/approval-parts"
import approvalStyles from "@/components/arc/blocks/agent-approvals/agent-approvals.module.css"
import styles from "./InlineAskCard.module.css"

interface InlineAskCardProps {
  decisions: Decision[]
  taskMap: ReadonlyMap<string, TaskView>
  onAnswer: (payload: unknown, decisionId: string) => void
  busy?: boolean
}

function sinceSeconds(createdAt: string | undefined, now: number): string {
  if (!createdAt) return ""
  const at = Date.parse(createdAt)
  if (!Number.isFinite(at)) return ""
  const seconds = Math.max(0, Math.floor((now - at) / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

/** Router 的 ask 挂起时内联在轮次末尾：问题、选项胶囊、自由回复，沿用现有回答接口。 */
export function InlineAskCard({ decisions, taskMap, onAnswer, busy }: InlineAskCardProps) {
  const [activeId, setActiveId] = useState<string | undefined>(decisions[0]?.id)
  const [picked, setPicked] = useState<string[]>([])
  const [text, setText] = useState("")
  const [now, setNow] = useState(Date.now)

  const active = useMemo(
    () => decisions.find((item) => item.id === activeId) ?? decisions[0],
    [decisions, activeId],
  )

  useEffect(() => {
    if (!active) return
    if (active.id !== activeId) setActiveId(active.id)
    setPicked([])
    setText("")
  }, [active?.id])

  useEffect(() => {
    if (!decisions.length) return
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [decisions.length])

  if (!active) return null
  const options = active.options ?? []
  const elapsed = sinceSeconds(active.createdAt, now)
  const sendText = () => {
    const answer = text.trim()
    if (!answer || busy) return
    onAnswer(answer, active.id)
    setText("")
  }
  const pick = (option: string) => {
    if (busy) return
    if (!active.multi) { onAnswer(option, active.id); return }
    setPicked((current) => current.includes(option) ? current.filter((item) => item !== option) : [...current, option])
  }

  return <section id="inline-ask" className={`${approvalStyles.root} ${styles.card}`} aria-label="Router 在等你回答">
    <div className={approvalStyles.focusArea}>
      <div className={approvalStyles.focus}>
        <div className={approvalStyles.focusMeta}>
          <span className={approvalStyles.agent}>
            <span className={approvalStyles.agentMark}><ModelMark agent={{ id: "router", name: "Router", model: "" }} /></span>
            <span className={approvalStyles.agentName}>Router</span>
            <span className={approvalStyles.agentModel}>在等你回答{elapsed ? ` · 已等 ${elapsed}` : ""}</span>
          </span>
          <RiskTag risk="low" long />
        </div>
        <h3 className={approvalStyles.focusTitle}>
          <span className={approvalStyles.titleMark}><ToolMark tool={{ id: "ask", name: "提问", action: "回答" }} /></span>
          <span className={approvalStyles.titleText}><CodeText text={active.question} /></span>
        </h3>
        {active.kind && <p className={approvalStyles.reason}>{active.kind === "triage" ? "晨报筛选" : active.multi ? "可以多选" : "请选择或直接回复"}</p>}

        {options.length > 0 && (
          <div className={styles.options} role="group" aria-label="选项">
            {options.map((option) => {
              const task = taskMap.get(option)
              const selected = picked.includes(option)
              return <button key={option} type="button" className={styles.option} data-selected={selected || undefined} disabled={busy}
                aria-pressed={active.multi ? selected : undefined} onClick={() => pick(option)}>
                {active.multi && <span className={styles.check} aria-hidden="true">{selected ? <Check size={12} strokeWidth={2} /> : null}</span>}
                <span className={styles.optionLabel}>{task?.title ?? option}</span>
                {task && <span className={styles.optionMeta}>{option}</span>}
              </button>
            })}
          </div>
        )}

        {active.multi && options.length > 0 && (
          <div className={styles.multiActions}>
            <span className={styles.count}>已选 {picked.length} / {options.length}</span>
            <button type="button" className={styles.confirm} disabled={busy || picked.length === 0}
              onClick={() => onAnswer({ selected: picked, dropRest: false }, active.id)}>
              确认这 {picked.length} 项
            </button>
          </div>
        )}

        <form className={styles.reply} onSubmit={(event) => { event.preventDefault(); sendText() }}>
          <input className={styles.input} value={text} disabled={busy} placeholder="或者直接回复…" aria-label="回复 Router"
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return
              event.preventDefault()
              sendText()
            }} />
          <button type="submit" className={styles.send} aria-label="发送回复" disabled={busy || !text.trim()}>
            <ArrowUp size={14} strokeWidth={2} aria-hidden="true" />
          </button>
        </form>

        {decisions.length > 1 && (
          <div className={styles.queue} aria-label="其他待回答">
            {decisions.map((item) => <button key={item.id} type="button" className={styles.queueItem} data-active={item.id === active.id || undefined}
              onClick={() => setActiveId(item.id)}>{item.question}</button>)}
          </div>
        )}
      </div>
    </div>
    <span className={styles.srOnly} role="status" aria-live="polite">{busy ? "正在提交回答" : "等待回答"}</span>
  </section>
}