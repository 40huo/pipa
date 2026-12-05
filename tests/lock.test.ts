import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { bootRuntime } from "../src/boot.ts";
import type { HostApi } from "../src/kernel.ts";
import { acquireVaultLock, canonicalVaultPath, VaultLockError } from "../src/lock.ts";

const roots: string[] = [];

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function makeFakeHost(): HostApi {
  const session = {
    sessionFile: undefined,
    isStreaming: false,
    messages: [],
    model: undefined,
    async prompt() {},
    async steer() {},
    async followUp() {},
    async abort() {},
    dispose() {},
    getLastAssistantText: () => "ok",
    async setModel() {},
    subscribe() {
      return () => {};
    },
  };
  return {
    open: async () => session as never,
    resolveModel: async () => ({ id: "fake-model", name: "Fake", provider: "fake", reasoning: false }) as never,
    modelLabel: async () => "fake/fake-model",
    modelRuntime: { getAvailable: async () => [] } as never,
  };
}

describe("OS 级 Vault 独占锁", () => {
  test("符号链接与路径别名指向同一 Vault 时互斥，释放后可立即重新加锁", () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-lock-"));
    roots.push(root);
    const globalHome = join(root, "global");
    const realVault = join(root, "real-vault");
    const linkVault = join(root, "link-vault");
    mkdirSync(realVault, { recursive: true });
    symlinkSync(realVault, linkVault);

    expect(canonicalVaultPath(linkVault)).toBe(realpathSync(realVault));

    const lock1 = acquireVaultLock(realVault, { globalHome, mode: "tui" });
    expect(() => acquireVaultLock(linkVault, { globalHome, mode: "daemon" })).toThrow(VaultLockError);

    lock1.release();
    const lock2 = acquireVaultLock(linkVault, { globalHome, mode: "daemon" });
    expect(lock2.vault).toBe(realpathSync(realVault));
    lock2.release();
  });

  test("bootRuntime 在锁冲突时绝不写入或初始化目标目录", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-boot-lock-"));
    roots.push(root);
    const globalHome = join(root, "global");
    const vault = join(root, "fresh-vault");
    mkdirSync(vault, { recursive: true });

    const held = acquireVaultLock(vault, { globalHome, mode: "tui" });
    try {
      await expect(
        bootRuntime({ vault, globalHome, host: makeFakeHost(), startScheduler: false }),
      ).rejects.toThrow(VaultLockError);
      expect(existsSync(join(vault, ".pipa"))).toBe(false);
      expect(existsSync(join(vault, "90-Meta"))).toBe(false);
    } finally {
      held.release();
    }
  });

  test("持有锁的子进程被 SIGKILL 强杀后，操作系统立即释放锁", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-sigkill-lock-"));
    roots.push(root);
    const globalHome = join(root, "global");
    const vault = join(root, "vault");
    mkdirSync(vault, { recursive: true });

    const script = [
      `import { acquireVaultLock } from ${JSON.stringify(join(process.cwd(), "src", "lock.ts"))};`,
      `acquireVaultLock(${JSON.stringify(vault)}, { globalHome: ${JSON.stringify(globalHome)}, mode: "child" });`,
      `console.log("LOCKED");`,
      `setInterval(() => {}, 1000);`,
    ].join("\n");

    const proc = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" });
    const reader = proc.stdout.getReader();
    let out = "";
    while (!out.includes("LOCKED")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      out += new TextDecoder().decode(chunk.value);
    }
    expect(out).toContain("LOCKED");

    expect(() => acquireVaultLock(vault, { globalHome, mode: "parent" })).toThrow(VaultLockError);

    proc.kill("SIGKILL");
    await proc.exited;

    const recovered = acquireVaultLock(vault, { globalHome, mode: "parent" });
    recovered.release();
  });
});
