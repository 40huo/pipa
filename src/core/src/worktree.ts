// 确定性 Git Worktree 与任务分支隔离管理器（零新增依赖，直接调用宿主 git）
// - 从固定 baseSha 为每个可写研发任务创建独立 worktree 与分支，绝不直接写入主检出
// - 断连时探测未提交改动并留存定位信息；严格隔离控制面数据目录（SQLite / 主密钥）
import { realpathSync } from "node:fs";
import { mkdir, realpath, stat } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import type { ProjectRepoConfig } from "@pipa/protocol";

export interface GitCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function gitEnv(): Record<string, string> {
  const path = [
    dirname(process.execPath),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ].join(delimiter);
  return {
    PATH: path,
    LANG: "en_US.UTF-8",
    GIT_TERMINAL_PROMPT: "0",
  };
}

async function runGit(cwd: string, args: string[], timeoutMs = 30_000): Promise<GitCommandResult> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: gitEnv(),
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
      return { exitCode: 124, stdout, stderr: `${stderr}\ngit 命令超时（${timeoutMs}ms）`.trim() };
    }
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

function sanitizeSegment(input: string): string {
  const clean = input.replace(/[^a-zA-Z0-9_-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return clean || "task";
}

function isInsideOrEqual(target: string, dir: string): boolean {
  const normDir = resolve(dir);
  const normTarget = resolve(target);
  return normTarget === normDir || normTarget.startsWith(`${normDir}/`);
}

/** 校验并规范化项目代码仓库配置；传入 null/undefined 表示非研发项目（无仓库） */
export function normalizeProjectRepoConfig(input: unknown): ProjectRepoConfig | null {
  if (input === null || input === undefined) return null;
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new Error("项目仓库配置必须是对象");
  }
  const raw = input as Record<string, unknown>;
  const repoRef = typeof raw.repoRef === "string" ? raw.repoRef.trim() : "";
  if (!repoRef || repoRef.includes("\0") || repoRef.length > 256) {
    throw new Error("项目仓库标识 repoRef 必填且不能超过 256 字符");
  }
  const optStr = (value: unknown, label: string, maxLen = 512): string | null => {
    if (value === undefined || value === null || value === "") return null;
    if (typeof value !== "string" || value.includes("\0") || value.length > maxLen) {
      throw new Error(`${label} 格式无效`);
    }
    return value.trim() || null;
  };
  const localPath = optStr(raw.localPath, "仓库本地路径/别名", 1024);
  const defaultBranch = optStr(raw.defaultBranch, "默认基线分支", 200);
  const defaultBaseSha = optStr(raw.defaultBaseSha, "默认基线 SHA", 64);
  if (defaultBaseSha && !/^[0-9a-fA-F]{7,40}$/.test(defaultBaseSha)) {
    throw new Error("默认基线 SHA 必须是 7-40 位十六进制提交哈希");
  }
  const worktreeRoot = optStr(raw.worktreeRoot, "worktree 根目录", 1024);
  if (worktreeRoot && !isAbsolute(worktreeRoot)) {
    throw new Error("worktreeRoot 必须是绝对路径");
  }
  let trustedRunners: string[] | undefined;
  if (raw.trustedRunners !== undefined && raw.trustedRunners !== null) {
    if (!Array.isArray(raw.trustedRunners)) {
      throw new Error("trustedRunners 必须是字符串数组");
    }
    trustedRunners = [
      ...new Set(
        raw.trustedRunners.map((item) => {
          if (typeof item !== "string" || !/^(server|[\w-]{1,64})$/.test(item.trim())) {
            throw new Error(`无效的受信 Runner 标识：${String(item)}`);
          }
          return item.trim();
        }),
      ),
    ];
  }
  return {
    repoRef,
    localPath,
    defaultBranch,
    defaultBaseSha,
    ...(trustedRunners !== undefined ? { trustedRunners } : {}),
    worktreeRoot,
  };
}

/** 校验执行节点是否在项目受信 Runner 白名单内（未配置列表时默认允许） */
export function assertTrustedRunner(
  repoConfig: ProjectRepoConfig | null | undefined,
  nodeId: string,
): void {
  const list = repoConfig?.trustedRunners;
  if (!list || list.length === 0) return;
  if (!list.includes(nodeId)) {
    throw new Error(`UNTRUSTED_RUNNER：项目未授权执行节点 ${nodeId}（受信列表：${list.join(", ")}）`);
  }
}

export interface WorktreeStateSnapshot {
  exists: boolean;
  isGitWorktree: boolean;
  branch: string | null;
  headSha: string | null;
  dirty: boolean;
  dirtyFiles: string[];
}

/** 探测指定目录当前 Git 分支、HEAD SHA 与未提交改动（断连保留现场与对账用） */
export async function inspectWorktreeState(worktreePath: string): Promise<WorktreeStateSnapshot> {
  const exists = await stat(worktreePath).then(
    (s) => s.isDirectory(),
    () => false,
  );
  if (!exists) {
    return { exists: false, isGitWorktree: false, branch: null, headSha: null, dirty: false, dirtyFiles: [] };
  }
  const top = await runGit(worktreePath, ["rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0) {
    return { exists: true, isGitWorktree: false, branch: null, headSha: null, dirty: false, dirtyFiles: [] };
  }
  const [branchRes, headRes, statusRes] = await Promise.all([
    runGit(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]),
    runGit(worktreePath, ["rev-parse", "HEAD"]),
    runGit(worktreePath, ["status", "--porcelain"]),
  ]);
  const dirtyFiles = statusRes.exitCode === 0
    ? statusRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .filter(Boolean)
    : [];
  const rawBranch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : "";
  return {
    exists: true,
    isGitWorktree: true,
    branch: rawBranch && rawBranch !== "HEAD" ? rawBranch : null,
    headSha: headRes.exitCode === 0 ? headRes.stdout.trim() : null,
    dirty: dirtyFiles.length > 0,
    dirtyFiles,
  };
}

/** 取证必须能确认目录、分支、提交和干净状态，不能沿用断连快照的容错默认值。 */
export async function readDeliveryHead(worktreePath: string, branch: string, expected?: string): Promise<string> {
  const [top, ref, status] = await Promise.all([
    runGit(worktreePath, ["rev-parse", "--show-toplevel", "--verify", "HEAD^{commit}"]),
    runGit(worktreePath, ["symbolic-ref", "--quiet", "HEAD"]),
    runGit(worktreePath, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"]),
  ]).catch(() => {
    throw new Error("CHECK_REQUIRED：无法访问任务工作树或启动 Git，请检查目录和执行权限");
  });
  const [root, sha] = top.stdout.trim().split(/\r?\n/);
  if (top.exitCode || !root || !sha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) ||
      resolve(root) !== resolve(worktreePath) || ref.exitCode || ref.stdout.trim() !== `refs/heads/${branch}`)
    throw new Error("CHECK_REQUIRED：无法核实任务工作树的分支或 HEAD，请检查仓库后重新交付");
  if (status.exitCode || status.stdout)
    throw new Error("CHECK_REQUIRED：工作树未提交、冲突未解决或无法核实，请提交干净版本后重新交付并检查");
  if (expected !== undefined && sha !== expected)
    throw new Error(`CHECK_REQUIRED：工作树 HEAD 已变更（${expected} → ${sha}），请重新交付并检查新提交`);
  return sha;
}

export interface PreparedTaskWorktree {
  repoRef: string;
  repoRoot: string | null;
  worktreePath: string | null;
  branch: string;
  baseSha: string | null;
  reused: boolean;
}

export interface GitWorktreeManagerOptions {
  /** 默认托管 worktree 的沙箱根目录（如 <PIPA_DATA_DIR>/sandboxes） */
  sandboxRoot: string;
  /** 可选控制面数据目录（禁止将工作树放进 SQLite/主密钥/pi 目录） */
  controlDataDir?: string;
  /** 可选 ACP/Runner 工作目录别名映射（alias -> absPath） */
  workdirAliases?: Record<string, string>;
}

function resolveRealOrAbs(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export class GitWorktreeManager {
  private readonly sandboxRoot: string;
  private readonly controlDataDir?: string;
  private readonly workdirAliases: Record<string, string>;

  constructor(opts: GitWorktreeManagerOptions) {
    this.sandboxRoot = resolveRealOrAbs(opts.sandboxRoot);
    this.controlDataDir = opts.controlDataDir ? resolveRealOrAbs(opts.controlDataDir) : undefined;
    this.workdirAliases = Object.create(null);
    if (opts.workdirAliases) {
      for (const [k, v] of Object.entries(opts.workdirAliases)) {
        if (/^[\w-]{1,64}$/.test(k) && isAbsolute(v)) {
          this.workdirAliases[k] = resolveRealOrAbs(v);
        }
      }
    }
  }

  private assertIsolatedPath(target: string): void {
    if (!this.controlDataDir) return;
    if (isInsideOrEqual(target, this.sandboxRoot)) return;
    if (isInsideOrEqual(target, this.controlDataDir) || isInsideOrEqual(this.controlDataDir, target)) {
      throw new Error("FORBIDDEN_WORKTREE_PATH：工作树路径不得与控制面数据目录（SQLite/主密钥）重叠");
    }
  }

  /** 将项目 repoConfig 中的 localPath 解析为本机可读的 Git 仓库根目录；远端节点别名返回 null */
  async resolveLocalRepoRoot(repoConfig: ProjectRepoConfig): Promise<string | null> {
    const candidate = repoConfig.localPath?.trim();
    if (!candidate) return null;
    const rawPath = isAbsolute(candidate)
      ? candidate
      : Object.hasOwn(this.workdirAliases, candidate)
        ? this.workdirAliases[candidate]!
        : null;
    if (!rawPath) return null;
    const real = await realpath(rawPath).catch(() => {
      throw new Error(`项目仓库路径不存在或不可访问：${rawPath}`);
    });
    this.assertIsolatedPath(real);
    const check = await runGit(real, ["rev-parse", "--show-toplevel"]);
    if (check.exitCode !== 0) {
      throw new Error(`指定路径不是有效的 Git 仓库：${real}`);
    }
    const toplevel = await realpath(check.stdout.trim()).catch(() => resolve(check.stdout.trim()));
    this.assertIsolatedPath(toplevel);
    return toplevel;
  }

  /**
   * 为指定可写任务准备独立 git worktree 与任务分支：
   * - 若任务已记录 baseSha / branch / worktreePath，则优先复用既有工作树与固定基线
   * - 否则从固定 baseSha 创建全新 worktree（绝不污染主检出）
   */
  async ensureTaskWorktree(input: {
    projectId: string;
    taskId: string;
    repoConfig: ProjectRepoConfig;
    existing?: {
      repoRef?: string | null;
      worktreePath?: string | null;
      branch?: string | null;
      baseSha?: string | null;
    };
  }): Promise<PreparedTaskWorktree> {
    const { projectId, taskId, repoConfig, existing } = input;
    const repoRef = existing?.repoRef || repoConfig.repoRef;
    const branch = existing?.branch || `pipa/task-${sanitizeSegment(taskId)}`;
    const repoRoot = await this.resolveLocalRepoRoot(repoConfig);
    if (!repoRoot) {
      // 远端节点或仅声明仓库标识的项目：只记录元数据，由对应节点使用别名隔离
      return {
        repoRef,
        repoRoot: null,
        worktreePath: existing?.worktreePath ?? null,
        branch,
        baseSha: existing?.baseSha ?? repoConfig.defaultBaseSha ?? null,
        reused: Boolean(existing?.worktreePath),
      };
    }

    // 1. 解析并锁定固定 commit SHA
    const baseRef = existing?.baseSha || repoConfig.defaultBaseSha || repoConfig.defaultBranch || "HEAD";
    const revRes = await runGit(repoRoot, ["rev-parse", "--verify", `${baseRef}^{commit}`]);
    if (revRes.exitCode !== 0) {
      throw new Error(`无法解析仓库基线提交 ${baseRef}：${revRes.stderr.trim() || "提交不存在"}`);
    }
    const baseSha = revRes.stdout.trim();

    // 2. 计算隔离 worktree 目录并检查不重叠控制面
    const safeProject = sanitizeSegment(projectId);
    const safeTask = sanitizeSegment(taskId);
    const rootDir = resolve(repoConfig.worktreeRoot || join(this.sandboxRoot, safeProject, "worktrees"));
    this.assertIsolatedPath(rootDir);
    const worktreePath = existing?.worktreePath ? resolve(existing.worktreePath) : join(rootDir, safeTask);
    this.assertIsolatedPath(worktreePath);
    if (isInsideOrEqual(worktreePath, repoRoot)) {
      throw new Error("FORBIDDEN_WORKTREE_PATH：独立 worktree 不得创建在主仓库工作目录内部");
    }

    // 3. 若既有 worktree 已存在且有效，直接复用（保留未提交现场供重跑或续写）
    const existingState = await inspectWorktreeState(worktreePath);
    if (existingState.exists && existingState.isGitWorktree) {
      return { repoRef, repoRoot, worktreePath, branch: existingState.branch ?? branch, baseSha, reused: true };
    }

    await mkdir(dirname(worktreePath), { recursive: true });
    // 4. 若分支尚不存在，从固定 baseSha 创建；若分支已存在，挂接该分支避免覆盖历史提交
    const branchExists = (await runGit(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).exitCode === 0;
    const addArgs = branchExists
      ? ["worktree", "add", worktreePath, branch]
      : ["worktree", "add", "-b", branch, worktreePath, baseSha];
    const addRes = await runGit(repoRoot, addArgs);
    if (addRes.exitCode !== 0) {
      throw new Error(`创建独立 git worktree 失败：${addRes.stderr.trim() || addRes.stdout.trim()}`);
    }
    const realWorktree = await realpath(worktreePath).catch(() => worktreePath);
    return { repoRef, repoRoot, worktreePath: realWorktree, branch, baseSha, reused: false };
  }
}
