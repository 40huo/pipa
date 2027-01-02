import { describe, expect, test } from "bun:test";
import type { ChatCompactResult, ChatReceipt, ConciergeMessageItem, ServerFrame, ThreadContextUsage } from "@pipa/protocol";
import { createScriptedTestModels } from "@pipa/runtime";
import { createBunDaemonServer } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";
import { openSseStream } from "./helpers/sse.ts";

async function rpc<T>(
  app: ReturnType<typeof createBunDaemonServer>["app"],
  method: string,
  params: Record<string, unknown> = {},
  opts?: { mutate?: boolean },
): Promise<T> {
  const res = await app.request("/rpc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: `req-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      method,
      params,
      ...(opts?.mutate ? { clientMutationId: `mut-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` } : {}),
    }),
  });
  const json = (await res.json()) as { ok: boolean; result?: T; error?: { code: string; message: string } };
  if (!json.ok) {
    throw new Error(`${json.error?.code ?? "RPC_ERROR"}: ${json.error?.message ?? "unknown"}`);
  }
  return json.result as T;
}

describe("P0-4 Daemon 全链路：实时占用率 RPC/SSE、手动 /compact [focus] 与项目独立线程分段交接", () => {
  test("chat.send 拦截 /compact [focus]、chat.compact RPC、SSE chat.context 广播与原始历史不可变保留", async () => {
    let nowMs = Date.parse("2027-01-02T11:00:00+08:00");
    const observedPrompts: Array<{ isSummarizer: boolean; text: string; msgCount: number }> = [];

    const models = createScriptedTestModels(
      (ctx) => {
        const isSummarizer = ctx.systemText.includes("Segment-Opening Handoff");
        const joined = ctx.messages
          .filter((m) => m.role !== "system")
          .map((m) =>
            typeof m.content === "string"
              ? m.content
              : Array.isArray(m.content)
                ? m.content
                    .map((c) => ("text" in c && typeof c.text === "string" ? c.text : ""))
                    .join("\n")
                : "",
          )
          .join("\n");
        observedPrompts.push({ isSummarizer, text: joined, msgCount: ctx.messages.length });

        if (isSummarizer) {
          return {
            text: [
              "[Segment-Opening Handoff]",
              "## 当前目标",
              "- 聚焦数据库迁移与 API 鉴权方案落地",
              "",
              "## 已拍板决策",
              "- 仅保留回环地址绑定 + Bearer Token 校验",
              "",
              "## 已引用文档（bb://）",
              "- bb://projects/alpha/design.md",
              "",
              "## 活跃任务与未决事项",
              "- 待压测 SQLite WAL 写入吞吐",
            ].join("\n"),
            usage: { input: 90, output: 45 },
          };
        }

        return {
          text: `已收到并处理：${ctx.lastUserText.slice(-30)}`,
          usage: { input: 1_200, output: 200 },
        };
      },
      { contextWindow: 10_000, maxTokens: 512 },
    );

    const orch = await PipaLocalOrchestrator.open({
      dbPath: ":memory:",
      now: () => nowMs,
      modelsForProject: () => models,
    });
    const srv = createBunDaemonServer(orch);
    const sseController = new AbortController();
    const sse = await openSseStream(
      await srv.app.request("/api/events", { signal: sseController.signal }),
      sseController,
    );

    try {
      // 1. 空线程读取上下文占用率：零副作用，准确反映模型真实 contextWindow (10,000)
      const initialCtx = await rpc<ThreadContextUsage>(srv.app, "chat.context.get", {
        threadId: "concierge",
      });
      expect(initialCtx.contextWindow).toBe(10_000);
      expect(initialCtx.contextTokens).toBe(0);
      expect(initialCtx.ratio).toBe(0);
      expect(initialCtx.level).toBe("normal");
      expect(initialCtx.hasCompaction).toBe(false);

      // 空线程执行 /compact 返回 noop，不报错
      const noopReceipt = await rpc<ChatReceipt>(
        srv.app,
        "chat.send",
        { threadId: "concierge", text: "/compact", wait: true },
        { mutate: true },
      );
      expect(noopReceipt.status).toBe("done");
      expect(noopReceipt.compaction).toBeNull();
      expect(noopReceipt.answerText).toContain("尚无可供压缩");

      // 2. 进行两轮正常对话
      nowMs += 1_000;
      await rpc<ChatReceipt>(
        srv.app,
        "chat.send",
        {
          threadId: "concierge",
          text: "第一轮：请记录 bb://projects/alpha/design.md 的初版架构（LEGACY_DETAIL_01）",
          wait: true,
        },
        { mutate: true },
      );

      nowMs += 1_000;
      await rpc<ChatReceipt>(
        srv.app,
        "chat.send",
        {
          threadId: "concierge",
          text: "第二轮：确定只绑定回环地址并采用 Bearer Token 鉴权（LEGACY_DETAIL_02）",
          wait: true,
        },
        { mutate: true },
      );

      const beforeCompact = await rpc<ThreadContextUsage>(srv.app, "chat.context.get", {
        threadId: "concierge",
      });
      expect(beforeCompact.source).toBe("measured");
      expect(beforeCompact.contextTokens).toBe(1_400);
      expect(beforeCompact.ratio).toBeCloseTo(0.14, 3);

      // 3. 在聊天框输入 `/compact 聚焦于鉴权与 SQLite 迁移` 立即触发定向压缩并落盘分段边界
      nowMs += 1_000;
      const compactReceipt = await rpc<ChatReceipt>(
        srv.app,
        "chat.send",
        {
          threadId: "concierge",
          text: "/compact 聚焦于鉴权与 SQLite 迁移",
          wait: true,
        },
        { mutate: true },
      );
      expect(compactReceipt.status).toBe("done");
      expect(compactReceipt.compaction).toBeTruthy();
      expect(compactReceipt.compaction?.trigger).toBe("manual");
      expect(compactReceipt.compaction?.focus).toBe("聚焦于鉴权与 SQLite 迁移");
      expect(compactReceipt.compaction?.preTokens).toBe(1_400);
      expect(compactReceipt.compaction?.postTokens).toBeLessThan(1_400);
      expect(compactReceipt.compaction?.summary).toContain("[Segment-Opening Handoff]");
      expect(compactReceipt.compaction?.summary).toContain("聚焦于鉴权与 SQLite 迁移");
      expect(compactReceipt.compaction?.summary).toContain("bb://projects/alpha/design.md");
      expect(compactReceipt.contextUsage?.hasCompaction).toBe(true);
      expect(compactReceipt.contextUsage?.compactionCount).toBe(1);

      // SSE 广播了 chat.context 帧
      const contextFrame = await sse.waitFor(
        (f): f is Extract<ServerFrame, { type: "chat.context" }> =>
          f.type === "chat.context" && f.contextUsage.threadId === "concierge" && f.contextUsage.hasCompaction,
      );
      expect(contextFrame.contextUsage.compactionCount).toBe(1);

      // 4. 压缩后的下一轮对话：入模历史被缩短为 System + Handoff + 本轮输入，不含旧原始细节
      nowMs += 1_000;
      await rpc<ChatReceipt>(
        srv.app,
        "chat.send",
        {
          threadId: "concierge",
          text: "第三轮：基于交接摘要给出压测命令",
          wait: true,
        },
        { mutate: true },
      );

      const chatPrompts = observedPrompts.filter((p) => !p.isSummarizer);
      expect(chatPrompts.length).toBe(3);
      const thirdPrompt = chatPrompts[2]!;
      expect(thirdPrompt.msgCount).toBe(3); // System + Segment-Opening Handoff + User3
      expect(thirdPrompt.text).toContain("[Segment-Opening Handoff]");
      expect(thirdPrompt.text).toContain("bb://projects/alpha/design.md");
      expect(thirdPrompt.text).toContain("第三轮：基于交接摘要给出压测命令");
      expect(thirdPrompt.text).not.toContain("LEGACY_DETAIL_01");
      expect(thirdPrompt.text).not.toContain("LEGACY_DETAIL_02");

      // 5. chat.messages.list 展示完整 3 轮原始消息（6 条）+ 1 条 compaction_boundary 分隔标记，且按时间顺序插入在第二轮与第三轮之间
      const listRes = await rpc<{
        messages: ConciergeMessageItem[];
        contextUsage?: ThreadContextUsage;
      }>(srv.app, "chat.messages.list", { threadId: "concierge", limit: 50 });

      expect(listRes.contextUsage?.hasCompaction).toBe(true);
      const boundaryIdx = listRes.messages.findIndex((m) => m.kind === "compaction_boundary");
      expect(boundaryIdx).toBeGreaterThan(0);
      expect(boundaryIdx).toBeLessThan(listRes.messages.length - 1);
      expect(listRes.messages[boundaryIdx]?.compaction?.focus).toBe("聚焦于鉴权与 SQLite 迁移");

      // 原始 concierge_messages 未删任何记录，也未把 `/compact` 污染成普通聊天记录
      const dbMsgs = await orch.conciergeState.listMessages(50);
      expect(dbMsgs.length).toBe(6);
      expect(dbMsgs.some((m) => m.text.includes("LEGACY_DETAIL_01"))).toBe(true);
      expect(dbMsgs.some((m) => m.text.includes("LEGACY_DETAIL_02"))).toBe(true);
      expect(dbMsgs.some((m) => m.text.startsWith("/compact"))).toBe(false);

      // 6. 项目独立线程支持直接调用 chat.compact RPC（与全局总管家互不干扰）
      const project = await orch.workspace.createProject({
        id: "alpha",
        slug: "alpha",
        title: "Alpha 项目",
      });
      const projectThreadId = `project:${project.id}`;
      nowMs += 1_000;
      await rpc<ChatReceipt>(
        srv.app,
        "chat.send",
        {
          threadId: projectThreadId,
          text: "项目内第 1 轮：确认 bb://projects/alpha/charter.md 里程碑",
          wait: true,
        },
        { mutate: true },
      );

      nowMs += 1_000;
      const projectCompact = await rpc<ChatCompactResult>(
        srv.app,
        "chat.compact",
        { threadId: projectThreadId, focus: "仅保留里程碑交付物" },
        { mutate: true },
      );
      expect(projectCompact.compacted).toBe(true);
      expect(projectCompact.threadId).toBe(projectThreadId);
      expect(projectCompact.compaction?.focus).toBe("仅保留里程碑交付物");
      expect(projectCompact.contextUsage.compactionCount).toBe(1);

      // 再次立即压缩同一无新消息的分段应优雅返回 compacted: false
      const repeatCompact = await rpc<ChatCompactResult>(
        srv.app,
        "chat.compact",
        { threadId: projectThreadId },
        { mutate: true },
      );
      expect(repeatCompact.compacted).toBe(false);
    } finally {
      await sse.close();
      srv.hub.close();
      await orch.close();
    }
  });
});
