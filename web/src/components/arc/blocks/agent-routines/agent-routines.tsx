import { useId, useState } from "react"
import { motion, useReducedMotion } from "motion/react"
import { CalendarClock, ChevronDown, Play } from "lucide-react"
import { Button } from "../../button/button"
import { Badge } from "../../badge/badge"
import { EmptyState } from "../../empty-state/empty-state"
import { motionTokens } from "../../lib/motion-tokens"
import styles from "./agent-routines.module.css"

export interface Routine {
  id: string
  schedule: string
  lastRun?: string
  nextRun?: string
  enabled: boolean
  wake?: string
  windows: string[]
  modes: string[]
}

function RunTime({ label, value, fallback }: { label: string; value?: string; fallback: string }) {
  return <span>{label} {value ? <time dateTime={value}>{value.slice(5, 16).replace("T", " ")}</time> : fallback}</span>
}

function RoutineItem({ routine, open, busy, running, onOpen, onRun, onToggle }: {
  routine: Routine
  open: boolean
  busy: boolean
  running: boolean
  onOpen: () => void
  onRun: () => void
  onToggle: () => void
}) {
  const id = useId()
  const reduced = useReducedMotion()
  return <li className={styles.item} data-open={open || undefined}>
    <div className={styles.itemInner} data-open={open || undefined} data-enabled={routine.enabled || undefined}>
      <div className={styles.head}>
        <div className={styles.line}>
          <h3 className={styles.nameHeading}>
            <button type="button" className={styles.name} aria-expanded={open} aria-controls={id} onClick={onOpen}>
              <span className={styles.nameText} title={routine.id}>{routine.id}</span>
              <ChevronDown size={14} className={styles.chevron} aria-hidden="true" />
            </button>
          </h3>
          <div className={styles.controls}>
            <Button size="sm" variant="ghost" aria-label={"立即运行 " + routine.id} loading={running}
              disabled={busy || !routine.enabled} onClick={onRun}>
              <Play size={14} className={styles.playIcon} aria-hidden="true" /><span className={styles.runText}>立即运行</span>
            </Button>
            <Button size="sm" variant="secondary" aria-label={(routine.enabled ? "停用 " : "启用 ") + routine.id}
              disabled={busy} onClick={onToggle}>{routine.enabled ? "停用" : "启用"}</Button>
          </div>
        </div>
        <div className={styles.times}>
          <Badge size="sm" tone={routine.enabled ? "success" : "neutral"} dot>{routine.enabled ? "启用中" : "已停用"}</Badge>
          <RunTime label="上次触发" value={routine.lastRun} fallback="暂无" />
          {routine.enabled && <RunTime label="下次触发" value={routine.nextRun} fallback="待调度" />}
        </div>
      </div>
      <motion.div id={id} className={styles.collapse} inert={!open} aria-hidden={!open || undefined} initial={false}
        animate={{ height: open ? "auto" : 0, opacity: open ? 1 : 0 }}
        transition={reduced ? { duration: 0 } : motionTokens.spring.smooth}>
        <dl className={styles.details}>
          <dt>调度</dt><dd>{routine.schedule}</dd>
          {routine.windows.length > 0 && <><dt>时间窗口</dt><dd>{routine.windows.join("、")}</dd></>}
          {routine.modes.length > 0 && <><dt>触发方式</dt><dd>{routine.modes.join("、")}</dd></>}
          {routine.wake && <><dt>唤醒语</dt><dd className={styles.wake}>{routine.wake}</dd></>}
        </dl>
      </motion.div>
    </div>
  </li>
}

/** 浏览器只展示内核日程，显式操作经现有接口发出。 */
export function AgentRoutines({ routines, pending, onRun, onToggle }: {
  routines: Routine[]
  pending?: { id: string; kind: "run" | "toggle" }
  onRun: (id: string) => void
  onToggle: (id: string, enabled: boolean) => void
}) {
  const [open, setOpen] = useState<string>()
  return <section className={styles.root} aria-label="日程列表">
    {routines.length ? <ul className={styles.list}>
      {routines.map((routine) => <RoutineItem key={routine.id} routine={routine} open={open === routine.id}
        busy={Boolean(pending)} running={pending?.id === routine.id && pending.kind === "run"}
        onOpen={() => setOpen((current) => current === routine.id ? undefined : routine.id)}
        onRun={() => onRun(routine.id)} onToggle={() => onToggle(routine.id, !routine.enabled)} />)}
    </ul> : <EmptyState icon={<CalendarClock size={20} aria-hidden="true" />} title="暂无日程" description="添加日程后可以在这里查看触发时间。" />}
  </section>
}
