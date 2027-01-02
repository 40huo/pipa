// 单机 Bun 弹性沙箱执行驱动：项目级隔离工作目录 + 可选 OS 级沙箱 + 超时强杀 + 隔离短生命周期子进程 0-Token 预检脚本执行器
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { buildProjectSandbox } from "./project-sandbox.ts";
import type {
  SandboxBackendKind,
  SandboxExecOptions,
  SandboxExecResult,
  SandboxExecStreamOptions,
  SandboxHost,
  SandboxMode,
} from "../types.ts";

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
  /** 沙箱隔离模式：auto（默认，优先 OS 沙箱不可用则降级标注）/ os（强制 OS 沙箱）/ process（仅受控子进程） */
  sandboxMode?: SandboxMode;
  /** 仅测试/自定义用：覆盖运行平台（darwin / linux / win32） */
  platform?: NodeJS.Platform;
  /** 仅测试/自定义用：覆盖可执行文件探测（如模拟 sandbox-exec / bwrap 存在或缺失） */
  whichBin?: (bin: string) => string | null;
}

export interface OsSandboxBuildInput {
  cmd: string;
  cwd: string;
  homeDir: string;
  tmpDir: string;
  controlDataDir?: string;
  extraWritableDirs?: string[];
  platform: NodeJS.Platform;
  sandboxMode: SandboxMode;
  whichBin: (bin: string) => string | null;
}

export interface OsSandboxCommandSpec {
  argv: string[];
  backend: SandboxBackendKind;
  degraded: boolean;
  degradeReason?: string;
  profile?: string;
}

const DEFAULT_MAX_JOB_TIMEOUT_MS = 60 * 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const RUN_SCRIPT_MAX_OUTPUT_BYTES = 1024 * 1024;
const RUN_SCRIPT_RESULT_MARKER = "__PIPA_RUNSCRIPT_RESULT__:";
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

/**
 * 独立短生命周期子进程求值引导脚本：
 * - 子进程在父进程侧以空敏感环境启动（无 PIPA_* / 主密钥 / 宿主 env），物理隔离主进程内存
 * - 在执行用户代码前先锁定外层 globalThis 危险全局，再于禁用 eval/Function 代码生成的独立 node:vm 上下文中执行
 * - 仅通过 stdin/stdout JSON 管道交换入参与结果，异常或超时由父进程按进程组强杀
 */
const RUN_SCRIPT_WORKER_SOURCE = `
import fs from "node:fs";
import vm from "node:vm";

const MARKER = ${JSON.stringify(RUN_SCRIPT_RESULT_MARKER)};
const writeOut = (s) => fs.writeSync(1, s);
const exitNow = process.exit.bind(process);
const hostSetTimeout = globalThis.setTimeout.bind(globalThis);
const hostClearTimeout = globalThis.clearTimeout.bind(globalThis);
const rawStdin = fs.readFileSync(0, "utf8");

for (const key of [
  "process",
  "Bun",
  "require",
  "fetch",
  "WebSocket",
  "XMLHttpRequest",
  "Worker",
  "SharedArrayBuffer",
  "Atomics",
  "importScripts",
  "setImmediate",
  "clearImmediate",
]) {
  try {
    Object.defineProperty(globalThis, key, {
      value: undefined,
      writable: false,
      configurable: false,
    });
  } catch {
    // 不可重配置属性保持原样
  }
}

function emit(payload) {
  let encoded;
  try {
    encoded = JSON.stringify(payload);
  } catch {
    encoded = JSON.stringify({
      ok: false,
      output: "脚本返回值无法序列化为 JSON",
      logs: typeof payload.logs === "string" ? payload.logs : "",
    });
  }
  writeOut("\\n" + MARKER + encoded + "\\n");
  exitNow(0);
}

const logs = [];
try {
  const req = JSON.parse(rawStdin || "{}");
  const code = typeof req.code === "string" ? req.code : "";
  const hasInput = Boolean(req.hasInput);
  const inputJson = typeof req.inputJson === "string" ? req.inputJson : "";

  const pushLog = (line) => {
    if (logs.length < 500) logs.push(String(line));
  };
  const safeSetTimeout = (fn, ms) => {
    if (typeof fn !== "function") return 0;
    const delay = Number.isFinite(ms) ? Math.max(0, Math.min(Number(ms), 15_000)) : 0;
    return Number(hostSetTimeout(() => fn(), delay));
  };
  const safeClearTimeout = (id) => {
    hostClearTimeout(id);
  };

  const ctx = vm.createContext(
    {
      __hasInput: hasInput,
      __inputJson: inputJson,
      __pushLog: pushLog,
      __setTimeout: safeSetTimeout,
      __clearTimeout: safeClearTimeout,
    },
    { codeGeneration: { strings: false, wasm: false } },
  );

  // 在 VM 内部 Realm 构造 input / console / setTimeout，切断通过原型链触达外层 Function 构造器的通道
  vm.runInContext(\`
    const __bootPush = __pushLog;
    const __bootSetTimeout = __setTimeout;
    const __bootClearTimeout = __clearTimeout;
    const input = __hasInput ? JSON.parse(__inputJson) : undefined;
    const console = Object.freeze({
      log: (...args) => __bootPush(args.map(String).join(" ")),
      warn: (...args) => __bootPush("[warn] " + args.map(String).join(" ")),
      error: (...args) => __bootPush("[err] " + args.map(String).join(" ")),
    });
    const setTimeout = (fn, ms) => __bootSetTimeout(fn, ms);
    const clearTimeout = (id) => __bootClearTimeout(id);
    delete globalThis.__hasInput;
    delete globalThis.__inputJson;
    delete globalThis.__pushLog;
    delete globalThis.__setTimeout;
    delete globalThis.__clearTimeout;
  \`, ctx);

  const output = await vm.runInContext(
    "(async () => {\\n\\"use strict\\";\\n" + code + "\\n})()",
    ctx,
  );
  emit({ ok: true, output, logs: logs.join("\\n") });
} catch (err) {
  const msg = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
  emit({ ok: false, output: msg, logs: logs.join("\\n") });
}
`;

