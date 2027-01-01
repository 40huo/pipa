// 单机 Bun 弹性沙箱执行驱动：项目级隔离工作目录 + 超时强杀 + 0-Token 预检脚本执行器
import { realpathSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import type { SandboxHost } from "../types.ts";

export interface BunSandboxHostOptions {
  /** 所有项目沙箱工作目录根路径 */
  workspaceRoot: string;
  /** 是否允许执行本地命令（默认 true，由调用方按配置开关） */
  allowShell?: boolean;
  /** 可选目录别名 -> 绝对路径映射（与 ACP workdirs 保持一致，经启动时 realpath 固化） */
  workdirAliases?: Record<string, string>;
  /** 可选控制面数据目录（禁止命令直接落入 SQLite/主密钥/会话库目录，sandboxes 子目录除外） */
  controlDataDir?: string;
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
    if (!this.allowShell) {
      return { exitCode: 1, stdout: "", stderr: "当前沙箱配置未启用 Shell 执行" };
    }
    const cwd = await this.ensureProjectDir(projectId, opts?.cwd, opts?.authorizedRoot);
    const timeoutMs = Math.min(opts?.timeoutMs ?? 30_000, 120_000);
    const proc = Bun.spawn(["/bin/sh", "-c", cmd], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      // 最小化环境变量，绝不把宿主敏感 API Key 泄漏进沙箱子进程；PATH 仅追加宿主运行时目录
      env: {
        PATH: this.controlledPath,
        HOME: cwd,
        LANG: "en_US.UTF-8",
        GIT_TERMINAL_PROMPT: "0",
      },
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, timeoutMs);

    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (timedOut) {
        return { exitCode: 124, stdout, stderr: `${stderr}\n命令执行超时（${timeoutMs}ms）`.trim() };
      }
      return { exitCode, stdout, stderr };
    } finally {
      clearTimeout(timer);
    }
  }
}
