import { useId, useState } from "react"
import type { ReactNode } from "react"
import { AnimatePresence, motion, useReducedMotion } from "motion/react"
import { Check, ChevronDown, CircleAlert, Inbox, Info, PackageCheck, Scale } from "lucide-react"
import { Button } from "../../button/button"
import { EmptyState } from "../../empty-state/empty-state"
import SegmentedControl from "../../segmented-control/segmented-control"
import { Tooltip } from "../../tooltip/tooltip"
import { motionTokens } from "../../lib/motion-tokens"
import styles from "./catch-up.module.css"

const sections = [
  { id: "needs-you", title: "待你决定", Icon: CircleAlert },
  { id: "decisions", title: "今日已回答", Icon: Scale },
  { id: "shipped", title: "今日 Worker 交付", Icon: PackageCheck },
  { id: "fyi", title: "通知", Icon: Info },
] as const

export interface CatchUpItem {
  id: string
  section: (typeof sections)[number]["id"]
  title: string
  meta: string
  icon: ReactNode
  action?: ReactNode
  details?: ReactNode
  canMarkRead?: boolean
}

const views = [{ value: "unread", label: "未读" }, { value: "all", label: "全部" }]

function DigestRow({ item, open, read, onOpen, onRead }: {
  item: CatchUpItem; open: boolean; read: boolean; onOpen: () => void; onRead: () => void
}) {
  const id = useId()
  return <>
    <div className={styles.row}>
      <span className={styles.rowMark} aria-hidden="true">{item.icon}</span>
      <div className={styles.rowBody}>
        {item.details ? (
          <button type="button" className={styles.disclosure} aria-expanded={open} aria-controls={id} onClick={onOpen}>
            <span className={styles.text} data-open={open || undefined}>{item.title}</span>
            <ChevronDown size={14} className={styles.chevron} aria-hidden="true" />
          </button>
        ) : <p className={styles.text}>{item.title}</p>}
        <p className={styles.meta}>{item.meta}{read && " · 已读"}</p>
      </div>
      <div className={styles.actions}>
        {item.action}
        {item.canMarkRead && !read && <Tooltip content="标记已读">
          <button type="button" className={styles.iconButton} onClick={onRead} aria-label={"标记已读：" + item.title}>
            <Check size={16} strokeWidth={2} aria-hidden="true" />
          </button>
        </Tooltip>}
      </div>
    </div>
    {item.details && <div id={id} className={styles.details} hidden={!open}>{item.details}</div>}
  </>
}

/** UIArc Pro Catch Up 的分组摘要与已读交互，由 pipa 提供实际收件项。 */
export function CatchUp({ items, read, onMarkRead }: {
  items: CatchUpItem[]; read: ReadonlySet<string>; onMarkRead: (ids: string[]) => void
}) {
  const uid = useId()
  const reduced = useReducedMotion()
  const [view, setView] = useState("unread")
  const [open, setOpen] = useState<string>()
  const markable = items.filter((item) => item.canMarkRead && !read.has(item.id))
  const visible = view === "all" ? items : items.filter((item) => !item.canMarkRead || !read.has(item.id))
  const pending = items.filter((item) => item.section === "needs-you").length

  return <section className={styles.root} aria-labelledby={uid}>
    <header className={styles.header}>
      <div className={styles.heading}>
        <h2 id={uid} className={styles.title}>更新摘要</h2>
        <span className={styles.summary}>{pending} 条待决 · {markable.length} 条未读更新</span>
      </div>
      {items.length > 0 && <SegmentedControl label="显示范围" value={view} options={views} onValueChange={setView} />}
    </header>
    {visible.length ? <div className={styles.body}>
      <div className={styles.digest}>
        {sections.map(({ id, title, Icon }) => {
          const rows = visible.filter((item) => item.section === id)
          if (!rows.length) return null
          const heading = uid + "-" + id
          return <section key={id} className={styles.section} aria-labelledby={heading}>
            <div className={styles.sectionInner}>
              <h3 id={heading} className={styles.sectionHead} data-section={id}>
                <Icon size={14} className={styles.sectionIcon} aria-hidden="true" />
                <span>{title}</span><span className={styles.sectionCount}>{rows.length}</span>
              </h3>
              <ul className={styles.items}>
                <AnimatePresence initial={false}>
                  {rows.map((item) => <motion.li key={item.id} className={styles.item} initial={false}
                    exit={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
                    transition={{ duration: reduced ? 0 : motionTokens.duration.standard }}>
                    <DigestRow item={item} read={read.has(item.id)} open={open === item.id}
                      onOpen={() => setOpen((current) => current === item.id ? undefined : item.id)}
                      onRead={() => onMarkRead([item.id])} />
                  </motion.li>)}
                </AnimatePresence>
              </ul>
            </div>
          </section>
        })}
      </div>
    </div> : <EmptyState icon={<Inbox size={20} aria-hidden="true" />} title={items.length ? "暂无未读更新" : "暂无更新"}
      description={items.length ? "在「全部」中查看已读更新。" : "收到通知或有待决事项时会显示在这里。"} />}
    {markable.length > 0 && <footer className={styles.footer}>
      <Button size="sm" variant="secondary" onClick={() => onMarkRead(markable.map((item) => item.id))}>全部标为已读</Button>
    </footer>}
  </section>
}
