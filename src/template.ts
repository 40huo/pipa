import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ensureVaultRuntimeDir } from "./config.ts";
import { findPackageRoot } from "./paths.ts";

const templateRoot = join(findPackageRoot(import.meta.url), "template");

/**
 * 确保 vault 有骨架：目录建全，90-Meta 缺失时把模板原样落盘
 * （runbook 与角色是 agent 的"人格"，必须随版本分发，不能靠模型即兴写）。
 */
export function ensureVault(vault: string): void {
  mkdirSync(vault, { recursive: true });
  for (const dir of ["00-Inbox", "10-Projects", "20-Areas", "30-Knowledge", "40-Journal", "50-Tasks/artifacts", "60-Archive"]) {
    mkdirSync(join(vault, dir), { recursive: true });
  }
  const meta = join(vault, "90-Meta");
  if (!existsSync(join(meta, "runbook.md"))) {
    // force: false 避免在缺 runbook.md 时覆写已迁入或手改的 pipa.yaml / schedules.yaml。
    cpSync(join(templateRoot, "meta"), meta, { recursive: true, force: false });
  }
  // 老 vault 升级时补命令模板目录：只在缺失时落盘，之后人怎么改都不碰。
  const prompts = join(meta, "prompts");
  if (!existsSync(prompts)) {
    mkdirSync(prompts, { recursive: true });
    cpSync(join(templateRoot, "meta", "prompts"), prompts, { recursive: true });
  }
  // 老 vault 升级时补可同步配置模板；已存在则尊重人手改过的设置。
  const pipaYaml = join(meta, "pipa.yaml");
  const templateYaml = join(templateRoot, "meta", "pipa.yaml");
  if (!existsSync(pipaYaml) && existsSync(templateYaml)) {
    cpSync(templateYaml, pipaYaml);
  }
  ensureVaultRuntimeDir(vault);
}

/** 模板里定义了哪些文件，给 doctor 用。 */
export function templateFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), rel);
      else out.push(rel);
    }
  };
  walk(join(templateRoot, "meta"), "");
  return out;
}
