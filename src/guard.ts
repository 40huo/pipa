import { existsSync, lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join, relative, resolve } from "node:path";
import type { GuardEvent } from "./host.ts";
import { containsPath, scopedPath, toolPath } from "./paths.ts";
import type { CompiledRole } from "./roles.ts";
import { META_DIR, TASKS_DIR, parseNote, readFileIfExists, taskPath } from "./vault.ts";

/** Worker 的 bash 里拦下的一小份对外操作。纵深防御，不是安全边界。 */
export const DENY: RegExp[] = [
  /\bdws\b.*\b(send|create|update|delete|remove|done|approve|reject|reply|forward)\b/,
  /\bgit\s+push\b/,
  /\brm\s+(-\w+\s+)*-\w*[rf]\w*/,
  /\bcurl\b.*\s(-X|--request)\s*(POST|PUT|PATCH|DELETE)\b/i,
];

/** 只读的原生工具：调用了也不必进审计。其余（bash、write、edit、MCP 工具）每一次都记。 */
export const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
/** 默认（非受信）Worker 允许的原生工具：无 bash / grep / find / MCP / skills。 */
export const RESTRICTED_TOOLS = new Set(["read", "ls", "write", "edit"]);
/** Router 允许的原生工具：含受 vault 边界包裹的安全 grep / find，但无 bash / MCP / skills。 */
export const ROUTER_TOOLS = new Set(["read", "grep", "find", "ls", "write", "edit"]);
/** 七个自定义工具：它们做的事由内核方法自己记账（带上了是谁做的），守卫这边不重复记。 */
export const KERNEL_TOOLS = new Set(["create_task", "set_task", "dispatch", "schedule", "status", "ask", "notify"]);
/** 内核的记账字段：它们的事实已经记在派工与 Worker 结束的事件里，不再各记一行。 */
export const BOOKKEEPING_FIELDS = new Set(["updated", "tokens", "failure_reason", "terminal_run", "terminal_revision"]);

export const restrictedRole = (role: CompiledRole): CompiledRole => ({
  ...role,
  tools: role.tools.filter((tool) => RESTRICTED_TOOLS.has(tool)),
  mcp: [],
  skills: [],
});

export const routerRole = (role: CompiledRole): CompiledRole => ({
  ...role,
  tools: role.tools.filter((tool) => ROUTER_TOOLS.has(tool)),
  mcp: [],
  skills: [],
});

/**
 * JSON 序列化时键排序：frontmatter 的内容比较不能依赖键序，
 * 否则模型重写正文时把同样的属性换个顺序写就会被误拦。
 */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** 任务意图的修订：Worker 允许写正文；终态对账字段也不构成用户意图。 */
export function taskRevision(meta: Record<string, unknown>): string {
  const { updated: _updated, tokens: _tokens, terminal_run: _terminal, terminal_revision: _terminalRevision, ...intent } = meta;
  return createHash("sha256").update(stableJson(intent)).digest("hex");
}

export function sameTaskMeta(before: string, after: string): boolean {
  const a = parseNote(before.replace(/^\uFEFF/, ""));
  const b = parseNote(after.replace(/^\uFEFF/, ""));
  return !!a.fm === !!b.fm && stableJson(a.meta) === stableJson(b.meta);
}

function previewExactEdit(raw: string, input: Record<string, unknown>): string | undefined {
  const edits = Array.isArray(input.edits) ? input.edits : [input];
  const spans: { at: number; end: number; text: string }[] = [];
  for (const edit of edits) {
    if (!edit || typeof edit.oldText !== "string" || !edit.oldText || typeof edit.newText !== "string") return;
    const old = edit.oldText.replace(/\r\n?/g, "\n");
    const at = raw.indexOf(old);
    if (at < 0 || raw.indexOf(old, at + 1) !== -1) return;
    spans.push({ at, end: at + old.length, text: edit.newText });
  }
  let limit = raw.length;
  for (const span of spans.sort((a, b) => b.at - a.at)) {
    if (span.end > limit) return;
    raw = raw.slice(0, span.at) + span.text + raw.slice(span.end);
    limit = span.at;
  }
  return raw;
}

/**
 * 守卫的全部规则，纯函数。会话侧只是把它包一层回调；守卫矩阵测试直接打它。
 * 层次从外到内：bash 黑名单 → vault 边界 → 能力文件 → 任务笔记 frontmatter → Worker 的目录。
 */
