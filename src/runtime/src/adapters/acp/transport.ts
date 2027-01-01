import { killProcessGroup } from "@pipa/platform/bun";
import type { AcpEndpoint } from "./config.ts";

export interface Transport {
  send(packet: unknown): void;
  close(): void;
}

export async function connect(
  endpoint: AcpEndpoint,
  cwd: string,
  signal: AbortSignal,
  receive: (packet: unknown) => void,
  fail: () => void,
): Promise<Transport> {
  signal.throwIfAborted();
  const parse = (frame: string) => {
    if (frame.length > 4_194_304) throw new Error("ACP 帧过长");
    receive(JSON.parse(frame));
  };
  if ("url" in endpoint) {
    const ws = new WebSocket(endpoint.url);
    const open = Promise.withResolvers<void>();
    const stop = () => {
      open.reject(new Error("ACP WebSocket 已关闭"));
      fail();
    };
    const abort = () => {
      stop();
      ws.close();
    };
    ws.onopen = () => open.resolve();
    ws.onerror = stop;
    ws.onclose = stop;
    ws.onmessage = ({ data }) => {
      try {
        parse(typeof data === "string" ? data : new TextDecoder().decode(data));
      } catch {
        stop();
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      await open.promise;
    } finally {
      signal.removeEventListener("abort", abort);
    }
    return { send: (message) => ws.send(JSON.stringify(message)), close: () => ws.close() };
  }
  const proc = Bun.spawn([endpoint.command, ...endpoint.args], {
    cwd,
    env: endpoint.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    detached: process.platform !== "win32",
  });
  const read = async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of proc.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const line of lines) if (line.trim()) parse(line);
      if (buffer.length > 4_194_304) throw new Error("ACP 帧过长");
    }
    fail();
  };
  void read().catch(fail);
  return {
    send(packet) {
      proc.stdin.write(JSON.stringify(packet) + "\n");
      void Promise.resolve(proc.stdin.flush()).catch(fail);
    },
    close() {
      proc.stdin.end();
      void killProcessGroup(proc.pid, { graceMs: 500, exited: proc.exited });
    },
  };
}
