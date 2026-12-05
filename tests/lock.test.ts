import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { bootRuntime } from "../src/boot.ts";
import type { HostApi } from "../src/kernel.ts";
import { acquireVaultLock, canonicalVaultPath, ensurePrivateRunDir, resolveSocketPath, verifyPeerUid, VaultLockError } from "../src/daemon/lock.ts";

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

describe("私有运行目录与连接身份", () => {
  test("默认配置目录与显式传入默认值共用同一锁和 socket（隔离子进程）", () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-run-dir-"));
    roots.push(root);
    const globalHome = join(root, "home");
    const script = `
      import { PIPA_HOME } from ${JSON.stringify(join(process.cwd(), "src/config.ts"))};
      import { acquireVaultLock, ensurePrivateRunDir, resolveSocketPath, VaultLockError } from ${JSON.stringify(join(process.cwd(), "src/daemon/lock.ts"))};
      if (ensurePrivateRunDir() !== ensurePrivateRunDir(PIPA_HOME)) throw new Error("运行目录分叉");
      if (resolveSocketPath("pipa") !== resolveSocketPath("pipa", PIPA_HOME)) throw new Error("socket 分叉");
      const vault = ${JSON.stringify(join(root, "vault"))};
      const held = acquireVaultLock(vault);
      try {
        try { acquireVaultLock(vault, { globalHome: PIPA_HOME }).release(); }
        catch (error) { if (error instanceof VaultLockError) process.exit(0); throw error; }
        throw new Error("Vault 锁分叉");
      } finally { held.release(); }
    `;
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      env: { ...process.env, HOME: root, PIPA_HOME: globalHome }, stdout: "pipe", stderr: "pipe",
    });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(existsSync(join(globalHome, "run"))).toBe(true);
  });

  test("运行目录收紧权限，拒绝文件与符号链接；自定义 socket 不修改父目录权限", () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-run-perms-"));
    roots.push(root);
    const home = join(root, "home");
    mkdirSync(home);
    const run = join(home, "run");
    mkdirSync(run);
    chmodSync(run, 0o755);
    expect(ensurePrivateRunDir(home)).toBe(run);
    expect(lstatSync(run).mode & 0o777).toBe(0o700);
    const explicit = join(run, "custom.sock");
    expect(resolveSocketPath("pipa", home, explicit)).toBe(explicit);
    chmodSync(run, 0o755);
    expect(() => resolveSocketPath("pipa", home, explicit)).toThrow("0700");
    expect(lstatSync(run).mode & 0o777).toBe(0o755);
    rmSync(run, { recursive: true });
    writeFileSync(run, "not a directory");
    expect(() => ensurePrivateRunDir(home)).toThrow();
    rmSync(run);
    symlinkSync(root, run);
    expect(() => ensurePrivateRunDir(home)).toThrow("符号链接");
    expect(() => resolveSocketPath("pipa", home, explicit)).toThrow("0700");
  });

  test("无法确认 UID 的 fd 不视为认证通过", () => {
    expect(verifyPeerUid(undefined)).toBe(false);
    expect(verifyPeerUid(-1)).toBe(false);
    expect(verifyPeerUid(1.5)).toBe(false);
  });

  test.skipIf(process.platform !== "darwin")("macOS 真实 Unix socket 可取得 fd 并核实同用户 UID", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-peer-"));
    roots.push(root);
    const path = join(root, "peer.sock");
    const peer = Promise.withResolvers<boolean>();
    const server = createServer((socket) => {
      const fd = (socket as unknown as { _handle?: { fd?: number } })._handle?.fd;
      peer.resolve(verifyPeerUid(fd));
      socket.end();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, resolve);
    });
    const client = createConnection(path);
    client.on("error", peer.reject);
    try {
      expect(await peer.promise).toBe(true);
    } finally {
      client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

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
      `import { acquireVaultLock } from ${JSON.stringify(join(process.cwd(), "src", "daemon", "lock.ts"))};`,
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
