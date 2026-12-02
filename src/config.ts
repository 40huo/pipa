import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { atomicWrite, META_DIR } from "./vault.ts";

/** 可选的外部推送通道配置：仅存于本机（.pipa/local.json），绝不进可同步配置与日志。 */
export interface NotifyChannelConfig {
  enabled: boolean;
  webhookUrl?: string;
  levels?: ("info" | "ask" | "urgent")[];
}

export type TuiThemeMode = "dark" | "light" | "auto";

export interface TuiPreferences {
  theme?: TuiThemeMode;
}

/** 可同步的知识库配置（<VAULT>/90-Meta/pipa.yaml）。 */
export interface VaultConfig {
  timezone?: string;
  maxWorkers?: number;
  workerReadRoots?: string[];
  routerRotatePercent?: number;
  routerRotateDays?: number;
  tui?: TuiPreferences;
}

/** 机器本地隔离配置（<VAULT>/.pipa/local.json），受 .gitignore 与守卫保护。 */
export interface LocalConfig {
  port?: number;
  token: string;
  trustedRoles: string[];
  trustedConnectors: Record<string, string>;
  notify?: NotifyChannelConfig;
}

/** 运行时合并后的完整配置视图。 */
export interface Config {
  vault?: string;
  timezone: string;
  host: string;
  port: number;
  maxWorkers: number;
  token: string;
  /** 角色和连接器中的宿主能力须从机器本地配置显式启用。 */
  trustedRoles?: string[];
  trustedConnectors?: Record<string, string>;
  workerReadRoots?: string[];
  /** Router 会话上下文占用超过该百分比时自动交接轮换（默认 65；0 表示禁用）。 */
  routerRotatePercent?: number;
  /** Router 会话存活超过该天数时自动交接轮换（默认 14；0 表示禁用）。 */
  routerRotateDays?: number;
  /** 可选外部推送通道（Webhook）。 */
  notify?: NotifyChannelConfig;
  /** TUI 界面偏好（可同步）。 */
  tui?: TuiPreferences;
}

export function expandHome(input: string): string {
  if (input === "~") return homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) return join(homedir(), input.slice(2));
  return input;
}

/**
 * 解析全局配置目录（默认遵循 XDG 规范落于 ~/.config/pipa/）：
 * PIPA_HOME > $XDG_CONFIG_HOME/pipa > ~/.config/pipa。
 */
export function defaultGlobalConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PIPA_HOME?.trim()) return resolve(expandHome(env.PIPA_HOME.trim()));
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return join(xdg ? resolve(expandHome(xdg)) : join(homedir(), ".config"), "pipa");
}

export const PIPA_HOME = defaultGlobalConfigDir();
export const CONFIG_PATH = join(PIPA_HOME, "config.json");

const LAST_VAULT_FILE = "last-vault";
const GITIGNORE_CONTENT = "# 本机运行态、会话与安全凭证，禁止提交到 Git（若 Vault 位于 iCloud/Dropbox 请注意排除本目录）\n*\n";

export function vaultRuntimeDir(vault: string): string {
  return join(vault, ".pipa");
}

export function vaultConfigPath(vault: string): string {
  return join(vault, META_DIR, "pipa.yaml");
}

export function localConfigPath(vault: string): string {
  return join(vaultRuntimeDir(vault), "local.json");
}

/** 确保 <VAULT>/.pipa/ 目录与 .gitignore 存在。 */
export function ensureVaultRuntimeDir(vault: string): string {
  const dir = vaultRuntimeDir(vault);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const gitignore = join(dir, ".gitignore");
  if (!existsSync(gitignore)) atomicWrite(gitignore, GITIGNORE_CONTENT);
  return dir;
}

export function defaultConfig(): Config {
  return {
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai",
    host: "127.0.0.1",
    port: 7420,
    maxWorkers: 3,
    token: crypto.randomUUID().replaceAll("-", ""),
    trustedRoles: [],
    trustedConnectors: {},
    routerRotatePercent: 65,
    routerRotateDays: 14,
    tui: { theme: "dark" },
  };
}

function cleanStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function cleanTrustedConnectors(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(([, command]) => typeof command === "string"),
  ) as Record<string, string>;
}

