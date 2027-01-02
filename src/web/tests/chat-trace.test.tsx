import { expect, test } from "bun:test";
import type { TraceStep } from "@pipa/protocol";
import React, { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AgentTraceTimeline,
  isTraceThinkingRowOpen,
  toggleTraceThinkingRow,
} from "../src/components/AgentTraceTimeline.tsx";
import { formatCacheUsageSummary } from "../src/lib/format.ts";
import {
  CHAT_BOTTOM_PIN_THRESHOLD_PX,
  createScrollPinState,
  isNearBottom,
  resolvePinStateOnScroll,
  THINKING_BOTTOM_PIN_THRESHOLD_PX,
} from "../src/lib/scroll-pin.ts";
import { buildTraceDisplayRows, chunkToTraceStep, reduceTraceSteps } from "../src/lib/trace-adapter.ts";

const running = chunkToTraceStep({ kind: "state", state: "running" }, 1);
const render = (steps: TraceStep[], isLive = true) => renderToStaticMarkup(
  <AgentTraceTimeline steps={steps} isLive={isLive} actorName="项目主管" />,
);

test("空流和仅 running 的实时对话都有等待态，首字、思考或工具到达后收起", () => {
  expect(render([])).toContain("项目主管 正在思考…");
  expect(render([running])).toContain("项目主管 正在思考…");
  expect(render([running], false)).toBe("");
  expect(render([running, chunkToTraceStep({ kind: "text_delta", text: "首字" }, 2)])).toBe("");
  for (const first of [
    chunkToTraceStep({ kind: "thinking_delta", text: "推理" }, 2),
    chunkToTraceStep({ kind: "tool_start", callId: "a", tool: "bb_read", summary: "读取" }, 2),
  ]) {
    const html = render([running, first]);
    expect(html).not.toContain("正在思考…");
    expect(html).toContain("正在工作");
  }
});

test("上游重试原文以纯文本展示，正文到来和历史回放不再标作重试中", () => {
  const retry = chunkToTraceStep({
    kind: "retry", attempt: 2, retryFrom: 100, retryAt: 1100, error: "504 timeout\n<detail>raw</detail>",
  }, 2);
  const steps = [running, retry, { ...running, seq: 3 }];
  const html = render(steps);
  expect(html).not.toContain("正在思考…");
  expect(html).toContain("正在第 2 次重试");
  expect(html).toContain("504 timeout\n&lt;detail&gt;raw");
  const resumed = [...steps, chunkToTraceStep({ kind: "text_delta", text: "成功" }, 4)];
  expect(render(resumed)).not.toContain("正在第");
  const replay = reduceTraceSteps(resumed);
  expect(replay.activeRetryId).toBeUndefined();
  expect(replay.hasError).toBe(false);
  expect(buildTraceDisplayRows(replay.segments).rows).toMatchObject([retry]);
});

test("流式思考块默认展开并限制固定高度内部滚动，历史回放默认收起", () => {
  const longThinking = Array.from({ length: 40 }, (_, i) => `思考第 ${i + 1} 行`).join("\n");
  const liveHtml = render([
    running,
    chunkToTraceStep({ kind: "thinking_delta", text: longThinking }, 2),
  ]);
  expect(liveHtml).toContain('aria-expanded="true"');
  expect(liveHtml).toContain("max-h-48");
  expect(liveHtml).toContain("overflow-y-auto");
  expect(liveHtml).toContain("pipa-scroll-thin");
  expect(liveHtml).toContain("思考第 40 行");

  const finishedHtml = render(
    [
      running,
      chunkToTraceStep({ kind: "thinking_delta", text: longThinking }, 2),
      chunkToTraceStep({ kind: "finished", status: "done", text: "完成" }, 3),
    ],
    false,
  );
  // 外层历史 Trace 默认收起，未展开思考块内容
  expect(finishedHtml).toContain('aria-label="展开执行过程"');
  expect(finishedHtml).not.toContain("思考第 40 行");

  // 含工具报错的历史回放外层默认展开，但已完成的思考块仍默认收起（aria-expanded="false"）
  const historyWithErrorHtml = render(
    [
      running,
      chunkToTraceStep({ kind: "thinking_delta", text: longThinking }, 2),
      chunkToTraceStep({ kind: "tool_start", callId: "t1", tool: "run_cmd", summary: "执行" }, 3),
      chunkToTraceStep({ kind: "tool_end", callId: "t1", tool: "run_cmd", ok: false, errorText: "boom" }, 4),
      chunkToTraceStep({ kind: "finished", status: "done", text: "结束" }, 5),
    ],
    false,
  );
  expect(historyWithErrorHtml).toContain('aria-expanded="false"');
  expect(historyWithErrorHtml).not.toContain("思考第 40 行");
});

