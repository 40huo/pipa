// Track A 真实回环 Dogfooding 闭环集成测试：真实 localhost HTTP + WS 流式输出 + pipa-edge 反向隧道 + Obsidian 双向同步
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerFrame } from "@pipa/protocol";
import { createScriptedTestModels } from "@pipa/runtime";
import { startEdgeAgent } from "../../edge/src/cli.ts";
import { createBunDaemonServer, type DaemonWsData } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

async function waitUntil(pred: () => Promise<boolean> | boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await pred()) return;
    await Bun.sleep(30);
  }
  throw new Error(`等待条件超时（${timeoutMs}ms）`);
}

describe("Track A 真实回环 Dogfooding 闭环（WS 流式 + pipa-edge 隧道 + Obsidian 双向同步）", () => {
  test("全链路：client /ws 流式监听 + Focus 经 /edge/ws 读本机文件 + 写入黑板回拉至本地 Obsidian Vault", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "pipa-v2-dogfood-"));
    const vaultDir = join(tmp, "vault");
    const docsDir = join(tmp, "local-docs");
    await mkdir(vaultDir, { recursive: true });
    await mkdir(docsDir, { recursive: true });

    const localSecretFile = join(docsDir, "roadmap.txt");
    await Bun.write(localSecretFile, "Q3 目标：上线 Pipa v2 真实 Dogfooding 闭环。");

    const secret = "dogfood-token-123";
    const orch = await PipaLocalOrchestrator.open({
      dbPath: join(tmp, "pipa.sqlite"),
      modelsForProject: () =>
        createScriptedTestModels((ctx) => {
          const last = ctx.messages[ctx.messages.length - 1];
          if (last?.role === "user") {
            return {
              textChunks: ["正在通过本地节点", "读取 roadmap.txt..."],
              chunkDelayMs: 12,
              toolCalls: [
                {
                  id: "call-edge-read",
                  name: "edge_exec",
                  arguments: {
                    node_id: "mac-studio",
                    method: "fs.read",
                    params: { path: localSecretFile },
                  },
                },
              ],
            };
          }
          const toolMsgs = ctx.messages.filter((m) => m.role === "toolResult");
          if (toolMsgs.length === 1) {
            const firstToolText = toolMsgs[0]!.content
              .filter((c): c is { type: "text"; text: string } => c.type === "text")
              .map((c) => c.text)
              .join("");
            return {
              toolCalls: [
                {
                  id: "call-bb-summary",
                  name: "bb_write",
                  arguments: {
                    uri: "bb://knowledge/edge-summary.md",
                    title: "Edge 摘要",
                    body: `# Edge 摘要\n\n从本机读到：${firstToolText}`,
                    tags: ["dogfood"],
                  },
                },
              ],
            };
          }
          return {
            textChunks: ["已读取本机文件并同步写入统一黑板。"],
            chunkDelayMs: 10,
          };
        }),
    });

    const daemon = createBunDaemonServer(orch, {
      masterSecret: secret,
      defaultModelLabel: "fake-test/fake-v2",
      hasRealModel: false,
    });
    const server = Bun.serve<DaemonWsData>({
      hostname: "127.0.0.1",
      port: 0,
      fetch: daemon.fetch,
      websocket: daemon.websocket,
    });

    const endpoint = `http://127.0.0.1:${server.port}`;
    const rpc = async <T>(method: string, params?: Record<string, unknown>, tok = secret) => {
      const res = await fetch(`${endpoint}/rpc`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${tok}`,
        },
        body: JSON.stringify({ id: `req-${Date.now()}-${Math.random()}`, method, params }),
      });
      return { status: res.status, json: (await res.json()) as { ok: boolean; result?: T } };
    };

    const edge = await startEdgeAgent(
      {
        endpoint,
        token: secret,
        nodeId: "mac-studio",
        vaultDir,
        allowedRoots: [vaultDir, docsDir],
        shellEnabled: false,
        syncIntervalMs: 60_000,
      },
      { log: () => {}, autoReconnect: false },
    );

    const receivedFrames: ServerFrame[] = [];
    const clientWs = new WebSocket(`ws://127.0.0.1:${server.port}/ws?token=${secret}`);
    clientWs.onmessage = (ev) => {
      if (typeof ev.data === "string") {
        receivedFrames.push(JSON.parse(ev.data) as ServerFrame);
      }
    };
    const wsOpenReady = new Promise<void>((resolve, reject) => {
      clientWs.onopen = () => resolve();
      clientWs.onerror = () => reject(new Error("client ws failed"));
    });

    try {
      // 1. 鉴权失败返回 401
      const unauth = await rpc("settings.info", undefined, "wrong-token");
      expect(unauth.status).toBe(401);

      // 2. 等待 pipa-edge 完成注册并体现在 settings.info 与 edge.nodes 中
      await waitUntil(async () => {
        const nodesRes = await rpc<{ nodes: string[] }>("edge.nodes");
        return Boolean(nodesRes.json.result?.nodes.includes("mac-studio"));
      });
      const infoRes = await rpc<{ runtime: string; onlineEdgeNodes: string[] }>("settings.info");
      expect(infoRes.json.result?.runtime).toBe("bun-daemon");
      expect(infoRes.json.result?.onlineEdgeNodes).toContain("mac-studio");

      // 3. 客户端建立 /ws 连接，发 hello + watch.focus
      await wsOpenReady;
      clientWs.send(
        JSON.stringify({
          type: "hello",
          lastEventSeq: 0,
          lastBbSeq: 0,
          deviceId: "test-client",
        }),
      );
      clientWs.send(JSON.stringify({ type: "watch.focus", projectId: "personal-ops" }));

      await waitUntil(() => receivedFrames.some((f) => f.type === "welcome"));
      // 稍等 watch.focus 完成服务端挂接
      await Bun.sleep(40);

      // 4. 发送对话消息，触发流式响应 + 真实 WS 反向隧道读本机文件 + 写黑板
      const sendRes = await rpc<{ status?: string }>("projects.send", {
        projectId: "personal-ops",
        text: "请读取本机 roadmap.txt 并记入黑板",
        wait: true,
      });
      expect(sendRes.json.ok).toBe(true);
      expect(sendRes.json.result?.status).toBe("done");

      // 5. 验证客户端实时收到 focus.stream (text_delta + tool_start + tool_end + done) 与 delta.bb
      await waitUntil(() =>
        receivedFrames.some(
          (f) => f.type === "focus.stream" && f.chunk.kind === "state" && f.chunk.state === "done",
        ),
      );
      const streamedText = receivedFrames
        .filter(
          (f): f is Extract<ServerFrame, { type: "focus.stream" }> =>
            f.type === "focus.stream" && f.chunk.kind === "text_delta",
        )
        .map((f) => (f.chunk as { kind: "text_delta"; text: string }).text)
        .join("");
      expect(streamedText).toContain("正在通过本地节点读取 roadmap.txt...");
      expect(streamedText).toContain("已读取本机文件并同步写入统一黑板。");

      const startedTools = receivedFrames
        .filter(
          (f): f is Extract<ServerFrame, { type: "focus.stream" }> =>
            f.type === "focus.stream" && f.chunk.kind === "tool_start",
        )
        .map((f) => (f.chunk as { kind: "tool_start"; tool: string }).tool);
      expect(startedTools).toContain("edge_exec");
      expect(startedTools).toContain("bb_write");

      expect(
        receivedFrames.some(
          (f) =>
            f.type === "delta.bb" &&
            f.entries.some((e) => e.uri === "bb://knowledge/edge-summary.md"),
        ),
      ).toBe(true);

      // 6. 验证 pipa-edge 收到 delta.bb 自动拉取云端黑板条目到本地 Obsidian Vault
      const pulledFile = join(vaultDir, "knowledge", "edge-summary.md");
      await waitUntil(() => Bun.file(pulledFile).exists());
      const pulledText = await Bun.file(pulledFile).text();
      expect(pulledText).toContain("Q3 目标：上线 Pipa v2 真实 Dogfooding 闭环。");

      // 7. 在本地 Obsidian Vault 新建笔记，触发同步上推回后端统一黑板
      await mkdir(join(vaultDir, "notes"), { recursive: true });
      await Bun.write(
        join(vaultDir, "notes", "human-idea.md"),
        "# 人类灵感\n\n明天检查 BTC 与日程告警。\n",
      );
      await edge.triggerSync();

      const syncedEntry = await orch.bb.read("bb://notes/human-idea.md");
      expect(syncedEntry?.entry.body).toContain("明天检查 BTC 与日程告警");

      // 8. 验证产品内置 LLM API 配置 RPC 全闭环（新增自定义端点 -> 脱敏列表 -> 切换默认 -> 删除）
      const upsertRes = await rpc<{
        activeProviderId: string;
        activeModel: string;
        providers: Array<{ id: string; apiKeyHint: string }>;
      }>("llm.upsert", {
        id: "my-deepseek",
        name: "DeepSeek 自定义",
        protocol: "openai-completions",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-live-secret-5566",
        models: ["deepseek-chat", "deepseek-reasoner"],
        defaultModel: "deepseek-chat",
        setAsDefault: true,
      });
      expect(upsertRes.json.ok).toBe(true);
      expect(upsertRes.json.result?.activeProviderId).toBe("my-deepseek");
      expect(upsertRes.json.result?.activeModel).toBe("my-deepseek/deepseek-chat");
      expect(JSON.stringify(upsertRes.json)).not.toContain("sk-live-secret-5566");

      const listRes = await rpc<{ providers: Array<{ id: string }> }>("llm.list");
      expect(listRes.json.result?.providers).toHaveLength(1);

      const delRes = await rpc<{ providers: Array<{ id: string }> }>("llm.delete", {
        id: "my-deepseek",
      });
      expect(delRes.json.result?.providers).toHaveLength(0);
    } finally {
      clientWs.close();
      await edge.stop();
      server.stop(true);
      await orch.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
