import { describe, expect, test } from "bun:test";
import { describeEvent } from "../web/src/lib/audit-text.ts";
import { createStreamText, nextCut, splitMarkdownBlocks, type Scheduler } from "../web/src/lib/stream.ts";
import { createEventBridge, type BridgeDeps, type LiveToolCall, type NotifItem, type WorkerLiveSink } from "../web/src/lib/events.ts";
import { createLiveTurnStore } from "../web/src/lib/live-turn.ts";
import { argsSummary, classifyTurn, coalesceTurns, extractTurnReceipts, formatToolCallData, groupTurns, isCluster, liveStepsToAssistantSteps, parseWakeup, sliceTurnsWindow, splitTurnPhases, sumTurnsUsage, type AssistantStep, type MergedCall } from "../web/src/lib/transcript.ts";
import type { ScheduleInfo } from "../src/web/contract.ts";
import { threadFrom, walk } from "../web/src/components/arc/blocks/ai-chat/chat-state.ts";

test("合入正式转录保留已绘制的消息标识和思考耗时", () => {
  const user = { role: "user", content: "查看状态" } as const;
  const live = { role: "assistant", content: "回复到一半", reasoning: "先检查任务", thoughtFor: 5 } as const;
  const previous = threadFrom([user, live], "fake/model", "live");
  const complete = { role: "assistant", content: "回复完整", reasoning: live.reasoning } as const;
  const synced = threadFrom([user, complete, user], "fake/model", "server", previous);
  const [first, second] = walk(synced);
  const old = walk(previous)[0];
  expect([first.turn.id, first.version.id, first.version.reply.id]).toEqual([old.turn.id, old.version.id, old.version.reply.id]);
  expect(first.version.reply).toMatchObject({ text: complete.content, thoughtFor: 5 });
  expect(second.turn.id).not.toBe(first.turn.id);
});

test("中文正文在流式结束前逐字显示，仍等待完整英文词与代码围栏", () => {
  expect(nextCut("这是中文。", 0, 3, false)).toBe(3);
  expect(nextCut("𠀀开头", 0, 1, false)).toBe(2);
  expect(nextCut("hello wor", 0, 3, false)).toBe(6);
  expect(nextCut("```ts ", 0, 3, false)).toBe(0);
  expect(nextCut("# 标题", 0, 1, false)).toBe(3);
});

// 前端的纯逻辑：流式写入的节奏、Markdown 分块、审计事件的文案。都不依赖 DOM。

/** 手动拨的假时钟：set 只登记，advance 按到期顺序执行。 */
function manualScheduler() {
  let now = 0
  const jobs: { at: number; fn: () => void }[] = []
  const scheduler: Scheduler & { advance(ms: number): void; size(): number } = {
    set(fn, ms) {
      const job = { at: now + ms, fn }
      jobs.push(job)
      return job
    },
    clear(handle) {
      const at = jobs.indexOf(handle as (typeof jobs)[number])
      if (at >= 0) jobs.splice(at, 1)
    },
    advance(ms) {
      const target = now + ms
      for (;;) {
        jobs.sort((a, b) => a.at - b.at)
        const next = jobs[0]
        if (!next || next.at > target) break
        jobs.shift()
        now = next.at
        next.fn()
      }
      now = target
    },
    size: () => jobs.length,
  }
  return scheduler
}

/** 订阅并数通知次数。 */
function watch(store: ReturnType<typeof createStreamText>) {
  const seen: string[] = []
  const off = store.subscribe(() => seen.push(store.get()))
  return { seen, off }
}

describe("流式文本的写入节奏", () => {
  test("空闲后的第一段立刻可见", () => {
    const s = manualScheduler()
    const store = createStreamText(100, s)
    const w = watch(store)
    store.push("你")
    expect(store.get()).toBe("你")
    expect(w.seen.length).toBe(1)
    w.off()
  })

  test("窗口内到的增量合并成一次刷新", () => {
    const s = manualScheduler()
    const store = createStreamText(100, s)
    const w = watch(store)
    store.push("今")
    for (const piece of ["天", "做", "什", "么"]) store.push(piece)
    expect(store.get()).toBe("今") // 窗口没关，攒着
    expect(w.seen.length).toBe(1)
    s.advance(100)
    expect(store.get()).toBe("今天做什么")
    expect(w.seen.length).toBe(2) // 四个增量只重渲染了一次
    w.off()
  })

  test("持续流入时每个窗口最多刷新一次：一秒十个增量只有十来次", () => {
    const s = manualScheduler()
    const store = createStreamText(100, s)
    const w = watch(store)
    for (let i = 0; i < 100; i++) {
      store.push("字")
      s.advance(10)
    }
    s.advance(1000) // 让最后一个窗口关掉
    expect(store.get().length).toBe(100)
    expect(w.seen.length).toBeLessThanOrEqual(12)
    expect(w.seen.length).toBeGreaterThanOrEqual(10)
    w.off()
  })

  test("流停下后回到空闲：不再留定时器，下一段的第一帧又是立刻可见", () => {
    const s = manualScheduler()
    const store = createStreamText(100, s)
    const w = watch(store)
    store.push("A")
    store.push("B")
    s.advance(100)
    s.advance(100) // 这个窗口里没有新内容
    expect(s.size()).toBe(0)
    expect(w.seen.length).toBe(2)
    store.push("C")
    expect(store.get()).toBe("ABC")
    expect(w.seen.length).toBe(3)
    w.off()
  })

  test("窗口开着的时候到的增量，最多等一个窗口", () => {
    const s = manualScheduler()
    const store = createStreamText(100, s)
    const w = watch(store)
    store.push("A")
    s.advance(50)
    store.push("B") // 窗口还开着，要等
    expect(store.get()).toBe("A")
    s.advance(49)
    expect(store.get()).toBe("A")
    s.advance(1) // 窗口关：攒下的一起刷出
    expect(store.get()).toBe("AB")
    expect(w.seen.length).toBe(2)
    w.off()
  })

  test("没人看的时候不节流也不起定时器，文本照常累加", () => {
    const s = manualScheduler()
    const store = createStreamText(100, s)
    for (let i = 0; i < 50; i++) store.push("字")
    expect(store.get().length).toBe(50)
    expect(s.size()).toBe(0)
    const w = watch(store) // 切到对话页：一接上就是完整的
    expect(store.get().length).toBe(50)
    w.off()
  })

  test("reset 丢掉手上这段（含攒下没刷的）与定时器；本来就是空的不打扰订阅者", () => {
    const s = manualScheduler()
    const store = createStreamText(100, s)
    const w = watch(store)
    store.reset()
    expect(w.seen.length).toBe(0)
    store.push("半截")
    store.push("没刷出的")
    store.reset()
    expect(store.get()).toBe("")
    expect(s.size()).toBe(0)
    s.advance(1000)
    expect(store.get()).toBe("") // 被取消的窗口不会再把旧内容刷回来
    expect(w.seen.length).toBe(2) // 第一次 push 与 reset
    w.off()
  })
})

