import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { CompiledRunSpec } from "../../spi.ts";

export type AcpEndpoint = { command: string; args: string[]; env: Record<string, string> } | { url: string };
export interface AcpConfig {
  workdirs: Record<string, string>;
  runtimes: Record<string, AcpEndpoint>;
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("配置应为对象");
  return value as Record<string, unknown>;
}

function strings(values: unknown) {
  if (!Array.isArray(values) || !values.every((v) => typeof v === "string" && !v.includes("\0")))
    throw new Error("配置应为字符串列表");
  return values as string[];
}

// 启动时固定目录真实路径，再在每次启动 CLI 前复核，防止别名后来指向别处。
export async function parseAcpConfig(
  input: unknown,
  environment: Record<string, string | undefined>,
): Promise<AcpConfig> {
  const config = record(input);
  const workdirs: Record<string, string> = Object.create(null);
  for (const [key, path] of Object.entries(record(config.workdirs))) {
    if (!/^[\w-]{1,64}$/.test(key) || typeof path !== "string" || !isAbsolute(path))
      throw new Error("工作目录必须是别名和绝对路径");
    workdirs[key] = await realpath(path);
  }
  const runtimes: Record<string, AcpEndpoint> = Object.create(null);
  for (const [key, value] of Object.entries(record(config.runtimes))) {
    if (!/^acp:[\w-]{1,64}$/.test(key)) throw new Error("无效的 ACP 引擎名称");
    const item = record(value);
    if (typeof item.url === "string") {
      const url = new URL(item.url);
      // 标准 stdio MCP 代理与 ACP Server 必须在同一台机器。
      if (
        !["ws:", "wss:"].includes(url.protocol) ||
        !["127.0.0.1", "[::1]"].includes(url.hostname) ||
        url.username ||
        url.password ||
        url.search
      )
        throw new Error("ACP WebSocket 只允许本机回环地址");
      runtimes[key] = { url: item.url };
    } else {
      if (typeof item.command !== "string" || !isAbsolute(item.command))
        throw new Error("CLI 需要显式绝对路径");
      const env: Record<string, string> = Object.create(null);
      for (const name of strings(item.env ?? [])) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || /^PIPA_/i.test(name))
          throw new Error("禁止转发控制面环境变量");
        if (environment[name] !== undefined) env[name] = environment[name];
      }
      runtimes[key] = { command: item.command, args: strings(item.args ?? []), env };
    }
  }
  return { workdirs, runtimes };
}

export interface AcpJob {
  runId: string;
  runtimeId: string;
  workdir: string;
  prompt: string;
  resumeSessionId?: string;
  maxDurationMs: number;
}

// 这是唯一允许出站的工作描述，绝不序列化整个 CompiledRunSpec。
export function buildJob(spec: CompiledRunSpec): AcpJob {
  const { role, runId, workspaceDir, resumeSessionId, maxDurationMs } = spec;
  const workdir = workspaceDir ?? role.policy.allowedWorkdirs[0];
  if (
    !role.policy.allowShell ||
    !workdir ||
    !role.policy.allowedWorkdirs.includes(workdir) ||
    !/^[\w-]{1,64}$/.test(workdir)
  )
    throw new Error("执行外部 CLI 需显式启用并授权工作目录别名");
  return {
    runId,
    runtimeId: role.runtimeId,
    workdir,
    resumeSessionId,
    maxDurationMs,
    prompt: [role.systemPrompt, spec.triggerHeader, spec.inputText].filter(Boolean).join("\n\n"),
  };
}

export async function resolveJob(config: AcpConfig, job: AcpJob) {
  if (typeof job.runtimeId !== "string" || !Object.hasOwn(config.runtimes, job.runtimeId))
    throw new Error("CLI 未列入本机白名单");
  if (typeof job.workdir !== "string" || !Object.hasOwn(config.workdirs, job.workdir))
    throw new Error("目录未列入本机白名单");
  const cwd = config.workdirs[job.workdir]!;
  if (
    (await realpath(cwd).catch(() => null)) !== cwd ||
    !(await stat(cwd).then(
      (s) => s.isDirectory(),
      () => false,
    ))
  )
    throw new Error("工作目录真实路径已改变");
  return { cwd, endpoint: config.runtimes[job.runtimeId]! };
}
