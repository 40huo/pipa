import type { SqlStatement, UnifiedDB } from "@pipa/platform";
import type {
  AgentRole,
  McpServer,
  McpServerInput,
  RoleInput,
  RoleCapabilities,
  Skill,
  SkillInput,
} from "@pipa/protocol";
import { ulid } from "ulid";
import { capabilityTools, normalizeRolePolicy, repoReadTools, repoWriteTools, workflowTools } from "./permissions.ts";
import { decryptSecret, encryptSecret } from "./secret-store.ts";

interface ConfigRow {
  id: string;
  slug: string;
  name: string;
  enabled: number;
}

interface RoleRow extends ConfigRow {
  kind: AgentRole["kind"];
  description: string;
  is_builtin: number;
  system_prompt: string;
  runtime_id: AgentRole["runtimeId"];
  execution_target: AgentRole["executionTarget"];
  model_ref: string | null;
  thinking_level: AgentRole["thinkingLevel"];
  builtin_tools_json: string;
  skill_ids_json: string;
  mcp_server_ids_json: string;
  policy_json: string;
}

interface SkillRow extends ConfigRow {
  description: string;
  content_md: string;
  inject_mode: Skill["injectMode"];
  source_uri: string | null;
}

interface McpRow extends ConfigRow {
  command: string | null;
  transport: McpServer["transport"];
  args_json: string;
  url: string | null;
  env_enc: string;
  headers_enc: string;
  tool_allowlist_json: string;
  require_gate_tools_json: string;
  revision: string;
}

const docs = ["bb_read", "bb_write", "bb_append", "bb_patch", "bb_list", "bb_search"];
// v3.8 的完整默认定义也是增量升级的匹配条件，不能只比较工具清单。
const priorBuiltins: RoleInput[] = [
  {
    slug: "concierge",
    name: "总管家",
    kind: "concierge",
    description: "统一受理需求、归类项目、派工和协调汇报。",
    systemPrompt: "明确目标与验收口径，选择合适的 Worker。维护项目活简报，仅在 Needs you / Finished / Failed 时用 post_message 汇报，否则用 no_reply_needed 保持沉默。",
    builtinTools: [...docs, ...workflowTools, "conversation_search", "dispatch_task", "manage_project", "manage_task", "schedule", "watch_bb", "watch_url", "unwatch_url", "post_message", "no_reply_needed"],
  },
  {
    slug: "researcher",
    name: "调研分析员",
    description: "搜集资料，交叉核验证据。",
    systemPrompt: "只读采集资料，将结论、来源和待核实事项写入任务交付文档。",
    builtinTools: [...docs, "read_origin_intent", "watch_url", "unwatch_url", "http_request"],
  },
  {
    slug: "writer",
    name: "写作与汇报专员",
    description: "润色文档、整理活简报和起草周期汇报。",
    systemPrompt: "遵守全局和项目审阅口径，保留引用、人工决定和证据链。",
    builtinTools: [...docs, "read_origin_intent"],
  },
  {
    slug: "monitor",
    name: "巡检采集员",
    description: "执行定时巡检与轻量采集。",
    systemPrompt: "记录可复核的数据，仅在异常时通知人。",
    builtinTools: [...docs, "read_origin_intent", "watch_url", "unwatch_url", "http_request", "notify"],
  },
];

const developer: RoleInput = {
  slug: "developer",
  name: "研发工程师",
  description: "在隔离工作树中阅读与修改项目代码、运行检查测试并提交改动。",
  systemPrompt: "在任务独立工作树中核对需求和代码，完成最小改动、检查与提交，交付变更摘要和验证证据。",
  policy: {
    workspaceAccess: "worktree_write", shellAccess: "worktree_dev",
    externalAccess: "readonly_http", blackboardAccess: "write",
  },
  builtinTools: [...docs, ...repoReadTools, ...repoWriteTools, "sandbox_exec", "http_request", "read_origin_intent", "manage_task"],
};

function builtin(input: RoleInput): AgentRole {
  const slug = input.slug!;
  const policy: RoleCapabilities = {
    workspaceAccess: "read_only",
    shellAccess: slug === "monitor" ? "readonly_checks" : "none",
    externalAccess: slug === "writer" ? "none" : "readonly_http",
    blackboardAccess: "write",
  };
  const role = input.kind === "concierge" || slug === "developer" ? input : {
    ...input, policy, builtinTools: [...input.builtinTools!, ...repoReadTools, ...(slug === "monitor" ? ["sandbox_exec"] : [])],
  };
  return { ...buildRole(role), id: slug, isBuiltin: true };
}