describe("Markdown 分块", () => {
  const trim = (s: string) => s.replace(/\s+$/, "")

  test("空行切开，围栏代码里的空行不切", () => {
    // 末行要带换行才算写完：没写完的那行留在最后一块里，不切。
    expect(splitMarkdownBlocks("第一段\n\n第二段\n\n第三段\n")).toEqual(["第一段", "第二段", "第三段\n"])
    expect(splitMarkdownBlocks("```js\nconst a = 1\n\nconst b = 2\n```\n\n后面一段\n")).toEqual(["```js\nconst a = 1\n\nconst b = 2\n```", "后面一段\n"])
    expect(splitMarkdownBlocks("~~~~\n波浪号围栏\n\n里面有空行\n~~~~")).toHaveLength(1)
  })

  test("列表、引用、引用定义里的空行不切", () => {
    expect(splitMarkdownBlocks("引子\n\n- 甲\n\n- 乙\n\n  - 丙")).toEqual(["引子\n\n- 甲\n\n- 乙\n\n  - 丙"])
    expect(splitMarkdownBlocks("1. 一\n\n2. 二")).toHaveLength(1)
    expect(splitMarkdownBlocks("> 引用一\n\n> 引用二")).toHaveLength(1)
    expect(splitMarkdownBlocks("[ref]: https://example.com\n\n见 [参考][ref]。")).toHaveLength(1)
  })

  test("列表之后另起一段，才是新的块", () => {
    expect(splitMarkdownBlocks("- 甲\n\n- 乙\n\n另起一段\n")).toEqual(["- 甲\n\n- 乙", "另起一段\n"])
  })

  test("下一行还没写完时先不切：半行看不出是不是列表项", () => {
    expect(splitMarkdownBlocks("上一段\n\n1. 疑似")).toEqual(["上一段\n\n1. 疑似"])
    expect(splitMarkdownBlocks("上一段\n\n另起一段")).toEqual(["上一段\n\n另起一段"])
    expect(splitMarkdownBlocks("上一段\n\n另起一段\n")).toEqual(["上一段", "另起一段\n"])
  })

  test("围栏还没写完时整段代码留在最后一块里；空的与全是空行的没有块", () => {
    // 围栏还没写完：整段代码留在最后一块里；前面的「说明」照常切开。
    expect(splitMarkdownBlocks("说明\n\n```ts\nconst a =")).toEqual(["说明", "```ts\nconst a ="])
    expect(splitMarkdownBlocks("")).toEqual([])
    expect(splitMarkdownBlocks("\n\n\n")).toEqual([])
  })

  test("已经切出来的块此后不再变：对着各种结构，逐个前缀检查", () => {
    const sample = [
      "# 今天的工作",
      "",
      "先看这一段，**加粗**与 `行内代码`。",
      "",
      "## 要点",
      "",
      "1. 第一项",
      "2. 第二项",
      "",
      "   - 嵌套项",
      "",
      "- 另一个列表",
      "",
      "- 的第二项",
      "",
      "> 引用一段",
      "",
      "> 引用的续行",
      "",
      "```ts",
      "const a = 1",
      "",
      "const b = 2",
      "```",
      "",
      "| 列一 | 列二 |",
      "| --- | --- |",
      "| a | b |",
      "",
      "[ref]: https://example.com",
      "",
      "见 [参考][ref]。",
      "",
      "~~~~",
      "波浪号围栏",
      "",
      "里面的空行",
      "~~~~",
      "",
      "最后一段。",
    ].join("\n")

    const completedOf = (k: number) => splitMarkdownBlocks(sample.slice(0, k)).map(trim)
    for (let k = 0; k < sample.length; k++) {
      const a = completedOf(k)
      const b = completedOf(k + 1)
      if (!a.length) continue
      const done = a.slice(0, -1) // a 里已经写完的块
      const doneNext = b.slice(0, -1)
      // 已经写完的块，多一个字符之后原样还在。
      expect(doneNext.slice(0, done.length)).toEqual(done)
      if (doneNext.length > done.length) {
        // a 的最后一块在 b 里写完了：它去掉尾部空白之后，开头就是写完的那块。
        expect(trim(a.at(-1)!).startsWith(doneNext[done.length])).toBe(true)
      } else {
        // 还在长：后一个的最后一块以前一个的最后一块为开头。
        expect(trim(b.at(-1)!).startsWith(trim(a.at(-1)!))).toBe(true)
      }
    }
    // 再对着全文抽查：任何前缀里已经写完的块，与全文分块的前几块逐一相同。
    const full = splitMarkdownBlocks(sample).map(trim)
    for (let k = 0; k <= sample.length; k += 7) {
      const a = completedOf(k)
      for (let i = 0; i < a.length - 1; i++) expect(full[i]).toBe(a[i])
    }
    expect(full.length).toBeGreaterThan(5)
  })
})

describe("审计事件的文案", () => {
  const base = { t: "2026-11-27T10:00:00", actor: "router" }

  test("常见的事件读成一句话", () => {
    expect(describeEvent({ ...base, action: "task.status", taskId: "T-20261127-01", from: "ready", to: "done" })).toEqual({
      what: "改状态",
      target: "T-20261127-01",
      detail: "ready → done",
    })
    expect(describeEvent({ ...base, action: "guard.block", tool: "bash", rule: "deny_bash", command: "git push" })).toEqual({
      what: "拦下 bash",
      target: "",
      detail: "deny_bash：git push",
    })
    expect(describeEvent({ ...base, actor: "kernel", action: "worker.end", taskId: "T-1", outcome: "failed", failureReason: "timeout" }).detail).toBe("timeout")
    expect(describeEvent({ ...base, actor: "kernel", action: "worker.end", taskId: "T-1", outcome: "done", tokens: { input: 1500, output: 300 } }).detail).toBe("用量 1,500 / 300")
    expect(describeEvent({ ...base, actor: "human", action: "task.edit", taskId: "T-1", status: "done" })).toEqual({ what: "在 Obsidian 里改", target: "T-1", detail: "状态 done" })
    expect(describeEvent({ ...base, actor: "kernel", action: "schedule.run", id: "sweep", late: true }).detail).toBe("补跑")
  })

  test("认不出的事件把其余字段原样给出，不丢信息", () => {
    const d = describeEvent({ ...base, action: "something.new", taskId: "T-1", foo: "bar", n: 1 })
    expect(d).toEqual({ what: "something.new", target: "T-1", detail: '{"foo":"bar","n":1}' })
  })
})

