import { useId, useState } from "react"
import type { ReactNode } from "react"
import { ChevronDown, CircleCheck, CircleMinus, CircleX, Clock3, ListChecks, LoaderCircle } from "lucide-react"
import { TextShimmer } from "../../text-shimmer/text-shimmer"
import { Collapse, Swap } from "./run-motion"
import styles from "./agent-run.module.css"

const states = {
  queued: { label: "排队中", Icon: Clock3 },
  running: { label: "运行中", Icon: LoaderCircle },
  done: { label: "执行结束", Icon: CircleCheck },
  failed: { label: "失败", Icon: CircleX },
  aborted: { label: "已停止", Icon: CircleMinus },
}

function clock(ms: number) {
  const seconds = Math.floor(ms / 1000)
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0")
}

/** UIArc Pro 的执行卡，展示 pipa 返回的状态、会话与结果。 */
export function AgentRun({ role, status, elapsedMs, activity, result, controls }: {
  role: string
  status: keyof typeof states
  elapsedMs?: number
  activity: ReactNode
  result?: ReactNode
  controls?: ReactNode
}) {
  const id = useId()
  const [manualExpansion, setManualExpansion] = useState<boolean>()
  const expanded = manualExpansion ?? status === "running"
  const { label, Icon } = states[status]

  return <section className={styles.root} aria-labelledby={id + "-title"}>
    <header className={styles.header}>
      <div className={styles.titleRow}><h3 id={id + "-title"} className={styles.task}>Worker 执行</h3></div>
      <div className={styles.metaRow}>
        <span className={styles.model} title={role}>{role}</span>
        <span className={styles.statusLine}>
          <span className={styles.status} data-status={status} role="status">
            <Swap swapKey={status}>
              <Icon size={14} strokeWidth={2} className={status === "running" ? styles.spin : undefined} aria-hidden="true" />
              {status === "running" ? <TextShimmer>{label}</TextShimmer> : label}
            </Swap>
          </span>
          {elapsedMs !== undefined && <span className={styles.timer} role="timer" aria-label={"运行耗时 " + clock(elapsedMs)}>{clock(elapsedMs)}</span>}
        </span>
      </div>
    </header>
    {controls && <div className={styles.controls}>{controls}</div>}
    <div className={styles.stepsArea}>
      <button type="button" className={styles.fold} aria-expanded={expanded} aria-controls={id + "-steps"}
        onClick={() => setManualExpansion(!expanded)}>
        <ListChecks className={styles.stepIcon} size={16} aria-hidden="true" />
        <span>会话记录</span>
        <ChevronDown className={styles.chevron} size={16} aria-hidden="true" />
      </button>
      <Collapse id={id + "-steps"} open={expanded}>
        <div className={styles.activity}>{activity}</div>
      </Collapse>
    </div>
    {result && <div className={styles.result}>{result}</div>}
  </section>
}