function cleanNotify(value: unknown): NotifyChannelConfig | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const levels = Array.isArray(raw.levels)
    ? raw.levels.filter((lv): lv is "info" | "ask" | "urgent" => lv === "info" || lv === "ask" || lv === "urgent")
    : undefined;
  return {
    enabled: raw.enabled === true,
    ...(typeof raw.webhookUrl === "string" && raw.webhookUrl.trim() ? { webhookUrl: raw.webhookUrl.trim() } : {}),
    ...(levels ? { levels } : {}),
  };
}

function cleanTui(value: unknown): TuiPreferences | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const theme = (value as Record<string, unknown>).theme;
  if (theme === "dark" || theme === "light" || theme === "auto") return { theme };
  return undefined;
}

function cleanNonNegNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function cleanPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

function parseSyncConfig(raw: unknown): VaultConfig {
  if (!raw || typeof raw === "object" && Array.isArray(raw)) return {};
  const obj = (raw ?? {}) as Record<string, unknown>;
  const out: VaultConfig = {};
  if (typeof obj.timezone === "string" && obj.timezone.trim()) out.timezone = obj.timezone.trim();
  const maxWorkers = cleanPositiveInt(obj.maxWorkers);
  if (maxWorkers !== undefined) out.maxWorkers = maxWorkers;
  if (Array.isArray(obj.workerReadRoots)) out.workerReadRoots = cleanStringArray(obj.workerReadRoots);
  const rotatePercent = cleanNonNegNumber(obj.routerRotatePercent);
  if (rotatePercent !== undefined) out.routerRotatePercent = rotatePercent;
  const rotateDays = cleanNonNegNumber(obj.routerRotateDays);
  if (rotateDays !== undefined) out.routerRotateDays = rotateDays;
  const tui = cleanTui(obj.tui);
  if (tui) out.tui = tui;
  return out;
}

function parseLocalConfig(raw: unknown, fallbackToken: string): LocalConfig {
  const obj = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const port = cleanPositiveInt(obj.port);
  return {
    ...(port !== undefined ? { port } : {}),
    token: typeof obj.token === "string" && obj.token.trim() ? obj.token.trim() : fallbackToken,
    trustedRoles: cleanStringArray(obj.trustedRoles),
    trustedConnectors: cleanTrustedConnectors(obj.trustedConnectors),
    ...(cleanNotify(obj.notify) ? { notify: cleanNotify(obj.notify) } : {}),
  };
}

