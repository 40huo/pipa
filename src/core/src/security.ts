// 物理安全底线：Bearer 常量时间鉴权、域名白名单凭证注入代理（密钥永不进 Prompt/黑板/沙箱）、纵深命令 DENY 校验
import type { SecretProxy } from "@pipa/platform";

/** 常量时间字符串比对，防止时序侧信道攻击 */
export function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ba = enc.encode(a);
  const bb = enc.encode(b);
  const len = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

/** 校验 Authorization: Bearer <token>；未配置 masterSecret 时仅用于本地开发测试放行 */
export function verifyBearerAuth(authHeader: string | null | undefined, masterSecret?: string): boolean {
  if (!masterSecret) return true;
  if (!authHeader) return false;
  const prefix = "Bearer ";
  if (!authHeader.startsWith(prefix)) return false;
  const token = authHeader.slice(prefix.length).trim();
  if (!token) return false;
  return constantTimeEqual(token, masterSecret);
}

export interface SecretRule {
  /** 凭证别名，模型只看到 alias，永远看不到 secret */
  alias: string;
  /** 允许注入该凭证的域名白名单（精确域名或 *.example.com） */
  allowedDomains: string[];
  headerName: string;
  /** 例如 "Bearer " */
  headerPrefix?: string;
  secret: string;
}

function domainMatches(host: string, pattern: string): boolean {
  const h = host.toLowerCase();
  const p = pattern.toLowerCase();
  if (p.startsWith("*.")) {
    const suffix = p.slice(1); // '.example.com'
    return h.endsWith(suffix) && h.length > suffix.length;
  }
  return h === p;
}

/**
 * 凭证注入代理实现：
 * 即使 Prompt 被注入诱导模型向攻击者域名发送 secret_alias，域名白名单也会在物理层拒绝注入。
 */
export class AllowlistedSecretProxy implements SecretProxy {
  private readonly rules: Map<string, SecretRule>;

  constructor(rules: SecretRule[] = []) {
    this.rules = new Map(rules.map((r) => [r.alias, r]));
  }

  async resolveHeaders(domain: string, alias: string): Promise<Record<string, string> | null> {
    const rule = this.rules.get(alias);
    if (!rule) return null;
    const allowed = rule.allowedDomains.some((pat) => domainMatches(domain, pat));
    if (!allowed) {
      throw new Error(`凭证代理拦截：凭证 "${alias}" 未授权发往域名 "${domain}"`);
    }
    return {
      [rule.headerName]: `${rule.headerPrefix ?? ""}${rule.secret}`,
    };
  }
}

const COMMAND_DENY_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+\/(?:\s|$|\*)/, reason: "禁止递归删除根目录" },
  { pattern: /:\(\)\s*\{\s*:\|:&\s*\}\s*;\s*:/, reason: "禁止 Fork 炸弹" },
  { pattern: /\b(?:cat|less|head|tail|cp|scp|curl|nc)\b[^|;&]*~\/\.ssh\b/, reason: "禁止读取 SSH 私钥目录" },
  { pattern: /\b(?:mkfs|dd\s+if=.*of=\/dev\/)/, reason: "禁止底层块设备破坏命令" },
  { pattern: /\b(?:curl|wget)\b[^|]*\|\s*(?:ba)?sh\b/, reason: "禁止直接管道执行远程未审脚本" },
];

/** 沙箱与 Edge 命令纵深防御（注意：这只是纵深防线，不是完整沙箱隔离本身） */
export function checkCommandSafety(cmd: string): { ok: true } | { ok: false; reason: string } {
  for (const rule of COMMAND_DENY_PATTERNS) {
    if (rule.pattern.test(cmd)) {
      return { ok: false, reason: rule.reason };
    }
  }
  return { ok: true };
}

export type SandboxCommandTier = "deny" | "readonly" | "worktree_write" | "require_gate";

export interface SandboxCommandAssessment {
  tier: SandboxCommandTier;
  requiresGate: boolean;
  gitWrite?: boolean;
  reason: string;
}