function string(value: unknown, required = false): string {
  if (typeof value !== "string" || (required && !value.trim()) || value.includes("\0")) {
    throw new Error("配置文本格式错误或缺少必填项");
  }
  return value;
}

function flag(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("配置开关必须是布尔值");
  return value;
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error("配置项必须是字符串列表");
  return value.map((v) => string(v, true));
}

function slug(value: unknown): string {
  const text = string(value, true);
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(text)) throw new Error("slug 仅支持小写字母、数字、下划线与短横线");
  return text;
}

function buildRole(input: RoleInput, old?: AgentRole): AgentRole {
  const r = { ...old, ...input };
  const policy = normalizeRolePolicy(input.policy, old?.policy);
  // 预算修改或回传未变档位不能把精细白名单删掉的工具加回来。
  const prior = new Set(capabilityTools(old?.policy ?? {}));
  const added = capabilityTools(input.policy ?? {}).filter(t => !prior.has(t));
  const tools = input.builtinTools ?? [...(old?.builtinTools ?? []), ...added];
  const kind = r.kind ?? "worker";
  const runtimeId = r.runtimeId ?? "pi-durable";
  const executionTarget = r.executionTarget ?? "server";
  const thinkingLevel = r.thinkingLevel ?? "off";
  if (
    (kind !== "worker" && kind !== "concierge") ||
    !/^(pi-durable|acp:[\w-]+)$/.test(string(runtimeId)) ||
    !/^(server|node:[\w-]+|any_online_node)$/.test(string(executionTarget)) ||
    !["off", "low", "medium", "high"].includes(thinkingLevel)
  )
    throw new Error("无效角色类型、引擎、执行目标或思考等级");
  if (r.modelRef != null && !/^[^/\s]+\/\S+$/.test(string(r.modelRef)))
    throw new Error("模型标识应为 provider/modelId");
  return {
    id: old?.id ?? ulid(),
    slug: slug(r.slug),
    name: string(r.name, true),
    kind,
    description: string(r.description ?? ""),
    enabled: flag(r.enabled ?? true),
    isBuiltin: old?.isBuiltin ?? false,
    systemPrompt: string(r.systemPrompt ?? ""),
    runtimeId,
    executionTarget,
    modelRef: r.modelRef ?? null,
    thinkingLevel,
    builtinTools: [...new Set(strings(tools))],
    skillIds: [...new Set(strings(r.skillIds ?? []))],
    mcpServerIds: [...new Set(strings(r.mcpServerIds ?? []))],
    policy,
  };
}

function roleRow(r: RoleRow): AgentRole {
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    kind: r.kind,
    description: r.description,
    enabled: !!r.enabled,
    isBuiltin: !!r.is_builtin,
    systemPrompt: r.system_prompt,
    runtimeId: r.runtime_id,
    executionTarget: r.execution_target,
    modelRef: r.model_ref,
    thinkingLevel: r.thinking_level,
    builtinTools: JSON.parse(r.builtin_tools_json),
    skillIds: JSON.parse(r.skill_ids_json),
    mcpServerIds: JSON.parse(r.mcp_server_ids_json),
    policy: normalizeRolePolicy(JSON.parse(r.policy_json)),
  };
}

function roleStatement(r: AgentRole, mode: "seed" | "seedDeveloper" | "insert" | "update"): SqlStatement {
  const params = [
    r.slug,
    r.name,
    r.kind,
    r.description,
    Number(r.enabled),
    Number(r.isBuiltin),
    r.systemPrompt,
    r.runtimeId,
    r.executionTarget,
    r.modelRef,
    r.thinkingLevel,
    JSON.stringify(r.builtinTools),
    JSON.stringify(r.skillIds),
    JSON.stringify(r.mcpServerIds),
    JSON.stringify(r.policy),
    r.id,
  ];
  const columns =
    "slug,name,kind,description,enabled,is_builtin,system_prompt,runtime_id,execution_target,model_ref,thinking_level,builtin_tools_json,skill_ids_json,mcp_server_ids_json,policy_json";
  if (mode === "update") {
    return {
      sql: `UPDATE agent_roles SET (${columns}) = (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) WHERE id=?`,
      params,
    };
  }
  const marker = mode === "seedDeveloper" ? "roles_v39_seeded" : "roles_seeded";
  return {
    sql: `INSERT ${mode === "insert" ? "" : "OR IGNORE"} INTO agent_roles (${columns},id)
          SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?
          ${mode === "insert" ? "" : "WHERE NOT EXISTS (SELECT 1 FROM meta_counters WHERE key=?)"}`,
    params: mode === "insert" ? params : [...params, marker],
  };
}