test("思考块支持流式期间手动折叠与再次展开，且未主动固定时结束后自动收起", () => {
  const empty = {
    expandedRowIds: new Set<string>(),
    collapsedRowIds: new Set<string>(),
  };

  // 流式思考未操作时默认展开；结束后自动收起
  expect(isTraceThinkingRowOpen("think-2", true, empty)).toBe(true);
  expect(isTraceThinkingRowOpen("think-2", false, empty)).toBe(false);

  // 流式思考期间点击折叠，不再被 isLiveThinking 死锁
  const collapsed = toggleTraceThinkingRow(empty, "think-2", true);
  expect(isTraceThinkingRowOpen("think-2", true, collapsed)).toBe(false);
  expect(isTraceThinkingRowOpen("think-2", false, collapsed)).toBe(false);
  // 不影响其他思考块
  expect(isTraceThinkingRowOpen("think-9", true, collapsed)).toBe(true);

  // 流式思考期间再次点击展开，结束后保持用户主动固定的展开态
  const reExpanded = toggleTraceThinkingRow(collapsed, "think-2", true);
  expect(isTraceThinkingRowOpen("think-2", true, reExpanded)).toBe(true);
  expect(isTraceThinkingRowOpen("think-2", false, reExpanded)).toBe(true);

  // 历史思考行展开/折叠互逆
  const historyOpen = toggleTraceThinkingRow(empty, "think-h", false);
  expect(isTraceThinkingRowOpen("think-h", false, historyOpen)).toBe(true);
  const historyClosed = toggleTraceThinkingRow(historyOpen, "think-h", false);
  expect(isTraceThinkingRowOpen("think-h", false, historyClosed)).toBe(false);
});