const ALWAYS_GATED_NETWORK_CMDS = new Set([
  "curl", "wget", "nc", "ncat", "netcat", "socat",
  "ssh", "scp", "sftp", "rsync", "ftp", "telnet",
  "ping", "dig", "nslookup", "host", "whois", "nmap",
  "gh", "aws", "gcloud", "az", "docker", "podman", "kubectl", "helm",
]);

const ALWAYS_GATED_DANGEROUS_CMDS = new Set([
  "rm", "rmdir", "unlink", "shred",
  "chmod", "chown", "chgrp",
  "sudo", "su", "doas",
  "kill", "pkill", "killall",
  "launchctl", "systemctl", "service",
  "mount", "umount", "dd", "mkfs", "fdisk", "diskutil",
  "crontab", "at", "shutdown", "reboot",
  "eval", "exec", "source", ".",
  "npx", "bunx", "pip", "pip3", "brew", "apt", "apt-get", "yum", "dnf", "apk", "gem", "composer",
]);

const READONLY_UTILITY_CMDS = new Set([
  "ls", "ll", "pwd", "echo", "printf", "cat", "head", "tail", "wc",
  "grep", "egrep", "fgrep", "rg", "ag", "stat", "file", "which", "whereis",
  "type", "test", "[", "[[", "true", "false", "exit",
  "uname", "whoami", "id",
  "diff", "cmp", "comm", "sort", "uniq", "cut", "tr", "paste", "fold", "fmt", "column",
  "jq", "tree", "du", "df", "realpath", "readlink", "dirname", "basename",
  "md5", "md5sum", "shasum", "sha256sum", "cksum", "strings", "hexdump", "xxd", "od",
  "printenv",
]);

const GIT_READONLY_SUBCMDS = new Set([
  "status", "diff", "log", "show", "rev-parse", "rev-list", "ls-files", "ls-tree",
  "cat-file", "blame", "grep", "describe", "shortlog", "merge-base", "check-ignore",
  "name-rev", "for-each-ref", "--version", "-v",
]);

const GIT_ALWAYS_GATED_SUBCMDS = new Set([
  "push", "fetch", "pull", "clone", "remote", "reset", "clean", "rebase",
  "filter-branch", "submodule", "config",
]);

const PKG_MUTATING_SUBCMDS = new Set([
  "install", "i", "add", "remove", "uninstall", "rm", "publish",
  "update", "upgrade", "link", "unlink", "x", "dlx", "create", "init",
]);

const BUN_READONLY_SCRIPTS = new Set([
  "check", "check:backend", "check:web", "test", "test:backend", "lint", "typecheck",
]);

const WORKTREE_LOCAL_WRITE_CMDS = new Set(["mkdir", "touch", "cp", "mv", "tee"]);
const LOCAL_SCRIPT = /^(?:check|test|build|lint|typecheck|format)(?::[a-zA-Z0-9][\w-]*)*$/;

const SAFE_ASSIGN_RE = /^(?:CI|NO_COLOR|FORCE_COLOR|NODE_ENV|LANG|LC_ALL|TZ)=[\w.@+-]+$/;

interface ParsedSegment {
  tokens: string[];
  writeRedirects: string[];
  hasDangerousEnvAssign: boolean;
}

