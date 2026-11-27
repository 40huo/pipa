import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWrite } from "./vault.ts";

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
  /** 为 false 时不自动打开浏览器（测试用）。 */
  openBrowser: boolean;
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
    openBrowser: true,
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
    return { ...defaults, ...parsed, host: defaults.host, trustedRoles: names(parsed.trustedRoles), trustedConnectors, workerReadRoots: names(parsed.workerReadRoots) };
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