describe("SSE 事件桥", () => {
  /** 全部依赖都是假实现：记录调用，流式 store 用真的（行为已被上面的节奏用例钉住）。 */
  function fixture() {
    const s = manualScheduler()
    const invalidated: string[] = []
    const tasks: string[] = []
    const notified: string[] = []
    const toasts: string[] = []
    const mkStore = <T,>(initial: T) => {
      let value = initial
      return { get: () => value, set(next: T) { value = next } }
    }
    const liveText = createStreamText(100, s)
    const deps: BridgeDeps = {
      liveText,
      liveThinking: createStreamText(100, s),
      liveTools: mkStore<LiveToolCall[]>([]),
      routerStream: mkStore({ round: 0, busy: false }),
      routerError: mkStore<string | null>(null),
      disconnected: mkStore(false),
      notifs: mkStore<{ list: (NotifItem & { id: string; at: string })[]; unread: number }>({ list: [], unread: 0 }),
      browserNotify: (n) => notified.push(`${n.level}:${n.title}`),
      toastError: (m) => toasts.push(m),
      invalidate: (target) => { invalidated.push(target) },
      invalidateTask: (id) => tasks.push(id),
      later: (fn, ms) => s.set(fn, ms),
      cancel: (handle) => s.clear(handle),
    }
    return { bridge: createEventBridge(deps), deps, liveText, s, invalidated, tasks, notified, toasts }
  }

  const ev = (type: string, data?: unknown) => ({ type, data })

  test("通知：unread 递增、列表折到 30 条、info 不弹窗、非 info 才弹", () => {
    const f = fixture()
    f.bridge.onEvent(ev("notification", { level: "info", title: "知道就好", text: "" }))
    f.bridge.onEvent(ev("notification", { level: "urgent", title: "出事了", text: "" }))
    expect(f.deps.notifs.get().unread).toBe(2)
    expect(f.notified).toEqual(["urgent:出事了"])
    for (let i = 0; i < 40; i++) f.bridge.onEvent(ev("notification", { level: "info", title: `第 ${i} 条`, text: "" }))
    expect(f.deps.notifs.get().list.length).toBe(30)
    expect(f.deps.notifs.get().list[0].title).toBe("第 39 条") // 新的在前
    expect(new Set(f.deps.notifs.get().list.map((notice) => notice.id)).size).toBe(30)
  })

  test("Router 开始新一轮：清空上一轮的文本与思考、清错误；结束：失效转录并重取", () => {
    const f = fixture()
    f.bridge.onEvent(ev("router_delta", { delta: "上一轮的话" }))
    f.s.advance(100)
    f.deps.routerError.set("上次失败的错误")
    f.bridge.onEvent(ev("router", { busy: true }))
    expect(f.liveText.get()).toBe("")
    expect(f.deps.routerError.get()).toBe(null)
    expect(f.deps.routerStream.get()).toEqual({ round: 1, busy: true })
    f.bridge.onEvent(ev("router", { busy: false }))
    expect(f.deps.routerStream.get()).toEqual({ round: 1, busy: false })
    expect(f.invalidated).toContain("router")
    f.bridge.onEvent(ev("router", { busy: true }))
    expect(f.deps.routerStream.get()).toEqual({ round: 2, busy: true })
  })

  test("转录刷新期间保留流式回复；排队插话不清空它", async () => {
    const f = fixture()
    let finish!: () => void
    f.deps.invalidate = () => new Promise<void>((resolve) => { finish = resolve })
    f.bridge.onEvent(ev("router", { busy: true }))
    f.bridge.onEvent(ev("router_delta", { delta: "接近结束的回复" }))
    f.bridge.onEvent(ev("router", { busy: true, queued: true }))
    expect(f.deps.routerStream.get()).toEqual({ round: 1, busy: true })
    expect(f.liveText.get()).toBe("接近结束的回复")
    f.bridge.onEvent(ev("router", { busy: false }))
    expect(f.liveText.get()).toBe("接近结束的回复")
    finish()
    await Promise.resolve()
    expect(f.liveText.get()).toBe("")
  })

  test("上一轮转录的迟到响应不清空新一轮文本", async () => {
    const f = fixture()
    let finish!: () => void
    f.deps.invalidate = () => new Promise<void>((resolve) => { finish = resolve })
    f.bridge.onEvent(ev("router", { busy: false }))
    f.bridge.onEvent(ev("router", { busy: true }))
    f.bridge.onEvent(ev("router_delta", { delta: "新一轮的回复" }))
    finish()
    await Promise.resolve()
    expect(f.liveText.get()).toBe("新一轮的回复")
  })

  test("同名工具按 ID 收尾，已结束行在本轮保留；Router 错误清空流", () => {
    const f = fixture()
    const first = { id: "one", name: "read", args: { path: "one.md" } }
    const second = { id: "two", name: "read", args: { path: "two.md" } }
    f.bridge.onEvent(ev("router_tool", first))
    f.bridge.onEvent(ev("router_tool", second))
    f.bridge.onEvent(ev("router_tool", { id: "two", name: "read", end: true, isError: true }))
    expect(f.deps.liveTools.get()).toEqual([first, { ...second, end: true, isError: true }])
    f.bridge.onEvent(ev("router_tool", { id: "one", name: "read", end: true, isError: false }))
    expect(f.deps.liveTools.get()).toEqual([{ ...first, end: true, isError: false }, { ...second, end: true, isError: true }])
    f.bridge.onEvent(ev("router_delta", { delta: "写到一半" }))
    f.s.advance(100)
    f.bridge.onEvent(ev("router_error", { message: "限流了" }))
    expect(f.deps.routerError.get()).toBe("限流了")
    expect(f.liveText.get()).toBe("")
    expect(f.deps.liveTools.get()).toEqual([])
    expect(f.toasts).toEqual(["限流了"])
    expect(f.invalidated).toContain("router")
  })

  test("Worker 的增量不触发任何查询失效", () => {
    const f = fixture()
    for (const type of ["worker_delta", "worker_tool", "worker_thinking"]) f.bridge.onEvent(ev(type, {}))
    f.s.advance(1000)
    expect(f.invalidated).toEqual([])
    expect(f.tasks).toEqual([])
  })

  test("task 事件防抖：300ms 内的多个任务一次刷出，各失效一次", () => {
    const f = fixture()
    f.bridge.onEvent(ev("task", { id: "T-1" }))
    f.bridge.onEvent(ev("task", { id: "T-2" }))
    f.bridge.onEvent(ev("task", { id: "T-1" }))
    expect(f.invalidated).toEqual([]) // 还没到点
    f.s.advance(300)
    expect(f.tasks).toEqual(["T-1", "T-2"]) // Set 去重：同一任务一个窗口只失效一次
    expect(f.invalidated).toEqual(["state"])
  })

  test("派工结束事件刷新对应的任务详情和会话查询", () => {
    const f = fixture()
    f.bridge.onEvent(ev("assignment", { taskId: "T-1", status: "done" }))
    f.s.advance(300)
    expect(f.tasks).toEqual(["T-1"])
    expect(f.invalidated).toEqual(["state"])
  })

  test("连接语义：正常首连不重拉；断线立即清半截流，重连全量重拉", () => {
    const f = fixture()
    f.bridge.onOpen()
    expect(f.invalidated).toEqual([])
    expect(f.deps.disconnected.get()).toBe(false)
    f.bridge.onEvent(ev("router", { busy: true }))
    f.bridge.onEvent(ev("router_delta", { delta: "流到一半的文本" }))
    f.bridge.onEvent(ev("router_thinking", { delta: "流到一半的思考" }))
    f.bridge.onEvent(ev("router_tool", { id: "one", name: "read" }))
    f.bridge.onEvent(ev("task", { id: "T-1" }))
    f.bridge.onDisconnect()
    f.bridge.onDisconnect()
    expect(f.deps.disconnected.get()).toBe(true)
    expect(f.deps.routerStream.get()).toEqual({ round: 1, busy: false })
    expect(f.liveText.get()).toBe("")
    expect(f.deps.liveTools.get()).toEqual([])
    f.s.advance(300)
    expect(f.invalidated).toEqual([])
    expect(f.tasks).toEqual([])
    f.bridge.onOpen()
    expect(f.deps.disconnected.get()).toBe(false)
    expect(f.invalidated).toEqual(["all"])
    f.bridge.onDisconnect()
    f.bridge.onOpen()
    expect(f.invalidated).toEqual(["all", "all"])
  })

  test("首连失败后连上也补拉，恢复可能失败的首屏查询", () => {
    const f = fixture()
    f.bridge.onDisconnect()
    expect(f.deps.disconnected.get()).toBe(true)
    f.bridge.onOpen()
    expect(f.deps.disconnected.get()).toBe(false)
    expect(f.invalidated).toEqual(["all"])
  })

  test("Worker 实时增量写入 workerLive 缓冲而不触发查询失效，派工结束时清理缓冲", () => {
    const f = fixture()
    const log: string[] = []
    const workerLive: WorkerLiveSink = {
      pushText: (id, aid, delta) => log.push(`text:${id}:${aid}:${delta}`),
      pushThinking: (id, aid, delta) => log.push(`think:${id}:${aid}:${delta}`),
      upsertTool: (id, aid, call) => log.push(`tool:${id}:${aid}:${call.name}:${call.end ? "end" : "start"}`),
      clear: (id) => log.push(`clear:${id}`),
      clearAll: () => log.push("clearAll"),
    }
    const bridge = createEventBridge({ ...f.deps, workerLive })
    bridge.onEvent(ev("worker_thinking", { taskId: "T-1", assignmentId: "A-1", delta: "分析" }))
    bridge.onEvent(ev("worker_tool", { taskId: "T-1", assignmentId: "A-1", name: "bash", args: { command: "ls" } }))
    bridge.onEvent(ev("worker_tool", { taskId: "T-1", assignmentId: "A-1", name: "bash", end: true, isError: false }))
    bridge.onEvent(ev("worker_delta", { taskId: "T-1", assignmentId: "A-1", delta: "完成" }))
    f.s.advance(1000)
    expect(f.invalidated).toEqual([])
    expect(f.tasks).toEqual([])
    expect(log).toEqual([
      "think:T-1:A-1:分析",
      "tool:T-1:A-1:bash:start",
      "tool:T-1:A-1:bash:end",
      "text:T-1:A-1:完成",
    ])
    bridge.onEvent(ev("assignment", { taskId: "T-1", status: "done" }))
    expect(log.at(-1)).toBe("clear:T-1")
    bridge.onDisconnect()
    expect(log.at(-1)).toBe("clearAll")
  })
})