function splitShellSegments(cmd: string): {
  segments: ParsedSegment[];
  hasSubshellOrSubstitution: boolean;
  reason?: string;
} {
  const segments: ParsedSegment[] = [];
  let tokens: string[] = [];
  let writeRedirects: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let expectingRedirectTarget = false;

  const pushToken = () => {
    if (!cur) return;
    if (expectingRedirectTarget) {
      if (cur !== "/dev/null") writeRedirects.push(cur);
      expectingRedirectTarget = false;
    } else {
      tokens.push(cur);
    }
    cur = "";
  };

  const finishSegment = () => {
    pushToken();
    if (expectingRedirectTarget) {
      writeRedirects.push("");
      expectingRedirectTarget = false;
    }
    if (tokens.length > 0 || writeRedirects.length > 0) {
      let hasDangerousEnvAssign = false;
      let idx = 0;
      while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) {
        if (!SAFE_ASSIGN_RE.test(tokens[idx]!)) hasDangerousEnvAssign = true;
        idx++;
      }
      segments.push({
        tokens: tokens.slice(idx),
        writeRedirects,
        hasDangerousEnvAssign,
      });
    }
    tokens = [];
    writeRedirects = [];
  };

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    const next = cmd[i + 1] ?? "";

    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }

    if (quote === '"') {
      if (ch === "\\" && i + 1 < cmd.length) {
        cur += cmd[i + 1]!;
        i++;
        continue;
      }
      if (ch === "`" || (ch === "$" && next === "(")) {
        return { segments: [], hasSubshellOrSubstitution: true, reason: "包含命令替换表达式，需人工审批" };
      }
      if (ch === '"') quote = null;
      else cur += ch;
      continue;
    }

    // 未加引号区域
    if (ch === "\\" && i + 1 < cmd.length) {
      cur += cmd[i + 1]!;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "`" || (ch === "$" && next === "(")) {
      return { segments: [], hasSubshellOrSubstitution: true, reason: "包含命令替换表达式，需人工审批" };
    }
    if ((ch === "<" || ch === ">") && next === "(") {
      return { segments: [], hasSubshellOrSubstitution: true, reason: "包含进程替换，需人工审批" };
    }
    if (ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      return { segments: [], hasSubshellOrSubstitution: true, reason: "包含子 Shell 分组，需人工审批" };
    }
    if (ch === "\n" || ch === ";") {
      finishSegment();
      continue;
    }
    if (ch === "|" && next === "|") {
      finishSegment();
      i++;
      continue;
    }
    if (ch === "&" && next === "&") {
      finishSegment();
      i++;
      continue;
    }
    if (ch === "|") {
      finishSegment();
      continue;
    }
    if (ch === "&" && next === ">") {
      pushToken();
      expectingRedirectTarget = true;
      i++;
      if (cmd[i + 1] === ">") i++;
      continue;
    }
    if (ch === "&") {
      // 后台运行符 & 视作非只读高风险
      return { segments: [], hasSubshellOrSubstitution: true, reason: "包含后台执行操作符 &，需人工审批" };
    }
    if (ch === ">") {
      // 检查是否为纯 fd 重定向（如 2>&1 / 1>&2）
      const fdPrefix = cur === "1" || cur === "2";
      if (fdPrefix) cur = "";
      else pushToken();
      if (next === "&") {
        if (!/^[12](?:\s|[;&|]|$)/.test(cmd.slice(i + 2)))
          return { segments: [], hasSubshellOrSubstitution: true, reason: "非常规文件描述符重定向需人工审批" };
        i += 2;
        continue;
      }
      if (next === ">" || next === "|") i++;
      expectingRedirectTarget = true;
      continue;
    }
    if (ch === "<" && next === ">") {
      pushToken();
      expectingRedirectTarget = true;
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }
    cur += ch;
  }

  if (quote) return { segments: [], hasSubshellOrSubstitution: true, reason: "引号不完整，需人工审批" };
  finishSegment();
  return { segments, hasSubshellOrSubstitution: false };
}

function isSafeRelativeTarget(target: string): boolean {
  if (!target || /^[\/~]/.test(target) || /[$*?\[\]\\\x00-\x1f]/.test(target)) {
    return false;
  }
  const parts = target.split(/[\\/]+/);
  return !parts.some(part => part === ".." || /^\.git[. ]*$/i.test(part));
}

