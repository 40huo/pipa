import { useMemo } from "react"
import * as DialogPrimitive from "@radix-ui/react-dialog"
import { useNavigate } from "@tanstack/react-router"
import { useQueryClient } from "@tanstack/react-query"
import { AnimatePresence, motion, useReducedMotion } from "motion/react"
import { Bot, CalendarCheck, Columns3, Inbox, ListChecks, MessageSquare, Moon, Plus, Settings, Sparkles, Sun } from "lucide-react"
import { STATUS_LABEL } from "@server/web/contract.ts"
import { AiCommand } from "@/components/arc/ai-command/ai-command"
import type { AiCommandAsk, AiCommandItem } from "@/components/arc/ai-command/ai-command"
import { motionTokens } from "@/components/arc/lib/motion-tokens"
import { providerMark } from "@/components/provider-mark.tsx"
import { setAppearanceMode, useResolvedTheme } from "@/lib/appearance.ts"
import { post } from "@/lib/api.ts"
import { qk, useModels, useSnapshot } from "@/lib/queries.ts"
import { streamRouterReply } from "@/lib/router-stream.ts"
import styles from "./CommandLauncher.module.css"

const SUGGESTED_QUESTIONS = [
  "现在有哪些待决或阻塞事项？",
  "总结今天的重点任务与当前进度",
  "最近 Worker 在处理什么任务？",
]

interface CommandLauncherProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onNewTask: () => void
}

