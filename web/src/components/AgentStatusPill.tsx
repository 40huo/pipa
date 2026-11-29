import { useMemo } from "react"
import { useNavigate } from "@tanstack/react-router"
import { Bot, Brain, CircleHelp, FileText, Pencil, Search, Terminal } from "lucide-react"
import { AgentStatus } from "@/components/arc/agent-status/agent-status"
import type { AgentActivity, AgentIcon, AgentRunStatus, AgentStep } from "@/components/arc/agent-status/agent-status"
import { useDisconnected, useLiveTools, useRouterError } from "@/lib/live.ts"
import { useSnapshot } from "@/lib/queries.ts"
import { argsSummary, toolLabel } from "@/lib/transcript.ts"

function liveToolIcon(name: string): AgentIcon {
  if (name === "read") return FileText
  if (name === "edit" || name === "write") return Pencil
  if (name === "grep" || name === "find" || name === "ls") return Search
  if (name === "bash") return Terminal
  return Bot
}

/** 根据内核本地墙钟与快照时间对齐起点，避免浏览器与主机存在时差或格式差。 */
function wallStartMs(stamp: string | undefined, nowStamp: string | undefined, fetchedAt: number): number | undefined {
  if (!stamp || !nowStamp) return undefined
  const start = Date.parse(stamp + "Z")
  const now = Date.parse(nowStamp + "Z")
  if (!Number.isFinite(start) || !Number.isFinite(now)) return undefined
  return Math.min(Date.now(), fetchedAt - Math.max(0, now - start))
}

/** 顶栏实时状态胶囊：只消费内核快照与 SSE 工具流，绝不渲染假模拟步骤。 */
export function AgentStatusPill() {
  const navigate = useNavigate()
  const { data: snap, dataUpdatedAt, isError } = useSnapshot()
  const disconnected = useDisconnected()
  const liveTools = useLiveTools()
  const routerError = useRouterError()

  const derived = useMemo(() => {
    if (!snap) return null
    const tasksById = new Map(snap.tasks.map((task) => [task.id, task]))
    const runningAssignments = snap.assignments.filter((item) => item.status === "running")
    const pendingDecisions = snap.decisions.filter((item) => item.status === "pending")
    const routerBusy = snap.system.routerBusy

    let status: AgentRunStatus = "idle"
    if (routerBusy || runningAssignments.length > 0) status = "working"
    else if (pendingDecisions.length > 0) status = "needs-input"
    else if (routerError) status = "failed"

    const activeTool = [...liveTools].reverse().find((call) => !call.end)
    let activity: AgentActivity | undefined
    if (routerBusy) {
      const summary = activeTool ? argsSummary(activeTool.args) : ""
      activity = {
        label: activeTool ? (summary ? `${toolLabel(activeTool.name)} · ${summary}` : toolLabel(activeTool.name)) : "Router 思考中…",
        icon: activeTool ? liveToolIcon(activeTool.name) : Brain,
      }
    } else if (runningAssignments.length > 0) {
      const firstTask = tasksById.get(runningAssignments[0].taskId)
      activity = {
        label: runningAssignments.length === 1 && firstTask
          ? `执行 · ${firstTask.title}`
          : `${runningAssignments.length} 个 Worker 执行中`,
        icon: Bot,
      }
    } else if (pendingDecisions.length > 0) {
      activity = { label: `${pendingDecisions.length} 项待决定`, icon: CircleHelp }
    } else if (routerError) {
      activity = { label: routerError }
    }

    const steps: AgentStep[] = []
    if (routerBusy) {
      steps.push({
        id: "router-active",
        label: "Router 会话",
        icon: Brain,
        status: "active",
        onSelect: () => void navigate({ to: "/chat" }),
      })
      for (const call of liveTools.slice(-4)) {
        const detail = argsSummary(call.args)
        steps.push({
          id: `tool:${call.id}`,
          label: detail ? `${toolLabel(call.name)} · ${detail}` : toolLabel(call.name),
          icon: liveToolIcon(call.name),
          status: call.end ? (call.isError ? "failed" : "done") : "active",
          onSelect: () => void navigate({ to: "/chat" }),
        })
      }
    }

    for (const run of runningAssignments) {
      const task = tasksById.get(run.taskId)
      steps.push({
        id: `run:${run.id}`,
        label: `${run.role} · ${task?.title ?? run.taskId}`,
        icon: Bot,
        status: "active",
        startedAt: wallStartMs(run.startedAt, snap.now, dataUpdatedAt),
        onSelect: () => void navigate({ to: "/tasks/$id", params: { id: run.taskId } }),
      })
    }

    for (const item of pendingDecisions.slice(0, 3)) {
      steps.push({
        id: `decision:${item.id}`,
        label: item.question,
        icon: CircleHelp,
        status: "waiting",
        onSelect: () => void navigate({ to: item.taskId ? "/tasks/$id" : "/", params: item.taskId ? { id: item.taskId } : undefined }),
      })
    }

    const firstStart = runningAssignments
      .map((run) => wallStartMs(run.startedAt, snap.now, dataUpdatedAt))
      .filter((value): value is number => value !== undefined)
      .sort((a, b) => a - b)[0]

    const openTarget = routerBusy
      ? { label: "查看对话", open: () => void navigate({ to: "/chat" }) }
      : runningAssignments[0]
        ? { label: "打开任务", open: () => void navigate({ to: "/tasks/$id", params: { id: runningAssignments[0].taskId } }) }
        : pendingDecisions.length > 0
          ? { label: "处理待决", open: () => void navigate({ to: "/" }) }
          : { label: "与 Router 对话", open: () => void navigate({ to: "/chat" }) }

    return { status, activity, steps, firstStart, openTarget }
  }, [snap, liveTools, routerError, dataUpdatedAt, navigate])

  if (disconnected || isError || !derived) return null

  return (
    <AgentStatus
      status={derived.status}
      activity={derived.activity}
      steps={derived.steps}
      startedAt={derived.firstStart}
      agent={{ name: "pipa" }}
      idleLabel="内核就绪"
      emptyText="当前没有正在执行或待决的任务。"
      openLabel={derived.openTarget.label}
      onOpenRun={derived.openTarget.open}
      align="end"
      maxSteps={6}
    />
  )
}