test("贴底滚动状态机：覆盖思考框上滑暂停/回底恢复与主视口程序滚动防误判", () => {
  // 思考块：在底部时保持贴底
  let thinkPin = createScrollPinState(true, 308);
  expect(isNearBottom({ scrollHeight: 500, scrollTop: 308, clientHeight: 192 }, THINKING_BOTTOM_PIN_THRESHOLD_PX)).toBe(true);

  // 内容增长尚未触发贴底前（scrollTop 未下降），维持 pinned=true
  thinkPin = resolvePinStateOnScroll(
    thinkPin,
    { scrollHeight: 700, scrollTop: 308, clientHeight: 192 },
    THINKING_BOTTOM_PIN_THRESHOLD_PX,
  );
  expect(thinkPin.pinned).toBe(true);

  // 用户主动上滑阅读前文 → 立即暂停内部自动滚底
  thinkPin = resolvePinStateOnScroll(
    thinkPin,
    { scrollHeight: 700, scrollTop: 180, clientHeight: 192 },
    THINKING_BOTTOM_PIN_THRESHOLD_PX,
  );
  expect(thinkPin.pinned).toBe(false);

  // 仅向下滑到半路（仍远离底部）→ 继续保持暂停
  thinkPin = resolvePinStateOnScroll(
    thinkPin,
    { scrollHeight: 700, scrollTop: 320, clientHeight: 192 },
    THINKING_BOTTOM_PIN_THRESHOLD_PX,
  );
  expect(thinkPin.pinned).toBe(false);

  // 滑回底部阈值以内 → 恢复自动跟随
  thinkPin = resolvePinStateOnScroll(
    thinkPin,
    { scrollHeight: 700, scrollTop: 496, clientHeight: 192 },
    THINKING_BOTTOM_PIN_THRESHOLD_PX,
  );
  expect(thinkPin.pinned).toBe(true);

  // 主视口：亚像素抖动（<= 1px）不误判为上滑
  let chatPin = createScrollPinState(true, 1000);
  chatPin = resolvePinStateOnScroll(
    chatPin,
    { scrollHeight: 1800, scrollTop: 999.4, clientHeight: 600 },
    CHAT_BOTTOM_PIN_THRESHOLD_PX,
  );
  expect(chatPin.pinned).toBe(true);

  // 主视口：点击「回到底部」触发 smooth 滚动中间帧（scrollTop 单调递增）不误置 false
  let smoothPin = createScrollPinState(true, 200);
  smoothPin = resolvePinStateOnScroll(
    smoothPin,
    { scrollHeight: 2000, scrollTop: 650, clientHeight: 600 },
    CHAT_BOTTOM_PIN_THRESHOLD_PX,
  );
  expect(smoothPin.pinned).toBe(true);

  // smooth 滚动途中用户主动上滑 → 立即解除贴底
  smoothPin = resolvePinStateOnScroll(
    smoothPin,
    { scrollHeight: 2000, scrollTop: 580, clientHeight: 600 },
    CHAT_BOTTOM_PIN_THRESHOLD_PX,
  );
  expect(smoothPin.pinned).toBe(false);
});

test("Prompt Cache 轻量化命中率展示：仅在有缓存命中时展示，兼容历史无缓存字段数据", () => {
  expect(formatCacheUsageSummary(undefined)).toBeNull();
  expect(formatCacheUsageSummary({})).toBeNull();
  expect(formatCacheUsageSummary({ inputTokens: 200, outputTokens: 50 })).toBeNull();
  expect(formatCacheUsageSummary({ inputTokens: 200, outputTokens: 50, cacheReadTokens: 0 })).toBeNull();

  const warm = formatCacheUsageSummary({
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 4000,
    cacheWriteTokens: 0,
  });
  expect(warm).not.toBeNull();
  expect(warm!.label).toBe("缓存 4.0k (98%)");
  expect(warm!.totalPromptTokens).toBe(4100);
  expect(warm!.title).toContain("缓存命中");

  const mixed = formatCacheUsageSummary({
    inputTokens: 200,
    outputTokens: 50,
    cacheReadTokens: 600,
    cacheWriteTokens: 200,
  });
  expect(mixed).not.toBeNull();
  expect(mixed!.label).toBe("缓存 600 (60%)");
  expect(mixed!.title).toContain("写入");

  // AgentTraceTimeline 有 cacheReadTokens 时在摘要头轻量展示，无该字段时保持原样
  const withCacheHtml = render(
    [
      running,
      chunkToTraceStep({ kind: "tool_start", callId: "c1", tool: "bb_read", summary: "读文档" }, 2),
      chunkToTraceStep({ kind: "tool_end", callId: "c1", tool: "bb_read", ok: true, durationMs: 120 }, 3),
      chunkToTraceStep(
        { kind: "usage", usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 4000, cacheWriteTokens: 0 } },
        4,
      ),
      chunkToTraceStep({ kind: "finished", status: "done", text: "完成" }, 5),
    ],
    false,
  );
  expect(withCacheHtml).toContain("缓存 4.0k (98%)");

  const legacyHtml = render(
    [
      running,
      chunkToTraceStep({ kind: "tool_start", callId: "c1", tool: "bb_read", summary: "读文档" }, 2),
      chunkToTraceStep({ kind: "tool_end", callId: "c1", tool: "bb_read", ok: true, durationMs: 120 }, 3),
      chunkToTraceStep({ kind: "usage", usage: { inputTokens: 100, outputTokens: 50 } }, 4),
      chunkToTraceStep({ kind: "finished", status: "done", text: "完成" }, 5),
    ],
    false,
  );
  expect(legacyHtml).not.toContain("缓存 ");
});

