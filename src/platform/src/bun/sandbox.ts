// 单机 Bun 弹性沙箱执行驱动：项目级隔离工作目录 + 超时强杀 + 0-Token 预检脚本执行器
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { SandboxHost } from "../types.ts";

export interface BunSandboxHostOptions {
  /** 所有项目沙箱工作目录根路径 */
  workspaceRoot: string;
  /** 是否允许执行本地命令（默认 true，由调用方按配置开关） */
  allowShell?: boolean;
}

export class BunSandboxHost implements SandboxHost {
  private readonly root: string;
  private readonly allowShell: boolean;

  constructor(opts: BunSandboxHostOptions) {
    this.root = resolve(opts.workspaceRoot);
    this.allowShell = opts.allowShell ?? true;
  }

  private async ensureProjectDir(projectId: string, subCwd?: string): Promise<string> {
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
    opts?: { cwd?: string; timeoutMs?: number },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    if (!this.allowShell) {
      return { exitCode: 1, stdout: "", stderr: "当前沙箱配置未启用 Shell 执行" };
    }
    const cwd = await this.ensureProjectDir(projectId, opts?.cwd);
    const timeoutMs = Math.min(opts?.timeoutMs ?? 30_000, 120_000);
    const proc = Bun.spawn(["/bin/sh", "-c", cmd], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      // 最小化环境变量，绝不把宿主敏感 API Key 泄漏进沙箱子进程
      env: {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: cwd,
        LANG: "en_US.UTF-8",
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
