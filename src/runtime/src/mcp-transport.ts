import type { StoredMcpServer } from "@pipa/core";

type Json = Record<string, unknown>;
interface Frame {
  jsonrpc: "2.0";
  id?: number;
  method: string;
  params?: Json;
}

interface Transport {
  send(frame: Frame): Promise<unknown>;
  close(): void;
}

const protocol = "2025-06-18";

function result(msg: unknown, id: number): Json {
  const reply = msg as { jsonrpc: unknown; id: unknown; result?: Json; error?: unknown };
  if (reply?.jsonrpc !== "2.0" || reply.id !== id || reply.error || !reply.result) {
    throw new Error("MCP 服务报错或响应格式无效");
  }
  return reply.result;
}

async function* lines(stream: ReadableStream<Uint8Array>) {
  let pending = "";
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });
    if (pending.length > 16 * 1024 * 1024) throw new Error("MCP 响应帧过大");
    let i: number;
    while ((i = pending.indexOf("\n")) >= 0) {
      yield pending.slice(0, i).trimEnd();
      pending = pending.slice(i + 1);
    }
  }
  if (pending) yield pending + decoder.decode();
}

function stdio(server: StoredMcpServer): Transport {
  // 独立 argv + 显式环境。绝不向子进程继承服务端密钥或转发 stderr。
  const child = Bun.spawn([server.command!, ...server.args], {
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", ...server.env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  const pending = new Map<number, { resolve: (reply: unknown) => void; reject: (err: Error) => void }>();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    child.stdin.end();
    if (child.exitCode === null) child.kill("SIGKILL");
    for (const item of pending.values()) item.reject(new Error("MCP 子进程连接已关闭"));
    pending.clear();
  };
  void (async () => {
    try {
      for await (const line of lines(child.stdout)) {
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method !== undefined) continue;
        pending.get(msg.id)?.resolve(msg);
        pending.delete(msg.id);
      }
    } catch {
      // 不把子进程输出回显到日志，所有未决调用统一由 close 拒绝。
    } finally {
      close();
    }
  })();
  return {
    close,
    async send(frame) {
      if (closed) throw new Error("MCP 连接已关闭");
      const reply = frame.id === undefined ? undefined : Promise.withResolvers<unknown>();
      if (reply) pending.set(frame.id!, reply);
      try {
        child.stdin.write(JSON.stringify(frame) + "\n");
        void Promise.resolve(child.stdin.flush()).catch(close);
      } catch {
        close();
        if (!reply) throw new Error("MCP 写入失败");
      }
      return reply?.promise;
    },
  };
}

function http(server: StoredMcpServer, send: typeof fetch): Transport {
  const abort = new AbortController();
  const headers = new Headers(server.headers);
  headers.set("content-type", "application/json");
  headers.set("accept", "application/json, text/event-stream");
  headers.set("MCP-Protocol-Version", protocol);
  return {
    close() {
      abort.abort();
    },
    async send(frame) {
      const res = await send(server.url!, {
        method: "POST",
        redirect: "error",
        headers,
        body: JSON.stringify(frame),
        signal: abort.signal,
      });
      if (!res.ok) throw new Error("MCP HTTP 请求失败");
      const session = res.headers.get("MCP-Session-Id");
      if (frame.method === "initialize" && session) headers.set("MCP-Session-Id", session);
      if (frame.id === undefined) {
        await res.body?.cancel();
        return;
      }
      if (res.body && res.headers.get("content-type")?.includes("text/event-stream")) {
        let data: string[] = [];
        for await (const line of lines(res.body)) {
          if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
          if (!line && data.length) {
            const msg = JSON.parse(data.join("\n"));
            if (msg.id === frame.id && msg.method === undefined) return msg;
            data = [];
          }
        }
        throw new Error("MCP 响应流提前结束");
      }
      return res.json();
    },
  };
}

export class McpConnection {
  private readonly transport: Transport;
  private readonly ready: Promise<void>;
  private seq = 0;

  constructor(server: StoredMcpServer, send: typeof fetch) {
    this.transport = server.transport === "stdio" ? stdio(server) : http(server, send);
    this.ready = this.initialize();
  }

  private async initialize() {
    const info = await this.request("initialize", {
      protocolVersion: protocol,
      capabilities: {},
      clientInfo: { name: "pipa", version: "3.2" },
    });
    if (info.protocolVersion !== protocol) throw new Error("MCP 协议版本不兼容");
    await this.transport.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  private async request(method: string, params: Json) {
    const id = ++this.seq;
    return result(await this.transport.send({ jsonrpc: "2.0", id, method, params }), id);
  }

  async call(name: string, args: Json) {
    await this.ready;
    return this.request("tools/call", { name, arguments: args });
  }

  close() {
    this.transport.close();
  }
}
