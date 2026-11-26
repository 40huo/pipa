import { describe, expect, test } from "bun:test";
import { toTranscript } from "../src/kernel.ts";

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

  test("只有思考没有正文的行也保留；空内容跳过", () => {
    const items = toTranscript([
      { role: "assistant", content: [{ type: "thinking", thinking: "只想想" }] },
      { role: "assistant", content: [] },
    ]);
    expect(items).toEqual([{ role: "assistant", text: "", thinking: "只想想", calls: [] }]);
  });
});