function upgradeDefaultWorker(input: RoleInput): SqlStatement {
  const next = builtin(input);
  const priorPolicy = { allowShell: false, allowedWorkdirs: [], allowExternalActions: false, maxRunMinutes: 30, maxCostUsd: 5 };
  return {
    sql: `UPDATE agent_roles SET builtin_tools_json=?, policy_json=?
          WHERE id=? AND slug=? AND is_builtin=1 AND kind='worker' AND enabled=1
            AND name=? AND description=? AND system_prompt=? AND runtime_id='pi-durable'
            AND execution_target='server' AND model_ref IS NULL AND thinking_level='off'
            AND builtin_tools_json=? AND skill_ids_json='[]' AND mcp_server_ids_json='[]' AND policy_json=?
            AND NOT EXISTS (SELECT 1 FROM meta_counters WHERE key='roles_v39_seeded')`,
    params: [JSON.stringify(next.builtinTools), JSON.stringify(next.policy), input.slug, input.slug,
      input.name, input.description, input.systemPrompt, JSON.stringify(input.builtinTools), JSON.stringify(priorPolicy)],
  };
}

// 两代标志与对应变更同事务提交，已删除的角色重启不会复原。
export function seedRoles(): SqlStatement[] {
  const conciergeTools = priorBuiltins[0]!.builtinTools!;
  const prevV35Tools = conciergeTools.filter((t) => t !== "conversation_search");
  const prevPreV35Tools = prevV35Tools.filter((t) => !workflowTools.includes(t));
  return [
    // 只升级仍使用默认清单的旧总管家，不覆盖人手收窄的权限。
    {
      sql: "UPDATE agent_roles SET builtin_tools_json=? WHERE id='concierge' AND is_builtin=1 AND builtin_tools_json IN (?,?)",
      params: [
        JSON.stringify(conciergeTools),
        JSON.stringify(prevV35Tools),
        JSON.stringify(prevPreV35Tools),
      ],
    },
    ...priorBuiltins.map(r => roleStatement(builtin(r), "seed")),
    ...priorBuiltins.filter(r => r.kind !== "concierge").map(upgradeDefaultWorker),
    roleStatement(builtin(developer), "seedDeveloper"),
    { sql: "INSERT OR IGNORE INTO meta_counters (key,value) VALUES ('roles_v39_seeded',1)" },
    { sql: "INSERT OR IGNORE INTO meta_counters (key,value) VALUES ('roles_seeded',1)" },
  ];
}

function skillRow(r: SkillRow): Skill {
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    description: r.description,
    contentMd: r.content_md,
    injectMode: r.inject_mode,
    sourceUri: r.source_uri,
    enabled: !!r.enabled,
  };
}

function buildSkill(r: SkillInput): Skill {
  const injectMode = r.injectMode ?? "on_demand";
  if (injectMode !== "always" && injectMode !== "on_demand") throw new Error("无效技能注入方式");
  return {
    id: r.id ?? ulid(),
    slug: slug(r.slug),
    name: string(r.name, true),
    description: string(r.description ?? ""),
    contentMd: string(r.contentMd, true),
    injectMode,
    sourceUri: r.sourceUri == null ? null : string(r.sourceUri),
    enabled: flag(r.enabled ?? true),
  };
}

function skillStatement(r: Skill, update = false): SqlStatement {
  return {
    sql: update
      ? "UPDATE skills SET slug=?,name=?,description=?,content_md=?,inject_mode=?,source_uri=?,enabled=? WHERE id=?"
      : "INSERT INTO skills (slug,name,description,content_md,inject_mode,source_uri,enabled,id) VALUES (?,?,?,?,?,?,?,?)",
    params: [r.slug, r.name, r.description, r.contentMd, r.injectMode, r.sourceUri, Number(r.enabled), r.id],
  };
}