function createStatefulHookHarness<P>(Component: (props: P) => ReactElement | null) {
  type Slot = { kind: string; value: unknown; deps?: unknown[] };
  type ReactInternals = { H: Record<string, unknown> | null };
  const internals = (
    React as unknown as { __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: ReactInternals }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  if (!internals) {
    throw new Error("当前 React 版本未暴露 dispatcher 内部槽位，无法执行 Hook 顺序回归测试");
  }

  let mounted = false;
  let slots: Slot[] = [];
  let cursor = 0;

  const sameDeps = (prev?: unknown[], next?: unknown[]) => {
    if (!prev || !next || prev.length !== next.length) return false;
    return prev.every((item, i) => Object.is(item, next[i]));
  };

  const track = (kind: string): Slot => {
    const idx = cursor++;
    if (!mounted) {
      const slot: Slot = { kind, value: undefined };
      slots.push(slot);
      return slot;
    }
    if (idx >= slots.length) {
      throw new Error("Minified React error #310: Rendered more hooks than during the previous render.");
    }
    const slot = slots[idx]!;
    if (slot.kind !== kind) {
      throw new Error(
        `React has detected a change in the order of Hooks: expected ${slot.kind}, got ${kind} at index ${idx}.`,
      );
    }
    return slot;
  };

  const dispatcher = new Proxy<Record<string, unknown>>(
    {
      useState: (initial: unknown) => {
        const slot = track("useState");
        if (slot.value === undefined) {
          slot.value = typeof initial === "function" ? (initial as () => unknown)() : initial;
        }
        const setState = (next: unknown) => {
          slot.value = typeof next === "function" ? (next as (prev: unknown) => unknown)(slot.value) : next;
        };
        return [slot.value, setState];
      },
      useMemo: (factory: () => unknown, deps?: unknown[]) => {
        const slot = track("useMemo");
        if (!sameDeps(slot.deps, deps) || slot.deps === undefined) {
          slot.value = factory();
          slot.deps = deps;
        }
        return slot.value;
      },
      useCallback: (fn: unknown, deps?: unknown[]) => {
        const slot = track("useCallback");
        if (!sameDeps(slot.deps, deps) || slot.deps === undefined) {
          slot.value = fn;
          slot.deps = deps;
        }
        return slot.value;
      },
      useRef: (initial: unknown) => {
        const slot = track("useRef");
        if (slot.value === undefined) {
          slot.value = { current: initial };
        }
        return slot.value;
      },
      useEffect: (_create: () => unknown, deps?: unknown[]) => {
        const slot = track("useEffect");
        slot.deps = deps;
      },
      useLayoutEffect: (_create: () => unknown, deps?: unknown[]) => {
        const slot = track("useLayoutEffect");
        slot.deps = deps;
      },
      useId: () => {
        const slot = track("useId");
        if (slot.value === undefined) slot.value = `:r${cursor}:`;
        return slot.value;
      },
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop as string];
        if (typeof prop === "string" && prop.startsWith("use")) {
          return () => {
            track(prop);
          };
        }
        return undefined;
      },
    },
  );

  return {
    render(props: P): { element: ReactElement | null; html: string; hookCount: number } {
      cursor = 0;
      const prevH = internals.H;
      internals.H = dispatcher;
      let element: ReactElement | null;
      try {
        element = Component(props);
      } finally {
        internals.H = prevH;
      }
      if (mounted && cursor < slots.length) {
        throw new Error("Minified React error #300: Rendered fewer hooks than during the previous render.");
      }
      mounted = true;
      return {
        element,
        html: element ? renderToStaticMarkup(element) : "",
        hookCount: cursor,
      };
    },
  };
}

