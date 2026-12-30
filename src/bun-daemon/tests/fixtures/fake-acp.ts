// 独立子进程，只执行测试定义的场景；通过 ACP 注入的 stdio Server 发起真实 MCP 回调。
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

type Packet = Record<string, any>;
const send = (frame: Packet) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
const trace = (name: string) => appendFileSync("trace", name + "\n");
let server: Packet;
const sessionId = "acp-test-session";

let nextRpcId = 10;
async function mcp(calls: Packet[]) {
  const env = Object.fromEntries(server.env.map(({ name, value }: Packet) => [name, value]));
  const start = nextRpcId;
  nextRpcId += calls.length + 10;
  const input =
    [
      { method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { method: "notifications/initialized" },
      { method: "tools/list" },
      ...calls.map((params) => ({ method: "tools/call", params })),
    ]
      .map((rpc, i) => JSON.stringify({ ...rpc, jsonrpc: "2.0", id: i === 1 ? undefined : start + i }))
      .join("\n") + "\n";
  const child = Bun.spawn([server.command, ...server.args], {
    env,
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "ignore",
  });
  const out = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) throw new Error("代理调用失败");
  const replies = out
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s).result);
  if (!replies[0]?.capabilities?.tools || !replies[1]?.tools) throw new Error("MCP 握手失败");
  return replies.slice(2);
}

async function receive({ method, id, params }: Packet) {
  if (!method) return;
  trace(method);
  if (method === "initialize") {
    if (
      params.protocolVersion !== 1 ||
      process.env.PIPA_MASTER_SECRET ||
      process.env.UNLISTED ||
      process.env.ONLY_FAKE !== "yes"
    )
      throw new Error("握手或环境变量白名单错误");
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  }
  if (method === "session/new" || method === "session/load") {
    if (params.cwd !== process.cwd() || params.mcpServers.length !== 1)
      throw new Error("目录或 MCP 挂载错误");
    server = params.mcpServers[0];
    send({ id, result: { sessionId } });
  }
  if (method !== "session/prompt") return;
  const prompt = params.prompt[0].text;
  const update = (update: Packet) => send({ method: "session/update", params: { sessionId, update } });
  const text = (text: string) =>
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "思考" } });
  update({ sessionUpdate: "tool_call", toolCallId: "x", title: "模拟工具", kind: "read",
    rawInput: { path: "demo.md", headers: { authorization: "Bearer fake-acp-value" } } });
  update({ sessionUpdate: "tool_call_update", toolCallId: "x", status: "in_progress",
    rawOutput: { body: "模拟工具结果", secret: "fake-acp-value" } });
  update({ sessionUpdate: "tool_call_update", toolCallId: "x", status: "completed", durationMs: 42 });
  update({ sessionUpdate: "usage_update", cost: { amount: 0.2, currency: "USD" } });
  text("部分文本");
  if (prompt.endsWith("断流")) process.exit(1);
  if (prompt.endsWith("挂起")) return;
  const tool = (name: string, args: Packet) => ({ name, arguments: args });
  if (prompt.endsWith("红线")) {
    const uri = "bb://projects/personal-ops/charter.md";
    const artifact = "bb://projects/personal-ops/test.md";
    const [preRead] = await mcp([tool("bb_read", { uri })]);
    const charterVersion =
      (JSON.parse(preRead.content[0].text) as { version_token?: string }).version_token ??
      "v2-00000000";
    const results = await mcp([
      tool("bb_delete", { uri }),
      tool("manage_task", { status: "done" }),
      tool("bb_write", { uri: " bb:////profile/policies.yaml ", body: "越权", if_version: "new" }),
      tool("bb_write", { uri: "bb://plans/test", body: "越权", if_version: "new" }),
      tool("bb_write", { uri, body: "越权", updatedBy: "human", if_version: charterVersion }),
      tool("submit_artifact", { uri: "bb://missing" }),
      tool("dispatch_task", {}),
      tool("bb_write", { uri, body: "## 目标\n擅改\n## 讨论\n新进度", if_version: charterVersion }),
      tool("bb_read", { uri }),
      tool("bb_search", { query: "进度" }),
      tool("bb_write", { uri: artifact, body: "新产物", if_version: "new" }),
      tool("submit_artifact", { uri: artifact }),
    ]);
    text(results.map((r) => (r.isError ? "拒" : "允")).join(""));
  }
  if (prompt.endsWith("审批")) {
    const [reply] = await mcp([
      tool("request_gate", { title: "批准样例", payload: { action: "demo", value: 42 } }),
    ]);
    text(reply.content[0].text);
  }
  if (prompt.includes("verifiedPayload") && prompt.includes('"value":42')) text("已验证续跑");
  if (prompt.includes("调用上游写工具")) {
    const params = tool("mcp__fake__save", { args: { value: 42 } });
    const results = await mcp([params, params]);
    text(results.map((r) => r.content[0].text).join(" "));
  }
  if (prompt.endsWith("隧道")) {
    const uri = "bb://projects/personal-ops/tunnel.md";
    const results = await mcp([
      tool("bb_write", { uri, body: "来自节点", if_version: "new" }),
      tool("submit_artifact", { uri }),
    ]);
    if (results.every((r) => !r.isError)) text("隧道成功");
  }
  send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 9, outputTokens: 5 } } });
}
const lines = createInterface({ input: process.stdin });
for await (const line of lines) void receive(JSON.parse(line)).catch(() => process.exit(1));