function mcpRow(r: McpRow): McpServer {
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    transport: r.transport,
    command: r.command,
    args: JSON.parse(r.args_json),
    url: r.url,
    hasEnv: !!r.env_enc,
    hasHeaders: !!r.headers_enc,
    toolAllowlist: JSON.parse(r.tool_allowlist_json),
    requireGateTools: JSON.parse(r.require_gate_tools_json),
    enabled: !!r.enabled,
    revision: r.revision,
  };
}

export type StoredMcpServer = McpServer & { env: Record<string, string>; headers: Record<string, string> };

export class AgentConfigService {
  private readonly db: UnifiedDB;
  private readonly secret?: string;

  constructor(db: UnifiedDB, encryptionSecret?: string) {
    this.db = db;
    this.secret = encryptionSecret;
  }

  async listRoles() {
    return (await this.db.query<RoleRow>("SELECT * FROM agent_roles ORDER BY slug")).map(roleRow);
  }

  async getRole(id: string) {
    const row = await this.db.first<RoleRow>("SELECT * FROM agent_roles WHERE id=?", [id]);
    return row ? roleRow(row) : null;
  }

  async upsertRole(input: RoleInput) {
    const old = input.id ? await this.getRole(input.id) : null;
    if (input.id && !old) throw new Error("待修改的角色不存在");
    const role = buildRole(input, old ?? undefined);
    if (
      (input.skillIds || input.mcpServerIds) &&
      (await this.db.first(
        `SELECT 1 FROM json_each(?) WHERE value NOT IN (SELECT id FROM skills)
       UNION ALL SELECT 1 FROM json_each(?) WHERE value NOT IN (SELECT id FROM mcp_servers) LIMIT 1`,
        [JSON.stringify(role.skillIds), JSON.stringify(role.mcpServerIds)],
      ))
    )
      throw new Error("角色绑定的技能或 MCP 服务不存在");
    const stmt = roleStatement(role, old ? "update" : "insert");
    await this.db.run(stmt.sql, stmt.params);
    return role;
  }

  async deleteRole(id: string) {
    return (await this.db.run("DELETE FROM agent_roles WHERE id=?", [id])).changes > 0;
  }

  async listSkills() {
    return (await this.db.query<SkillRow>("SELECT * FROM skills ORDER BY slug")).map(skillRow);
  }

  async getSkill(id: string) {
    const row = await this.db.first<SkillRow>("SELECT * FROM skills WHERE id=?", [id]);
    return row ? skillRow(row) : null;
  }

  async upsertSkill(input: SkillInput) {
    const old = input.id ? await this.getSkill(input.id) : null;
    if (input.id && !old) throw new Error("待修改的技能不存在");
    const skill = buildSkill({ ...old, ...input, id: old?.id });
    const stmt = skillStatement(skill, !!old);
    await this.db.run(stmt.sql, stmt.params);
    return skill;
  }

  private async removeBinding(table: "skills" | "mcp_servers", id: string) {
    const column = table === "skills" ? "skill_ids_json" : "mcp_server_ids_json";
    const [removed] = await this.db.batch([
      { sql: `DELETE FROM ${table} WHERE id=?`, params: [id] },
      {
        sql: `UPDATE agent_roles SET ${column} = (
                SELECT json_group_array(value) FROM json_each(${column}) WHERE value != ?
              ) WHERE EXISTS (SELECT 1 FROM json_each(${column}) WHERE value=?)`,
        params: [id, id],
      },
    ]);
    return removed!.changes > 0;
  }

  deleteSkill(id: string) {
    return this.removeBinding("skills", id);
  }

  async importDefinitions(inputs: SkillInput[], role?: RoleInput) {
    const skills = inputs.map((s) => buildSkill({ ...s, id: undefined }));
    const statements = skills.map((s) => skillStatement(s));
    const created = role && buildRole({ ...role, skillIds: skills.map((s) => s.id), mcpServerIds: [] });
    if (created) statements.push(roleStatement(created, "insert"));
    await this.db.batch(statements);
    return { role: created, skills };
  }