function yamlScalar(value: string | number | boolean): string {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (
    value === "" ||
    /[\n:"#\[\]{}&*!|>'%@`,]/.test(value) ||
    /^\s|\s$/.test(value) ||
    /^(true|false|null|~|-?\d)/i.test(value) ||
    value.endsWith(":") ||
    value.includes(": ")
  ) {
    return JSON.stringify(value);
  }
  return value;
}

/** 将可同步的 VaultConfig 格式化为 Obsidian 友好的块状 YAML。 */
function formatVaultYaml(cfg: VaultConfig): string {
  const lines = ["# pipa 知识库配置（可安全同步；密钥、Webhook 与本机授权存放在 .pipa/local.json）"];
  if (cfg.timezone) lines.push(`timezone: ${yamlScalar(cfg.timezone)}`);
  if (cfg.maxWorkers !== undefined) lines.push(`maxWorkers: ${cfg.maxWorkers}`);
  if (cfg.workerReadRoots !== undefined) {
    if (cfg.workerReadRoots.length === 0) lines.push("workerReadRoots: []");
    else {
      lines.push("workerReadRoots:");
      for (const root of cfg.workerReadRoots) lines.push(`  - ${yamlScalar(root)}`);
    }
  }
  if (cfg.routerRotatePercent !== undefined) lines.push(`routerRotatePercent: ${cfg.routerRotatePercent}`);
  if (cfg.routerRotateDays !== undefined) lines.push(`routerRotateDays: ${cfg.routerRotateDays}`);
  if (cfg.tui?.theme) {
    lines.push("tui:");
    lines.push(`  theme: ${yamlScalar(cfg.tui.theme)}`);
  }
  return `${lines.join("\n")}\n`;
}

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

export function readLastVault(globalHome = PIPA_HOME): string | undefined {
  const file = join(globalHome, LAST_VAULT_FILE);
  if (!existsSync(file)) return undefined;
  try {
    const raw = readFileSync(file, "utf8").trim();
    return raw ? resolve(expandHome(raw)) : undefined;
  } catch {
    return undefined;
  }
}

export function writeLastVault(vault: string, globalHome = PIPA_HOME): void {
  mkdirSync(globalHome, { recursive: true, mode: 0o700 });
  atomicWrite(join(globalHome, LAST_VAULT_FILE), `${resolve(expandHome(vault))}\n`);
}

export interface DiscoverVaultOptions {
  cliArg?: string;
  envVault?: string;
  cwd?: string;
  globalHome?: string;
  /** 兼容读取历史全局目录（如旧版 ~/.pipa/）；测试与显式隔离时默认为空。 */
  legacyHomes?: string[];
}

export interface VaultDiscovery {
  vault: string;
  source: "arg" | "env" | "cwd" | "last" | "legacy";
}

function resolveLegacyHomes(globalHome: string, explicit?: string[]): string[] {
  if (explicit !== undefined) return explicit;
  // 显式注入 globalHome 或设置 PIPA_HOME 时严禁回退到真实用户目录，保证测试隔离。
  if (globalHome !== PIPA_HOME || process.env.PIPA_HOME?.trim()) return [];
  const legacy = join(homedir(), ".pipa");
  return legacy === globalHome ? [] : [legacy];
}

/**
 * 按约定优先级寻址 Vault：
 * 1. 显式 CLI 参数
 * 2. PIPA_VAULT 环境变量
 * 3. 从 cwd 逐级向上探测 .pipa/ 或 90-Meta/runbook.md
 * 4. ~/.config/pipa/last-vault 轻量指针（并只读兼容旧 ~/.pipa/last-vault）
 * 5. 存量 ~/.config/pipa/config.json 或旧 ~/.pipa/config.json 里的 vault
 */
export function discoverVault(opts: DiscoverVaultOptions = {}): VaultDiscovery | undefined {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const globalHome = opts.globalHome ?? PIPA_HOME;
  const legacyHomes = resolveLegacyHomes(globalHome, opts.legacyHomes);

  if (opts.cliArg?.trim()) {
    return { vault: resolve(cwd, expandHome(opts.cliArg.trim())), source: "arg" };
  }
  if (opts.envVault?.trim()) {
    return { vault: resolve(cwd, expandHome(opts.envVault.trim())), source: "env" };
  }

  let dir = cwd;
  while (true) {
    if (existsSync(join(dir, ".pipa")) || existsSync(join(dir, META_DIR, "runbook.md"))) {
      return { vault: dir, source: "cwd" };
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  for (const homeDir of [globalHome, ...legacyHomes]) {
    const last = readLastVault(homeDir);
    if (last && existsSync(last)) {
      return { vault: last, source: "last" };
    }
  }

  for (const homeDir of [globalHome, ...legacyHomes]) {
    const legacyFile = join(homeDir, "config.json");
    if (!existsSync(legacyFile)) continue;
    try {
      const parsed = JSON.parse(readFileSync(legacyFile, "utf8")) as { vault?: unknown };
      if (typeof parsed.vault === "string" && parsed.vault.trim()) {
        const legacyVault = resolve(expandHome(parsed.vault.trim()));
        if (existsSync(legacyVault)) return { vault: legacyVault, source: "legacy" };
      }
    } catch {
      // 旧配置损坏时不阻断启动，交给引导重新指定目录。
    }
  }
  return undefined;
}

function rewriteSessionPrefix(filePath: unknown, oldSessions: string, oldSessionsReal: string, newSessions: string): unknown {
  if (typeof filePath !== "string" || !filePath) return filePath;
  for (const prefix of [oldSessions, oldSessionsReal]) {
    const normalized = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
    if (filePath === normalized || filePath.startsWith(`${normalized}/`)) {
      return `${newSessions}${filePath.slice(normalized.length)}`;
    }
  }
  return filePath;
}

/**
 * 若存在旧的全局 config.json（~/.config/pipa/ 或旧版 ~/.pipa/）且指向当前 Vault，而 <VAULT>/.pipa/local.json 尚未建立，
 * 则无损复制迁移配置、状态账本、outbox、sessions、audit 与 pi-agent，并重写会话路径。
 * 旧全局目录中的原文件保留作为备份，同时将 last-vault 指针更新到新目录。
 */
export function migrateLegacyIfNeeded(vault: string, globalHome = PIPA_HOME, legacyHomes?: string[]): boolean {
  const localPath = localConfigPath(vault);
  if (existsSync(localPath)) return false;

  const candidates = [globalHome, ...resolveLegacyHomes(globalHome, legacyHomes)];
  let sourceHome: string | undefined;
  let legacy: Record<string, unknown> | undefined;
  for (const dir of candidates) {
    const legacyConfigFile = join(dir, "config.json");
    if (!existsSync(legacyConfigFile)) continue;
    try {
      const parsed = JSON.parse(readFileSync(legacyConfigFile, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.vault !== "string" || !obj.vault.trim()) continue;
      if (safeRealpath(expandHome(obj.vault.trim())) !== safeRealpath(vault)) continue;
      sourceHome = dir;
      legacy = obj;
      break;
    } catch {
      continue;
    }
  }
  if (!sourceHome || !legacy) return false;

  const runtimeDir = ensureVaultRuntimeDir(vault);
  const yamlPath = vaultConfigPath(vault);
  if (!existsSync(yamlPath)) {
    const syncCfg = parseSyncConfig(legacy);
    atomicWrite(yamlPath, formatVaultYaml({ ...syncCfg, tui: syncCfg.tui ?? { theme: "dark" } }));
  }

  const defaults = defaultConfig();
  const localCfg = parseLocalConfig(legacy, defaults.token);
  atomicWrite(localPath, `${JSON.stringify(localCfg, null, 1)}\n`);

  for (const dirName of ["outbox", "sessions", "audit", "pi-agent"]) {
    const src = join(sourceHome, dirName);
    const dst = join(runtimeDir, dirName);
    if (existsSync(src) && !existsSync(dst)) {
      cpSync(src, dst, { recursive: true });
    }
  }

  const oldState = join(sourceHome, "state.json");
  const newState = join(runtimeDir, "state.json");
  if (existsSync(oldState) && !existsSync(newState)) {
    try {
      const state = JSON.parse(readFileSync(oldState, "utf8")) as Record<string, unknown>;
      const oldSessions = join(sourceHome, "sessions");
      const oldSessionsReal = safeRealpath(oldSessions);
      const newSessions = join(runtimeDir, "sessions");
      if (state.router && typeof state.router === "object") {
        const router = state.router as Record<string, unknown>;
        router.sessionFile = rewriteSessionPrefix(router.sessionFile, oldSessions, oldSessionsReal, newSessions);
      }
      if (Array.isArray(state.assignments)) {
        for (const item of state.assignments) {
          if (item && typeof item === "object") {
            const a = item as Record<string, unknown>;
            a.sessionFile = rewriteSessionPrefix(a.sessionFile, oldSessions, oldSessionsReal, newSessions);
          }
        }
      }
      if (Array.isArray(state.poisonedSessions)) {
        state.poisonedSessions = state.poisonedSessions.map((p) => rewriteSessionPrefix(p, oldSessions, oldSessionsReal, newSessions));
      }
      atomicWrite(newState, JSON.stringify(state, null, 1));
    } catch {
      cpSync(oldState, newState);
    }
  }

  writeLastVault(vault, globalHome);
  return true;
}

function readSyncYaml(vault: string): VaultConfig {
  const file = vaultConfigPath(vault);
  if (!existsSync(file)) return {};
  try {
    return parseSyncConfig(Bun.YAML.parse(readFileSync(file, "utf8")));
  } catch {
    return {};
  }
}

function readLocalJson(vault: string): { exists: boolean; local: LocalConfig } {
  const defaults = defaultConfig();
  const file = localConfigPath(vault);
  if (!existsSync(file)) return { exists: false, local: parseLocalConfig({}, defaults.token) };
  try {
    return { exists: true, local: parseLocalConfig(JSON.parse(readFileSync(file, "utf8")), defaults.token) };
  } catch {
    return { exists: false, local: parseLocalConfig({}, defaults.token) };
  }
}

/** 读取指定 Vault 的双层配置（90-Meta/pipa.yaml + .pipa/local.json），必要时自动迁入旧配置。 */
export function loadVaultConfig(vault: string, globalHome = PIPA_HOME, legacyHomes?: string[]): Config {
  const resolvedVault = resolve(expandHome(vault));
  migrateLegacyIfNeeded(resolvedVault, globalHome, legacyHomes);
  ensureVaultRuntimeDir(resolvedVault);

  const defaults = defaultConfig();
  const syncCfg = readSyncYaml(resolvedVault);
  const { exists, local } = readLocalJson(resolvedVault);
  if (!exists) {
    atomicWrite(localConfigPath(resolvedVault), `${JSON.stringify(local, null, 1)}\n`);
  }

  return {
    ...defaults,
    ...syncCfg,
    ...local,
    vault: resolvedVault,
    host: defaults.host,
    tui: { ...defaults.tui, ...syncCfg.tui },
  };
}

const SYNC_KEYS = new Set<keyof Config>(["timezone", "maxWorkers", "workerReadRoots", "routerRotatePercent", "routerRotateDays", "tui"]);
const LOCAL_KEYS = new Set<keyof Config>(["port", "token", "trustedRoles", "trustedConnectors", "notify"]);

/** 按字段归属分别原子写回 90-Meta/pipa.yaml 与 .pipa/local.json。 */
export function saveVaultConfig(vault: string, patch: Partial<Config>, globalHome = PIPA_HOME): Config {
  const resolvedVault = resolve(expandHome(vault));
  ensureVaultRuntimeDir(resolvedVault);
  const current = loadVaultConfig(resolvedVault, globalHome);
  const merged: Config = {
    ...current,
    ...patch,
    vault: resolvedVault,
    host: "127.0.0.1",
  };

  const keys = Object.keys(patch) as (keyof Config)[];
  if (keys.some((k) => SYNC_KEYS.has(k))) {
    const syncCfg: VaultConfig = {
      ...(merged.timezone ? { timezone: merged.timezone } : {}),
      maxWorkers: merged.maxWorkers,
      ...(merged.workerReadRoots !== undefined ? { workerReadRoots: merged.workerReadRoots } : {}),
      ...(merged.routerRotatePercent !== undefined ? { routerRotatePercent: merged.routerRotatePercent } : {}),
      ...(merged.routerRotateDays !== undefined ? { routerRotateDays: merged.routerRotateDays } : {}),
      ...(merged.tui ? { tui: merged.tui } : {}),
    };
    atomicWrite(vaultConfigPath(resolvedVault), formatVaultYaml(syncCfg));
  }

  if (keys.some((k) => LOCAL_KEYS.has(k)) || !existsSync(localConfigPath(resolvedVault))) {
    const localCfg: LocalConfig = {
      ...(merged.port !== undefined ? { port: merged.port } : {}),
      token: merged.token,
      trustedRoles: merged.trustedRoles ?? [],
      trustedConnectors: merged.trustedConnectors ?? {},
      ...(merged.notify ? { notify: merged.notify } : {}),
    };
    atomicWrite(localConfigPath(resolvedVault), `${JSON.stringify(localCfg, null, 1)}\n`);
  }

  return merged;
}

/** 兼容保留：读取全局 config.json（供已有单测与未 setup 时的默认结构使用）。 */
export function loadConfig(): Config {
  if (!existsSync(CONFIG_PATH)) return defaultConfig();
  try {
    const defaults = defaultConfig();
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Record<string, unknown>;
    const notify = cleanNotify(parsed.notify);
    return {
      ...defaults,
      ...(parsed as Partial<Config>),
      host: defaults.host,
      trustedRoles: cleanStringArray(parsed.trustedRoles),
      trustedConnectors: cleanTrustedConnectors(parsed.trustedConnectors),
      workerReadRoots: cleanStringArray(parsed.workerReadRoots),
      ...(notify ? { notify } : {}),
    };
  } catch {
    return defaultConfig();
  }
}

export function connectorAuthorized(config: Config, id: string, command: string): boolean {
  const grants = config.trustedConnectors;
  return !!grants && Object.hasOwn(grants, id) && grants[id] === command;
}

/** 兼容保留：写入全局 config.json。 */
export function saveConfig(patch: Partial<Config>): Config {
  mkdirSync(PIPA_HOME, { recursive: true, mode: 0o700 });
  const next = { ...loadConfig(), ...patch };
  atomicWrite(CONFIG_PATH, JSON.stringify(next, null, 1));
  return next;
}