describe("转录唤醒解析、轮次归组与长历史窗口", () => {
  test("parseWakeup 精准区分内核带时间戳的唤醒消息与普通人类消息", () => {
    const wake = parseWakeup("2026-11-29T08:45:00（Sun）\n\n[晨报] 采集到 4 项新候选任务\n第二行详情")
    expect(wake).toEqual({
      date: "2026-11-29",
      time: "08:45",
      tag: "晨报",
      body: "采集到 4 项新候选任务\n第二行详情",
      summary: "采集到 4 项新候选任务",
      tone: "info",
    })
    expect(parseWakeup("帮我看看今天有哪些任务卡住了")).toBeNull()
    expect(parseWakeup("2026-11-29T10:12:00（Sun）\n\n[完成] T-20261129-05 已结束")?.tone).toBe("success")
  })

  test("parseWakeup 无正文时摘要留空，绝不再把标签塞回去（根治 `[闲时整理] [闲时整理]`）", () => {
    const wake = parseWakeup("2026-11-29T12:30:00（Sun）\n\n[闲时整理]")
    expect(wake?.tag).toBe("闲时整理")
    expect(wake?.body).toBe("")
    expect(wake?.summary).toBe("")
  })

  test("classifyTurn 动态识别 schedules 的 cron/every/idle 与其余内核回调，零硬编码", () => {
    const schedules: ScheduleInfo[] = [
      { def: { id: "digest", cron: "45 8 * * 1-5", wake: "[晨报]" }, disabled: false },
      { def: { id: "sweep", every: "10m", wake: "[对账]" }, disabled: false },
      { def: { id: "curate", idle: { windows: ["12:30-13:30"] }, wake: "[闲时整理]" }, disabled: false },
    ]
    const wake = (tag: string) => parseWakeup(`2026-11-29T08:00:00（Sun）\n\n[${tag}]`) ?? undefined
    expect(classifyTurn(wake("晨报"), schedules)).toBe("scheduled")
    expect(classifyTurn(wake("对账"), schedules)).toBe("scheduled")
    expect(classifyTurn(wake("闲时整理"), schedules)).toBe("idle")
    expect(classifyTurn(wake("完成"), schedules)).toBe("event")
    expect(classifyTurn(wake("失败"), schedules)).toBe("event")
    // schedules 未加载：只做闲时标签语义兜底，其余时间戳头一律当内核回调。
    expect(classifyTurn(wake("闲时整理"), undefined)).toBe("idle")
    expect(classifyTurn(wake("晨报"), [])).toBe("event")
    // 人发的消息（无时间戳头）恒为 human。
    expect(classifyTurn(undefined, schedules)).toBe("human")
  })

  test("groupTurns 后台轮次的摘要三级去重：正文优先，其次回复，最后纯客观工具计数", () => {
    const schedules: ScheduleInfo[] = [
      { def: { id: "digest", cron: "45 8 * * 1-5", wake: "[晨报]" }, disabled: false },
      { def: { id: "curate", idle: { windows: ["12:30-13:30"] }, wake: "[闲时整理]" }, disabled: false },
    ]
    const at = "2026-11-29T12:30:00"
    // 无正文无回复但有只读调用 → 客观文案。
    const [quiet] = groupTurns([
      { role: "user", text: `2026-11-29T12:30:00（Sun）\n\n[闲时整理]`, at },
      { role: "assistant", text: "", at: "2026-11-29T12:30:02", calls: [{ id: "c1", name: "read", args: '{"path":"a.md"}' }] },
      { role: "toolResult", toolCallId: "c1", toolName: "read", text: "内容" },
    ], { schedules })
    expect(quiet.category).toBe("idle")
    expect(quiet.quiet).toBe(true)
    expect(quiet.summary).toBe("调 1 次只读工具 · 无写入变更")
    expect(quiet.outline).toBe("[闲时整理] 调 1 次只读工具 · 无写入变更")
    expect(quiet.outline.indexOf("[闲时整理] [闲时整理]")).toBe(-1)

    // 无正文但有回复 → 取回复首行。
    const [withReply] = groupTurns([
      { role: "user", text: `2026-11-29T13:00:00（Sun）\n\n[闲时整理]`, at: "2026-11-29T13:00:00" },
      { role: "assistant", text: "知识库无新增变更，跳过写入。", at: "2026-11-29T13:00:04" },
    ], { schedules })
    expect(withReply.summary).toBe("知识库无新增变更，跳过写入。")

    // 有实质动作（ask）→ quiet 为 false 且带动作徽标。
    const [acted] = groupTurns([
      { role: "user", text: `2026-11-29T08:45:00（Sun）\n\n[晨报] 已梳理 4 项候选`, at: "2026-11-29T08:45:00" },
      { role: "assistant", text: "", at: "2026-11-29T08:45:06", calls: [{ id: "c2", name: "ask", args: '{"question":"选哪些？"}' }, { id: "c3", name: "status", args: "{}" }] },
    ], { schedules })
    expect(acted.category).toBe("scheduled")
    expect(acted.quiet).toBe(false)
    expect(acted.actions).toEqual([{ tool: "ask", count: 1 }])
  })

  test("coalesceTurns 合并相邻同标签静默后台轮次；有写动作的独立不并入", () => {
    const mk = (time: string, tag: string, body: string, calls?: { id: string; name: string; args: string }[]) => [
      { role: "user" as const, text: `2026-11-29T${time}:00（Sun）\n\n[${tag}]`, at: `2026-11-29T${time}:00` },
      ...(calls?.length
        ? [{ role: "assistant" as const, text: "", at: `2026-11-29T${time}:04`, calls }]
        : [{ role: "assistant" as const, text: body, at: `2026-11-29T${time}:04` }]),
    ]
    const turns = groupTurns([
      ...mk("12:30", "闲时整理", "仅检查知识库"),
      ...mk("13:00", "闲时整理", "无新增变更跳过"),
      // 带实质动作（dispatch）：绝不并入静默组。
      ...mk("13:30", "闲时整理", "", [{ id: "c9", name: "dispatch", args: '{"id":"T-20261129-05"}' }]),
      // 另一个标签的静默轮：不合并。
      ...mk("14:00", "巡检", "巡检完成"),
      // 人发的消息：不参与聚合。
      { role: "user" as const, text: "今天天气如何", at: "2026-11-29T14:10:00" },
    ])
    const timeline = coalesceTurns(turns)
    // 5 轮里前两条静默闲时合并成 1 条，其余各自独立。
    expect(timeline).toHaveLength(4)
    const [cluster, acted, otherTag, human] = [timeline[0], timeline[1], timeline[2], timeline[3]]
    expect(isCluster(cluster)).toBe(true)
    if (isCluster(cluster)) {
      expect(cluster.category).toBe("idle")
      expect(cluster.turns).toHaveLength(2)
      expect(cluster.summary).toContain("共 2 次静默运行")
      expect(cluster.startTime).toBe("12:30")
      expect(cluster.time).toBe("13:00")
    }
    expect(isCluster(acted)).toBe(false)
    expect(isCluster(otherTag)).toBe(false)
    if (!isCluster(otherTag)) expect(otherTag.summary).toBe("巡检完成")
    expect(isCluster(human)).toBe(false)
  })

  test("dayBuckets 日期严格降序，无时间的旧记录恒置末位", () => {
    const items = [
      { role: "user" as const, text: "没有时间戳的更早记录", at: undefined },
      { role: "user" as const, text: "昨天记录", at: "2026-11-28T09:00:00" },
      { role: "user" as const, text: "前天记录", at: "2026-11-27T09:00:00" },
      { role: "user" as const, text: "今天记录", at: "2026-11-29T09:00:00" },
    ]
    const turns = groupTurns(items)
    const slice = sliceTurnsWindow(turns, { today: "2026-11-29", filter: "all", query: "", extraLoaded: 0 })
    expect(slice.dayBuckets.map((b) => b.date)).toEqual(["2026-11-29", "2026-11-28", "2026-11-27", "更早"])
    expect(slice.dayBuckets.at(-1)?.shortLabel).toBe("更早")
  })

  test("argsSummary 针对 dispatch / set_task / status 输出高密度摘要", () => {
    expect(argsSummary({ id: "T-20261129-05", role: "researcher", instructions: "分析工单" }, "dispatch")).toBe("T-20261129-05 → researcher · 分析工单")
    expect(argsSummary({ id: "T-20261129-06", status: "review" }, "set_task")).toBe("T-20261129-06 · → 待验收")
    expect(argsSummary({}, "status")).toBe("全局任务与 Worker 状态")
  })

  test("groupTurns 保留步骤穿插顺序并汇总耗时与 token", () => {
    const turns = groupTurns([
      { role: "user", text: "2026-11-29T08:45:00（Sun）\n\n[晨报] 开始", at: "2026-11-29T08:45:00" },
      { role: "assistant", text: "第一步说明", at: "2026-11-29T08:45:03", durationMs: 1200, usage: { input: 1000, output: 100, cacheRead: 500, cacheWrite: 0 }, calls: [{ id: "c1", name: "status", args: "{}" }] },
      { role: "toolResult", toolCallId: "c1", toolName: "status", text: "{}" },
      { role: "assistant", text: "最终结论", at: "2026-11-29T08:45:06", durationMs: 1800, usage: { input: 1200, output: 200, cacheRead: 800, cacheWrite: 0 } },
      { role: "user", text: "看看 T-20261129-05", at: "2026-11-29T10:28:00" },
      { role: "assistant", text: "正在收尾", at: "2026-11-29T10:28:02", durationMs: 900, usage: { input: 500, output: 80, cacheRead: 0, cacheWrite: 0 } },
    ])
    expect(turns).toHaveLength(2)
    expect(turns[0]).toMatchObject({ kind: "wakeup", date: "2026-11-29", time: "08:45", durationMs: 3000 })
    expect(turns[0].steps).toHaveLength(2)
    expect(turns[0].usage).toEqual({ input: 2200, output: 300, cacheRead: 1300, cacheWrite: 0 })
    expect(turns[1]).toMatchObject({ kind: "human", date: "2026-11-29", time: "10:28", durationMs: 900 })
    expect(sumTurnsUsage(turns)).toEqual({ input: 2700, output: 380, cacheRead: 1300, cacheWrite: 0 })
  })

  test("sliceTurnsWindow：今日满 6 轮默认只显今日，不足自动补近 8 轮，搜索跨全量历史命中", () => {
    const mk = (day: string, idx: number, text: string) => ({
      role: "user" as const,
      text,
      at: `${day}T09:${String(idx).padStart(2, "0")}:00`,
    })
    const items = [
      mk("2026-11-27", 1, "旧任务 T-20261127-01 复盘"),
      mk("2026-11-27", 2, "前天记录二"),
      mk("2026-11-28", 1, "昨天记录一"),
      mk("2026-11-28", 2, "昨天记录二"),
      mk("2026-11-28", 3, "昨天记录三"),
      mk("2026-11-28", 4, "昨天记录四"),
      mk("2026-11-29", 1, "2026-11-29T08:45:00（Sun）\n\n[晨报] 今日一"),
      mk("2026-11-29", 2, "今日二"),
      mk("2026-11-29", 3, "今日三"),
      mk("2026-11-29", 4, "今日四"),
      mk("2026-11-29", 5, "今日五"),
      mk("2026-11-29", 6, "今日六"),
    ]
    const turns = groupTurns(items)

    // 今日刚好 6 轮 -> 默认只显示今日 6 轮，隐藏更早 2 天 6 轮。
    const todayOnly = sliceTurnsWindow(turns, { today: "2026-11-29", filter: "all", query: "", extraLoaded: 0 })
    expect(todayOnly.visibleTurns).toHaveLength(6)
    expect(todayOnly.hiddenCount).toBe(6)
    expect(todayOnly.hiddenDaysCount).toBe(2)
    expect(todayOnly.dayBuckets.map((b) => b.date)).toEqual(["2026-11-29", "2026-11-28", "2026-11-27"])

    // 向上加载前 3 轮 -> 展开到 9 轮。
    const expanded = sliceTurnsWindow(turns, { today: "2026-11-29", filter: "all", query: "", extraLoaded: 3 })
    expect(expanded.visibleTurns).toHaveLength(9)
    expect(expanded.hiddenCount).toBe(3)

    // 聚焦对话（默认视图）：全部轮次都进窗口，折叠形态由渲染层决定。
    const focus = sliceTurnsWindow(turns, { today: "2026-11-29", filter: "focus", query: "", extraLoaded: 0 })
    expect(focus.visibleTurns).toHaveLength(6)

    // 定时视图：按分类动态过滤（晨报是 schedules 里的 cron 项）。
    const schedules: ScheduleInfo[] = [{ def: { id: "digest", cron: "45 8 * * 1-5", wake: "[晨报]" }, disabled: false }]
    const scheduledTurns = groupTurns(items, { schedules })
    const schedOnly = sliceTurnsWindow(scheduledTurns, { today: "2026-11-29", filter: "scheduled", query: "", extraLoaded: 0 })
    expect(schedOnly.visibleTurns.every((t) => t.category === "scheduled")).toBe(true)
    expect(schedOnly.visibleTurns).toHaveLength(1)

    // 闲时视图：这一组里没有闲时轮，结果为空。
    const idleOnly = sliceTurnsWindow(scheduledTurns, { today: "2026-11-29", filter: "idle", query: "", extraLoaded: 0 })
    expect(idleOnly.visibleTurns).toHaveLength(0)

    // 搜索关键词 -> 绕过默认窗口跨全量历史命中前天的 T-20261127-01。
    const searched = sliceTurnsWindow(turns, { today: "2026-11-29", filter: "all", query: "T-20261127-01", extraLoaded: 0 })
    expect(searched.searching).toBe(true)
    expect(searched.visibleTurns).toHaveLength(1)
    expect(searched.visibleTurns[0].date).toBe("2026-11-27")
  })
})


