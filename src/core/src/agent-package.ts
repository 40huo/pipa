import type { AgentPackage, AgentRole, RoleInput, Skill, SkillInput } from "@pipa/protocol";
import type { AgentConfigService } from "./agent-config.ts";

// 只导出跨机器可复用的定义。勿直接序列化数据库行、源 URI、运行目录、模型端点或 MCP 配置。
export function portableRole(r: AgentRole) {
  const { slug, name, description, kind, systemPrompt, builtinTools, thinkingLevel } = r;
  const { maxRunMinutes, maxCostUsd } = r.policy;
  return {
    slug,
    name,
    description,
    kind,
    systemPrompt,
    builtinTools,
    thinkingLevel,
    maxRunMinutes,
    maxCostUsd,
  };
}

export function portableSkill(s: Skill) {
  const { slug, name, description, injectMode, contentMd } = s;
  return { slug, name, description, injectMode, contentMd };
}

// 自由文本也可能误粘贴凭证，拒绝携带常见凭证的包，报错不回显原文。
function checkText(text: string) {
  if (
    /-----BEGIN [\w ]*PRIVATE KEY-----|\bBearer\s+\S+|\bsk-[\w-]{12,}|\b(?:api[_-]?key|password|token|secret|authorization)\s*[:=]\s*\S+|https?:\/\/[^/\s]+:[^/\s]+@/i.test(
      text,
    )
  ) {
    throw new Error("角色或技能正文疑含凭证，请移除后再分享");
  }
}

function parseYaml(text: string): Record<string, unknown> {
  try {
    const value = Bun.YAML.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // YAML 解析器可能回显包含密钥的源行，统一返回无内容的错误。
  }
  throw new Error("角色包 YAML 格式错误");
}

function skillFromMd(md: string): SkillInput {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(md);
  if (!match) throw new Error("技能需要 SKILL.md 格式的 YAML 文件头和 Markdown 正文");
  const { slug, name, description, injectMode, inject_mode } = parseYaml(match[1]);
  return {
    slug: slug ?? name,
    name,
    description,
    injectMode: injectMode ?? inject_mode,
    contentMd: match[2],
  } as SkillInput;
}

export class AgentPackageService {
  private readonly config: AgentConfigService;
  constructor(config: AgentConfigService) {
    this.config = config;
  }

  async exportPackage(input: { roleId?: string; skillIds?: string[] }): Promise<AgentPackage> {
    const role = input.roleId ? await this.config.getRole(input.roleId) : null;
    if (input.roleId && !role) throw new Error("角色不存在");
    const ids = role?.skillIds ?? input.skillIds ?? [];
    if (!role && !ids.length) throw new Error("请指定角色或技能");
    const skills: string[] = [];
    for (const id of ids) {
      const s = await this.config.getSkill(id);
      if (!s) throw new Error("绑定的技能不存在");
      const { contentMd, ...meta } = portableSkill(s);
      skills.push(`---\n${Bun.YAML.stringify(meta, null, 2).trimEnd()}\n---\n${contentMd}`);
    }
    const roleYaml = role ? Bun.YAML.stringify(portableRole(role), null, 2) : undefined;
    const bundle = { roleYaml, skills };
    checkText([roleYaml, ...skills].join("\n"));
    return bundle;
  }

  async importPackage(input: AgentPackage) {
    const { roleYaml, skills = [] } = input;
    if (
      !Array.isArray(skills) ||
      (!roleYaml && !skills.length) ||
      skills.some((v) => typeof v !== "string")
    ) {
      throw new Error("角色包需要角色 YAML 或技能 Markdown 列表");
    }
    checkText([roleYaml, ...skills].join("\n"));
    let role: RoleInput | undefined;
    if (roleYaml) {
      const r = parseYaml(roleYaml);
      // 导入不能替换已有角色或授权命令、外部写、节点或本地凭证。启用交给人。
      role = {
        slug: r.slug,
        name: r.name,
        kind: r.kind,
        description: r.description,
        systemPrompt: r.systemPrompt ?? r.system_prompt,
        builtinTools: r.builtinTools ?? r.builtin_tools,
        thinkingLevel: r.thinkingLevel ?? r.thinking_level,
        policy: { maxRunMinutes: r.maxRunMinutes, maxCostUsd: r.maxCostUsd },
        enabled: false,
      } as RoleInput;
    }
    return this.config.importDefinitions(skills.map(skillFromMd), role);
  }
}
