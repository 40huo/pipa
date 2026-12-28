// pipa-edge 本机安全执行器：强制 realpath 白名单校验（防符号链接逃逸）与命令 DENY 防线
import type { CloudToEdgeRpc, EdgeCapabilities, EdgeToCloudResult } from "@pipa/protocol";
import { checkCommandSafety } from "@pipa/core";
import { mkdir, readdir, realpath, rename } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export interface LocalEdgeExecutorOptions {
  allowedRoots: string[];
  shellEnabled?: boolean;
  obsidianVault?: boolean;
}

export class LocalEdgeExecutor {
  private readonly rawRoots: string[];
  private readonly shellEnabled: boolean;
  private readonly obsidianVault: boolean;

  constructor(opts: LocalEdgeExecutorOptions) {
    this.rawRoots = opts.allowedRoots.map((r) => resolve(r));
    this.shellEnabled = opts.shellEnabled ?? false;
    this.obsidianVault = opts.obsidianVault ?? false;
  }

  getCapabilities(): EdgeCapabilities {
    return {
      obsidianVault: this.obsidianVault,
      allowedRoots: [...this.rawRoots],
      shellEnabled: this.shellEnabled,
      macosAutomation: process.platform === "darwin",
    };
  }

  /**
   * 真实路径白名单校验（关键安全不变量）：
   * 对已有路径和父目录均执行 realpath()，彻底堵死通过符号链接逃逸 allowedRoots 的攻击。
   */
  async assertAllowedPath(inputPath: string, forWrite = false): Promise<string> {
    if (!inputPath || inputPath.includes("\0")) {
      throw new Error("非法路径");
    }
    const resolvedRoots = await Promise.all(
      this.rawRoots.map(async (r) => {
        try {
          return await realpath(r);
        } catch {
          return r;
        }
      }),
    );

    const candidate = resolve(inputPath);
    let realTarget: string;
    try {
      realTarget = await realpath(candidate);
    } catch {
      if (!forWrite) {
        throw new Error(`路径不存在或不可读：${inputPath}`);
      }
      // 写新文件时，对最近已存在的祖先目录做 realpath 校验
      let parent = dirname(candidate);
      while (true) {
        try {
          const realParent = await realpath(parent);
          const suffix = candidate.slice(parent.length);
          realTarget = `${realParent}${suffix}`;
          break;
        } catch {
          const next = dirname(parent);
          if (next === parent) {
            realTarget = candidate;
            break;
          }
          parent = next;
        }
      }
    }

    const inside = resolvedRoots.some(
      (root) => realTarget === root || realTarget.startsWith(`${root}/`),
    );
    if (!inside) {
      throw new Error(`Edge 本地白名单拦截：路径 "${inputPath}" 不在授权目录内`);
    }
    return realTarget;
  }

  async execute(rpc: CloudToEdgeRpc): Promise<EdgeToCloudResult> {
    try {
      switch (rpc.method) {
        case "fs.read": {
          const path = await this.assertAllowedPath(String(rpc.params.path ?? ""), false);
          const content = await Bun.file(path).text();
          return { type: "edge.rpc.result", callId: rpc.callId, ok: true, output: content };
        }
        case "fs.write": {
          const path = await this.assertAllowedPath(String(rpc.params.path ?? ""), true);
          const content = String(rpc.params.content ?? "");
          await mkdir(dirname(path), { recursive: true });
          const tmp = `${path}.edge-tmp-${Date.now()}`;
          await Bun.write(tmp, content);
          await rename(tmp, path);
          return {
            type: "edge.rpc.result",
            callId: rpc.callId,
            ok: true,
            output: `已原子写入 ${path} (${content.length} chars)`,
          };
        }
        case "fs.list": {
          const dir = await this.assertAllowedPath(String(rpc.params.path ?? ""), false);
          const names = await readdir(dir);
          return {
            type: "edge.rpc.result",
            callId: rpc.callId,
            ok: true,
            output: JSON.stringify(names.sort()),
          };
        }
        case "shell.exec": {
          if (!this.shellEnabled) {
            return {
              type: "edge.rpc.result",
              callId: rpc.callId,
              ok: false,
              error: "Edge 本地未启用 shell.exec（需人在本机配置显式开启）",
            };
          }
          const cmd = String(rpc.params.cmd ?? "");
          const safe = checkCommandSafety(cmd);
          if (!safe.ok) {
            return {
              type: "edge.rpc.result",
              callId: rpc.callId,
              ok: false,
              error: `Edge 命令拦截：${safe.reason}`,
            };
          }
          const cwd = await this.assertAllowedPath(
            String(rpc.params.cwd ?? this.rawRoots[0] ?? ""),
            false,
          );
          const proc = Bun.spawn(["/bin/sh", "-c", cmd], {
            cwd,
            stdout: "pipe",
            stderr: "pipe",
            env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: cwd },
          });
          const timeoutMs = Math.min(rpc.timeoutMs || 30_000, 120_000);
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
            const ok = !timedOut && exitCode === 0;
            return {
              type: "edge.rpc.result",
              callId: rpc.callId,
              ok,
              output: `exit=${exitCode}\n${stdout}${stderr ? `\n--- stderr ---\n${stderr}` : ""}`,
              error: timedOut ? `命令超时 (${timeoutMs}ms)` : ok ? undefined : stderr || `exit ${exitCode}`,
            };
          } finally {
            clearTimeout(timer);
          }
        }
        default:
          return {
            type: "edge.rpc.result",
            callId: rpc.callId,
            ok: false,
            error: `未知 Edge 方法：${String(rpc.method)}`,
          };
      }
    } catch (err) {
      return {
        type: "edge.rpc.result",
        callId: rpc.callId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
