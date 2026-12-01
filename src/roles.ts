import { existsSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { scopedPath } from "./paths.ts";
import { META_DIR, atomicWrite, listNotes, readNote } from "./vault.ts";

/** MCP server 的连接定义，字段与 pi 的 mcp.json 同形。 */
export interface McpDef {
  name: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  exposure?: "direct" | "codemode" | "deferred";
  description?: string;
  enabled?: boolean;
  timeout?: number;
}

export interface AvailableSkill {
  name: string;
  description?: string;
  source: "vault" | "home" | "meta";
}

export interface RoleDetail {
  name: string;
  description: string;
  extends?: string;
  model?: string;
  thinking?: string;
  maxMinutes?: number;
  prompt: "append" | "replace";
  /** 是否允许该角色的 Worker 直接将任务置为 done（跳过 Router 验收）；默认 false。 */
  allowDone?: boolean;
  tools?: string[];
  skills: string[];
  mcp: McpDef[];
  body: string;
  builtin: boolean;
  trusted?: boolean;
  effective: {
    tools: string[];
    skills: string[];
    mcp: string[];
    model?: string;
    maxMinutes: number;
    allowDone: boolean;
  };
  error?: string;
}

export interface RoleSaveInput {
  name: string;
  description?: string;
  extends?: string;
  model?: string;
  thinking?: string;
  maxMinutes?: number;
  prompt?: "append" | "replace";
  allowDone?: boolean;
  tools?: string[];
  skills?: string[];
  mcp?: McpDef[];
  body?: string;
}

export const ROLE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,48}$/;
export const BUILTIN_ROLES = new Set(["base", "router"]);
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

interface RawRole {
  name: string;
  description?: string;
  extends?: string;
  model?: string;
  thinking?: string;
  tools?: string[] | { remove?: string[] };
  skills?: string[] | { add?: string[]; remove?: string[] };
  mcp?: { add?: McpDef[]; remove?: string[] };
  maxMinutes?: number;
  /** append：接在 pi 默认提示词之后；replace：整体替换。 */
  prompt?: "append" | "replace";
  allowDone?: boolean;
}

export interface CompiledRole {
  name: string;
  description: string;
  instructions: string;
  model?: string;
  thinking?: string;
  tools: string[];
  /** skill 目录。 */
  skills: string[];
  mcp: McpDef[];
  maxMinutes: number;
  prompt: "append" | "replace";
  allowDone: boolean;
}

export interface RoleDefaults {
  maxMinutes: number;
}

export const ALL_TOOLS = ["read", "grep", "find", "ls", "bash", "write", "edit"];

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const TOOL_SET = new Set(ALL_TOOLS);
const THINKING_SET = new Set<string>(THINKING_LEVELS);
const EXPOSURE_SET = new Set(["direct", "codemode", "deferred"]);

function yamlScalar(value: string | number | boolean): string {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === "" || /[\n:"#\[\]{}&*!|>'%@`,]/.test(value) || /^\s|\s$/.test(value) || /^(true|false|null|~|-?\d)/i.test(value) || value.endsWith(":") || value.includes(": ")) {
    return JSON.stringify(value);
  }
  return value;
}

