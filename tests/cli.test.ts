import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootRuntime } from "../src/boot.ts";
import { parseCliArgs } from "../src/cli.ts";
import { readLastVault, vaultConfigPath } from "../src/config.ts";
import type { HostApi } from "../src/kernel.ts";
import { findPackageRoot } from "../src/paths.ts";

const roots: string[] = [];

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function fakeHost(): HostApi {
  return {
    modelRuntime: { getAvailable: async () => [] } as unknown as HostApi["modelRuntime"],
    resolveModel: async () => ({ id: "fake-model", provider: "fake" } as unknown as Awaited<ReturnType<HostApi["resolveModel"]>>),
    modelLabel: async () => "fake/fake-model",
    open: async (spec) => ({
      sessionFile: spec.sessionManager.getSessionFile(),
      messages: [],
      isStreaming: false,
      model: { id: "fake-model", provider: "fake" },
      promptTemplates: [],
      resourceLoader: { getSkills: () => ({ skills: [] }) },
      prompt: async () => {},
      followUp: async () => {},
      steer: async () => {},
      abort: async () => {},
      dispose: () => {},
      getActiveToolNames: () => [],
      getLastAssistantText: () => "",
      setModel: async () => {},
      subscribe: () => () => {},
      bindExtensions: async () => {},
    }) as unknown as Awaited<ReturnType<HostApi["open"]>>,
  };
}

describe("CLI 参数解析", () => {
  test("支持默认 TUI、web、init、help、version 及错误提示", () => {
    expect(parseCliArgs([])).toEqual({ mode: "tui", vaultArg: undefined });
    expect(parseCliArgs(["tui", "~/notes"])).toEqual({ mode: "tui", vaultArg: "~/notes" });
    expect(parseCliArgs(["tui"])).toEqual({ mode: "tui", vaultArg: undefined });
    expect(parseCliArgs(["~/notes"])).toEqual({ mode: "tui", vaultArg: "~/notes" });
    expect(parseCliArgs(["web"])).toEqual({ mode: "web" });
    expect(parseCliArgs(["web", "--port", "8080", "/tmp/v"])).toEqual({ mode: "web", port: 8080, vaultArg: "/tmp/v" });
    expect(parseCliArgs(["web", "--port=9000"])).toEqual({ mode: "web", port: 9000 });
    expect(parseCliArgs(["init"])).toEqual({ mode: "init", dir: undefined });
    expect(parseCliArgs(["init", "/tmp/new-vault"])).toEqual({ mode: "init", dir: "/tmp/new-vault" });
    expect(parseCliArgs(["--help"])).toEqual({ mode: "help" });
    expect(parseCliArgs(["-v"])).toEqual({ mode: "version" });

    expect(() => parseCliArgs(["web", "--port", "99999"])).toThrow("端口号不合法");
    expect(() => parseCliArgs(["--unknown"])).toThrow("不支持的选项");
  });
});

describe("无头 bootRuntime", () => {
  test("把 state/outbox/audit/sessions/local.json 全部落进 <VAULT>/.pipa/，并支持干净停机", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-boot-"));
    roots.push(root);
    const vault = join(root, "vault");
    const globalHome = join(root, "global-home");
    mkdirSync(vault, { recursive: true });

    const runtime = await bootRuntime({
      vault,
      globalHome,
      host: fakeHost(),
      startScheduler: false,
    });
    try {
      expect(runtime.vault).toBe(vault);
      expect(runtime.runtimeDir).toBe(join(vault, ".pipa"));
      expect(existsSync(join(vault, "90-Meta", "pipa.yaml"))).toBe(true);
      expect(existsSync(join(vault, ".pipa", "local.json"))).toBe(true);
      expect(existsSync(join(vault, ".pipa", "state.json"))).toBe(true);
      expect(existsSync(join(vault, ".pipa", ".gitignore"))).toBe(true);
      expect(readLastVault(globalHome)).toBe(vault);
      expect(readFileSync(join(vault, ".pipa", ".gitignore"), "utf8")).toContain("*");
    } finally {
      await runtime.stop();
    }
  });

  test("bootRuntime 先迁入旧 config.json 的同步字段，再补齐 Vault 骨架", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-boot-mig-"));
    roots.push(root);
    const vault = join(root, "vault");
    const globalHome = join(root, "global-home");
    mkdirSync(vault, { recursive: true });
    mkdirSync(globalHome, { recursive: true });
    writeFileSync(
      join(globalHome, "config.json"),
      JSON.stringify({ vault, timezone: "America/New_York", maxWorkers: 7, workerReadRoots: ["refs"], token: "t-old" }),
    );

    const runtime = await bootRuntime({
      vault,
      globalHome,
      host: fakeHost(),
      startScheduler: false,
    });
    try {
      expect(runtime.config.timezone).toBe("America/New_York");
      expect(runtime.config.maxWorkers).toBe(7);
      expect(runtime.config.workerReadRoots).toEqual(["refs"]);
      const yaml = readFileSync(vaultConfigPath(vault), "utf8");
      expect(yaml).toContain("timezone: America/New_York");
      expect(yaml).toContain("maxWorkers: 7");
    } finally {
      await runtime.stop();
    }
  });

  test("findPackageRoot 同时兼容 src/web/、dist/ 及 bin 符号链接", () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-pkg-root-"));
    roots.push(root);
    const pkg = join(root, "pkg");
    const dist = join(pkg, "dist");
    const srcWeb = join(pkg, "src", "web");
    const binDir = join(root, "bin");
    mkdirSync(dist, { recursive: true });
    mkdirSync(srcWeb, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(pkg, "package.json"), "{}");
    const cliFile = join(dist, "cli.js");
    const serverFile = join(srcWeb, "server.ts");
    const binLink = join(binDir, "pipa");
    writeFileSync(cliFile, "");
    writeFileSync(serverFile, "");
    symlinkSync(cliFile, binLink);

    expect(findPackageRoot(cliFile)).toBe(pkg);
    expect(findPackageRoot(serverFile)).toBe(pkg);
    expect(findPackageRoot(binLink)).toBe(pkg);
  });
});