describe("工具结构化适配与轮次分层", () => {
  const call = (name: string, args: Record<string, unknown>, result?: { text: string; isError?: boolean }): MergedCall => ({
    id: `c-${name}`,
    name,
    args: JSON.stringify(args),
    ...(result ? { result: { role: "toolResult" as const, text: result.text, isError: result.isError } } : {}),
  })

  test("工具标题只含结构化字段，绝不把原始 JSON 首行拼成 `→ {`", () => {
    const notify = formatToolCallData(call("notify", { title: "pipa 测试通知", text: "测试通知 #4" }, { text: '{"ok":true,"delivered":true}' }))
    expect(notify.title).toBe("发送通知 pipa 测试通知")
    expect(notify.summary).toBe("已送达")
    expect(notify.title).not.toContain("→ {")

    const read = formatToolCallData(call("read", { path: "50-Tasks/T-20261129-01.md" }, { text: "a\nb\nc" }))
    expect(read.title).toBe("读取 50-Tasks/T-20261129-01.md")
    expect(read.titles?.running).toBe("正在读取 T-20261129-01.md")
    expect(read.summary).toBe("3 行")

    const dispatch = formatToolCallData(call("dispatch", { id: "T-20261129-01", role: "coder" }, { text: '{"status":"running"}' }))
    expect(dispatch.title).toBe("派发 T-20261129-01 → coder")
    expect(dispatch.summary).toBe("已派发")
    expect(dispatch.title).not.toContain("→ {")

    const running = formatToolCallData(call("dispatch", { id: "T-20261129-01" }))
    expect(running.status).toBe("running")
    expect(running.titles?.running).toBe("正在派发任务")

    const timed = formatToolCallData({ id: "c-timed", name: "read", args: '{"path":"a.md"}', result: { role: "toolResult", text: "内容", durationMs: 400 } })
    expect(timed.durationMs).toBe(400)
  })

  test("ask 的答复从结果 JSON 取出，等待中与已回答分得清", () => {
    const answered = formatToolCallData(call("ask", { question: "「东东」是谁？" }, { text: '{"answered":true,"answer":"测试而已"}' }))
    expect(answered.summary).toBe("已回答")
    expect(answered.askAnswer).toBe("测试而已")
    expect(answered.title).toContain("向你提问")

    const waiting = formatToolCallData(call("ask", { question: "选哪个？" }))
    expect(waiting.status).toBe("running")
    expect(waiting.summary).toBe("等待中")
    expect(waiting.askAnswer).toBeUndefined()
  })

  test("splitTurnPhases 把最后的正文留作结论，其余进工作日志", () => {
    const steps: AssistantStep[] = [
      { index: 0, item: { role: "assistant", text: "", thinking: "先查状态" }, calls: [call("status", {})] },
      { index: 1, item: { role: "assistant", text: "中间说明" }, calls: [] },
      { index: 2, item: { role: "assistant", text: "最终结论" }, calls: [] },
    ]
    const phases = splitTurnPhases(steps)
    expect(phases.finalText).toBe("最终结论")
    expect(phases.work).toHaveLength(2)
    expect(phases.work[0]?.item.thinking).toBe("先查状态")
    expect(phases.work[1]?.item.text).toBe("中间说明")
  })

  test("extractTurnReceipts 按工具计数并带客观对象；只读轮显示无写入", () => {
    const steps: AssistantStep[] = [
      { index: 0, item: { role: "assistant", text: "" }, calls: [
        call("dispatch", { id: "T-20261129-01", role: "coder" }, { text: "{}" }),
        call("dispatch", { id: "T-20261129-02", role: "writer" }, { text: "{}" }),
        call("notify", { title: "周报逾期" }, { text: "{}" }),
      ] },
    ]
    const receipts = extractTurnReceipts({ actions: [{ tool: "dispatch", count: 2 }, { tool: "notify", count: 1 }], steps, quiet: false })
    expect(receipts).toEqual([
      { kind: "dispatch", label: "已派发", count: 2, detail: "T-20261129-01 → coder" },
      { kind: "notify", label: "已通知", count: 1, detail: "周报逾期" },
    ])

    const quiet = extractTurnReceipts({
      actions: [],
      steps: [{ index: 0, item: { role: "assistant", text: "" }, calls: [call("read", { path: "a.md" }, { text: "内容" })] }],
      quiet: true,
    })
    expect(quiet).toEqual([{ kind: "none", label: "无写入", count: 1 }])
  })
})

