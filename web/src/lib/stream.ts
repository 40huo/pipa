/**
 * 流式渲染的两块纯逻辑，不依赖 React：写入节奏与 Markdown 分块。
 * 放在纯模块里是为了能直接测；组件只负责把它们接上去。
 */

/** 定时器的注入点：线上用浏览器的，测试换成手动的假时钟。 */
export interface Scheduler {
  set(fn: () => void, ms: number): unknown
  clear(handle: unknown): void
}

const domScheduler: Scheduler = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/**
 * 流式文本的 store（给 useSyncExternalStore 用）。
 *
 * SSE 的每个增量是一次事件，来一个重渲染一次太贵；纯防抖又会把首字节压住。
 * 这里取中间：空闲后的第一段立刻可见（领先沿），之后最多每 windowMs 毫秒合并刷新一次。
 * 流停下后回到空闲，下一段的第一帧又是立刻可见。
 *
 * 没人订阅时不节流，直接累加：省掉定时器，订阅者接上时读到的就是完整的文本。
 */
export function createStreamText(windowMs = 100, scheduler: Scheduler = domScheduler) {
  let text = ""
  let pending = ""
  let timer: unknown
  const listeners = new Set<() => void>()

  const flush = () => {
    text += pending
    pending = ""
    for (const listener of listeners) listener()
  }
  const close = () => {
    timer = undefined
    // 窗口关了却没有攒下的：流停了，回到空闲。
    if (!pending) return
    flush()
    timer = scheduler.set(close, windowMs)
  }

  return {
    get: () => text,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    push(delta: string) {
      if (!delta) return
      if (!listeners.size) {
        text += delta
        return
      }
      pending += delta
      if (timer === undefined) {
        flush()
        timer = scheduler.set(close, windowMs)
      }
    },
    /** 新一轮开始，或连接断了：丢掉手上这段。 */
    reset() {
      if (timer !== undefined) scheduler.clear(timer)
      const hadContent = text !== "" || pending !== ""
      timer = undefined
      text = ""
      pending = ""
      if (hadContent) for (const listener of listeners) listener()
    },
  }
}

/**
 * 空行之后的这一行是不是在续接前面的块：列表项、引用、缩进的内容、链接引用定义。
 * 是的话这个空行不是安全的块边界——切开会让列表变成两个、引用定义找不到。
 */
function continuesContainer(line: string): boolean {
  return /^(?: {0,3}(?:[-*+] |\d{1,9}[.)] |>))|^\s{2,}|^ {0,3}\[[^\]]*\]:/.test(line)
}

/**
 * 把一段 Markdown 按空行切成各自能独立渲染的块。流式渲染时只有最后一块还在变，
 * 前面的块内容已经定了，可以让它们跳过重渲染。
 *
 * 两个约束保证切出来的块单独渲染和整体渲染一个样：
 * - 围栏代码（``` 与 ~~~）里的空行不切；
 * - 空行之后在续接列表、引用、缩进内容或引用定义的不切。
 * 另外只在下一行已经写完（后面有换行）时才切：只凭半行判断不出它是不是列表项。
 * 已经切出来的块此后不再变——调用方靠这一点做 memo。
 */
export function splitMarkdownBlocks(text: string): string[] {
  const lines = text.split("\n")
  const blocks: string[] = []
  let start = 0
  let fence: string | undefined

  for (let i = 0; i < lines.length; i++) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i])
    if (mark) {
      if (!fence) fence = mark[1]
      else if (mark[1][0] === fence[0] && mark[1].length >= fence.length) fence = undefined
      continue
    }
    if (fence || lines[i].trim() !== "") continue

    let next = i + 1
    while (next < lines.length && lines[next].trim() === "") next++
    // 下一行还没写完（或者后面已经没有内容）：这个空行留给正在写的最后一块。
    if (next >= lines.length - 1) break
    if (continuesContainer(lines[next])) continue

    blocks.push(lines.slice(start, i).join("\n"))
    start = next
    i = next - 1
  }
  blocks.push(lines.slice(start).join("\n"))
  return blocks.filter((block) => block.trim() !== "")
}

export const chatFence = /^\s*```/

const isSpace = (char: string | undefined) => char === " " || char === "\n" || char === "\t";

const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff01\uff0c\uff1a\uff1b\uff1f]/u;

function cjkWidth(text: string, index: number) {
  const point = text.codePointAt(index);
  if (point === undefined || point < 0x80 || !cjk.test(String.fromCodePoint(point))) return 0;
  return point > 0xffff ? 2 : 1;
}

function wordEnd(text: string, from: number, final: boolean) {
  let start = from;
  while (isSpace(text[start])) start += 1;
  const width = cjkWidth(text, start);
  if (width) return start + width;
  let end = start;
  while (end < text.length && !isSpace(text[end]) && !cjkWidth(text, end)) end += 1;
  return end === text.length && !final ? start : end;
}

// 连续中文按字出现。保留代码围栏和列表标记的边界，避免正文块刚出现就换形态。
export function nextCut(text: string, from: number, words: number, final: boolean): number {
  let i = from;
  for (let n = 0; n < words && i < text.length; n += 1) {
    const end = wordEnd(text, i, final);
    if (end === i) break;
    i = end;
  }
  if (i <= from) return from;
  for (let guard = 0; guard < 4; guard += 1) {
    const lineStart = text.lastIndexOf("\n", i - 1) + 1;
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    if (chatFence.test(text.slice(lineStart, lineEnd))) {
      if (newline !== -1) return Math.max(i, newline + 1);
      return final ? text.length : Math.max(from, lineStart);
    }
    if (/^\s*(\d+\.|[-*]|#{1,4})\s*$/.test(text.slice(lineStart, i))) {
      const end = wordEnd(text, i, final);
      if (!final && !text.slice(i, end).trim()) return Math.max(from, lineStart);
      i = end;
      continue;
    }
    break;
  }
  return i;
}
