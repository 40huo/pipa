// 节点进程只引用 ACP 通道与受限作业执行器，不装载控制面、模型配置或 SQLite。
import { BunSandboxHost } from "@pipa/platform/bun";
import { startAcp } from "../acp/index.ts";
import { parseAcpConfig, record, resolveJob, type AcpConfig, type AcpJob } from "../acp/config.ts";

interface NodeConfig extends AcpConfig {
  id: string;
  url: string;
  nodeToken: string;
}

export async function parseRunnerConfig(
  input: unknown,
  env: Record<string, string | undefined>,
): Promise<NodeConfig> {
  const { id, url, nodeToken } = record(input);
  if (
    typeof id !== "string" ||
    !/^[\w-]{1,64}$/.test(id) ||
    typeof nodeToken !== "string" ||
    !/^[a-f0-9]{64}$/.test(nodeToken)
  )
    throw new Error("节点标识或令牌无效");
  if (typeof url !== "string") throw new Error("缺少节点连接地址");
  const parsed = new URL(url);
  if (
    parsed.protocol !== "wss:" ||
    parsed.pathname !== "/ws/runner" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  )
    throw new Error("节点仅允许连接 wss://主机/ws/runner");
  return { ...(await parseAcpConfig(input, env)), id, url, nodeToken };
}

// Bun 客户端支持握手头，DOM 的 WebSocket 构造签名仅包含子协议。
export function connectNode(url: string, headers: Record<string, string>) {
  const Client = WebSocket as unknown as new (
    url: string,
    opts: { headers: Record<string, string> },
  ) => WebSocket;
  return new Client(url, { headers });
}