test("AgentTraceTimeline 同一挂载实例跨空等待态/流式思考/工具调用/缓存摘要/完成态及反向回退保持 Hook 顺序稳定", () => {
  // 先确认回归夹具自身能拦截早退后调用 Hook 的 React #310 错误
  function BrokenComponent({ show }: { show: boolean }) {
    if (!show) return <div>waiting</div>;
    const label = React.useMemo(() => "after-return", []);
    return <div>{label}</div>;
  }
  const broken = createStatefulHookHarness(BrokenComponent);
  expect(broken.render({ show: false }).html).toContain("waiting");
  expect(() => broken.render({ show: true })).toThrow(/#310|Rendered more hooks/);

  // 真实 AgentTraceTimeline 同一实例连续状态迁移
  const timeline = createStatefulHookHarness(AgentTraceTimeline);

  // 1. 初始空流实时态（rows.length === 0 早退占位）
  const r0 = timeline.render({ steps: [], isLive: true, actorName: "项目主管" });
  expect(r0.html).toContain("项目主管 正在思考…");

  // 2. 首帧仅 running（仍走 rows.length === 0 早退分支）
  const r1 = timeline.render({ steps: [running], isLive: true, actorName: "项目主管" });
  expect(r1.html).toContain("项目主管 正在思考…");
  expect(r1.hookCount).toBe(r0.hookCount);

  // 3. thinking_delta 到达（跳过早退分支）
  const thinking = chunkToTraceStep({ kind: "thinking_delta", text: "分析需求" }, 2);
  const r2 = timeline.render({ steps: [running, thinking], isLive: true, actorName: "项目主管" });
  expect(r2.html).not.toContain("正在思考…");
  expect(r2.html).toContain("正在工作");
  expect(r2.html).toContain("分析需求");
  expect(r2.hookCount).toBe(r0.hookCount);

  // 4. tool_start + tool_end + usage（含 Prompt Cache 指标）
  const toolStart = chunkToTraceStep({ kind: "tool_start", callId: "t1", tool: "bb_read", summary: "读文档" }, 3);
  const toolEnd = chunkToTraceStep({ kind: "tool_end", callId: "t1", tool: "bb_read", ok: true, durationMs: 80 }, 4);
  const usage = chunkToTraceStep(
    { kind: "usage", usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 4000, cacheWriteTokens: 0 } },
    5,
  );
  const r3 = timeline.render({
    steps: [running, thinking, toolStart, toolEnd, usage],
    isLive: true,
    actorName: "项目主管",
  });
  expect(r3.html).toContain("缓存 4.0k (98%)");
  expect(r3.hookCount).toBe(r0.hookCount);

  // 5. finished 历史态
  const finished = chunkToTraceStep({ kind: "finished", status: "done", text: "已完成" }, 6);
  const r4 = timeline.render({
    steps: [running, thinking, toolStart, toolEnd, usage, finished],
    isLive: false,
    actorName: "项目主管",
  });
  expect(r4.html).toContain("已工作");
  expect(r4.html).toContain("缓存 4.0k (98%)");
  expect(r4.hookCount).toBe(r0.hookCount);

  // 6. 反向切回仅 running 空等待帧
  const r5 = timeline.render({ steps: [running], isLive: true, actorName: "项目主管" });
  expect(r5.html).toContain("项目主管 正在思考…");
  expect(r5.hookCount).toBe(r0.hookCount);

  // 7. 切回非实时空帧（return null）再切回含缓存展示帧
  const r6 = timeline.render({ steps: [running], isLive: false, actorName: "项目主管" });
  expect(r6.html).toBe("");
  expect(r6.hookCount).toBe(r0.hookCount);

  const r7 = timeline.render({
    steps: [running, toolStart, toolEnd, usage, finished],
    isLive: false,
    actorName: "项目主管",
  });
  expect(r7.html).toContain("缓存 4.0k (98%)");
  expect(r7.hookCount).toBe(r0.hookCount);
});