describe("结构化分步实时流（与正式转录 1:1 同构）", () => {
  test("按 message_start / message_end 拆出多步思考、中间文字与工具，工具仍挂在对应步骤下", () => {
    const s = manualScheduler()
    let clock = 1000
    const store = createLiveTurnStore(60, s, () => clock)
    const unsub = store.subscribe(() => {})

    // 第 1 步：思考 -> 中间说明 -> message_end -> 工具执行
    store.startStep()
    store.pushThinking("先读一下任务目录")
    clock = 3200
    store.pushText("我先查一下 50-Tasks")
    clock = 3500
    store.endStep(2500)
    // pi-agent-core 在 message_end 之后才发 tool_execution_start
    store.upsertTool({ id: "t1", name: "ls", args: { path: "50-Tasks" } })
    clock = 3700
    store.upsertTool({ id: "t1", name: "ls", end: true, isError: false, durationMs: 180, output: "T-01.md\nT-02.md" })

    // 第 1 步进行中已有工具调用，其中间说明留在工作日志轨内，不抢占结论区。
    const midAssistant = liveStepsToAssistantSteps(store.get(), true)
    const midPhases = splitTurnPhases(midAssistant, { live: true })
    expect(midPhases.finalText).toBe("")
    expect(midPhases.work).toHaveLength(1)
    expect(midPhases.work[0]?.thinkingLive).toBeUndefined()
    expect(midPhases.work[0]?.thinkingSeconds).toBe(2)
    expect(midPhases.work[0]?.calls[0]?.result?.durationMs).toBe(180)
    expect(midPhases.work[0]?.calls[0]?.result?.text).toBe("T-01.md\nT-02.md")

    // 第 2 步：独立思考 -> 最终结论
    clock = 4000
    store.startStep()
    store.pushThinking("整理成清单")
    s.advance(60)
    const thinkingSecond = liveStepsToAssistantSteps(store.get(), true)
    expect(thinkingSecond).toHaveLength(2)
    expect(thinkingSecond[0]?.item.thinking).toBe("先读一下任务目录")
    expect(thinkingSecond[0]?.thinkingLive).toBeUndefined()
    expect(thinkingSecond[1]?.item.thinking).toBe("整理成清单")
    expect(thinkingSecond[1]?.thinkingLive).toBe(true)

    clock = 6100
    store.pushText("以下是 5 个 dropped 任务：")
    s.advance(60)
    const liveFinal = splitTurnPhases(liveStepsToAssistantSteps(store.get(), true), { live: true })
    const settledFinal = splitTurnPhases(liveStepsToAssistantSteps(store.get(), false))
    expect(liveFinal.finalText).toBe("以下是 5 个 dropped 任务：")
    expect(liveFinal.work.map((step) => step.item.thinking)).toEqual(["先读一下任务目录", "整理成清单"])
    expect(liveFinal.work[0]?.item.text).toBe("我先查一下 50-Tasks")
    expect(liveFinal.work[1]?.thinkingLive).toBeUndefined()
    expect(liveFinal.work[1]?.thinkingSeconds).toBe(2)
    // 进行中与结束后分层结构完全一致，切换正式转录不重排。
    expect(settledFinal.finalText).toBe(liveFinal.finalText)
    expect(settledFinal.work.length).toBe(liveFinal.work.length)

    unsub()
  })

  test("事件桥把 router_step / worker_step 与工具耗时结果透传进 liveSteps 和 workerLive", () => {
    const s = manualScheduler()
    const liveSteps = createLiveTurnStore(60, s, () => 1000)
    const workerLog: string[] = []
    const mkStore = <T,>(initial: T) => {
      let value = initial
      return { get: () => value, set(next: T) { value = next } }
    }
    const bridge = createEventBridge({
      liveText: createStreamText(100, s),
      liveThinking: createStreamText(100, s),
      liveTools: mkStore<LiveToolCall[]>([]),
      liveSteps,
      routerStream: mkStore({ round: 0, busy: false }),
      routerError: mkStore<string | null>(null),
      disconnected: mkStore(false),
      notifs: mkStore<{ list: (NotifItem & { id: string; at: string })[]; unread: number }>({ list: [], unread: 0 }),
      workerLive: {
        startStep: (tid) => workerLog.push(`start:${tid}`),
        endStep: (tid, _aid, dur) => workerLog.push(`end:${tid}:${dur ?? 0}`),
        pushText: (tid, _aid, delta) => workerLog.push(`text:${tid}:${delta}`),
        pushThinking: (tid, _aid, delta) => workerLog.push(`think:${tid}:${delta}`),
        upsertTool: (tid, _aid, call) => workerLog.push(`tool:${tid}:${call.id ?? ""}:${call.name}:${call.durationMs ?? ""}`),
        clear: () => {},
        clearAll: () => {},
      },
      browserNotify: () => {},
      toastError: () => {},
      invalidate: () => {},
      invalidateTask: () => {},
      later: (fn, ms) => s.set(fn, ms),
      cancel: (h) => s.clear(h),
    })

    bridge.onEvent({ type: "router", data: { busy: true } })
    bridge.onEvent({ type: "router_step", data: { phase: "start" } })
    bridge.onEvent({ type: "router_thinking", data: { delta: "第一步思考" } })
    bridge.onEvent({ type: "router_step", data: { phase: "end", durationMs: 1200 } })
    bridge.onEvent({ type: "router_tool", data: { id: "c1", name: "status", args: {} } })
    bridge.onEvent({ type: "router_tool", data: { id: "c1", name: "status", end: true, durationMs: 42, output: '{"ok":true}' } })
    bridge.onEvent({ type: "router_step", data: { phase: "start" } })
    bridge.onEvent({ type: "router_thinking", data: { delta: "第二步思考" } })
    bridge.onEvent({ type: "router_delta", data: { delta: "完成回复" } })

    const steps = liveSteps.get()
    expect(steps).toHaveLength(2)
    expect(steps[0]?.thinking).toBe("第一步思考")
    expect(steps[0]?.calls[0]).toMatchObject({ id: "c1", name: "status", end: true, durationMs: 42, output: '{"ok":true}' })
    expect(steps[1]?.thinking).toBe("第二步思考")
    expect(steps[1]?.text).toBe("完成回复")

    bridge.onEvent({ type: "worker_step", data: { taskId: "T-1", assignmentId: "A-1", phase: "start" } })
    bridge.onEvent({ type: "worker_tool", data: { taskId: "T-1", assignmentId: "A-1", id: "wt1", name: "read", end: true, durationMs: 35 } })
    bridge.onEvent({ type: "worker_step", data: { taskId: "T-1", assignmentId: "A-1", phase: "end", durationMs: 900 } })
    expect(workerLog).toEqual(["start:T-1", "tool:T-1:wt1:read:35", "end:T-1:900"])
  })
})