export function startRunner(
  config: NodeConfig,
  options: {
    connect?: (url: string, headers: Record<string, string>) => WebSocket;
    heartbeatMs?: number;
    reconnectMs?: number;
  } = {},
) {
  let socket: WebSocket | undefined,
    timer: ReturnType<typeof setTimeout> | undefined,
    stopped = false;
  let failures = 0;
  const connect = () => {
    const headers = { Authorization: `Bearer ${config.nodeToken}`, "X-Pipa-Node": config.id };
    const ws = (socket = options.connect?.(config.url, headers) ?? connectNode(config.url, headers));
    const jobs = new Map<string, AbortController>();
    const replies = new Map<string, { runId: string; reply: PromiseWithResolvers<unknown> }>();
    let lastAck = performance.now();
    const send = (frame: unknown) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
    };
    const heartbeat = () =>
      send({
        type: "heartbeat",
        capabilities: {
          runtimes: Object.keys(config.runtimes),
          workdirs: Object.keys(config.workdirs),
          mcp: ["pipa"],
          jobs: ["check", "test", "build", "preview"],
        },
      });
    const runShellJob = async (msg: Record<string, unknown>) => {
      const runId = typeof msg.runId === "string" ? msg.runId : "";
      const workdirAlias = typeof msg.workdir === "string" ? msg.workdir : "";
      const command = typeof msg.command === "string" ? msg.command : "";
      const timeoutMs = typeof msg.timeoutMs === "number" && Number.isFinite(msg.timeoutMs)
        ? Math.max(1_000, msg.timeoutMs)
        : 30 * 60_000;
      if (!runId || jobs.has(runId) || !command.trim() || !Object.hasOwn(config.workdirs, workdirAlias)) {
        if (runId) send({ type: "job.failed", runId, exitCode: 1, errorText: "节点拒绝了未授权的作业参数或目录" });
        return;
      }
      const abort = new AbortController();
      jobs.set(runId, abort);
      const cwd = config.workdirs[workdirAlias]!;
      const sandbox = new BunSandboxHost({ workspaceRoot: cwd, allowShell: true, maxJobTimeoutMs: 2 * 60 * 60_000 });
      try {
        send({ type: "job.started", runId });
        const result = await sandbox.execStreaming("node-job", command, {
          authorizedRoot: cwd,
          timeoutMs,
          signal: abort.signal,
          heartbeatMs: 10_000,
          onChunk: (stream, text) => {
            send({ type: "job.chunk", runId, stream, text });
          },
          onHeartbeat: (elapsedMs) => {
            send({ type: "job.heartbeat", runId, elapsedMs });
          },
        });
        send({
          type: "job.finished",
          runId,
          exitCode: result.exitCode,
          timedOut: Boolean(result.timedOut),
          cancelled: Boolean(result.cancelled),
        });
      } catch (err) {
        send({
          type: "job.failed",
          runId,
          exitCode: 1,
          errorText: err instanceof Error ? err.message : "节点作业执行失败",
        });
      } finally {
        abort.abort();
        jobs.delete(runId);
      }
    };
    const heartbeatMs = options.heartbeatMs ?? 15_000;
    const interval = setInterval(() => {
      if (performance.now() - lastAck > heartbeatMs * 3) ws.close();
      else heartbeat();
    }, heartbeatMs);
    const run = async (job: AcpJob, token: string) => {
      const { runId } = job;
      if (typeof runId !== "string" || jobs.has(runId)) return;
      const abort = new AbortController();
      jobs.set(runId, abort);
      let allowed = false;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        if (!Number.isFinite(job.maxDurationMs) || job.maxDurationMs <= 0 || typeof job.prompt !== "string")
          throw new Error("无效任务");
        deadline = setTimeout(() => abort.abort(), Math.min(job.maxDurationMs, 86_400_000) + 1000);
        await resolveJob(config, job);
        allowed = true;
        const handle = await startAcp(config, job, {
          signal: abort.signal,
          bridge: {
            token,
            async request(secret, rpc) {
              if (secret !== token || abort.signal.aborted) throw new Error("本轮凭证已失效");
              const requestId = crypto.randomUUID();
              const reply = Promise.withResolvers<unknown>();
              replies.set(requestId, { runId, reply });
              send({ type: "mcp", requestId, runId, token, rpc });
              return reply.promise;
            },
          },
        });
        send({ type: "started", runId, sessionId: handle.sessionId });
        for await (const event of handle.events()) send({ type: "event", runId, event });
      } catch {
        // 不把本机异常、CLI 输出或本地路径发给控制面。
        send({ type: allowed ? "failed" : "denied", runId });
      } finally {
        clearTimeout(deadline);
        abort.abort();
        jobs.delete(runId);
        for (const [key, entry] of replies)
          if (entry.runId === runId) {
            replies.delete(key);
            entry.reply.reject(new Error("任务已结束"));
          }
      }
    };
    ws.onopen = heartbeat;
    ws.onmessage = ({ data }) => {
      try {
        const msg = record(JSON.parse(String(data)));
        if (msg.type === "ack") {
          failures = 0;
          lastAck = performance.now();
        }
        if (msg.type === "start" && typeof msg.token === "string")
          void run(record(msg.job) as unknown as AcpJob, msg.token);
        if (msg.type === "cancel" && typeof msg.runId === "string") jobs.get(msg.runId)?.abort();
        if (msg.type === "job.start") void runShellJob(msg);
        if (msg.type === "job.cancel" && typeof msg.runId === "string") jobs.get(msg.runId)?.abort();
        if (msg.type === "mcp.result" && typeof msg.requestId === "string") {
          const entry = replies.get(msg.requestId);
          if (entry && entry.runId === msg.runId) {
            replies.delete(msg.requestId);
            entry.reply.resolve(msg.result);
          }
        }
      } catch {
        ws.close();
      }
    };
    ws.onerror = () => ws.close();
    ws.onclose = ({ code }) => {
      clearInterval(interval);
      for (const abort of jobs.values()) abort.abort();
      if (!stopped && code !== 4003)
        timer = setTimeout(connect, options.reconnectMs ?? Math.min(30_000, 1000 * 2 ** failures++));
    };
  };
  connect();
  return {
    close() {
      stopped = true;
      clearTimeout(timer);
      socket?.close();
    },
  };
}
