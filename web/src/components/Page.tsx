import type { ReactNode } from "react"
import { Skeleton } from "@/components/arc/skeleton/skeleton"
import styles from "./Page.module.css"

const cx = (...names: (string | undefined)[]) => names.filter(Boolean).join(" ")

/** 全站唯一的页面容器：统一最大宽度、边距和区块间距，页面自己不再写 max-width 与 padding。
 *  它同时是 inline-size 容器，页面里的 @container 规则都以它为基准。 */
export function PageContainer({
  children,
  className,
  narrow,
  reading,
}: {
  children: ReactNode
  className?: string
  narrow?: boolean
  reading?: boolean
}) {
  const width = reading ? "reading" : narrow ? "narrow" : undefined
  return <main className={cx(styles.page, className)} data-width={width}>{children}</main>
}

/** 页面标题区：一个 h1、一句说明，右侧放这一页唯一的主操作。 */
export function PageHeader({ title, description, actions }: {
  title: ReactNode
  description?: ReactNode
  actions?: ReactNode
}) {
  return (
    <header className={styles.header}>
      <div className={styles.copy}>
        <h1 className={styles.title}>{title}</h1>
        {description && <p className={styles.description}>{description}</p>}
      </div>
      {actions && <div className={styles.actions}>{actions}</div>}
    </header>
  )
}

/** 数据未到时的占位：容器、标题区、面板与真实页面一致，数据到了不跳动。
 *  只有标题区那一块对读屏播报，面板用 aria-hidden，避免同一句「正在加载」被念好几遍。 */
export function PageSkeleton({ label = "正在加载", panels = 2, narrow }: { label?: string; panels?: number; narrow?: boolean }) {
  return (
    <PageContainer narrow={narrow}>
      <div className={styles.skeletonHeader}>
        <Skeleton label={label} lines={2} />
      </div>
      {Array.from({ length: panels }, (_, index) => (
        <div key={index} className={styles.panel} aria-hidden="true">
          <Skeleton lines={3} />
        </div>
      ))}
    </PageContainer>
  )
}
