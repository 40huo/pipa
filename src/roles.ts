import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { META_DIR, listNotes } from "./vault.ts";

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
}

export interface RoleDefaults {
  maxMinutes: number;
}

export const ALL_TOOLS = ["read", "grep", "find", "ls", "bash", "write", "edit"];

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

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