function isReadOnlySegment(tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  // 可执行文件只能经宿主 PATH 定位。路径同名程序、包装命令和工具自带的执行/输出选项不能继承只读身份。
  const bin = tokens[0]!;
  const args = tokens.slice(1);

  if (bin === "env" || bin === "date" || bin === "hostname") return args.length === 0;
  if (bin === "command") return args[0] === "-v" || args[0] === "-V";
  if (bin === "sort" && args.some(a => /^(-o|--output|--compress-program)/.test(a))) return false;
  if (bin === "rg" && args.some(a => a.startsWith("--pre"))) return false;
  if (bin === "xxd" && (args.includes("-r") || args.length > 1)) return false;
  if (bin === "uniq" && args.filter(a => !a.startsWith("-")).length > 1) return false;
  if (READONLY_UTILITY_CMDS.has(bin)) return true;

  if (bin === "find") {
    const mutatingFlags = new Set([
      "-delete", "-exec", "-execdir", "-ok", "-okdir", "-fls", "-fprint", "-fprint0", "-fprintf",
    ]);
    return !args.some((a) => mutatingFlags.has(a));
  }

  if (bin === "sed") {
    const index = args[0] === "-n" ? 1 : 0;
    return /^(\d+|\$)?(,(\d+|\$))?p$/.test(args[index] ?? "") &&
      args.slice(index + 1).every(a => !a.startsWith("-") && isSafeRelativeTarget(a));
  }

  if (bin === "git") {
    // 跳过如 -C <dir> / --no-pager 等全局只读前置参数
    let i = 0;
    while (i < args.length) {
      const a = args[i]!;
      if (a === "-C" && isSafeRelativeTarget(args[i + 1] ?? "")) {
        i += 2;
        continue;
      }
      if (a === "--no-pager" || a === "-p" || a === "--paginate") {
        i += 1;
        continue;
      }
      break;
    }
    const sub = args[i];
    const rest = args.slice(i + 1);
    if (!sub) return true;
    if (rest.some(a => /^--(?:output|ext-diff|textconv|exec|open-files-in-pager)|^-O/.test(a))) return false;
    if (sub === "symbolic-ref") return rest.length === 1 && rest[0] === "HEAD";
    if (GIT_READONLY_SUBCMDS.has(sub)) return true;
    if (sub === "branch") {
      const mutFlags = new Set(["-d", "-D", "-m", "-M", "-c", "-C", "--delete", "--move", "--copy", "-f"]);
      return !rest.some((a) => mutFlags.has(a)) && !rest.some((a) => !a.startsWith("-"));
    }
    if (sub === "tag") {
      return rest.length === 0 || rest.every((a) => a === "-l" || a === "--list" || a.startsWith("-n"));
    }
    if (sub === "stash" && rest[0] === "list") return true;
    if (sub === "worktree" && rest[0] === "list") return true;
    return false;
  }

  if (bin === "bun") {
    const sub = args[0];
    if (sub === "--version" || sub === "-v") return args.length === 1;
    if (sub === "test") return safeScriptArgs(args.slice(1));
    if (sub === "run" && args[1] && BUN_READONLY_SCRIPTS.has(args[1])) return isLocalScript(tokens);
    return false;
  }

  if (bin === "tsc") {
    return args.includes("--noEmit") || args.includes("--version") || args.includes("-v");
  }

  if (bin === "node" || bin === "npm" || bin === "pnpm" || bin === "yarn" || bin === "python" || bin === "python3" || bin === "rustc") {
    return args.length === 1 && (args[0] === "--version" || args[0] === "-v");
  }

  if (bin === "cargo") {
    return args[0] === "--version" || args[0] === "-v" || args[0] === "check" || args[0] === "test";
  }

  if (bin === "go") {
    return args[0] === "version" || args[0] === "test" || args[0] === "vet";
  }

  if (bin === "pytest" || bin === "vitest" || bin === "jest" || bin === "oxlint") {
    return true;
  }
  if (bin === "eslint") {
    return !args.includes("--fix");
  }
  if (bin === "biome") {
    return args[0] === "check" && !args.includes("--write") && !args.includes("--apply");
  }

  return false;
}

function checkAlwaysGatedSegment(tokens: string[]): string | null {
  if (tokens.length === 0) return null;
  const rawBin = tokens[0]!;
  const bin = rawBin.includes("/") ? rawBin.slice(rawBin.lastIndexOf("/") + 1) : rawBin;
  const args = tokens.slice(1);

  if (ALWAYS_GATED_NETWORK_CMDS.has(bin)) {
    return `高风险网络或外部系统命令 "${bin}" 需人工审批`;
  }
  if (ALWAYS_GATED_DANGEROUS_CMDS.has(bin)) {
    return `高风险破坏性或系统级命令 "${bin}" 需人工审批`;
  }
  if (bin === "npm" || bin === "pnpm" || bin === "yarn" || bin === "bun") {
    const sub = args[0];
    if (sub && PKG_MUTATING_SUBCMDS.has(sub)) {
      return `包管理变更或网络拉取命令 "${bin} ${sub}" 需人工审批`;
    }
  }
  if (bin === "git") {
    let i = 0;
    while (i < args.length) {
      const a = args[i]!;
      if (a === "-C" || a === "--git-dir" || a === "--work-tree") {
        i += 2;
        continue;
      }
      if (a.startsWith("-")) {
        i += 1;
        continue;
      }
      break;
    }
    const sub = args[i];
    if (sub && GIT_ALWAYS_GATED_SUBCMDS.has(sub)) {
      return `高风险 Git 命令 "git ${sub}" 需人工审批`;
    }
  }
  if ((bin === "cargo" && (args[0] === "install" || args[0] === "publish")) ||
      (bin === "go" && (args[0] === "install" || args[0] === "get"))) {
    return `包安装或发布命令 "${bin} ${args[0]}" 需人工审批`;
  }
  return null;
}

