// 由 ACP Server 作为 stdio MCP Server 拉起。只连本机私有 socket，远端也无需开监听端口。
const socket = process.env.PIPA_MCP_SOCKET;
const token = process.env.PIPA_RUN_TOKEN;
if (!socket || !token) throw new Error("缺少本轮 MCP 授权");
let buffer = "";
const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  const lines = buffer.split("\n");
  buffer = lines.pop()!;
  if (buffer.length > 1_048_576) throw new Error("MCP 帧过长");
  for (const line of lines) {
    if (!line.trim()) continue;
    const response = await fetch("http://localhost/mcp", {
      unix: socket,
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: line,
    });
    if (!response.ok) process.exit(1);
    if (response.status !== 204) console.log(await response.text());
  }
}
export {};
