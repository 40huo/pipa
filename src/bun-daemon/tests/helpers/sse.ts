import type { ServerFrame } from "@pipa/protocol";

export interface SseSubscription {
  frames: ServerFrame[];
  rawChunks: string[];
  clientId: string;
  waitFor: <T extends ServerFrame = ServerFrame>(
    pred: (frame: ServerFrame) => frame is T,
    timeoutMs?: number,
  ) => Promise<T>;
  waitForMatch: (pred: (frame: ServerFrame) => boolean, timeoutMs?: number) => Promise<ServerFrame>;
  waitForRaw: (pred: (chunk: string) => boolean, timeoutMs?: number) => Promise<string>;
  close: () => Promise<void>;
}

/** 读取真实 SSE Response 流（支持 app.request 内存流与真实 HTTP 回环流） */
export async function openSseStream(
  res: Response,
  controller?: AbortController,
): Promise<SseSubscription> {
  if (!res.ok || !res.body) {
    throw new Error(`SSE 连接失败：HTTP ${res.status}`);
  }
  const frames: ServerFrame[] = [];
  const rawChunks: string[] = [];
  const waiters: Array<{ check: () => boolean; resolve: () => void; reject: (err: Error) => void }> = [];
  const notify = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i]!;
      if (w.check()) {
        waiters.splice(i, 1);
        w.resolve();
      }
    }
  };

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let closed = false;

  const loop = (async () => {
    try {
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        rawChunks.push(text);
        buffer = (buffer + text).replace(/\r\n/g, "\n");
        while (true) {
          const idx = buffer.indexOf("\n\n");
          if (idx === -1) break;
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (!block.trim()) continue;
          const dataLines: string[] = [];
          for (const line of block.split("\n")) {
            if (!line || line.startsWith(":")) continue;
            if (line.startsWith("data:")) {
              const raw = line.slice(5);
              dataLines.push(raw.startsWith(" ") ? raw.slice(1) : raw);
            }
          }
          if (dataLines.length > 0) {
            frames.push(JSON.parse(dataLines.join("\n")) as ServerFrame);
          }
        }
        notify();
      }
    } catch {
      // 主动关闭或中止
    }
  })();

  const waitUntil = (check: () => boolean, timeoutMs = 3000) =>
    new Promise<void>((resolve, reject) => {
      if (check()) return resolve();
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === wrappedResolve);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`SSE 等待超时（${timeoutMs}ms），当前帧数=${frames.length}`));
      }, timeoutMs);
      const wrappedResolve = () => {
        clearTimeout(timer);
        resolve();
      };
      const wrappedReject = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      waiters.push({ check, resolve: wrappedResolve, reject: wrappedReject });
    });

  const syncFrame = await (async () => {
    await waitUntil(() => frames.some((f) => f.type === "sync"));
    return frames.find((f) => f.type === "sync") as Extract<ServerFrame, { type: "sync" }>;
  })();

  return {
    frames,
    rawChunks,
    clientId: syncFrame.clientId,
    async waitFor(pred, timeoutMs = 3000) {
      await waitUntil(() => frames.some(pred), timeoutMs);
      return frames.find(pred)!;
    },
    async waitForMatch(pred, timeoutMs = 3000) {
      await waitUntil(() => frames.some(pred), timeoutMs);
      return frames.find(pred)!;
    },
    async waitForRaw(pred, timeoutMs = 3000) {
      await waitUntil(() => rawChunks.some(pred), timeoutMs);
      return rawChunks.find(pred)!;
    },
    async close() {
      closed = true;
      controller?.abort();
      try {
        await reader.cancel();
      } catch {
        // 已关闭忽略
      }
      await loop;
    },
  };
}