function safeScriptArgs(args: string[]): boolean {
  return args.every(a => isSafeRelativeTarget(a) && !/^--?(?:C|cwd|prefix|dir|script-shell|config|preload|require|eval)/.test(a));
}

function isLocalScript(tokens: string[]): boolean {
  const [bin, sub, script] = tokens;
  if (!bin || !["bun", "npm", "pnpm", "yarn"].includes(bin) || sub !== "run" ||
      !script || !LOCAL_SCRIPT.test(script)) return false;
  return script.toLowerCase().split(":").every(part => !PKG_MUTATING_SUBCMDS.has(part) && !GIT_ALWAYS_GATED_SUBCMDS.has(part) &&
    !ALWAYS_GATED_NETWORK_CMDS.has(part) && !["deploy", "release"].includes(part)) &&
    safeScriptArgs(tokens.slice(3));
}

function isAllowedWorktreeLocalWriteSegment(tokens: string[]): boolean {
  const [bin, ...args] = tokens;
  if (!bin) return false;
  if (isLocalScript(tokens)) return true;
  if (WORKTREE_LOCAL_WRITE_CMDS.has(bin)) {
    return args.some(a => !a.startsWith("-")) &&
      args.every(a => a.startsWith("-") ? /^--?$|^-[aprRnvi]+$/.test(a) : isSafeRelativeTarget(a));
  }
  if (bin === "git" && args[0] === "add") {
    return args.slice(1).every(a => a.startsWith("-") ? /^(--|--all|--update|--force|-[Aauf]+)$/.test(a) : isSafeRelativeTarget(a));
  }
  if (bin === "git" && args[0] === "commit") {
    return args.slice(1).every((a, i) => args[i] === "-m" || args[i] === "--message" ||
      /^(-[am]+|--(all|message|message=.+|allow-empty|no-edit))$/.test(a) ||
      (!a.startsWith("-") && isSafeRelativeTarget(a)));
  }
  return false;
}

/**
 * 沙箱命令分级策略：
 * - deny：触发 checkCommandSafety 硬拦截，永不执行且不创建审批单
 * - readonly：纯只读检查/查询白名单命令，直接执行不打断研发流
 * - worktree_write：隔离任务 worktree 内受限相对路径本地写入，保留常规研发流
 * - require_gate：高风险网络/破坏/提权/非只读白名单写命令，必须经 ActionGate 人工批准
 */
