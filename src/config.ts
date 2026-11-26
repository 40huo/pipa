import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** 机器本地配置，不进 vault。PIPA_HOME 仅供测试隔离使用。 */
export interface Config {
  vault?: string;
  timezone: string;
  host: string;
  port: number;
  maxWorkers: number;
  token: string;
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
    openBrowser: true,
  };
}

export function loadConfig(): Config {
  if (!existsSync(CONFIG_PATH)) return defaultConfig();
  try {
    return { ...defaultConfig(), ...JSON.parse(readFileSync(CONFIG_PATH, "utf8")) };
  } catch {
    return defaultConfig();
  }
}

export function saveConfig(patch: Partial<Config>): Config {
  mkdirSync(PIPA_HOME, { recursive: true });
  const next = { ...loadConfig(), ...patch };
  const tmp = `${CONFIG_PATH}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 1));
  renameSync(tmp, CONFIG_PATH);
  return next;
}