/** 全局 ⌘K 命令面板与快捷 Router 提问入口。 */
export function CommandLauncher({ open, onOpenChange, onNewTask }: CommandLauncherProps) {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const reduced = useReducedMotion() ?? false
  const theme = useResolvedTheme()
  const { data: snap } = useSnapshot()
  const { data: modelsInfo } = useModels()

  const close = () => onOpenChange(false)

  const items = useMemo<AiCommandItem[]>(() => {
    const pendingCount = snap?.decisions.filter((d) => d.status === "pending").length ?? 0
    const navItems: AiCommandItem[] = [
      {
        id: "nav:today",
        label: "今日",
        group: "导航",
        icon: <CalendarCheck size={16} strokeWidth={1.75} aria-hidden="true" />,
        meta: pendingCount ? `${pendingCount} 项待决定` : "聚焦视图",
        keywords: ["today", "jinri", "home", "focus", "决策"],
        suggested: true,
        onSelect: () => { close(); void navigate({ to: "/" }) },
      },
      {
        id: "nav:board",
        label: "任务看板",
        group: "导航",
        icon: <Columns3 size={16} strokeWidth={1.75} aria-hidden="true" />,
        meta: snap ? `${snap.tasks.length} 项任务` : undefined,
        keywords: ["board", "tasks", "kanban", "renwu", "看板"],
        suggested: true,
        onSelect: () => { close(); void navigate({ to: "/board" }) },
      },
      {
        id: "nav:chat",
        label: "Router 对话",
        group: "导航",
        icon: <MessageSquare size={16} strokeWidth={1.75} aria-hidden="true" />,
        meta: snap?.system.routerBusy ? "运行中" : "就绪",
        keywords: ["chat", "router", "duihua", "对话"],
        suggested: true,
        onSelect: () => { close(); void navigate({ to: "/chat" }) },
      },
      {
        id: "nav:inbox",
        label: "收件箱",
        group: "导航",
        icon: <Inbox size={16} strokeWidth={1.75} aria-hidden="true" />,
        keywords: ["inbox", "notifications", "shoujianxiang", "动态"],
        onSelect: () => { close(); void navigate({ to: "/inbox" }) },
      },
      {
        id: "nav:roles",
        label: "角色定制",
        group: "导航",
        icon: <Bot size={16} strokeWidth={1.75} aria-hidden="true" />,
        meta: snap ? `${snap.system.roles.length} 个角色` : undefined,
        keywords: ["roles", "agent", "builder", "juese", "mcp", "skill", "角色"],
        onSelect: () => { close(); void navigate({ to: "/roles" }) },
      },
      {
        id: "nav:audit",
        label: "审计日志",
        group: "导航",
        icon: <ListChecks size={16} strokeWidth={1.75} aria-hidden="true" />,
        keywords: ["audit", "logs", "shenji", "事件"],
        onSelect: () => { close(); void navigate({ to: "/audit" }) },
      },
      {
        id: "nav:settings",
        label: "设置",
        group: "导航",
        icon: <Settings size={16} strokeWidth={1.75} aria-hidden="true" />,
        keywords: ["settings", "schedule", "theme", "shezhi", "例行"],
        onSelect: () => { close(); void navigate({ to: "/settings" }) },
      },
    ]

    const actionItems: AiCommandItem[] = [
      {
        id: "act:new-task",
        label: "新建任务",
        group: "操作",
        icon: <Plus size={16} strokeWidth={1.75} aria-hidden="true" />,
        meta: "创建并可选派给 Worker",
        shortcut: "C",
        keywords: ["new", "create", "task", "xinjian", "任务"],
        suggested: true,
        onSelect: () => { close(); onNewTask() },
      },
      {
        id: "act:toggle-theme",
        label: theme === "dark" ? "切换到浅色主题" : "切换到深色主题",
        group: "操作",
        icon: theme === "dark"
          ? <Sun size={16} strokeWidth={1.75} aria-hidden="true" />
          : <Moon size={16} strokeWidth={1.75} aria-hidden="true" />,
        meta: "外观",
        keywords: ["theme", "dark", "light", "appearance", "zhuti", "浅色", "深色"],
        onSelect: (_item?: unknown) => {
          close()
          setAppearanceMode(theme === "dark" ? "light" : "dark")
        },
      },
    ]

    const taskItems: AiCommandItem[] = (snap?.tasks ?? []).slice(0, 60).map((task) => ({
      id: `task:${task.id}`,
      label: task.title,
      group: "任务",
      icon: <Sparkles size={15} strokeWidth={1.75} aria-hidden="true" />,
      meta: `${STATUS_LABEL[task.status] ?? task.status} · ${task.id}`,
      keywords: [task.id, task.status, task.role ?? "", task.source ?? "", STATUS_LABEL[task.status] ?? ""],
      onSelect: () => {
        close()
        void navigate({ to: "/tasks/$id", params: { id: task.id } })
      },
    }))

    return [...navItems, ...actionItems, ...taskItems]
  }, [snap, theme, navigate, onNewTask])

  const modelBadge = useMemo(() => {
    const currentRef = modelsInfo?.current ?? snap?.system.model
    const entry = modelsInfo?.models.find((item) => item.ref === currentRef)
    const name = entry?.label ?? currentRef ?? "Router"
    const Mark = entry ? providerMark(entry.provider) : null
    return {
      name,
      mark: Mark ? <Mark className="size-3.5" aria-hidden="true" /> : undefined,
    }
  }, [modelsInfo, snap?.system.model])

  const onAsk: AiCommandAsk = async (question, { signal, append, setSources }) => {
    if (snap?.system.routerBusy) {
      await post("/api/router/message", { text: question, mode: "steer" })
      return {
        text: "Router 当前正在处理另一条指令，已作为插话送达。可在对话页查看完整回应。",
        actions: [{
          id: "open-chat",
          label: "打开 Router 对话",
          run: () => { close(); void navigate({ to: "/chat" }) },
        }],
      }
    }

    const relevant = (snap?.tasks ?? [])
      .filter((t) => t.status === "running" || t.status === "review" || t.status === "failed" || t.status === "blocked")
      .slice(0, 3)
    if (relevant.length > 0) {
      setSources(relevant.map((t) => ({
        id: t.id,
        title: t.title,
        description: `${STATUS_LABEL[t.status] ?? t.status} · ${t.id}`,
      })))
    }

    let wrote = false
    for await (const event of streamRouterReply(question, { signal, busy: false })) {
      if (event.type === "text") {
        wrote = true
        append(event.delta)
      }
    }
    void qc.invalidateQueries({ queryKey: qk.router })
    return {
      ...(wrote ? {} : { text: "消息已送达 Router，可在对话页继续查看上下文。" }),
      actions: [{
        id: "open-chat",
        label: "前往完整对话",
        run: () => { close(); void navigate({ to: "/chat" }) },
      }],
    }
  }

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <AnimatePresence>
        {open && (
          <DialogPrimitive.Portal key="cmdk" forceMount>
            <DialogPrimitive.Overlay forceMount asChild>
              <motion.div
                className={styles.overlay}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0, transition: reduced ? { duration: 0 } : { duration: motionTokens.duration.fast } }}
                transition={reduced ? { duration: 0 } : { duration: motionTokens.duration.standard }}
              />
            </DialogPrimitive.Overlay>
            <div className={styles.positioner}>
              <DialogPrimitive.Content forceMount asChild>
                <motion.div
                  className={styles.panel}
                  initial={reduced ? { opacity: 0 } : { opacity: 0, y: 10, scale: 0.98 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={reduced ? { opacity: 0, transition: { duration: 0 } } : { opacity: 0, y: 6, scale: 0.98, transition: { duration: motionTokens.duration.fast } }}
                  transition={reduced ? { duration: 0 } : motionTokens.spring.smooth}
                >
                  <DialogPrimitive.Title className={styles.srOnly}>命令面板与快速提问</DialogPrimitive.Title>
                  <DialogPrimitive.Description className={styles.srOnly}>搜索页面、任务、执行操作或切换向 Router 提问。</DialogPrimitive.Description>
                  <AiCommand
                    items={items}
                    onAsk={onAsk}
                    onSourceSelect={(source) => {
                      close()
                      void navigate({ to: "/tasks/$id", params: { id: source.id } })
                    }}
                    suggestedQuestions={SUGGESTED_QUESTIONS}
                    model={modelBadge}
                    onClose={close}
                    hotkey={false}
                    autoFocus
                    elevated
                    height={460}
                  />
                </motion.div>
              </DialogPrimitive.Content>
            </div>
          </DialogPrimitive.Portal>
        )}
      </AnimatePresence>
    </DialogPrimitive.Root>
  )
}