export function classifySandboxCommand(
  cmd: string,
  opts?: { inIsolatedWorktree?: boolean },
): SandboxCommandAssessment {
  const safety = checkCommandSafety(cmd);
  if (!safety.ok) {
    return { tier: "deny", requiresGate: false, reason: safety.reason };
  }

  const parsed = splitShellSegments(cmd);
  if (parsed.hasSubshellOrSubstitution) {
    return {
      tier: "require_gate",
      requiresGate: true,
      reason: parsed.reason ?? "包含高风险 Shell 语法，需人工审批",
    };
  }

  if (parsed.segments.length === 0) {
    return { tier: "readonly", requiresGate: false, reason: "空命令" };
  }

  let hasWriteRedirect = false;
  let allReadOnly = true;
  let allWorktreeLocalWrite = true;
  let gitWrite = false;

  for (const seg of parsed.segments) {
    if (seg.hasDangerousEnvAssign) {
      return { tier: "require_gate", requiresGate: true, reason: "修改敏感环境变量需人工审批" };
    }
    const gatedReason = checkAlwaysGatedSegment(seg.tokens);
    if (gatedReason) {
      return { tier: "require_gate", requiresGate: true, reason: gatedReason };
    }
    if (seg.writeRedirects.length > 0) {
      hasWriteRedirect = true;
      allReadOnly = false;
      if (!seg.writeRedirects.every(isSafeRelativeTarget)) {
        return {
          tier: "require_gate",
          requiresGate: true,
          reason: "输出重定向指向工作区外或动态路径，需人工审批",
        };
      }
    }
    // 工作树中的项目脚本会执行仓库代码，严格模式必须能审批，不能被旧版 bun 只读检查名单短路。
    const bunTest = seg.tokens[0] === "bun" && seg.tokens[1] === "test" && safeScriptArgs(seg.tokens.slice(2));
    const readOnly = isReadOnlySegment(seg.tokens) && !(opts?.inIsolatedWorktree && (isLocalScript(seg.tokens) || bunTest));
    if (!readOnly) {
      allReadOnly = false;
      if (!bunTest && !isAllowedWorktreeLocalWriteSegment(seg.tokens)) allWorktreeLocalWrite = false;
      if (seg.tokens[0] === "git") gitWrite = true;
    }
  }

  if (allReadOnly && !hasWriteRedirect) {
    return { tier: "readonly", requiresGate: false, reason: "只读检查命令" };
  }

  if (opts?.inIsolatedWorktree && allWorktreeLocalWrite) {
    // 同一 Shell 的各段共享 OS 授权，不能把 Git 写权限顺带交给仓库脚本或重定向。
    if (gitWrite && (hasWriteRedirect || parsed.segments.some(seg => seg.tokens[0] !== "git")))
      return { tier: "require_gate", requiresGate: true, gitWrite, reason: "Git 写入与其他命令混用，请分开执行或提交审批" };
    return { tier: "worktree_write", requiresGate: false, reason: "隔离工作树内受限本地写入", ...(gitWrite && { gitWrite }) };
  }

  return {
    tier: "require_gate",
    requiresGate: true,
    reason: "非只读白名单写操作命令，需人工审批",
  };
}

export interface SandboxCommandScope {
  category: "network" | "destructive" | "package" | "git" | "write";
  fingerprint: string;
  summary: string;
}

const SUBCOMMAND_CLIS = new Set([
  "git", "npm", "pnpm", "yarn", "bun", "cargo", "go",
  "docker", "podman", "kubectl", "helm", "gh", "aws", "gcloud", "az",
  "pip", "pip3", "brew", "apt", "apt-get", "yum", "dnf", "apk", "gem", "composer",
  "systemctl", "launchctl", "service",
]);

function extractCommandPrefix(tokens: string[]): { bin: string; subcmd?: string; prefix: string } | null {
  if (tokens.length === 0) return null;
  const rawBin = tokens[0]!;
  const bin = (rawBin.includes("/") ? rawBin.slice(rawBin.lastIndexOf("/") + 1) : rawBin).toLowerCase();
  const args = tokens.slice(1);
  if (!SUBCOMMAND_CLIS.has(bin)) {
    return { bin, prefix: bin };
  }
  let i = 0;
  if (bin === "git") {
    while (i < args.length) {
      const a = args[i]!;
      if (a === "-C" || a === "--git-dir" || a === "--work-tree") {
        i += 2;
        continue;
      }
      if (a.startsWith("-")) {
        i += 1;
        continue;
      }
      break;
    }
  } else {
    while (i < args.length && args[i]!.startsWith("-")) {
      i += 1;
    }
  }
  const sub = args[i];
  const subcmd = sub && /^[a-z0-9][a-z0-9:_-]{0,48}$/i.test(sub) ? sub.toLowerCase() : undefined;
  return { bin, subcmd, prefix: subcmd ? `${bin} ${subcmd}` : bin };
}

const SANDBOX_CATEGORY_RANK: Record<SandboxCommandScope["category"], number> = {
  write: 1,
  git: 2,
  package: 3,
  destructive: 4,
  network: 5,
};