function cleanMcpDef(raw: McpDef): McpDef {
  const name = str(raw.name);
  if (!name) throw new Error("MCP server 缺少名称");
  const command = str(raw.command);
  const url = str(raw.url);
  if (!command && !url) throw new Error(`MCP「${name}」需要填写 command 或 url`);
  const args = Array.isArray(raw.args) ? raw.args.map((a) => String(a)).filter((a) => a.length > 0) : undefined;
  const exposure = raw.exposure && EXPOSURE_SET.has(raw.exposure) ? raw.exposure : undefined;
  const description = str(raw.description);
  const cwd = str(raw.cwd);
  const timeout = typeof raw.timeout === "number" && Number.isFinite(raw.timeout) && raw.timeout > 0 ? Math.round(raw.timeout) : undefined;
  const env = raw.env && typeof raw.env === "object"
    ? Object.fromEntries(Object.entries(raw.env).filter(([k, v]) => k.trim() && typeof v === "string").map(([k, v]) => [k.trim(), v]))
    : undefined;
  const headers = raw.headers && typeof raw.headers === "object"
    ? Object.fromEntries(Object.entries(raw.headers).filter(([k, v]) => k.trim() && typeof v === "string").map(([k, v]) => [k.trim(), v]))
    : undefined;
  return {
    name,
    ...(command ? { command } : {}),
    ...(args && args.length > 0 ? { args } : {}),
    ...(cwd ? { cwd } : {}),
    ...(url ? { url } : {}),
    ...(env && Object.keys(env).length > 0 ? { env } : {}),
    ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
    ...(exposure ? { exposure } : {}),
    ...(description ? { description } : {}),
    ...(raw.enabled === false ? { enabled: false } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
  };
}

/** 将角色表单序列化为 Obsidian 友好的 frontmatter + Markdown 正文。 */
export function formatRoleMarkdown(input: RoleSaveInput): string {
  const name = str(input.name);
  if (!name || !ROLE_NAME_RE.test(name)) throw new Error("角色名称只允许字母、数字、连字符和下划线（1-49 字符）");
  const lines: string[] = [`name: ${yamlScalar(name)}`];
  const description = str(input.description);
  if (description) lines.push(`description: ${yamlScalar(description)}`);
  const parent = str(input.extends);
  if (parent) {
    if (name === "base") throw new Error("根角色 base 不能继承其他角色");
    if (parent === name) throw new Error("角色不能继承自身");
    lines.push(`extends: ${yamlScalar(parent)}`);
  }
  const model = str(input.model);
  if (model) lines.push(`model: ${yamlScalar(model)}`);
  const thinking = str(input.thinking);
  if (thinking) {
    if (!THINKING_SET.has(thinking)) throw new Error(`不支持的思考强度：${thinking}`);
    lines.push(`thinking: ${yamlScalar(thinking)}`);
  }
  if (input.tools !== undefined) {
    const tools = [...new Set(input.tools.map((t) => t.trim()).filter(Boolean))];
    const invalid = tools.find((t) => !TOOL_SET.has(t));
    if (invalid) throw new Error(`未知工具：${invalid}`);
    lines.push(tools.length ? `tools: [${tools.map((t) => yamlScalar(t)).join(", ")}]` : "tools: []");
  }
  const skills = [...new Set((input.skills ?? []).map((s) => s.trim()).filter(Boolean))];
  if (skills.length > 0) {
    lines.push("skills:");
    for (const s of skills) lines.push(`  - ${yamlScalar(s)}`);
  }
  const mcp = (input.mcp ?? []).map(cleanMcpDef);
  if (mcp.length > 0) {
    lines.push("mcp:");
    lines.push("  add:");
    for (const def of mcp) {
      lines.push(`    - name: ${yamlScalar(def.name)}`);
      if (def.description) lines.push(`      description: ${yamlScalar(def.description)}`);
      if (def.command) lines.push(`      command: ${yamlScalar(def.command)}`);
      if (def.args?.length) {
        lines.push("      args:");
        for (const arg of def.args) lines.push(`        - ${yamlScalar(arg)}`);
      }
      if (def.cwd) lines.push(`      cwd: ${yamlScalar(def.cwd)}`);
      if (def.url) lines.push(`      url: ${yamlScalar(def.url)}`);
      if (def.exposure) lines.push(`      exposure: ${yamlScalar(def.exposure)}`);
      if (def.enabled === false) lines.push("      enabled: false");
      if (def.timeout !== undefined) lines.push(`      timeout: ${def.timeout}`);
      if (def.env && Object.keys(def.env).length > 0) {
        lines.push("      env:");
        for (const [k, v] of Object.entries(def.env)) lines.push(`        ${yamlScalar(k)}: ${yamlScalar(v)}`);
      }
      if (def.headers && Object.keys(def.headers).length > 0) {
        lines.push("      headers:");
        for (const [k, v] of Object.entries(def.headers)) lines.push(`        ${yamlScalar(k)}: ${yamlScalar(v)}`);
      }
    }
  }
  if (input.maxMinutes !== undefined && Number.isFinite(input.maxMinutes)) {
    const minutes = Math.round(input.maxMinutes);
    if (minutes < 1 || minutes > 720) throw new Error("单次最长运行时间需在 1 到 720 分钟之间");
    lines.push(`max_minutes: ${minutes}`);
  }
  if (input.prompt === "replace") lines.push("prompt: replace");
  if (input.allowDone === true) lines.push("allow_done: true");
  const body = (input.body ?? "").trim();
  return `---\n${lines.join("\n")}\n---\n\n${body}${body ? "\n" : ""}`;
}

/** 角色 = vault 里一份带 frontmatter 的 Markdown：frontmatter 是能力，正文是系统提示词。 */
export class Roles {
  private raw = new Map<string, { spec: RawRole; body: string }>();

  readonly vault: string;

  constructor(vault: string) {
    this.vault = vault;
    this.load();
  }

  load(): void {
    this.raw = new Map();
    for (const note of listNotes(join(this.vault, META_DIR, "roles"))) {
      const m = note.meta;
      const spec: RawRole = {
        name: str(m.name) ?? note.name.replace(/\.md$/, ""),
        description: str(m.description),
        extends: str(m.extends),
        model: str(m.model),
        thinking: str(m.thinking),
        tools: Array.isArray(m.tools) ? strs(m.tools) : m.tools && typeof m.tools === "object" ? { remove: strs((m.tools as { remove?: unknown }).remove) } : undefined,
        skills: Array.isArray(m.skills) ? strs(m.skills) : m.skills && typeof m.skills === "object" ? { add: strs((m.skills as { add?: unknown }).add), remove: strs((m.skills as { remove?: unknown }).remove) } : undefined,
        mcp: m.mcp && typeof m.mcp === "object" ? { add: ((m.mcp as { add?: unknown }).add ?? []) as McpDef[], remove: strs((m.mcp as { remove?: unknown }).remove) } : undefined,
        // 角色文件里的键一律 snake_case（max_minutes），与模板和 §7 文档一致；此前误读驼峰，时限从未生效。
        maxMinutes: typeof m.max_minutes === "number" ? m.max_minutes : undefined,
        prompt: m.prompt === "replace" ? "replace" : undefined,
        allowDone: typeof m.allow_done === "boolean" ? m.allow_done : undefined,
      };
      this.raw.set(spec.name, { spec, body: note.body.trim() });
    }
  }

  has(name: string): boolean {
    return this.raw.has(name);
  }

  names(): string[] {
    return [...this.raw.keys()];
  }

  /** 描述清单，放进 Router 的提示词里，让它据此选角色。 */
  catalog(): string {
    return this.list()
      .filter((r) => r.name !== "base" && r.name !== "router")
      .map((r) => `- ${r.name}：${r.description ?? "（没有描述）"}`)
      .join("\n");
  }

  /** 角色名与描述，给设置页看。 */
  list(): { name: string; description?: string }[] {
    return [...this.raw.values()].map((r) => ({ name: r.spec.name, description: r.spec.description }));
  }

  /** 返回所有角色的完整可编辑视图与编译后的生效能力。 */
  listDetails(defaults: RoleDefaults, trusted?: ReadonlySet<string>): RoleDetail[] {
    const order = (name: string) => (name === "generalist" ? 0 : name === "router" ? 2 : name === "base" ? 3 : 1);
    return [...this.raw.values()]
      .sort((a, b) => order(a.spec.name) - order(b.spec.name) || a.spec.name.localeCompare(b.spec.name))
      .map(({ spec, body }) => {
        const rawSkills = Array.isArray(spec.skills) ? spec.skills : (spec.skills?.add ?? []);
        const rawTools = Array.isArray(spec.tools) ? spec.tools : undefined;
        let effective: RoleDetail["effective"] = {
          tools: rawTools ?? [...ALL_TOOLS],
          skills: rawSkills,
          mcp: (spec.mcp?.add ?? []).map((m) => m.name),
          model: spec.model,
          maxMinutes: spec.maxMinutes ?? defaults.maxMinutes,
          allowDone: spec.allowDone === true,
        };
        let error: string | undefined;
        try {
          const compiled = this.compile(spec.name, defaults);
          effective = {
            tools: compiled.tools,
            skills: compiled.skills.map((dir) => dir.split(/[\\/]+/).at(-1) ?? dir),
            mcp: compiled.mcp.map((m) => m.name),
            model: compiled.model,
            maxMinutes: compiled.maxMinutes,
            allowDone: compiled.allowDone,
          };
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
        }
        return {
          name: spec.name,
          description: spec.description ?? "",
          ...(spec.extends ? { extends: spec.extends } : {}),
          ...(spec.model ? { model: spec.model } : {}),
          ...(spec.thinking ? { thinking: spec.thinking } : {}),
          ...(spec.maxMinutes !== undefined ? { maxMinutes: spec.maxMinutes } : {}),
          prompt: spec.prompt ?? "append",
          ...(spec.allowDone !== undefined ? { allowDone: spec.allowDone } : {}),
          ...(rawTools !== undefined ? { tools: rawTools } : {}),
          skills: rawSkills,
          mcp: spec.mcp?.add ?? [],
          body,
          builtin: BUILTIN_ROLES.has(spec.name),
          ...(trusted ? { trusted: trusted.has(spec.name) } : {}),
          effective,
          ...(error ? { error } : {}),
        };
      });
  }

  /** 扫描可供角色启用的本地 skill 目录（vault / meta / home）。 */
  availableSkills(includeHome = true): AvailableSkill[] {
    const roots: { dir: string; source: AvailableSkill["source"] }[] = [
      { dir: join(this.vault, ".agents", "skills"), source: "vault" },
      { dir: join(this.vault, META_DIR, "skills"), source: "meta" },
      ...(includeHome ? [{ dir: join(homedir(), ".agents", "skills"), source: "home" as const }] : []),
    ];
    const seen = new Map<string, AvailableSkill>();
    for (const { dir, source } of roots) {
      if (!existsSync(dir)) continue;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        if (seen.has(entry.name)) continue;
        const skillFile = join(dir, entry.name, "SKILL.md");
        if (!existsSync(skillFile)) continue;
        const note = readNote(skillFile);
        seen.set(entry.name, {
          name: entry.name,
          description: str(note?.meta.description),
          source,
        });
      }
    }
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** 新建或更新一个角色文件（原子写入到 90-Meta/roles/<name>.md 并立刻重载）。 */
  save(input: RoleSaveInput, defaults: RoleDefaults, trusted?: ReadonlySet<string>): { detail: RoleDetail; path: string } {
    const name = str(input.name);
    if (!name || !ROLE_NAME_RE.test(name)) throw new Error("角色名称只允许字母、数字、连字符和下划线（1-49 字符）");
    const parent = str(input.extends);
    if (parent) {
      if (!this.raw.has(parent)) throw new Error(`父角色「${parent}」不存在`);
      // 落盘前先查环，避免坏配置污染 vault。
      let cursor: string | undefined = parent;
      const visited = new Set<string>([name]);
      while (cursor) {
        if (visited.has(cursor)) throw new Error(`角色的 extends 成了环：${name}`);
        visited.add(cursor);
        cursor = this.raw.get(cursor)?.spec.extends;
      }
    }
    const content = formatRoleMarkdown({ ...input, name });
    const file = scopedPath(this.vault, join(this.vault, META_DIR, "roles", `${name}.md`));
    atomicWrite(file, content);
    this.load();
    const detail = this.listDetails(defaults, trusted).find((r) => r.name === name);
    if (!detail) throw new Error(`保存角色「${name}」失败`);
    return { detail, path: file };
  }

  /** 删除自定义角色（内置 base / router 与被其他角色继承的角色不可删除）。 */
  remove(name: string): string {
    if (!ROLE_NAME_RE.test(name)) throw new Error("角色名称不合法");
    if (BUILTIN_ROLES.has(name)) throw new Error(`内置角色「${name}」不能删除`);
    if (!this.raw.has(name)) throw new Error(`找不到角色「${name}」`);
    const child = [...this.raw.values()].find((r) => r.spec.extends === name);
    if (child) throw new Error(`角色「${child.spec.name}」继承自「${name}」，请先修改其继承关系`);
    const file = scopedPath(this.vault, join(this.vault, META_DIR, "roles", `${name}.md`));
    if (existsSync(file)) rmSync(file);
    this.load();
    return file;
  }

  /** 沿 extends 链自根向下合并。工具只能收窄，MCP 与 skills 可以增删。 */
  compile(name: string, defaults: RoleDefaults): CompiledRole {
    const chain: { spec: RawRole; body: string }[] = [];
    let cursor: string | undefined = name;
    while (cursor) {
      const role = this.raw.get(cursor);
      if (!role) throw new Error(`找不到角色 ${cursor}`);
      if (chain.some((c) => c.spec.name === cursor)) throw new Error(`角色的 extends 成了环：${name}`);
      chain.unshift(role);
      cursor = role.spec.extends;
    }
    if (!chain.length) throw new Error(`找不到角色 ${name}`);

    let tools = [...ALL_TOOLS];
    let skillNames: string[] = [];
    let skillRemove: string[] = [];
    const mcp = new Map<string, McpDef>();
    let model: string | undefined;
    let thinking: string | undefined;
    let maxMinutes = defaults.maxMinutes;
    let prompt: "append" | "replace" = "append";
    let allowDone = false;
    let description = "";

    for (const { spec } of chain) {
      if (spec.tools) {
        const limit = spec.tools;
        tools = Array.isArray(limit) ? tools.filter((t) => limit.includes(t)) : tools.filter((t) => !limit.remove!.includes(t));
      }
      if (spec.skills) {
        if (Array.isArray(spec.skills)) {
          skillNames = [...spec.skills];
          skillRemove = [];
        } else {
          if (spec.skills.add) skillNames = [...new Set([...skillNames, ...spec.skills.add])];
          if (spec.skills.remove) skillRemove = [...new Set([...skillRemove, ...spec.skills.remove])];
        }
      }
      for (const def of spec.mcp?.add ?? []) mcp.set(def.name, def);
      for (const n of spec.mcp?.remove ?? []) mcp.delete(n);
      model = spec.model ?? model;
      thinking = spec.thinking ?? thinking;
      maxMinutes = spec.maxMinutes ?? maxMinutes;
      prompt = spec.prompt ?? prompt;
      if (spec.allowDone !== undefined) allowDone = spec.allowDone;
      description = spec.description ?? description;
    }

    const effective = skillNames.filter((n) => !skillRemove.includes(n));
    return {
      name: chain[chain.length - 1].spec.name,
      description,
      instructions: chain.map((c) => c.body).filter(Boolean).join("\n\n"),
      model,
      thinking,
      tools,
      skills: effective.map((n) => this.skillDir(n)).filter((d): d is string => d !== undefined),
      mcp: [...mcp.values()],
      maxMinutes,
      prompt,
      allowDone,
    };
  }

  private skillDir(name: string): string | undefined {
    const roots = [join(this.vault, ".agents", "skills"), join(homedir(), ".agents", "skills"), join(this.vault, META_DIR, "skills")];
    for (const root of roots) {
      const dir = join(root, name);
      if (existsSync(join(dir, "SKILL.md"))) return dir;
    }
    console.warn(`[roles] 找不到 skill「${name}」，已跳过`);
    return undefined;
  }
}
