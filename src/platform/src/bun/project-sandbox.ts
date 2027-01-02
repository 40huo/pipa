import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { SandboxExecOptions } from "../types.ts";
import type { OsSandboxBuildInput, OsSandboxCommandSpec } from "./sandbox.ts";

type ProjectSandbox = OsSandboxBuildInput & Pick<SandboxExecOptions,
  "repoRoot" | "readOnly" | "allowNetwork" | "allowGitWrite"> & { root: string };

function inside(path: string, root: string) {
  return path === root || path.startsWith(root + "/");
}

function gitDir(root: string) {
  const marker = join(root, ".git");
  const stat = lstatSync(marker);
  if (stat.isDirectory()) return marker;
  if (!stat.isFile() || stat.size > 4096) throw new Error("工作树 Git 标记无效");
  const match = /^gitdir: (.+)$/.exec(readFileSync(marker, "utf8").trim());
  if (!match) throw new Error("工作树 Git 标记无效");
  return realpathSync(resolve(root, match[1]!));
}

function commonDir(admin: string) {
  const path = join(admin, "commondir");
  return existsSync(path) ? realpathSync(resolve(admin, readFileSync(path, "utf8").trim())) : admin;
}

// 工作树的 .git 是可变文件。不能把其中的任意目录或整个共享 .git 加进可写区。
function gitAccess(input: ProjectSandbox) {
  const { root, repoRoot } = input;
  if (!repoRoot) return { read: [], write: [] };
  const admin = gitDir(root);
  const common = commonDir(admin);
  if (root === repoRoot) {
    if (!input.readOnly) throw new Error("项目主仓库只允许只读检查");
    return { read: [common], write: [] };
  }
  if (common !== commonDir(gitDir(repoRoot)) || dirname(admin) !== join(common, "worktrees") ||
      realpathSync(join(admin, "gitdir")) !== join(admin, "gitdir") ||
      readFileSync(join(admin, "gitdir"), "utf8").trim() !== join(root, ".git"))
    throw new Error("隔离工作树与项目仓库不匹配，请核实任务归属");
  if (input.readOnly || !input.allowGitWrite) return { read: [common], write: [] };
  const head = join(admin, "HEAD");
  if (realpathSync(head) !== head || readFileSync(head, "utf8").trim() !== `ref: refs/heads/pipa/task-${basename(root)}`)
    throw new Error("当前分支不属于本任务，拒绝写入 Git 元数据");
  const write = [admin, join(common, "objects"), join(common, "refs/heads/pipa"), join(common, "logs/refs/heads/pipa")]
    .filter(path => existsSync(path) && realpathSync(path) === path);
  return { read: [common], write };
}

/** 项目代码是可执行输入。只读检查和免审批研发脚本都必须由 OS 强制限制，缺少后端时不启动。 */
export function buildProjectSandbox(input: ProjectSandbox): OsSandboxCommandSpec {
  const { cmd, cwd, root, homeDir, controlDataDir, platform } = input;
  if (root === "/" || realpathSync(root) !== root || !inside(cwd, root) || realpathSync(cwd) !== cwd ||
      !lstatSync(cwd).isDirectory()) throw new Error("工作目录越界或授权根已变更");
  const git = gitAccess(input);
  const read = [root, ...git.read, homeDir];
  const write = input.readOnly ? [homeDir] : [homeDir, root, ...git.write];
  // 旧版命令工作树允许放在控制面的 sandboxes 子树内，只能单独开放宿主核验过的根。
  if (controlDataDir && read.some(path =>
    inside(controlDataDir, path) || (inside(path, controlDataDir) && path !== root)))
    throw new Error("禁止访问控制面数据目录");
  const sh = ["/bin/sh", "-c", cmd];
  const tools = ["/bin", "/usr", "/opt/homebrew", dirname(process.execPath)];
  const mac = platform === "darwin" && input.whichBin("sandbox-exec");
  if (mac) {
    const subpath = (path: string) => `(subpath ${JSON.stringify(path)})`;
    const readable = new Set([...read, ...tools, "/System", "/Library/Developer", "/Applications/Xcode.app",
      "/private/etc", "/private/var/db", "/dev"]);
    // dyld 启动需要根目录，getcwd 还需逐级访问父目录，不能因此开放整棵父目录树。
    const ancestors: string[] = [];
    for (let path = dirname(root); ; path = dirname(path)) {
      ancestors.push(`(literal ${JSON.stringify(path)})`);
      if (path === "/") break;
    }
    const profile = [
      "(version 1)", "(allow default)", "(deny file-read-data file-write*)",
      ...(!input.allowNetwork ? ["(deny network*)"] : []),
      `(allow file-read-data ${[...readable].map(subpath).join(" ")})`,
      ...(controlDataDir ? [`(deny file-read* file-write* ${subpath(controlDataDir)})`] : []),
      '(allow file-read-data (literal "/"))',
      `(allow file-read-metadata ${ancestors.join(" ")})`,
      ...(controlDataDir && inside(root, controlDataDir) ? [`(allow file-read* ${subpath(root)})`] : []),
      `(allow file-write* (literal "/dev/null") ${write.map(subpath).join(" ")})`,
      `(deny file-write* ${subpath(join(root, ".git"))})`,
    ].join("\n");
    return { argv: [mac, "-p", profile, ...sh], backend: "sandbox-exec", degraded: false, profile };
  }
  const linux = platform === "linux" && input.whichBin("bwrap");
  if (linux) {
    const argv = [linux, "--die-with-parent", "--new-session", "--unshare-pid", "--dev", "/dev", "--proc", "/proc",
      "--tmpfs", "/tmp"];
    if (!input.allowNetwork) argv.push("--unshare-net");
    // 仅映射工具链与本次授权目录。宿主的家目录和 /tmp 下的相邻项目默认不可见。
    const system = new Set([...tools, "/lib", "/lib64", "/etc"]);
    for (const path of system) if (existsSync(path)) argv.push("--ro-bind", path, path);
    if (controlDataDir && [...system].some(path => inside(controlDataDir, path))) argv.push("--tmpfs", controlDataDir);
    for (const path of read) if (!write.includes(path) && !inside(path, root + "/.git")) argv.push("--ro-bind", path, path);
    for (const path of write) argv.push("--bind", path, path);
    if (!input.readOnly && input.repoRoot) argv.push("--ro-bind", join(root, ".git"), join(root, ".git"));
    argv.push("--chdir", cwd, "--", ...sh);
    return { argv, backend: "bwrap", degraded: false };
  }
  throw new Error("SANDBOX_OS_UNAVAILABLE：项目命令需要可用的 sandbox-exec 或 bwrap，未执行命令");
}