export function runGuard(
  kind: "router" | "worker",
  taskId: string | undefined,
  o: { vault: string; cwd: string; trusted?: boolean; readRoots?: readonly string[] },
  event: GuardEvent,
): { block?: boolean; reason?: string; rule?: string } | undefined {
  // rule 是给审计与巡检看的稳定代号；reason 是给模型看的中文说明。两者一一对应。
  const block = (rule: string, reason: string) => ({ block: true, rule, reason });
  const { vault, cwd } = o;

  if (event.toolName === "bash") {
    if (kind === "router") return block("router_bash", "Router 不执行命令。要动手的活请用 dispatch 派给 Worker。");
    if (!o.trusted) return block("untrusted_bash", "这个角色未在本机授权命令执行。");
    const command = String(event.input.command ?? "");
    if (DENY.some((re) => re.test(command))) return block("deny_bash", "这个命令不允许执行。ask 是问答，不会解除拦截；请改为交付草稿，或请人自行处理。");
    return undefined;
  }
  if (event.toolName !== "write" && event.toolName !== "edit" && !READ_ONLY_TOOLS.has(event.toolName)) return undefined;

  let path: string;
  let rel: string;
  try {
    path = toolPath(cwd, event.input.path);
    const realRoot = scopedPath(vault, vault);
    const checkedRoot = containsPath(vault, path) ? vault : realRoot;
    const actual = scopedPath(checkedRoot, path);
    // canonical 名称用于匹配边界，避免大小写不敏感文件系统对名称的别名。
    rel = relative(realRoot, actual);
    path = join(vault, rel);
    if (rel.split("/").some((part) => part.startsWith("."))) throw new Error("不访问隐藏路径");
    if (existsSync(actual)) {
      const stat = lstatSync(actual);
      if ((!stat.isDirectory() && !stat.isFile()) || (stat.isFile() && stat.nlink > 1)) throw new Error("不是普通文件");
    }
  } catch {
    const writing = event.toolName === "write" || event.toolName === "edit";
    return block(writing ? (kind === "router" ? "router_outside_vault" : "worker_scope") : "read_scope", "只能访问已授权目录中的普通文件，不允许越界或使用别名路径。");
  }
  if (READ_ONLY_TOOLS.has(event.toolName)) {
    if (kind === "worker" && !o.trusted && path !== taskPath(vault, taskId ?? "") && !containsPath(join(vault, TASKS_DIR, "artifacts", taskId ?? ""), path) && !o.readRoots?.some((root) => containsPath(root, path))) {
      return block("read_scope", "Worker 只能读自己的任务笔记、产物和人在本机明确授权的资料目录。");
    }
    // pi 的 read 会猜测附近的文件名；目标不存在时不要让它猜另一个路径。
    if (event.toolName === "read" && (!existsSync(path) || !lstatSync(path).isFile())) return block("read_scope", "请选择存在的普通文件。");
    event.input.path = scopedPath(vault, path);
    return undefined;
  }
  const lc = rel.toLowerCase();
  const metaDir = META_DIR.toLowerCase();
  if (lc === metaDir || ["roles", "skills", "prompts", "pipa.yaml", "schedules.yaml", "mcp.json", "runbook.md", "memory.md"].some((name) => lc === `${metaDir}/${name}` || lc.startsWith(`${metaDir}/${name}/`))) {
    return block("capability_file", "配置、行为手册和长期记忆只能由人应用；请另写提案或 diff。");
  }

  const tasks = TASKS_DIR.toLowerCase();
  const isTaskNote = lc.startsWith(`${tasks}/`) && lc.endsWith(".md") && !lc.startsWith(`${tasks}/artifacts/`);
  if (isTaskNote) {
    if (kind === "worker" && path !== taskPath(vault, taskId ?? "")) return block("not_own_note", "你只能改自己那个任务的笔记。");
    const raw = readFileIfExists(path);
    if (event.toolName === "edit") {
      const original = raw?.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n") ?? "";
      const after = previewExactEdit(original, event.input);
      // SDK 可模糊匹配；任务笔记只允许精确、互不重叠的修改，并校验整个最终 frontmatter。
      if (after === undefined || !sameTaskMeta(original, after)) {
        return block("frontmatter", "任务笔记只允许精确修改正文；属性只能用 set_task 改。");
      }
    } else if (!sameTaskMeta(raw ?? "", String(event.input.content ?? ""))) {
      return block("frontmatter", "任务笔记的属性（frontmatter）只能用 set_task 改。要改正文请用 edit。");
    }
  }
  if (kind === "worker") {
    const allowed = path.startsWith(`${join(vault, TASKS_DIR, "artifacts", taskId ?? "")}/`) || path === taskPath(vault, taskId ?? "");
    if (!allowed) return block("worker_scope", "Worker 只能写自己的产物目录，和自己那个任务的笔记。");
  }
  event.input.path = scopedPath(vault, path);
  return undefined;
}

/**
 * 审计里怎么写一个文件：vault 里的记相对路径；vault 之外的只记文件名。
 * 绝对路径是机器本地信息，不进日志（AGENTS.md 硬约束 8）。
 */
export function auditPath(vault: string, cwd: string, input: string | undefined): string {
  const path = resolve(cwd, String(input ?? ""));
  const rel = relative(vault, path);
  return rel.startsWith("..") ? `(vault 外)${basename(path)}` : rel;
}
