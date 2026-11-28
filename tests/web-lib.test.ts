import { describe, expect, test } from "bun:test";
import { describeEvent } from "../web/src/lib/audit-text.ts";
import { createStreamText, nextCut, splitMarkdownBlocks, type Scheduler } from "../web/src/lib/stream.ts";
import { createEventBridge, type BridgeDeps, type LiveToolCall, type NotifItem } from "../web/src/lib/events.ts";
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
})