function escapeSbplString(p: string): string {
  return p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function collectAncestorDirs(ancestor: string, descendant: string): string[] {
  const normAnc = resolve(ancestor);
  let cur = resolve(descendant);
  if (!isInsideOrEqual(cur, normAnc)) return [];
  const out: string[] = [];
  while (cur !== normAnc) {
    const parent = dirname(cur);
    if (parent === cur) break;
    out.push(parent);
    cur = parent;
  }
  return out;
}

/** 构造 macOS sandbox-exec（Seatbelt）与 Linux bwrap 命令封装；环境缺失时按 sandboxMode 决定降级或报错 */
export function buildOsSandboxCommand(input: OsSandboxBuildInput): OsSandboxCommandSpec {
  const shellArgv = ["/bin/sh", "-c", input.cmd];
  if (input.sandboxMode === "process") {
    return { argv: shellArgv, backend: "process", degraded: false };
  }

  const writableDirs = [
    ...new Set(
      [
        input.cwd,
        input.homeDir,
        input.tmpDir,
        ...(input.extraWritableDirs ?? []),
      ]
        .filter(Boolean)
        .map((d) => resolveRealOrAbs(d)),
    ),
  ];

  if (input.platform === "darwin") {
    const bin = input.whichBin("sandbox-exec");
    if (!bin) {
      if (input.sandboxMode === "os") {
        throw new Error(
          "SANDBOX_OS_UNAVAILABLE：当前 macOS 环境未找到 sandbox-exec，且已显式要求 os 沙箱模式",
        );
      }
      return {
        argv: shellArgv,
        backend: "process",
        degraded: true,
        degradeReason: "未找到 macOS sandbox-exec，已降级为受控子进程",
      };
    }

    const macWritableDirs = [...new Set([...writableDirs, "/private/tmp", "/tmp"])];
    const writeAllowEntries = [
      `  (literal "/dev/null")`,
      `  (literal "/dev/tty")`,
      `  (literal "/dev/dtracehelper")`,
      ...macWritableDirs.map((d) => `  (subpath "${escapeSbplString(d)}")`),
    ].join("\n");

    const lines: string[] = [
      "(version 1)",
      "(allow default)",
      "(deny file-write*)",
      "(allow file-write*",
      `${writeAllowEntries})`,
    ];

    if (input.controlDataDir) {
      const ctrl = resolveRealOrAbs(input.controlDataDir);
      lines.push(`(deny file-read* file-write* (subpath "${escapeSbplString(ctrl)}"))`);
      // 若 cwd / homeDir 位于 controlDataDir/sandboxes/... 下，仅恢复目标目录及其祖先目录 metadata 遍历权限
      const allowedInsideCtrl = writableDirs.filter((d) => isInsideOrEqual(d, ctrl));
      if (allowedInsideCtrl.length > 0) {
        const ancestors = [
          ...new Set(allowedInsideCtrl.flatMap((d) => collectAncestorDirs(ctrl, d))),
        ];
        if (ancestors.length > 0) {
          lines.push(
            `(allow file-read-metadata\n${ancestors.map((a) => `  (literal "${escapeSbplString(a)}")`).join("\n")})`,
          );
        }
        lines.push(
          `(allow file-read* file-write*\n${allowedInsideCtrl.map((d) => `  (subpath "${escapeSbplString(d)}")`).join("\n")})`,
        );
      }
    }

    const profile = `${lines.join("\n")}\n`;
    return {
      argv: [bin, "-p", profile, "/bin/sh", "-c", input.cmd],
      backend: "sandbox-exec",
      degraded: false,
      profile,
    };
  }

  if (input.platform === "linux") {
    const bin = input.whichBin("bwrap");
    if (!bin) {
      if (input.sandboxMode === "os") {
        throw new Error(
          "SANDBOX_OS_UNAVAILABLE：当前 Linux 环境未找到 bwrap，且已显式要求 os 沙箱模式",
        );
      }
      return {
        argv: shellArgv,
        backend: "process",
        degraded: true,
        degradeReason: "未找到 Linux bwrap，已降级为受控子进程",
      };
    }

    const args: string[] = [
      "--die-with-parent",
      "--new-session",
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--tmpfs",
      "/tmp",
    ];
    if (input.controlDataDir) {
      const ctrl = resolveRealOrAbs(input.controlDataDir);
      args.push("--tmpfs", ctrl);
    }
    for (const dir of writableDirs) {
      if (dir === "/tmp") continue;
      args.push("--bind", dir, dir);
    }
    args.push("--chdir", input.cwd, "--", "/bin/sh", "-c", input.cmd);
    return {
      argv: [bin, ...args],
      backend: "bwrap",
      degraded: false,
    };
  }

  if (input.sandboxMode === "os") {
    throw new Error(`SANDBOX_OS_UNAVAILABLE：当前平台 ${input.platform} 尚不支持 OS 级沙箱后端`);
  }
  return {
    argv: shellArgv,
    backend: "process",
    degraded: true,
    degradeReason: `当前平台 ${input.platform} 尚不支持 OS 级沙箱，已降级为受控子进程`,
  };
}

/** 若 cwd 为 git worktree，解析其关联的 .git worktree 元数据目录以便正常 git add/commit */
function resolveGitWorktreeWritableDirs(cwd: string, controlDataDir?: string): string[] {
  const dotGit = join(cwd, ".git");
  try {
    if (!existsSync(dotGit) || !statSync(dotGit).isFile()) return [];
    const content = readFileSync(dotGit, "utf8");
    const match = content.match(/^gitdir:\s*(.+)$/m);
    if (!match?.[1]) return [];
    const rawGitDir = match[1].trim();
    const resolvedGitDir = resolveRealOrAbs(isAbsolute(rawGitDir) ? rawGitDir : resolve(cwd, rawGitDir));
    const dirs = [resolvedGitDir];
    const commonDirFile = join(resolvedGitDir, "commondir");
    if (existsSync(commonDirFile) && statSync(commonDirFile).isFile()) {
      const relCommon = readFileSync(commonDirFile, "utf8").trim();
      if (relCommon) {
        dirs.push(resolveRealOrAbs(resolve(resolvedGitDir, relCommon)));
      }
    }
    if (!controlDataDir) return [...new Set(dirs)];
    const ctrl = resolveRealOrAbs(controlDataDir);
    return [...new Set(dirs)].filter(
      (d) => !isInsideOrEqual(d, ctrl) && !isInsideOrEqual(ctrl, d),
    );
  } catch {
    return [];
  }
}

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
    // macOS 的 /usr/bin/git 包装器会尝试在沙箱外写 xcrun 缓存。
    ...(process.platform === "darwin" ? ["/Library/Developer/CommandLineTools/usr/bin"] : []),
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
  private readonly sandboxMode: SandboxMode;
  private readonly platform: NodeJS.Platform;
  private readonly whichBin: (bin: string) => string | null;
  private readonly customWhichBin: boolean;
  private bwrapRuntimeUsable: boolean | null = null;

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
    this.sandboxMode = opts.sandboxMode ?? "auto";
    this.platform = opts.platform ?? process.platform;
    this.customWhichBin = Boolean(opts.whichBin);
    this.whichBin = opts.whichBin ?? ((bin) => Bun.which(bin));
  }

  /** 检测 Linux 容器内 bwrap 是否具备 user namespace 运行权限（仅在真实默认环境首次探测并缓存） */
  private isBwrapUsable(bin: string): boolean {
    if (this.customWhichBin) return true;
    if (this.bwrapRuntimeUsable !== null) return this.bwrapRuntimeUsable;
    try {
      const probe = Bun.spawnSync([bin, "--ro-bind", "/", "/", "/bin/true"], {
        stdout: "ignore",
        stderr: "ignore",
      });
      this.bwrapRuntimeUsable = probe.exitCode === 0;
    } catch {
      this.bwrapRuntimeUsable = false;
    }
    return this.bwrapRuntimeUsable;
  }

  /** 校验目标目录不重叠控制面敏感数据目录（允许 dedicated sandboxes 根目录） */
  private assertNotControlPlaneDir(target: string): void {
    if (!this.controlDataDir) return;
    if (isInsideOrEqual(target, this.root)) return;
    if (isInsideOrEqual(target, this.controlDataDir) || isInsideOrEqual(this.controlDataDir, target)) {
      throw new Error("FORBIDDEN_WORKDIR：禁止在控制面数据目录（SQLite/主密钥）内执行命令");
    }
  }

  private async ensureAuthorizedDir(rootDir: string, subCwd?: string, existingOnly = false): Promise<string> {
    if (!isAbsolute(rootDir)) {
      throw new Error(`工作目录根路径必须是绝对路径：${rootDir}`);
    }
    const realRoot = await realpath(rootDir).catch(() => {
      throw new Error(`授权工作目录不存在或不可访问：${rootDir}`);
    });
    this.assertNotControlPlaneDir(realRoot);
    if (existingOnly) {
      // 只读检查不能由宿主代建目录，写命令也要在创建任何目录前拒绝中间软链。
      const path = resolve(realRoot, subCwd || ".");
      if (realRoot !== rootDir || !isInsideOrEqual(path, realRoot) ||
          await realpath(path).catch(() => null) !== path)
        throw new Error("工作目录越界、包含符号链接或不存在，请使用授权根内已有的目录");
      return path;
    }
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
    existingOnly = false,
  ): Promise<string> {
    if (authorizedRoot) {
      return this.ensureAuthorizedDir(authorizedRoot, subCwd, existingOnly);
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
    const timeoutMs = Math.min(Math.max(50, opts?.timeoutMs ?? 5_000), 15_000);
    await mkdir(this.root, { recursive: true });

    let payloadJson: string;
    try {
      const hasInput = input !== undefined;
      payloadJson = JSON.stringify({
        code,
        hasInput,
        inputJson: hasInput ? JSON.stringify(input) : "",
      });
    } catch {
      return { ok: false, output: "脚本入参无法序列化为 JSON", logs: "" };
    }

    const proc = Bun.spawn([process.execPath, "-e", RUN_SCRIPT_WORKER_SOURCE], {
      cwd: this.root,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      // 独立进程组，确保同步死循环或异常挂起时可通过 killProcessGroup 彻底回收
      detached: process.platform !== "win32",
      // 极简空环境：绝不继承 PIPA_MASTER_SECRET、API Key 或其他宿主敏感环境变量
      env: {
        NODE_ENV: "production",
        NO_COLOR: "1",
      },
    });

    try {
      proc.stdin.write(payloadJson);
      proc.stdin.end();
    } catch {
      // 子进程提前退出时忽略写入错误，后续读取退出结果
    }

    let timedOut = false;
    let killing: Promise<void> | null = null;
    const exited = proc.exited;

    const timer = setTimeout(() => {
      timedOut = true;
      if (!killing) {
        killing = killProcessGroup(proc.pid, { graceMs: 200, exited });
      }
    }, timeoutMs);
    timer.unref?.();

    const readStreamCapped = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let acc = "";
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          acc = appendTail(acc, decoder.decode(value, { stream: true }), RUN_SCRIPT_MAX_OUTPUT_BYTES);
        }
        acc = appendTail(acc, decoder.decode(), RUN_SCRIPT_MAX_OUTPUT_BYTES);
        return acc;
      } catch {
        return acc;
      } finally {
        reader.releaseLock();
      }
    };

    try {
      const stdoutPromise = readStreamCapped(proc.stdout);
      const stderrPromise = readStreamCapped(proc.stderr);
      await exited;
      if (killing) await killing;
      const [rawStdout, rawStderr] = await Promise.all([stdoutPromise, stderrPromise]);

      if (timedOut) {
        return {
          ok: false,
          output: `脚本执行超时（${timeoutMs}ms）`,
          logs: "",
        };
      }

      const markerIdx = rawStdout.lastIndexOf(RUN_SCRIPT_RESULT_MARKER);
      if (markerIdx !== -1) {
        const jsonPart = rawStdout.slice(markerIdx + RUN_SCRIPT_RESULT_MARKER.length).trim();
        try {
          const parsed = JSON.parse(jsonPart) as { ok?: boolean; output?: unknown; logs?: string };
          return {
            ok: Boolean(parsed.ok),
            output: parsed.output,
            logs: typeof parsed.logs === "string" ? parsed.logs : "",
          };
        } catch {
          // 回退到异常信息
        }
      }

      return {
        ok: false,
        output: rawStderr.trim() || "隔离脚本子进程异常退出",
        logs: "",
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async execContainer(
    projectId: string,
    cmd: string,
    opts?: SandboxExecOptions,
  ): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    sandboxBackend?: SandboxBackendKind;
    sandboxDegraded?: boolean;
    sandboxDegradeReason?: string;
  }> {
    const res = await this.execStreaming(projectId, cmd, {
      ...opts,
      timeoutMs: opts?.timeoutMs ?? 30_000,
      maxTimeoutMs: this.maxJobTimeoutMs,
    });
    return {
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      sandboxBackend: res.sandboxBackend,
      sandboxDegraded: res.sandboxDegraded,
      sandboxDegradeReason: res.sandboxDegradeReason,
    };
  }

  async execStreaming(
    projectId: string,
    cmd: string,
    opts?: SandboxExecStreamOptions,
  ): Promise<SandboxExecResult> {
    if (!opts?.repoRoot && !opts?.readOnly) return this.execute(projectId, cmd, opts);
    if (opts.repoRoot && !opts.authorizedRoot) throw new Error("项目命令缺少授权根");
    const homeDir = await realpath(await mkdtemp(join(tmpdir(), "pipa-shell-")));
    try {
      return await this.execute(projectId, cmd, { ...opts, homeDir });
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  }

  private async execute(projectId: string, cmd: string, opts?: SandboxExecStreamOptions): Promise<SandboxExecResult> {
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
    const protectedWorkspace = !!(opts?.repoRoot || opts?.readOnly);
    const cwd = await this.ensureProjectDir(projectId, opts?.cwd, opts?.authorizedRoot, protectedWorkspace);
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

    const effectiveMode = opts?.sandboxMode ?? this.sandboxMode;
    const effectiveWhich = (bin: string): string | null => {
      const found = this.whichBin(bin);
      if (!found) return null;
      if (bin === "bwrap" && this.platform === "linux" && !this.isBwrapUsable(found)) {
        return null;
      }
      return found;
    };
    const sandboxInput = {
      cmd,
      cwd,
      homeDir: effectiveHome,
      tmpDir: resolveRealOrAbs(tmpdir()),
      controlDataDir: this.controlDataDir,
      platform: this.platform,
      sandboxMode: effectiveMode,
      whichBin: effectiveWhich,
    };
    const sandboxSpec = protectedWorkspace
      ? buildProjectSandbox({
          ...sandboxInput, root: opts?.authorizedRoot ?? cwd, repoRoot: opts?.repoRoot,
          readOnly: opts?.readOnly, allowNetwork: opts?.allowNetwork, allowGitWrite: opts?.allowGitWrite,
        })
      : buildOsSandboxCommand({ ...sandboxInput, extraWritableDirs: resolveGitWorktreeWritableDirs(cwd, this.controlDataDir) });

    const proc = Bun.spawn(sandboxSpec.argv, {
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
        ...(protectedWorkspace ? {
          TMPDIR: effectiveHome, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1",
          GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null",
          ...(opts?.allowNetwork ? {} : { GIT_ALLOW_PROTOCOL: "" }),
        } : {}),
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
      const sandboxMeta = {
        sandboxBackend: sandboxSpec.backend,
        sandboxDegraded: sandboxSpec.degraded,
        ...(sandboxSpec.degradeReason ? { sandboxDegradeReason: sandboxSpec.degradeReason } : {}),
      };
      if (timedOut) {
        return {
          exitCode: 124,
          stdout,
          stderr: `${stderr}\n命令执行超时（${timeoutMs}ms）`.trim(),
          timedOut: true,
          durationMs,
          stdoutBytes,
          stderrBytes,
          ...sandboxMeta,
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
          ...sandboxMeta,
        };
      }
      return {
        exitCode: rawExit,
        stdout,
        stderr,
        durationMs,
        stdoutBytes,
        stderrBytes,
        ...sandboxMeta,
      };
    } finally {
      clearTimeout(timer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      opts?.signal?.removeEventListener("abort", onAbort);
    }
  }
}
