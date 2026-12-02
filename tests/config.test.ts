import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultGlobalConfigDir,
  discoverVault,
  loadVaultConfig,
  localConfigPath,
  migrateLegacyIfNeeded,
  readLastVault,
  saveVaultConfig,
  vaultConfigPath,
  vaultRuntimeDir,
  writeLastVault,
} from "../src/config.ts";
import { ensureVault } from "../src/template.ts";

const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "pipa-cfg-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe("全局配置目录解析", () => {
  test("默认落于 ~/.config/pipa，支持 XDG_CONFIG_HOME 与 PIPA_HOME 覆盖", () => {
    expect(defaultGlobalConfigDir({})).toBe(join(homedir(), ".config", "pipa"));
    expect(defaultGlobalConfigDir({ XDG_CONFIG_HOME: "/tmp/xdg-root" })).toBe("/tmp/xdg-root/pipa");
    expect(defaultGlobalConfigDir({ XDG_CONFIG_HOME: "/tmp/xdg-root", PIPA_HOME: "/tmp/pipa-override" })).toBe("/tmp/pipa-override");
  });
});

describe("Vault 寻址优先级", () => {
  test("按 cliArg > envVault > cwd 向上探测 > last-vault > legacy config > undefined 解析", () => {
    const root = tempDir();
    const globalHome = join(root, "global");
    const argVault = join(root, "arg-vault");
    const envVault = join(root, "env-vault");
    const cwdVault = join(root, "cwd-vault");
    const nested = join(cwdVault, "10-Projects", "sub");
    const lastVault = join(root, "last-vault");
    const legacyVault = join(root, "legacy-vault");
    for (const d of [argVault, envVault, nested, lastVault, legacyVault, globalHome]) mkdirSync(d, { recursive: true });
    mkdirSync(join(cwdVault, "90-Meta"), { recursive: true });
    writeFileSync(join(cwdVault, "90-Meta", "runbook.md"), "# runbook\n");
    writeLastVault(lastVault, globalHome);
    writeFileSync(join(globalHome, "config.json"), JSON.stringify({ vault: legacyVault }));

    expect(discoverVault({ cliArg: argVault, envVault, cwd: nested, globalHome })).toEqual({ vault: argVault, source: "arg" });
    expect(discoverVault({ envVault, cwd: nested, globalHome })).toEqual({ vault: envVault, source: "env" });
    expect(discoverVault({ cwd: nested, globalHome })).toEqual({ vault: cwdVault, source: "cwd" });
    expect(discoverVault({ cwd: root, globalHome })).toEqual({ vault: lastVault, source: "last" });

    rmSync(join(globalHome, "last-vault"));
    expect(discoverVault({ cwd: root, globalHome })).toEqual({ vault: legacyVault, source: "legacy" });

    rmSync(join(globalHome, "config.json"));
    expect(discoverVault({ cwd: root, globalHome })).toBeUndefined();
  });

  test("cwd 向上探测也能识别只有 .pipa/ 的目录", () => {
    const root = tempDir();
    const vault = join(root, "dot-vault");
    const sub = join(vault, "deep", "dir");
    mkdirSync(join(vault, ".pipa"), { recursive: true });
    mkdirSync(sub, { recursive: true });
    expect(discoverVault({ cwd: sub, globalHome: join(root, "empty") })).toEqual({ vault, source: "cwd" });
  });
});

describe("Vault 双层配置隔离", () => {
  test("敏感凭证只落 .pipa/local.json（0600），可同步字段只落 90-Meta/pipa.yaml，且自动写 .gitignore", () => {
    const root = tempDir();
    const vault = join(root, "vault");
    const globalHome = join(root, "global");
    ensureVault(vault);

    const cfg = loadVaultConfig(vault, globalHome);
    expect(cfg.vault).toBe(vault);
    expect(cfg.host).toBe("127.0.0.1");
    expect(cfg.token.length).toBeGreaterThan(8);
    expect(readFileSync(join(vaultRuntimeDir(vault), ".gitignore"), "utf8")).toContain("*");

    saveVaultConfig(vault, {
      maxWorkers: 5,
      timezone: "UTC",
      tui: { theme: "light" },
      token: "secret-web-token",
      trustedRoles: ["coder"],
      trustedConnectors: { mail: "python3 ~/unread.py" },
      notify: { enabled: true, webhookUrl: "https://hooks.example.com/abc", levels: ["urgent"] },
    });

    const yamlText = readFileSync(vaultConfigPath(vault), "utf8");
    expect(yamlText).toContain("maxWorkers: 5");
    expect(yamlText).toContain("timezone: UTC");
    expect(yamlText).toContain("theme: light");
    expect(yamlText).not.toContain("secret-web-token");
    expect(yamlText).not.toContain("trustedRoles");
    expect(yamlText).not.toContain("trustedConnectors");
    expect(yamlText).not.toContain("hooks.example.com");

    const localPath = localConfigPath(vault);
    const localJson = JSON.parse(readFileSync(localPath, "utf8")) as Record<string, unknown>;
    expect(localJson.token).toBe("secret-web-token");
    expect(localJson.trustedRoles).toEqual(["coder"]);
    expect(statSync(localPath).mode & 0o777).toBe(0o600);

    const reloaded = loadVaultConfig(vault, globalHome);
    expect(reloaded.maxWorkers).toBe(5);
    expect(reloaded.tui?.theme).toBe("light");
    expect(reloaded.trustedRoles).toEqual(["coder"]);
    expect(reloaded.notify?.webhookUrl).toBe("https://hooks.example.com/abc");
  });
});