const SANDBOX_CATEGORY_LABEL: Record<SandboxCommandScope["category"], string> = {
  network: "网络/外部命令",
  destructive: "系统/变更命令",
  package: "包管理命令",
  git: "Git 命令",
  write: "本地写入命令",
};

/**
 * 为需要审批的沙箱命令派生确定性安全范围指纹（供任务内 `task_similar` 范围授权使用）：
 * - 触发 checkCommandSafety 硬拦截、包含子 Shell/命令替换或敏感环境变量修改的命令一律返回 null（不可范围授权）
 * - 仅绑定同类命令类别 + 规范化可执行前缀（含多命令 CLI 子命令）+ 重定向边界 + 可选 cwd
 */
export function deriveSandboxCommandScope(cmd: string, cwd?: string): SandboxCommandScope | null {
  if (!checkCommandSafety(cmd).ok) return null;
  const parsed = splitShellSegments(cmd);
  if (parsed.hasSubshellOrSubstitution || parsed.segments.length === 0) return null;

  let category: SandboxCommandScope["category"] = "write";
  const keys: string[] = [];
  const labels: string[] = [];

  for (const seg of parsed.segments) {
    if (seg.hasDangerousEnvAssign) return null;
    const hasRedirects = seg.writeRedirects.length > 0;
    const isReadOnly = isReadOnlySegment(seg.tokens);
    // 纯只读辅助段（无重定向）不扩大权限边界，聚焦实际需要门控的命令段
    if (isReadOnly && !hasRedirects) continue;

    const redirectSuffix = hasRedirects
      ? seg.writeRedirects.every(isSafeRelativeTarget)
        ? ">rel"
        : ">ext"
      : "";
    const redirectLabel = hasRedirects
      ? redirectSuffix === ">rel"
        ? " (工作区重定向写入)"
        : " (外部路径重定向写入)"
      : "";

    const info = extractCommandPrefix(seg.tokens);
    if (!info) {
      if (!hasRedirects) continue;
      keys.push(`redirect${redirectSuffix}`);
      labels.push(redirectSuffix === ">rel" ? "工作区重定向写入" : "外部路径重定向写入");
      continue;
    }

    let segCategory: SandboxCommandScope["category"] = "write";
    if (
      ALWAYS_GATED_NETWORK_CMDS.has(info.bin) ||
      (info.bin === "git" && info.subcmd !== undefined && ["push", "fetch", "pull", "clone", "remote"].includes(info.subcmd))
    ) {
      segCategory = "network";
    } else if (
      ALWAYS_GATED_DANGEROUS_CMDS.has(info.bin) ||
      (info.bin === "git" && info.subcmd !== undefined && ["reset", "clean", "rebase", "filter-branch"].includes(info.subcmd))
    ) {
      segCategory = "destructive";
    } else if (
      (["npm", "pnpm", "yarn", "bun"].includes(info.bin) && info.subcmd !== undefined && PKG_MUTATING_SUBCMDS.has(info.subcmd)) ||
      (["cargo", "go"].includes(info.bin) && info.subcmd !== undefined && ["install", "publish", "get"].includes(info.subcmd))
    ) {
      segCategory = "package";
    } else if (info.bin === "git") {
      segCategory = "git";
    }

    if (SANDBOX_CATEGORY_RANK[segCategory] > SANDBOX_CATEGORY_RANK[category]) {
      category = segCategory;
    }
    keys.push(`${info.prefix}${redirectSuffix}`);
    labels.push(`${info.prefix}${redirectLabel}`);
  }

  if (keys.length === 0) return null;
  const uniqueKeys = [...new Set(keys)].sort();
  const uniqueLabels = [...new Set(labels)];
  const normalizedCwd = cwd?.trim() ?? "";
  const fingerprint = `sandbox:${category}:${uniqueKeys.join("|")}${normalizedCwd ? `@cwd=${normalizedCwd}` : ""}`;
  const summary = `沙箱${SANDBOX_CATEGORY_LABEL[category]}：${uniqueLabels.join(" + ")}${normalizedCwd ? `（目录 ${normalizedCwd}）` : ""}`;
  return { category, fingerprint, summary };
}
