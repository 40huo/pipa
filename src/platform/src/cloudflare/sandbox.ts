// Cloudflare 弹性沙箱驱动：对接 ctx.container / Container Fetcher 与可选脚本执行器
import type { Fetcher } from "@cloudflare/workers-types";
import type { SandboxHost } from "../types.ts";

export interface CloudflareSandboxHostOptions {
  /** 可选 Cloudflare Container / Sandbox Runner Service Binding */
  containerRunner?: Fetcher;
}

export class CloudflareSandboxHost implements SandboxHost {
  private readonly runner?: Fetcher;

  constructor(opts: CloudflareSandboxHostOptions = {}) {
    this.runner = opts.containerRunner;
  }

  async runScript(
    code: string,
    input: unknown,
    opts?: { timeoutMs?: number },
  ): Promise<{ ok: boolean; output: unknown; logs?: string }> {
    if (!this.runner) {
      return {
        ok: false,
        output: "未绑定 SANDBOX_RUNNER，跳过预检脚本直接唤醒 LLM",
      };
    }
    const resp = await this.runner.fetch("https://sandbox.internal/run-script", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, input, timeoutMs: opts?.timeoutMs ?? 5_000 }),
    });
    return (await resp.json()) as { ok: boolean; output: unknown; logs?: string };
  }

  async execContainer(
    projectId: string,
    cmd: string,
    opts?: { cwd?: string; timeoutMs?: number },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    if (!this.runner) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: "当前 Worker 尚未绑定 Cloudflare Container（SANDBOX_RUNNER），请在 wrangler.toml 中配置容器绑定。",
      };
    }
    const resp = await this.runner.fetch("https://sandbox.internal/exec", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId, cmd, cwd: opts?.cwd, timeoutMs: opts?.timeoutMs ?? 30_000 }),
    });
    return (await resp.json()) as { exitCode: number; stdout: string; stderr: string };
  }
}
