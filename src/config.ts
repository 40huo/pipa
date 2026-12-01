import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWrite } from "./vault.ts";

/** 可选的外部推送通道配置：仅存于本机 ~/.pipa/config.json，绝不进 vault 与日志。 */
export interface NotifyChannelConfig {
  enabled: boolean;
  webhookUrl?: string;
  levels?: ("info" | "ask" | "urgent")[];
}

/** 机器本地配置，不进 vault。PIPA_HOME 仅供测试隔离使用。 */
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
}

export const PIPA_HOME = process.env.PIPA_HOME ?? join(homedir(), ".pipa");
export const CONFIG_PATH = join(PIPA_HOME, "config.json");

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
  };
}

export function loadConfig(): Config {
  if (!existsSync(CONFIG_PATH)) return defaultConfig();
  try {
    const defaults = defaultConfig();
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    const names = (v: unknown) => Array.isArray(v) ? v.filter((name): name is string => typeof name === "string") : [];
    const connectors = parsed.trustedConnectors;
    const trustedConnectors = connectors && typeof connectors === "object" && !Array.isArray(connectors)
      ? Object.fromEntries(Object.entries(connectors).filter(([, command]) => typeof command === "string")) as Record<string, string> : {};
    const rawNotify = parsed.notify;
    const notify: NotifyChannelConfig | undefined = rawNotify && typeof rawNotify === "object" && !Array.isArray(rawNotify)
      ? {
          enabled: rawNotify.enabled === true,
          ...(typeof rawNotify.webhookUrl === "string" && rawNotify.webhookUrl.trim() ? { webhookUrl: rawNotify.webhookUrl.trim() } : {}),
          ...(Array.isArray(rawNotify.levels)
            ? { levels: rawNotify.levels.filter((lv: unknown): lv is "info" | "ask" | "urgent" => lv === "info" || lv === "ask" || lv === "urgent") }
            : {}),
        }
      : undefined;
    return { ...defaults, ...parsed, host: defaults.host, trustedRoles: names(parsed.trustedRoles), trustedConnectors, workerReadRoots: names(parsed.workerReadRoots), ...(notify ? { notify } : {}) };
  } catch {
    return defaultConfig();
  }
}

export function connectorAuthorized(config: Config, id: string, command: string): boolean {
  const grants = config.trustedConnectors;
  return !!grants && Object.hasOwn(grants, id) && grants[id] === command;
}

export function saveConfig(patch: Partial<Config>): Config {
  mkdirSync(PIPA_HOME, { recursive: true, mode: 0o700 });
  const next = { ...loadConfig(), ...patch };
  atomicWrite(CONFIG_PATH, JSON.stringify(next, null, 1));
  return next;
}
