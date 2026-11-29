import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession,
  createEditToolDefinition,
  createMcpExtension,
  createWriteToolDefinition,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type ExtensionAPI,
  type McpServerConfig,
  type ToolCallEventResult,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { bedrockProviderModule } from "@earendil-works/pi-ai/bedrock-provider";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import { setBedrockProviderModule } from "@earendil-works/pi-ai/compat";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { CompiledRole, McpDef } from "./roles.ts";
import { containsPath, scopedPath } from "./paths.ts";
import { atomicWrite } from "./vault.ts";

/** 一次工具调用的守卫入参。 */
export type GuardEvent = { toolName: string; input: Record<string, unknown> };
export type Guard = (event: GuardEvent) => Promise<ToolCallEventResult | undefined>;

export interface SessionSpec {
  role: CompiledRole;
  cwd: string;
  /** 接在角色指令之后的系统提示词，例如 runbook 与 memory。 */
  extraSystem?: string[];
  /** 额外的文件型 Prompt Template 目录（如 vault 的 90-Meta/prompts）；绝不加载用户全局目录。 */
  promptTemplatePaths?: string[];
  tools: ToolDefinition[];
  guard: Guard;
  files?: { vault: string; validateWrite: (path: string, content: string) => void };
  sessionManager: SessionManager;
  onEvent: (event: AgentSessionEvent) => void;
}

/** 上下文占用的只读投影：pi SDK 的 ContextUsage 原样转出，null 表示模型还没给出可用估算。 */
export interface ContextUsageView {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

/** 从已打开的会话读取上下文占用；不发请求、不改状态。测试用假会话时允许缺这个方法。 */
export function sessionContextUsage(session: AgentSession): ContextUsageView | undefined {
  const read = (session as { getContextUsage?: () => { tokens: number | null; contextWindow: number; percent: number | null } | undefined }).getContextUsage;
  if (typeof read !== "function") return undefined;
  const usage = read.call(session);
  if (!usage) return undefined;
  return { tokens: usage.tokens, contextWindow: usage.contextWindow, percent: usage.percent };
}

function toMcpConfig(def: McpDef): McpServerConfig {
  const { name: _name, ...rest } = def;
  return rest as McpServerConfig;
}

/**
 * pi SDK 的全部用法都在这个文件里：共享的 ModelRuntime，以及"一份配置 → 一个会话"。
 * 这是唯一 import pi 的地方；升级 pi 时只有这里会坏。
 */
export class Host {
  readonly modelRuntime: ModelRuntime;
  readonly agentDir: string;
  private readonly piDir: string;

  private constructor(modelRuntime: ModelRuntime, agentDir: string, piDir: string) {
    this.modelRuntime = modelRuntime;
    this.agentDir = agentDir;
    this.piDir = piDir;
  }

  static async create(home: string, modelDir = join(homedir(), ".pi", "agent")): Promise<Host> {
    // pi 给 Bun 准备的两步，见 pi 包内 dist/bun/runtime-setup.js。
    registerBunOAuthFlows();
    setBedrockProviderModule(bedrockProviderModule);
    const agentDir = join(home, "pi-agent");
    mkdirSync(agentDir, { recursive: true });
    const piDir = modelDir;
    const modelsJson = join(piDir, "models.json");
    const modelRuntime = await ModelRuntime.create({
      authPath: join(piDir, "auth.json"),
      modelsPath: existsSync(modelsJson) ? modelsJson : null,
      // 缓存写在 pipa 自己的目录里，不动用户的 ~/.pi/agent。
      modelsStorePath: join(agentDir, "models-store.json"),
      allowModelNetwork: false,
    });
    return new Host(modelRuntime, agentDir, piDir);
  }

  /** "provider/model" → Model。省略时取用户 pi 设置里的默认模型，再不行取第一个可用的。 */
  async resolveModel(ref?: string): Promise<Model<Api>> {
    if (ref) {
      const [providerId, ...rest] = ref.split("/");
      const model = this.modelRuntime.getModel(providerId, rest.join("/"));
      if (!model) throw new Error(`找不到模型 ${ref}`);
      return model;
    }
    try {
      const settings = JSON.parse(readFileSync(join(this.piDir, "settings.json"), "utf8"));
      if (settings.defaultProvider && settings.defaultModel) {
        const model = this.modelRuntime.getModel(settings.defaultProvider, settings.defaultModel);
        if (model) return model;
      }
    } catch {
      // 没有用户设置就用第一个可用的模型。
    }
    const first = (await this.modelRuntime.getAvailable())[0];
    if (!first) throw new Error("没有可用的模型：先用 `pi auth login <provider>` 登录，或在 models.json 里配置一个兼容端点");
    return first;
  }

