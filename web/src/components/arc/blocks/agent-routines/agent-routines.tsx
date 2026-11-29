import { useId, useState } from "react"
import { motion, useReducedMotion } from "motion/react"
import { CalendarClock, ChevronDown, Play } from "lucide-react"
import { Button } from "../../button/button"
import { Badge } from "../../badge/badge"
import { EmptyState } from "../../empty-state/empty-state"
import { Switch } from "../../switch/switch"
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

const ROUTINE_LABEL: Record<string, string> = {
  intake: "定时采集",
  digest: "晨报",
  sweep: "状态对账",
  watchdog: "巡检",
  eod: "日报",
  curate: "闲时整理",
}

function countdown(nextRun?: string, nowStamp?: string): string {
  if (!nextRun || !nowStamp) return ""
  const diffMin = Math.round((Date.parse(nextRun + "Z") - Date.parse(nowStamp + "Z")) / 60_000)
  if (!Number.isFinite(diffMin)) return ""
  if (diffMin <= 0) return "即将触发"
  if (diffMin < 60) return `${diffMin} 分钟后`
  const h = Math.floor(diffMin / 60)
  const m = diffMin % 60
  return m ? `${h} 小时 ${m} 分后` : `${h} 小时后`
}

function RunTime({ label, value, fallback, hint }: { label: string; value?: string; fallback: string; hint?: string }) {
  return (
    <span>
      {label}{" "}
      {value ? (
        <time className="font-mono-code" dateTime={value}>{value.slice(5, 16).replace("T", " ")}</time>
      ) : fallback}
      {hint ? `（${hint}）` : ""}
    </span>
  )
}

function RoutineItem({ routine, nowStamp, open, busy, running, onOpen, onRun, onToggle }: {
  routine: Routine
  nowStamp?: string
  open: boolean
  busy: boolean
  running: boolean
  onOpen: () => void
  onRun: () => void
  onToggle: () => void
}) {
  const id = useId()
  const reduced = useReducedMotion()
  const label = ROUTINE_LABEL[routine.id] ?? routine.id
  const nextHint = routine.enabled ? countdown(routine.nextRun, nowStamp) : ""

  return (
    <li className={styles.item} data-open={open || undefined}>
      <div
        className={styles.itemInner}
        data-open={open || undefined}
        data-enabled={routine.enabled || undefined}
        data-running={running || undefined}
      >
        <div className={styles.head}>
          <div className={styles.line}>
            <h3 className={styles.nameHeading}>
              <button type="button" className={styles.name} aria-expanded={open} aria-controls={id} onClick={onOpen}>
                <span className={styles.nameText} title={routine.id}>{label}</span>
                {ROUTINE_LABEL[routine.id] && <span className={styles.codeTag}>{routine.id}</span>}
                <ChevronDown size={14} className={styles.chevron} aria-hidden="true" />
              </button>
            </h3>
            <div className={styles.controls}>
              <Button
                size="sm"
                variant="ghost"
                aria-label={"立即运行 " + label}
                loading={running}
                disabled={busy || !routine.enabled}
                onClick={onRun}
              >
                <Play size={14} className={styles.playIcon} aria-hidden="true" />
                <span className={styles.runText}>立即运行</span>
              </Button>
              <Switch
                checked={routine.enabled}
                disabled={busy}
                aria-label={(routine.enabled ? "停用 " : "启用 ") + label}
                onCheckedChange={() => onToggle()}
              />
            </div>
          </div>
          <div className={styles.times}>
            <Badge size="sm" tone={running ? "info" : routine.enabled ? "success" : "neutral"} dot>
              {running ? "执行中" : routine.enabled ? "启用中" : "已停用"}
            </Badge>
            <RunTime label="上次触发" value={routine.lastRun} fallback="暂无" />
            {routine.enabled && <RunTime label="下次触发" value={routine.nextRun} fallback="待调度" hint={nextHint} />}
          </div>
        </div>
        <motion.div
          id={id}
          className={styles.collapse}
          inert={!open}
          aria-hidden={!open || undefined}
          initial={false}
          animate={{ height: open ? "auto" : 0, opacity: open ? 1 : 0 }}
          transition={reduced ? { duration: 0 } : motionTokens.spring.smooth}
        >
          <dl className={styles.details}>
            <dt>调度</dt><dd className="font-mono-code">{routine.schedule}</dd>
            {routine.windows.length > 0 && <><dt>时间窗口</dt><dd className="font-mono-code">{routine.windows.join("、")}</dd></>}
            {routine.modes.length > 0 && <><dt>触发方式</dt><dd>{routine.modes.join("、")}</dd></>}
            {routine.wake && <><dt>唤醒语</dt><dd className={styles.wake}>{routine.wake}</dd></>}
          </dl>
        </motion.div>
      </div>
    </li>
  )
}

/** 浏览器只展示内核日程，显式操作经现有接口发出。 */
export function AgentRoutines({ routines, nowStamp, pending, onRun, onToggle }: {
  routines: Routine[]
  nowStamp?: string
  pending?: { id: string; kind: "run" | "toggle" }
  onRun: (id: string) => void
  onToggle: (id: string, enabled: boolean) => void
}) {
  const [open, setOpen] = useState<string>()
  return (
    <section className={styles.root} aria-label="日程列表">
      {routines.length ? (
        <ul className={styles.list}>
          {routines.map((routine) => (
            <RoutineItem
              key={routine.id}
              routine={routine}
              nowStamp={nowStamp}
              open={open === routine.id}
              busy={Boolean(pending)}
              running={pending?.id === routine.id && pending.kind === "run"}
              onOpen={() => setOpen((current) => current === routine.id ? undefined : routine.id)}
              onRun={() => onRun(routine.id)}
              onToggle={() => onToggle(routine.id, !routine.enabled)}
            />
          ))}
        </ul>
      ) : (
        <EmptyState icon={<CalendarClock size={20} aria-hidden="true" />} title="暂无日程" description="添加日程后可以在这里查看触发时间。" />
      )}
    </section>
  )
}
