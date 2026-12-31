import { expect, test } from "bun:test";
import type { TraceStep } from "@pipa/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentTraceTimeline } from "../src/components/AgentTraceTimeline.tsx";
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
