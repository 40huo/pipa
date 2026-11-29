import { describe, expect, test } from "bun:test";
import { toTranscript } from "../src/kernel.ts";
import { Clock } from "../src/clock.ts";

describe("转录转换", () => {
  test("assistant 的 thinking 块被保留，被脱敏的不外传", () => {
    const items = toTranscript([
      { role: "user", content: "看看今天有什么" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "先查一下候选" },
          { type: "thinking", thinking: "opaque", redacted: true, thinkingSignature: "sig" },
          { type: "text", text: "今天有两件事" },
          { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.md" } },
        ],
      },
      { role: "toolResult", toolCallId: "c1", toolName: "read", content: "文件内容", isError: false },
    ]);
    expect(items).toEqual([
      { role: "user", text: "看看今天有什么" },
      {
        role: "assistant",
        text: "今天有两件事",
        thinking: "先查一下候选",
        calls: [{ id: "c1", name: "read", args: '{"path":"a.md"}' }],
      },
      { role: "toolResult", toolCallId: "c1", toolName: "read", text: "文件内容", isError: false },
    ]);
  });

  test("只转出可核对的本地消息时间、耗时、状态和 token 用量", () => {
    const timestamp = Date.UTC(2026, 10, 28, 3, 18, 59);
    const items = toTranscript([
      { role: "user", content: "开始", timestamp },
      { role: "assistant", content: "已完成", timestamp, durationMs: 1500, stopReason: "stop",
        usage: { input: 100, output: 15, cacheRead: 80, cacheWrite: 0, cost: { total: 0.02 } } },
      { role: "user", content: "旧消息", timestamp: Infinity },
    ], new Clock("Asia/Shanghai"));
    expect(items).toEqual([
      { role: "user", text: "开始", at: "2026-11-28T11:18:59" },
      { role: "assistant", text: "已完成", thinking: undefined, calls: [], at: "2026-11-28T11:19:00",
        durationMs: 1500, outcome: "stop", usage: { input: 100, output: 15, cacheRead: 80, cacheWrite: 0 } },
      { role: "user", text: "旧消息" },
    ]);
  });

  test("只有思考没有正文的行也保留；空内容跳过", () => {
    const items = toTranscript([
      { role: "assistant", content: [{ type: "thinking", thinking: "只想想" }] },
      { role: "assistant", content: [] },
    ]);
    expect(items).toEqual([{ role: "assistant", text: "", thinking: "只想想", calls: [] }]);
  });
});


test("工具结果按原始毫秒时间戳算出执行耗时，at 只用于显示", () => {
  const started = Date.UTC(2026, 10, 28, 3, 18, 59)
  const items = toTranscript([
    { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.md" } }], timestamp: started, durationMs: 1000 },
    { role: "toolResult", toolCallId: "c1", toolName: "read", content: "文件内容", timestamp: started + 1400 },
  ], new Clock("Asia/Shanghai"))
  expect(items[1]).toMatchObject({ role: "toolResult", at: "2026-11-28T11:19:00", durationMs: 400 })
})