  async open(spec: SessionSpec): Promise<AgentSession> {
    const { role, cwd } = spec;
    const toolNames = spec.tools.map((t) => t.name);
    const factories: ((pi: ExtensionAPI) => void)[] = [];
    if (role.mcp.length) factories.push(createMcpExtension() as unknown as (pi: ExtensionAPI) => void);
    factories.push((pi) => {
      for (const def of role.mcp) pi.registerMcpServer(def.name, toMcpConfig(def));
    });
    factories.push((pi) => {
      pi.on("tool_call", (event) => spec.guard(event as unknown as GuardEvent));
    });

    const settingsManager = SettingsManager.inMemory();
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir: this.agentDir,
      settingsManager,
      // 资源全部显式给出：不带用户的全局扩展、skills、上下文文件、模板与主题。
      noExtensions: true,
      noSkills: true,
      noContextFiles: true,
      noPromptTemplates: true,
      noThemes: true,
      additionalSkillPaths: role.skills,
      additionalPromptTemplatePaths: spec.promptTemplatePaths,
      systemPrompt: role.prompt === "replace" ? [role.instructions, ...(spec.extraSystem ?? [])].join("\n\n") : undefined,
      appendSystemPrompt: role.prompt === "replace" ? undefined : [role.instructions, ...(spec.extraSystem ?? [])],
      extensionFactories: factories as never,
    });
    await loader.reload();

    const expected = [...role.tools, ...toolNames];
    const fsTools: ToolDefinition[] = [];
    const files = spec.files;
    if (files) {
      const root = scopedPath(files.vault, files.vault);
      const checked = (path: string) => scopedPath(containsPath(root, path) ? root : files.vault, path);
      const regular = (path: string) => {
        const st = lstatSync(path);
        if (!st.isFile() || st.nlink !== 1) throw new Error("目标不是独立的普通文件");
      };
      const writeFile = async (path: string, content: string) => {
        const safe = checked(path);
        const exists = existsSync(safe);
        if (exists) regular(safe);
        files.validateWrite(safe, content);
        atomicWrite(safe, content);
      };
      // SDK 的注册表接收异构 schema；抹去具体参数类型前，每个定义由原工具工厂完成类型校验。
      if (expected.includes("write")) fsTools.push(createWriteToolDefinition(cwd, { operations: { mkdir: async (dir) => { mkdirSync(checked(dir), { recursive: true }); }, writeFile } }) as unknown as ToolDefinition);
      if (expected.includes("edit")) fsTools.push(createEditToolDefinition(cwd, { operations: {
        access: async (path) => { regular(checked(path)); },
        readFile: async (path) => { const safe = checked(path); regular(safe); return readFileSync(safe); },
        writeFile,
      } }) as unknown as ToolDefinition);
    }
    const model = await this.resolveModel(role.model);
    const { session } = await createAgentSession({
      cwd,
      agentDir: this.agentDir,
      modelRuntime: this.modelRuntime,
      model,
      thinkingLevel: role.thinking as never,
      resourceLoader: loader,
      tools: expected,
      customTools: [...spec.tools, ...fsTools],
      sessionManager: spec.sessionManager,
      settingsManager,
    });
    await session.bindExtensions({});

    // 启动自检：实际生效的工具必须与编译结果完全一致，否则宁可不起。
    const active = session.getActiveToolNames();
    const mismatch = expected.filter((n) => !active.includes(n)).concat(active.filter((n) => !expected.includes(n)));
    const loadedSkills = loader.getSkills().skills.length;
    if (mismatch.length || loadedSkills !== role.skills.length) {
      session.dispose();
      throw new Error(`会话自检失败（角色 ${role.name}）：工具差异 ${JSON.stringify(mismatch)}，skill ${loadedSkills}/${role.skills.length}`);
    }
    session.subscribe(spec.onEvent);
    return session;
  }

  /** "provider/model"，给界面显示。 */
  async modelLabel(ref?: string): Promise<string> {
    const model = await this.resolveModel(ref);
    const provider = (model as unknown as { provider?: { id?: string } | string }).provider;
    const providerId = typeof provider === "string" ? provider : (provider?.id ?? "unknown");
    return `${providerId}/${model.id}`;
  }
}

/** 会话页 `/` 浮层的命令视图：来自 pi SDK 自动发现的文件模板与 skill，前端零硬编码。 */
export interface SlashCommandView {
  name: string;
  description?: string;
  argumentHint?: string;
  source: "prompt" | "skill";
}

/** 从一个已打开的会话纯读取可用命令；不发请求、不改状态。 */
export function sessionCommands(session: AgentSession): SlashCommandView[] {
  const commands: SlashCommandView[] = session.promptTemplates.map((t) => ({
    name: t.name,
    description: t.description || undefined,
    argumentHint: t.argumentHint,
    source: "prompt" as const,
  }));
  for (const skill of session.resourceLoader.getSkills().skills) {
    commands.push({ name: `skill:${skill.name}`, description: skill.description || undefined, source: "skill" });
  }
  return commands.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