describe("存量 ~/.pipa/ 无损迁移", () => {
  test("首次打开匹配旧 config.json 的 Vault 时自动复制配置、账本并重写 sessions 路径，且保留旧目录作备份", () => {
    const root = tempDir();
    const globalHome = join(root, "legacy-home");
    const vault = join(root, "vault");
    mkdirSync(join(globalHome, "sessions", "T-20261202-01"), { recursive: true });
    mkdirSync(join(globalHome, "outbox"), { recursive: true });
    mkdirSync(join(globalHome, "audit"), { recursive: true });
    mkdirSync(join(globalHome, "pi-agent"), { recursive: true });
    mkdirSync(vault, { recursive: true });

    const oldRouterSession = join(globalHome, "sessions", "router.jsonl");
    const oldWorkerSession = join(globalHome, "sessions", "T-20261202-01", "run.jsonl");
    writeFileSync(oldRouterSession, "{\"type\":\"session\"}\n");
    writeFileSync(oldWorkerSession, "{\"type\":\"session\"}\n");
    writeFileSync(join(globalHome, "outbox", "A-1.json"), "{\"assignmentId\":\"A-1\"}");
    writeFileSync(join(globalHome, "audit", "2026-12.jsonl"), "{\"t\":\"2026-12-02T10:00:00\"}\n");
    writeFileSync(join(globalHome, "pi-agent", "auth.json"), "{\"openai\":{\"type\":\"api_key\",\"key\":\"sk-test\"}}");
    writeFileSync(
      join(globalHome, "config.json"),
      JSON.stringify({
        vault,
        timezone: "Asia/Tokyo",
        maxWorkers: 4,
        token: "legacy-token-123",
        trustedRoles: ["coder"],
        trustedConnectors: { d: "echo 1" },
      }),
    );
    writeFileSync(
      join(globalHome, "state.json"),
      JSON.stringify({
        router: { sessionFile: oldRouterSession, createdAt: "2026-12-01T00:00:00" },
        decisions: [],
        assignments: [{ id: "A-1", taskId: "T-20261202-01", role: "coder", status: "done", createdAt: "2026-12-01T01:00:00", sessionFile: oldWorkerSession }],
        runs: {},
        missed: {},
        disabled: [],
        connectors: {},
        poisonedSessions: [oldWorkerSession],
      }),
    );

    expect(migrateLegacyIfNeeded(vault, globalHome)).toBe(true);
    // 二次调用幂等不重复迁移。
    expect(migrateLegacyIfNeeded(vault, globalHome)).toBe(false);

    const cfg = loadVaultConfig(vault, globalHome);
    expect(cfg.timezone).toBe("Asia/Tokyo");
    expect(cfg.maxWorkers).toBe(4);
    expect(cfg.token).toBe("legacy-token-123");
    expect(cfg.trustedRoles).toEqual(["coder"]);
    expect(readLastVault(globalHome)).toBe(vault);

    const migratedState = JSON.parse(readFileSync(join(vaultRuntimeDir(vault), "state.json"), "utf8")) as {
      router: { sessionFile: string };
      assignments: { sessionFile: string }[];
      poisonedSessions: string[];
    };
    expect(migratedState.router.sessionFile).toBe(join(vaultRuntimeDir(vault), "sessions", "router.jsonl"));
    expect(migratedState.assignments[0].sessionFile).toBe(join(vaultRuntimeDir(vault), "sessions", "T-20261202-01", "run.jsonl"));
    expect(migratedState.poisonedSessions[0]).toBe(join(vaultRuntimeDir(vault), "sessions", "T-20261202-01", "run.jsonl"));
    // 旧目录原文件完整保留。
    expect(readFileSync(join(globalHome, "config.json"), "utf8")).toContain("legacy-token-123");
    expect(readFileSync(join(vaultRuntimeDir(vault), "outbox", "A-1.json"), "utf8")).toContain("A-1");
  });

  test("从旧版 ~/.pipa/ 回退发现并迁入 ~/.config/pipa/ 与 Vault，不写回旧目录", () => {
    const root = tempDir();
    const xdgHome = join(root, "xdg-config-pipa");
    const legacyHome = join(root, "dot-pipa");
    const vaultA = join(root, "vault-a");
    const vaultB = join(root, "vault-b");
    mkdirSync(xdgHome, { recursive: true });
    mkdirSync(join(legacyHome, "sessions"), { recursive: true });
    mkdirSync(vaultA, { recursive: true });
    mkdirSync(vaultB, { recursive: true });

    writeLastVault(vaultA, legacyHome);
    writeFileSync(join(legacyHome, "config.json"), JSON.stringify({ vault: vaultB, token: "old-tok-999", trustedRoles: ["coder"] }));

    // xdgHome 为空时，discoverVault 回退读取 legacyHome/last-vault。
    expect(discoverVault({ cwd: root, globalHome: xdgHome, legacyHomes: [legacyHome] })).toEqual({ vault: vaultA, source: "last" });

    // 迁入 vaultB 时：读取 legacyHome/config.json，写入 vaultB/.pipa/local.json 与 xdgHome/last-vault。
    expect(migrateLegacyIfNeeded(vaultB, xdgHome, [legacyHome])).toBe(true);
    const cfg = loadVaultConfig(vaultB, xdgHome, [legacyHome]);
    expect(cfg.token).toBe("old-tok-999");
    expect(cfg.trustedRoles).toEqual(["coder"]);
    expect(readLastVault(xdgHome)).toBe(vaultB);
    // 旧目录的 last-vault 与 config.json 保持原样未改。
    expect(readLastVault(legacyHome)).toBe(vaultA);
  });
});