  async listMcpServers() {
    return (await this.db.query<McpRow>("SELECT * FROM mcp_servers ORDER BY slug")).map(mcpRow);
  }

  async getMcpServer(id: string) {
    const row = await this.db.first<McpRow>("SELECT * FROM mcp_servers WHERE id=?", [id]);
    return row ? mcpRow(row) : null;
  }

  async getStoredMcpServer(id: string): Promise<StoredMcpServer> {
    const row = await this.db.first<McpRow>("SELECT * FROM mcp_servers WHERE id=?", [id]);
    if (!row?.enabled) throw new Error("MCP 服务不存在或已停用");
    const open = async (raw: string) => {
      if (!raw) return {};
      if (!raw.startsWith("aesgcm:v1:")) throw new Error("MCP 凭证未加密");
      return JSON.parse(await decryptSecret(raw, this.secret));
    };
    return { ...mcpRow(row), env: await open(row.env_enc), headers: await open(row.headers_enc) };
  }

  async upsertMcpServer(input: McpServerInput) {
    const row = input.id
      ? await this.db.first<McpRow>("SELECT * FROM mcp_servers WHERE id=?", [input.id])
      : null;
    if (input.id && !row) throw new Error("待修改的 MCP 服务不存在");
    const old = row && mcpRow(row);
    const r = { ...old, ...input };
    if (r.transport !== "http" && r.transport !== "stdio") throw new Error("无效 MCP 传输协议");
    const command = r.transport === "stdio" ? string(r.command, true) : null;
    const args = command ? strings(r.args ?? []) : [];
    const url = command ? null : string(r.url, true);
    if (url) {
      const u = URL.parse(url);
      if (!u || !["http:", "https:"].includes(u.protocol) || u.username || u.password || u.search || u.hash) {
        throw new Error("MCP 端点需为无凭证的 HTTP(S) URL，鉴权请使用请求头");
      }
    }
    const allow = [...new Set(strings(r.toolAllowlist ?? []))];
    const gated = [...new Set(strings(r.requireGateTools ?? []))];
    if (allow.some((t) => !/^[\w.-]{1,128}$/.test(t)) || gated.some((t) => !allow.includes(t))) {
      throw new Error("工具名无效或需审批的工具未列入白名单");
    }
    const sameEndpoint =
      old && old.command === command && old.url === url && JSON.stringify(old.args) === JSON.stringify(args);
    const seal = async (value: unknown, previous?: string) => {
      if (value === undefined) return sameEndpoint ? (previous ?? "") : "";
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("凭证必须是键值表");
      if (Object.keys(value).length === 0) return "";
      for (const [key, v] of Object.entries(value)) {
        if (!/^[\w-]+$/.test(key) || typeof v !== "string" || /[\r\n\0]/.test(v))
          throw new Error("MCP 凭证格式错误");
      }
      if (!this.secret) throw new Error("请先设置 PIPA_MASTER_SECRET 再保存 MCP 凭证");
      return encryptSecret(JSON.stringify(value), this.secret);
    };
    const id = old?.id ?? ulid();
    const params = [
      slug(r.slug),
      string(r.name, true),
      r.transport,
      command,
      JSON.stringify(args),
      url,
      await seal(input.env, row?.env_enc),
      await seal(input.headers, row?.headers_enc),
      JSON.stringify(allow),
      JSON.stringify(gated),
      Number(flag(r.enabled ?? true)),
      ulid(),
      id,
    ];
    const saved = await this.db.run(
      row
        ? `UPDATE mcp_servers SET slug=?,name=?,transport=?,command=?,args_json=?,url=?,env_enc=?,headers_enc=?,
         tool_allowlist_json=?,require_gate_tools_json=?,enabled=?,revision=? WHERE id=? AND revision=?`
        : `INSERT INTO mcp_servers (slug,name,transport,command,args_json,url,env_enc,headers_enc,
         tool_allowlist_json,require_gate_tools_json,enabled,revision,id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      row ? [...params, row.revision] : params,
    );
    if (!saved.changes) throw new Error("MCP 配置已变更，请刷新后重试");
    return (await this.getMcpServer(id))!;
  }

  deleteMcpServer(id: string) {
    return this.removeBinding("mcp_servers", id);
  }
}
