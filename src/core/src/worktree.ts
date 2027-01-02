// 确定性 Git Worktree 与任务分支隔离管理器（零新增依赖，直接调用宿主 git）
// - 从固定 baseSha 为每个可写研发任务创建独立 worktree 与分支，绝不直接写入主检出
// - 断连时探测未提交改动并留存定位信息；严格隔离控制面数据目录（SQLite / 主密钥）
import { lstatSync, realpathSync } from "node:fs";
import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ProjectRepoConfig, ProjectRepoConfigInput, ProjectRepoInspection } from "@pipa/protocol";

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

async function runGit(
  cwd: string, args: string[], { readOnly, localOnly, signal }: { readOnly?: boolean; localOnly?: boolean; signal?: AbortSignal } = {},
): Promise<GitCommandResult> {
  const timeoutMs = readOnly ? 5000 : 30_000;
  signal?.throwIfAborted();
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    signal,
    stdout: "pipe",
    stderr: "pipe",
    // 即使是部分克隆，探测也不能触发隐式拉取或刷新索引。
    env: readOnly || localOnly ? { ...gitEnv(), GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" } : gitEnv(),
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
    signal?.throwIfAborted();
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
  const path = relative(dir, target);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function localRepoRef(path: string): string {
  return `local:${basename(path).slice(0, 250)}`;
}

/** 只从已知格式重建标识。原始 remote 可能含用户名、令牌、签名参数或本机路径。 */
function originRepoRef(remote: string): string | null {
  const value = remote.trim();
  if (!value || /[\s\\]/.test(value)) return null;
  let ref: string;
  if (value.includes("://")) {
    const url = URL.parse(value);
    if (!url?.hostname || !url.pathname || !["http:", "https:", "ssh:", "git:"].includes(url.protocol)) return null;
    ref = url.host + url.pathname;
  } else {
    // scp 风格的 SSH 地址，如 git@host:org/repo.git。
    const scp = /^(?:[^@/:]+@)?([\w.-]+):\/?([^@?#:]+)(?:[?#].*)?$/.exec(value);
    if (!scp) return null;
    ref = `${scp[1]}/${scp[2]}`;
  }
  ref = ref.replace(/\/+$/, "").replace(/\.git$/i, "");
  return ref.length <= 256 && ref.includes("/") ? ref : null;
}

function repoPath(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || /[\0\r\n]/.test(value) || value.length > 1024)
    throw new Error("仓库本地路径或别名格式无效");
  const path = value.trim();
  if (path && !isAbsolute(path) && !/^[\w-]{1,64}$/.test(path))
    throw new Error("请填写 PiPa 所在机器的绝对路径或 workdirs 别名");
  return path || null;
}

/** 校验并规范化项目代码仓库配置；传入 null/undefined 表示非研发项目（无仓库） */
export function normalizeProjectRepoConfig(input: unknown): ProjectRepoConfig | null {
  if (input === null || input === undefined) return null;
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new Error("项目仓库配置必须是对象");
  }
  const raw = input as Record<string, unknown>;
  const optStr = (value: unknown, label: string, maxLen = 512): string | null => {
    if (value === undefined || value === null || value === "") return null;
    if (typeof value !== "string" || value.includes("\0") || value.length > maxLen) {
      throw new Error(`${label} 格式无效`);
    }
    return value.trim() || null;
  };
  const localPath = repoPath(raw.localPath);
  let repoRef = optStr(raw.repoRef, "仓库标识", 256) ?? (localPath && localRepoRef(localPath));
  if (!repoRef) throw new Error("请填写本地代码目录或仓库标识。解除绑定请使用「清除绑定」。");
  // 手工粘贴的带认证地址也不能原样写入项目、幂等回执或角色提示词。
  if (repoRef.includes("://") && /[@?#]/.test(repoRef)) {
    repoRef = originRepoRef(repoRef);
    if (!repoRef) throw new Error("请使用不含凭据和查询参数的仓库标识");
  }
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
export async function readDeliveryHead(worktreePath: string, branch: string, expected?: string, signal?: AbortSignal): Promise<string> {
  const options = { localOnly: true, signal };
  const [top, ref, status] = await Promise.all([
    runGit(worktreePath, ["rev-parse", "--show-toplevel", "--verify", "HEAD^{commit}"], options),
    runGit(worktreePath, ["symbolic-ref", "--quiet", "HEAD"], options),
    runGit(worktreePath, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"], options),
  ]).catch(() => {
    signal?.throwIfAborted();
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

// 末级目录尚不存在时也必须展开已有祖先的软链，再检查与控制面和主仓库的边界。
export function canonicalRepoPath(path: string): string {
  const missing: string[] = [];
  let current = resolve(path);
  while (!lstatSync(current, { throwIfNoEntry: false })) {
    missing.unshift(basename(current));
    current = dirname(current);
  }
  return join(realpathSync.native(current), ...missing);
}

// 兼顾大小写不敏感、忽略尾点或不可见字符的文件系统。
export function isGitMetadata(part: string) {
  return part.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .replace(/[. ]+$/g, "").toLowerCase() === ".git";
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

  private assertIsolatedPath(target: string, managedWorktree = false): void {
    if (!this.controlDataDir) return;
    if (managedWorktree && isInsideOrEqual(target, this.sandboxRoot)) return;
    if (isInsideOrEqual(target, this.controlDataDir) || isInsideOrEqual(this.controlDataDir, target)) {
      throw new Error("FORBIDDEN_WORKTREE_PATH：仓库或工作树不得与控制面数据目录重叠，请将 PIPA_DATA_DIR 与代码仓库分开放置");
    }
  }

  private taskRoot(config: ProjectRepoConfig, projectId: string, repoTools: boolean) {
    if (config.worktreeRoot) return config.worktreeRoot;
    const project = sanitizeSegment(projectId);
    // 旧命令沙箱允许托管在 data/sandboxes。文件工具没有此例外，独立使用数据目录的同级目录。
    if (repoTools && this.controlDataDir && isInsideOrEqual(canonicalRepoPath(this.sandboxRoot), this.controlDataDir))
      return join(this.controlDataDir + "-worktrees", project);
    return join(this.sandboxRoot, project, "worktrees");
  }

  private localPath(candidate: string): string | null {
    return isAbsolute(candidate) ? candidate : this.workdirAliases[candidate] ?? null;
  }

  hasLocalRepoPath(input: unknown): boolean {
    const candidate = repoPath(input);
    return !!candidate && !!this.localPath(candidate);
  }

  /** 只比较登记的目录和解析后的仓库根，不能对模型给出的任意路径做 Git 探测或自动授权子目录。 */
  async matchesProjectDir(input: string, config: ProjectRepoConfig, repoRoot: string): Promise<boolean> {
    if (input === config.localPath || input === repoRoot) return true;
    const requested = this.localPath(input);
    if (!requested) return false;
    const target = await realpath(requested).catch(() => null);
    if (!target) return false;
    if (target === repoRoot) return true;
    const registered = config.localPath && this.localPath(config.localPath);
    return !!registered && target === await realpath(registered).catch(() => null);
  }

  /** 探测、保存和派工都重新核对真实目录，防止软链接或仓库根目录跨越控制面边界。 */
  private async locateRepo(rawPath: string, signal?: AbortSignal) {
    const real = await realpath(rawPath).catch(() => null);
    if (!real) return { exists: false, resolvedPath: null, error: "本地代码目录不存在或不可访问" };
    this.assertIsolatedPath(real);
    if (!(await stat(real).catch(() => null))?.isDirectory())
      return { exists: true, resolvedPath: null, error: "本地代码目录必须是文件夹" };
    const check = await runGit(real, [
      "rev-parse", "--show-toplevel", "--absolute-git-dir", "--path-format=absolute", "--git-common-dir",
    ], { readOnly: true, signal });
    if (check.exitCode === 124)
      return { exists: true, resolvedPath: real, error: "Git 检测超时，请检查目录后重试" };
    const paths = check.stdout.trimEnd().split(/\r?\n/);
    if (check.exitCode !== 0 || paths.length !== 3 || !paths.every(isAbsolute))
      return { exists: true, resolvedPath: real, error: "指定目录不是有效的 Git 仓库，请检查路径与访问权限" };
    // 已关联的 worktree 可以把 Git 元数据放在检出目录之外。
    const roots = await Promise.all(paths.map(path => realpath(path)));
    for (const path of roots) this.assertIsolatedPath(path);
    return { exists: true, resolvedPath: roots[0]! };
  }

  async inspectRepo(input?: unknown, signal?: AbortSignal): Promise<Omit<ProjectRepoInspection, "availableRunners">> {
    const result: Omit<ProjectRepoInspection, "availableRunners"> = {
      resolvedPath: null, exists: false, isGitRepo: false, suggestedRepoRef: null,
      currentBranch: null, headSha: null, availableWorkdirs: Object.keys(this.workdirAliases),
    };
    const candidate = repoPath(input);
    if (!candidate) return result;
    const path = this.localPath(candidate);
    if (!path) return {
      ...result, suggestedRepoRef: localRepoRef(candidate),
      error: "本机未登记此 workdirs 别名，无法检测。远端 Runner 的别名可以直接保存。",
    };
    try {
      const repo = await this.locateRepo(path, signal);
      if (repo.error || !repo.resolvedPath) return { ...result, ...repo };
      const root = repo.resolvedPath;
      // 不调用 git status，避免扫描工作区、执行文件过滤器或读取代码。
      const options = { readOnly: true, signal };
      const [origin, branch, head] = await Promise.all([
        runGit(root, ["remote", "get-url", "origin"], options),
        runGit(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], options),
        runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"], options),
      ]);
      if ([origin, branch, head].some(r => r.exitCode === 124))
        return { ...result, ...repo, error: "Git 检测超时，请检查目录后重试" };
      const ref = origin.exitCode === 0 ? originRepoRef(origin.stdout) : null;
      return {
        ...result, ...repo, isGitRepo: true,
        suggestedRepoRef: ref ?? localRepoRef(isAbsolute(candidate) ? root : candidate),
        currentBranch: branch.exitCode === 0 ? branch.stdout.trim() : null,
        headSha: head.exitCode === 0 ? head.stdout.trim() : null,
      };
    } catch (err) {
      signal?.throwIfAborted();
      // 不把底层 Git 错误中的远端地址、路径或配置内容带回 RPC。
      const error = err instanceof Error && err.message.startsWith("FORBIDDEN_WORKTREE_PATH")
        ? err.message : "无法检测本地仓库，请检查 Git 安装、目录和访问权限";
      return { ...result, error };
    }
  }

  async prepareProjectRepoConfig(input: ProjectRepoConfigInput | null | undefined): Promise<ProjectRepoConfig | null> {
    const config = normalizeProjectRepoConfig(input);
    if (!config || !this.hasLocalRepoPath(config.localPath)) return config;
    const repo = await this.inspectRepo(config.localPath);
    if (repo.error) throw new Error(repo.error);
    return {
      ...config,
      repoRef: input?.repoRef?.trim() ? config.repoRef : repo.suggestedRepoRef ?? config.repoRef,
      defaultBranch: config.defaultBranch ?? repo.currentBranch,
    };
  }

  /** 远端 Runner 的别名在本机没有对应路径。 */
  async resolveLocalRepoRoot(repoConfig: ProjectRepoConfig, signal?: AbortSignal): Promise<string | null> {
    const candidate = repoPath(repoConfig.localPath);
    const path = candidate && this.localPath(candidate);
    if (!path) return null;
    const repo = await this.locateRepo(path, signal);
    if (repo.error) throw new Error(repo.error);
    return repo.resolvedPath;
  }

  /** 重派与恢复都要向当前登记的主仓库核实归属，单看目录中的 .git 文件无法区分同名分支。 */
  async assertRepoToolWorktree(repoRoot: string, path: string, taskId: string, signal?: AbortSignal) {
    const unsafe = () => new Error("FORBIDDEN_WORKTREE_PATH：无法核实项目仓库与隔离工作树的任务归属");
    const real = canonicalRepoPath(path);
    this.assertIsolatedPath(real);
    if (real !== path || real.split(sep).some(isGitMetadata) ||
        isInsideOrEqual(real, repoRoot) || isInsideOrEqual(repoRoot, real) ||
        !lstatSync(join(real, ".git"), { throwIfNoEntry: false })?.isFile()) throw unsafe();
    const registered = await runGit(repoRoot, ["worktree", "list", "--porcelain", "-z"], { readOnly: true, signal });
    const branch = `branch refs/heads/pipa/task-${sanitizeSegment(taskId)}`;
    if (registered.exitCode || !registered.stdout.split("\0\0").some(row => {
      const fields = row.split("\0");
      return fields[0] === `worktree ${real}` && fields.includes(branch);
    })) throw unsafe();
  }

  async rollbackTaskWorktree(input: {
    projectId: string; taskId: string; repoConfig: ProjectRepoConfig; worktreePath: string;
    branch: string; rollbackRef: string; backupRef: string; signal?: AbortSignal;
    beforeReset: (fromSha: string) => void;
  }) {
    const { projectId, taskId, repoConfig, worktreePath, branch, rollbackRef, backupRef, signal } = input;
    const unsafe = () => new Error("ROLLBACK_UNSAFE：无法核实任务分支、固定基线或隔离工作树的归属，请检查现场");
    const task = sanitizeSegment(taskId);
    const root = await this.resolveLocalRepoRoot(repoConfig, signal);
    if (!root || branch !== `pipa/task-${task}` || repoConfig.defaultBranch === branch ||
        repoConfig.defaultBranch === `refs/heads/${branch}` || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(rollbackRef) ||
        !/^refs\/pipa\/rollbacks\/[A-Z0-9]+$/.test(backupRef)) throw unsafe();
    const expectedRoots = [false, true].map(native => this.taskRoot(repoConfig, projectId, native));
    const dir = await realpath(worktreePath).catch(() => null);
    if (!dir || dir !== worktreePath || !expectedRoots.some(parent => dir === join(resolveRealOrAbs(parent), task)) ||
        isInsideOrEqual(dir, root) || isInsideOrEqual(root, dir) ||
        !(await lstat(join(dir, ".git")).catch(() => null))?.isFile()) throw unsafe();
    this.assertIsolatedPath(dir, true);

    const git = async (cwd: string, args: string[], write = false) => {
      const result = await runGit(cwd, ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", ...args],
        { readOnly: !write, localOnly: true, signal });
      if (result.exitCode) {
        if (!write) throw unsafe();
        throw new Error("ROLLBACK_UNSAFE：Git 操作失败，请核实任务分支和未提交改动后再试");
      }
      return result.stdout.trimEnd();
    };
    const ref = `refs/heads/${branch}`;
    const [common, identity, registered, actualRef, fromSha, base] = await Promise.all([
      git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
      git(dir, ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--path-format=absolute", "--git-common-dir"]),
      git(root, ["worktree", "list", "--porcelain", "-z"]),
      git(dir, ["symbolic-ref", "--quiet", "HEAD"]),
      git(dir, ["rev-parse", "--verify", "HEAD^{commit}"]),
      git(dir, ["rev-parse", "--verify", `${rollbackRef}^{commit}`]),
    ]);
    const [top, admin, parent] = identity.split(/\r?\n/);
    const owners = registered.split("\0\0").map(line => line.split("\0")).filter(fields => fields.includes(`branch ${ref}`));
    // 仅属主仓库登记的唯一附属检出可写。主检出、切分支、伪造 .git 或跨库挂接都拒绝。
    if (actualRef !== ref || top !== dir || parent !== common || !admin || dirname(admin) !== join(common, "worktrees") ||
        await realpath(admin).catch(() => null) !== admin || base !== rollbackRef || owners.length !== 1 ||
        owners[0]?.[0] !== `worktree ${dir}` || !owners[0].includes(`HEAD ${fromSha}`)) throw unsafe();
    // read-tree 只重置索引和文件，不能残留合并或变基状态影响下次提交。
    for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"]) {
      const active = await lstat(join(admin, name)).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw unsafe();
        return null;
      });
      if (active) throw new Error("ROLLBACK_UNSAFE：请先在任务工作树结束或中止当前 Git 操作");
    }
    const target = [`--git-dir=${admin}`, `--work-tree=${dir}`];
    await git(dir, [...target, "update-ref", "--no-deref", backupRef, fromSha, ""], true);
    signal?.throwIfAborted();
    input.beforeReset(fromSha);
    // 显式 CAS 任务引用，绝不通过可切换的 HEAD 移动其他分支。清理保留忽略项和嵌套仓库。
    await git(dir, [...target, "update-ref", "--no-deref", ref, rollbackRef, fromSha], true);
    await git(dir, [...target, "read-tree", "--reset", "-u", "--no-recurse-submodules", rollbackRef], true);
    await git(dir, [...target, "clean", "-fd", "--", "."], true);
    await readDeliveryHead(dir, branch, rollbackRef, signal);
    return fromSha;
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
    repoTools?: boolean;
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
    const safeTask = sanitizeSegment(taskId);
    const rootDir = canonicalRepoPath(this.taskRoot(repoConfig, projectId, !!input.repoTools));
    this.assertIsolatedPath(rootDir, !input.repoTools);
    const worktreePath = existing?.worktreePath ? resolve(existing.worktreePath) : join(rootDir, safeTask);
    const actual = canonicalRepoPath(worktreePath);
    this.assertIsolatedPath(actual, !input.repoTools);
    if (input.repoTools && (actual.split(sep).some(isGitMetadata) || actual !== worktreePath ||
        actual !== join(rootDir, safeTask) || branch !== `pipa/task-${safeTask}`))
      throw new Error("FORBIDDEN_WORKTREE_PATH：无法核实隔离工作树的任务归属");
    if (isInsideOrEqual(actual, repoRoot) || isInsideOrEqual(repoRoot, actual)) {
      throw new Error("FORBIDDEN_WORKTREE_PATH：独立 worktree 不得创建在主仓库工作目录内部");
    }

    // 3. 若既有 worktree 已存在且有效，直接复用（保留未提交现场供重跑或续写）
    if (input.repoTools && lstatSync(worktreePath, { throwIfNoEntry: false }))
      await this.assertRepoToolWorktree(repoRoot, worktreePath, taskId);
    const existingState = await inspectWorktreeState(worktreePath);
    if (existingState.exists && existingState.isGitWorktree) {
      if (input.repoTools && existingState.branch !== branch)
        throw new Error("FORBIDDEN_WORKTREE_PATH：已有目录不是该任务的独立工作树");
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
