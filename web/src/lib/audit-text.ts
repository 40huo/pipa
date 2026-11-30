/**
 * 与服务端 AuditEvent 同形。这里不 import 服务端类型：模块保持纯 TS，
 * 既给设置页用，也能在根目录的测试里直接跑。
 */
export interface AuditEventLike {
  t: string;
  actor: string;
  action: string;
  taskId?: string;
  [field: string]: unknown;
}

export const ACTOR_LABEL: Record<string, string> = {
  human: "人",
  router: "Router",
  worker: "Worker",
  kernel: "内核",
}

const text = (v: unknown) => (v === undefined || v === null ? "" : String(v))
const list = (v: unknown) => (Array.isArray(v) ? v.map(text).join("、") : text(v))
const num = (v: unknown) => (typeof v === "number" ? v.toLocaleString("en-US") : "0")

/** 审计事件里不参与「细节」的公共字段。 */
const COMMON = ["t", "actor", "action", "taskId"]

/**
 * 一条审计事件读成一句话：做了什么、对哪个任务、细节是什么。
 * 只认已知的几种；认不出的把其余字段原样给出，不留空白也不瞎猜。
 */
export function describeEvent(e: AuditEventLike): { what: string; target: string; detail: string } {
  const id = e.taskId ?? ""
  switch (e.action) {
    case "task.status":
      return { what: "改状态", target: id, detail: `${text(e.from)} → ${text(e.to)}` }
    case "task.update":
      return { what: "改属性", target: id, detail: list(e.keys) }
    case "task.create":
      return { what: "新建任务", target: id, detail: text(e.title) || text(e.source) }
    case "task.dispatch":
      return { what: "派工", target: id, detail: `${text(e.role)}${e.fresh ? "（新会话）" : ""}` }
    case "task.edit":
      return { what: "在 Obsidian 里改", target: id, detail: `状态 ${text(e.status)}` }
    case "task.unblocked":
      return { what: "等的任务都结束了", target: id, detail: list(e.blockers) }
    case "worker.end": {
      const tokens = e.tokens as { input?: unknown; output?: unknown } | undefined
      return {
        what: e.outcome === "done" ? "Worker 结束" : "Worker 失败",
        target: id,
        detail: e.failureReason ? text(e.failureReason) : `用量 ${num(tokens?.input)} / ${num(tokens?.output)}`,
      }
    }
    case "worker.abort":
      return { what: "中止 Worker", target: id, detail: "" }
    case "worker.message":
      return { what: "给 Worker 发消息", target: id, detail: `${text(e.chars)} 字${e.steer ? "，插话" : ""}` }
    case "router.message":
      return { what: "跟 Router 说", target: "", detail: `${text(e.chars)} 字${e.mode === "steer" ? "，插话" : ""}` }
    case "router.wake":
      return { what: "叫 Router", target: id, detail: text(e.tag) }
    case "router.model":
      return { what: "换模型", target: "", detail: text(e.ref) }
    case "router.abort":
      return { what: "停止 Router", target: "", detail: "" }
    case "guard.block":
      return { what: `拦下 ${text(e.tool)}`, target: id, detail: `${text(e.rule)}${e.command || e.path ? `：${text(e.command) || text(e.path)}` : ""}` }
    case "bash":
      return { what: "跑命令", target: id, detail: text(e.command) }
    case "write":
      return { what: "写文件", target: id, detail: text(e.path) }
    case "edit":
      return { what: "改文件", target: id, detail: text(e.path) }
    case "tool.call":
      return { what: "调用工具", target: id, detail: text(e.tool) }
    case "decision.ask":
      return { what: "问人", target: id, detail: text(e.question) }
    case "decision.answer":
      return { what: "人回答", target: id, detail: text(e.answer) }
    case "decision.expired":
      return { what: "问题超时", target: id, detail: "" }
    case "decision.cancelled":
      return { what: "问题取消", target: id, detail: "" }
    case "schedule.run":
      return { what: "日程触发", target: text(e.id), detail: e.manual ? "手动" : e.late ? "补跑" : "" }
    case "schedule.toggle":
      return { what: e.disabled ? "停用日程" : "启用日程", target: text(e.id), detail: "" }
    case "schedule.missed":
      return { what: "日程错过", target: text(e.id), detail: text(e.at) }
    case "connector.run":
      return { what: "立即采集", target: text(e.id), detail: "" }
    case "role.save":
      return { what: "保存角色", target: text(e.role), detail: e.extends ? `继承 ${text(e.extends)}` : "" }
    case "role.delete":
      return { what: "删除角色", target: text(e.role), detail: "" }
    case "kernel.start":
      return { what: "内核启动", target: "", detail: "" }
    case "kernel.recover":
      return { what: "重启对账", target: list(e.tasks), detail: "" }
    case "outbox.replay":
      return { what: "补送终态", target: id, detail: text(e.outcome) }
    case "session.unrecoverable":
      return { what: "会话文件坏了", target: text(e.who), detail: text(e.error) }
    case "setup":
      return { what: "首次设置", target: "", detail: "" }
    default:
      return {
        what: e.action,
        target: id,
        detail: JSON.stringify(Object.fromEntries(Object.entries(e).filter(([key]) => !COMMON.includes(key)))),
      }
  }
}