describe("edit 工具调用 Diff 格式化", () => {
  test("多块 edits[] 转为带 hunk 分隔与增删统计的 editDiff，且保留相同行为 ctx", () => {
    const view = formatToolCallData({
      id: "call-edit-1",
      name: "edit",
      args: JSON.stringify({
        path: "index.md",
        edits: [
          { oldText: "最后更新: 2026-11-27", newText: "最后更新: 2026-12-01" },
          { oldText: "## 运行节奏\n旧行\n末尾不变", newText: "## 运行节奏\n新行 A\n新行 B\n末尾不变" },
        ],
      }),
      result: { role: "toolResult", toolCallId: "call-edit-1", toolName: "edit", text: "Successfully replaced 2 block(s)", isError: false },
    })

    expect(view.title).toBe("编辑 index.md")
    expect(view.summary).toBe("2 处 · +3 −2")
    expect(view.editDiff).toBeDefined()
    expect(view.editDiff?.blocks).toBe(2)
    expect(view.editDiff?.additions).toBe(3)
    expect(view.editDiff?.deletions).toBe(2)
    expect(view.editDiff?.lines.filter((l) => l.type === "hunk")).toHaveLength(2)
    expect(view.editDiff?.lines.some((l) => l.type === "ctx" && l.text === "## 运行节奏")).toBe(true)
    expect(view.editDiff?.lines.some((l) => l.type === "ctx" && l.text === "末尾不变")).toBe(true)
    expect(view.editDiff?.unifiedText).toContain("- 最后更新: 2026-11-27")
    expect(view.editDiff?.unifiedText).toContain("+ 最后更新: 2026-12-01")
  })

  test("单块 oldText/newText 同样产出 editDiff 且不加多余 hunk 头", () => {
    const view = formatToolCallData({
      id: "call-edit-2",
      name: "edit",
      args: JSON.stringify({ path: "40-Journal/2026-12-01.md", oldText: "旧内容", newText: "新内容" }),
      result: { role: "toolResult", toolCallId: "call-edit-2", toolName: "edit", text: "ok", isError: false },
    })

    expect(view.summary).toBe("+1 −1")
    expect(view.editDiff?.blocks).toBe(1)
    expect(view.editDiff?.lines).toEqual([
      { type: "del", text: "旧内容" },
      { type: "add", text: "新内容" },
    ])
  })
})
