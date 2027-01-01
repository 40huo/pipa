// 单机 Bun 弹性沙箱执行驱动：项目级隔离工作目录 + 超时强杀 + 0-Token 预检脚本执行器
import { realpathSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import type { SandboxExecResult, SandboxExecStreamOptions, SandboxHost } from "../types.ts";

export interface BunSandboxHostOptions {
  /** 所有项目沙箱工作目录根路径 */
  workspaceRoot: string;
  /** 是否允许执行本地命令（默认 true，由调用方按配置开关） */
  allowShell?: boolean;
  /** 可选目录别名 -> 绝对路径映射（与 ACP workdirs 保持一致，经启动时 realpath 固化） */
  workdirAliases?: Record<string, string>;
  /** 可选控制面数据目录（禁止命令直接落入 SQLite/主密钥/会话库目录，sandboxes 子目录除外） */
  controlDataDir?: string;
  /** 长程流式作业默认最大超时上限（毫秒，默认 60 分钟） */
  maxJobTimeoutMs?: number;
}

const DEFAULT_MAX_JOB_TIMEOUT_MS = 60 * 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const BLOCKED_ENV_KEY_PATTERN = /(SECRET|TOKEN|KEY|PASSWORD|CREDENTIAL|AUTH|COOKIE)/i;
const ALLOWED_PREVIEW_ENV_KEYS = new Set([
  "PIPA_DATA_DIR",
  "PIPA_HOST",
  "PIPA_PORT",
  "PIPA_PROXY_TARGET",
  "PIPA_WEB_PORT",
  "PIPA_WEB_OUT_DIR",
  "NODE_ENV",
  "NO_COLOR",
  "CI",
]);

/** 按 POSIX 进程组可靠终止整棵子进程树（防止孙进程或后台构建进程残留） */
export async function killProcessGroup(
  pid: number,
  opts?: { graceMs?: number; exited?: Promise<number> },
): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  const graceMs = opts?.graceMs ?? 500;
  const isPosix = process.platform !== "win32";

  const sendSignal = (sig: NodeJS.Signals) => {
    try {
      process.kill(isPosix ? -pid : pid, sig);
    } catch {
      // ESRCH 表示进程组已退出
      if (isPosix) {
        try {
          process.kill(pid, sig);
        } catch {
          // 忽略已退出的直接子进程
        }
      }
    }
  };

  const groupAlive = (): boolean => {
    try {
      process.kill(isPosix ? -pid : pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  sendSignal("SIGTERM");

  if (opts?.exited) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      opts.exited.then(() => undefined, () => undefined),
      new Promise<void>((r) => {
        timer = setTimeout(r, graceMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  } else {
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline && groupAlive()) {
      await Bun.sleep(25);
    }
  }

  // 即使直接子进程已退出，也检查进程组里是否仍有脱离父进程的孙进程
  if (groupAlive()) {
    sendSignal("SIGKILL");
    const hardDeadline = Date.now() + 500;
    while (Date.now() < hardDeadline && groupAlive()) {
      await Bun.sleep(20);
    }
  }
}

function appendTail(current: string, chunk: string, maxBytes: number): string {
  const combined = current + chunk;
  const bufLen = Buffer.byteLength(combined, "utf8");
  if (bufLen <= maxBytes) return combined;
  const buf = Buffer.from(combined, "utf8");
  return buf.subarray(buf.length - maxBytes).toString("utf8");
}

function sanitizeExtraEnv(extra?: Record<string, string>, allowKeys?: string[]): Record<string, string> {
  if (!extra) return {};
  const explicit = allowKeys?.length ? new Set(allowKeys) : null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(extra)) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(k) || typeof v !== "string" || v.includes("\0")) continue;
    if (ALLOWED_PREVIEW_ENV_KEYS.has(k) || explicit?.has(k)) {
      out[k] = v;
      continue;
    }
    if (k.startsWith("PIPA_") || BLOCKED_ENV_KEY_PATTERN.test(k)) continue;
    out[k] = v;
  }
  return out;
}

/** 构造受控精简 PATH：保留当前宿主运行时（如 bun）所在目录与标准系统路径，绝不转发敏感 env */
function buildControlledPath(): string {
  const candidates = [
    dirname(process.execPath),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  return [...new Set(candidates.filter(Boolean))].join(delimiter);
}

function isInsideOrEqual(target: string, dir: string): boolean {
  const normDir = resolve(dir);
  const normTarget = resolve(target);
  return normTarget === normDir || normTarget.startsWith(`${normDir}/`);
}

function resolveRealOrAbs(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export class BunSandboxHost implements SandboxHost {
  private readonly root: string;
  private readonly allowShell: boolean;
  private readonly workdirAliases: Record<string, string>;
  private readonly controlDataDir?: string;
  private readonly controlledPath: string;
  private readonly maxJobTimeoutMs: number;

  constructor(opts: BunSandboxHostOptions) {
    this.root = resolveRealOrAbs(opts.workspaceRoot);
    this.allowShell = opts.allowShell ?? true;
    this.workdirAliases = Object.create(null);
    if (opts.workdirAliases) {
      for (const [k, v] of Object.entries(opts.workdirAliases)) {
        if (/^[\w-]{1,64}$/.test(k) && isAbsolute(v)) {
          this.workdirAliases[k] = resolveRealOrAbs(v);
        }
      }
    }
    this.controlDataDir = opts.controlDataDir ? resolveRealOrAbs(opts.controlDataDir) : undefined;
    this.controlledPath = buildControlledPath();
    this.maxJobTimeoutMs = Math.max(1_000, opts.maxJobTimeoutMs ?? DEFAULT_MAX_JOB_TIMEOUT_MS);
  }

  /** 校验目标目录不重叠控制面敏感数据目录（允许 dedicated sandboxes 根目录） */
  private assertNotControlPlaneDir(target: string): void {
    if (!this.controlDataDir) return;
    if (isInsideOrEqual(target, this.root)) return;
    if (isInsideOrEqual(target, this.controlDataDir) || isInsideOrEqual(this.controlDataDir, target)) {
      throw new Error("FORBIDDEN_WORKDIR：禁止在控制面数据目录（SQLite/主密钥）内执行命令");
    }
  }

  private async ensureAuthorizedDir(rootDir: string, subCwd?: string): Promise<string> {
    if (!isAbsolute(rootDir)) {
      throw new Error(`工作目录根路径必须是绝对路径：${rootDir}`);
    }
    const realRoot = await realpath(rootDir).catch(() => {
      throw new Error(`授权工作目录不存在或不可访问：${rootDir}`);
    });
    this.assertNotControlPlaneDir(realRoot);
    if (!subCwd || subCwd === "." || subCwd === rootDir || subCwd === realRoot) {
      return realRoot;
    }
    if (isAbsolute(subCwd)) {
      const realSub = await realpath(subCwd).catch(() => resolve(subCwd));
      if (!isInsideOrEqual(realSub, realRoot)) {
        throw new Error(`工作目录越界：${subCwd}`);
      }
      this.assertNotControlPlaneDir(realSub);
      await mkdir(realSub, { recursive: true });
      return realSub;
    }
    const candidate = resolve(join(realRoot, subCwd));
    if (!isInsideOrEqual(candidate, realRoot)) {
      throw new Error(`工作目录越界：${subCwd}`);
    }
    await mkdir(candidate, { recursive: true });
    const realTarget = await realpath(candidate);
    if (!isInsideOrEqual(realTarget, realRoot)) {
      throw new Error(`工作目录越界：${subCwd}`);
    }
    this.assertNotControlPlaneDir(realTarget);
    return realTarget;
  }

  private async ensureProjectDir(
    projectId: string,
    subCwd?: string,
    authorizedRoot?: string,
  ): Promise<string> {
    if (authorizedRoot) {
      return this.ensureAuthorizedDir(authorizedRoot, subCwd);
    }
    if (subCwd && Object.hasOwn(this.workdirAliases, subCwd)) {
      return this.ensureAuthorizedDir(this.workdirAliases[subCwd]!);
    }
    const safeId = projectId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const projRoot = resolve(join(this.root, safeId));
    const target = subCwd ? resolve(join(projRoot, subCwd)) : projRoot;
    if (target !== projRoot && !target.startsWith(`${projRoot}/`)) {
      throw new Error(`工作目录越界：${subCwd}`);
    }
    await mkdir(target, { recursive: true });
    return target;
  }

  async runScript(
    code: string,
    input: unknown,
    opts?: { timeoutMs?: number },
  ): Promise<{ ok: boolean; output: unknown; logs?: string }> {
    const timeoutMs = Math.min(opts?.timeoutMs ?? 5_000, 15_000);
    const logs: string[] = [];
    const miniConsole = {
      log: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
      warn: (...args: unknown[]) => logs.push(`[warn] ${args.map(String).join(" ")}`),
      error: (...args: unknown[]) => logs.push(`[err] ${args.map(String).join(" ")}`),
    };
    try {
      // 屏蔽常见宿主全局引用，仅注入 input 与精简 console
      const AsyncFn = Object.getPrototypeOf(async function () {}).constructor as new (
        ...args: string[]
      ) => (input: unknown, console: typeof miniConsole) => Promise<unknown>;
      const fn = new AsyncFn(
        "input",
        "console",
        `"use strict"; const process = undefined; const Bun = undefined; const require = undefined;\n${code}`,
      );
      const output = await Promise.race([
        fn(input, miniConsole),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`脚本执行超时（${timeoutMs}ms）`)), timeoutMs),
        ),
      ]);
      return { ok: true, output, logs: logs.join("\n") };
    } catch (err) {
      return {
        ok: false,
        output: err instanceof Error ? err.message : String(err),
        logs: logs.join("\n"),
      };
    }
  }

  async execContainer(
    projectId: string,
    cmd: string,
    opts?: { cwd?: string; timeoutMs?: number; authorizedRoot?: string },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const res = await this.execStreaming(projectId, cmd, {
      ...opts,
      timeoutMs: opts?.timeoutMs ?? 30_000,
      maxTimeoutMs: this.maxJobTimeoutMs,
    });
    return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
  }

  async execStreaming(
    projectId: string,
    cmd: string,
    opts?: SandboxExecStreamOptions,
  ): Promise<SandboxExecResult> {
    if (!this.allowShell) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: "当前沙箱配置未启用 Shell 执行",
        durationMs: 0,
        stdoutBytes: 0,
        stderrBytes: 0,
      };
    }
    const cwd = await this.ensureProjectDir(projectId, opts?.cwd, opts?.authorizedRoot);
    const maxCap = Math.max(1_000, opts?.maxTimeoutMs ?? this.maxJobTimeoutMs);
    const requestedTimeout = opts?.timeoutMs ?? 30_000;
    if (!Number.isFinite(requestedTimeout) || requestedTimeout <= 0) {
      throw new Error("命令超时必须为正数");
    }
    const timeoutMs = Math.min(requestedTimeout, maxCap);
    const maxOutputBytes = Math.max(1024, opts?.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
    const startedAt = Date.now();

    if (opts?.signal?.aborted) {
      return {
        exitCode: 130,
        stdout: "",
        stderr: "命令已取消（启动前中止）",
        cancelled: true,
        durationMs: 0,
        stdoutBytes: 0,
        stderrBytes: 0,
      };
    }

    const effectiveHome = opts?.homeDir && isAbsolute(opts.homeDir)
      ? resolveRealOrAbs(opts.homeDir)
      : cwd;
    if (effectiveHome !== cwd) {
      this.assertNotControlPlaneDir(effectiveHome);
      await mkdir(effectiveHome, { recursive: true });
    }
    const proc = Bun.spawn(["/bin/sh", "-c", cmd], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      // 独立进程组（POSIX setsid），确保超时/取消能可靠回收整棵子进程树
      detached: process.platform !== "win32",
      env: {
        PATH: this.controlledPath,
        HOME: effectiveHome,
        LANG: "en_US.UTF-8",
        GIT_TERMINAL_PROMPT: "0",
        ...sanitizeExtraEnv(opts?.env, opts?.allowEnvKeys),
      },
    });
    opts?.onSpawn?.(proc.pid);

    let timedOut = false;
    let cancelled = false;
    let killing: Promise<void> | null = null;
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const exited = proc.exited;
    let chain = Promise.resolve();

    const triggerKill = (reason: "timeout" | "cancel") => {
      if (reason === "timeout") timedOut = true;
      else cancelled = true;
      if (!killing) {
        killing = killProcessGroup(proc.pid, { graceMs: 400, exited });
      }
      return killing;
    };

    const timer = setTimeout(() => {
      void triggerKill("timeout");
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      void triggerKill("cancel");
    };
    opts?.signal?.addEventListener("abort", onAbort, { once: true });

    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    if (opts?.onHeartbeat) {
      const intervalMs = Math.max(50, opts.heartbeatMs ?? 10_000);
      heartbeatTimer = setInterval(() => {
        void Promise.resolve(opts.onHeartbeat!(Date.now() - startedAt)).catch(() => {
          // 心跳回调异常不影响子进程执行
        });
      }, intervalMs);
      heartbeatTimer.unref?.();
    }

    const pump = async (
      stream: ReadableStream<Uint8Array>,
      kind: "stdout" | "stderr",
    ): Promise<void> => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          if (kind === "stdout") stdoutBytes += value.byteLength;
          else stderrBytes += value.byteLength;
          const text = decoder.decode(value, { stream: true });
          if (!text) continue;
          if (kind === "stdout") stdout = appendTail(stdout, text, maxOutputBytes);
          else stderr = appendTail(stderr, text, maxOutputBytes);
          if (opts?.onChunk) {
            chain = chain
              .then(() => opts.onChunk!(kind, text))
              .catch(() => {
                // 单条日志回调失败不中断主命令
              });
          }
        }
        const tail = decoder.decode();
        if (tail) {
          if (kind === "stdout") stdout = appendTail(stdout, tail, maxOutputBytes);
          else stderr = appendTail(stderr, tail, maxOutputBytes);
          if (opts?.onChunk) {
            chain = chain
              .then(() => opts.onChunk!(kind, tail))
              .catch(() => {
                // 忽略尾片回调异常
              });
          }
        }
      } catch {
        // 取消时强杀进程组可能关闭管道，忽略读取中断
      } finally {
        reader.releaseLock();
      }
    };

    try {
      const stdoutPump = pump(proc.stdout, "stdout");
      const stderrPump = pump(proc.stderr, "stderr");
      const rawExit = await exited;
      // 子进程退出后若仍有孙进程占用 stdout/stderr 管道，短暂等待后再收口防止挂死
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([stdoutPump, stderrPump]),
        new Promise<void>((r) => {
          drainTimer = setTimeout(r, killing ? 300 : 1_500);
          drainTimer.unref?.();
        }),
      ]);
      if (drainTimer) clearTimeout(drainTimer);
      if (killing) await killing;
      await chain;

      const durationMs = Math.max(0, Date.now() - startedAt);
      if (timedOut) {
        return {
          exitCode: 124,
          stdout,
          stderr: `${stderr}\n命令执行超时（${timeoutMs}ms）`.trim(),
          timedOut: true,
          durationMs,
          stdoutBytes,
          stderrBytes,
        };
      }
      if (cancelled) {
        return {
          exitCode: 130,
          stdout,
          stderr: `${stderr}\n命令已取消`.trim(),
          cancelled: true,
          durationMs,
          stdoutBytes,
          stderrBytes,
        };
      }
      return {
        exitCode: rawExit,
        stdout,
        stderr,
        durationMs,
        stdoutBytes,
        stderrBytes,
      };
    } finally {
      clearTimeout(timer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      opts?.signal?.removeEventListener("abort", onAbort);
    }
  }
}
