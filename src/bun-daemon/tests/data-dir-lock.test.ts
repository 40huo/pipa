import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireDataDirLock } from "../src/data-dir-lock.ts";

const filename = ".pipa-daemon.lock";

test("同一目录互斥，不同目录独立，死 PID 自动回收，重复释放不影响新持有者", () => {
  const root = mkdtempSync(join(tmpdir(), "pipa-lock-"));
  const path = join(root, filename);
  const locks: ReturnType<typeof acquireDataDirLock>[] = [];
  try {
    writeFileSync(path, JSON.stringify({ pid: 2147483646, port: 7420, startedAt: 1 }));
    const first = acquireDataDirLock(root, 7421);
    locks.push(first);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ pid: process.pid, port: 7421 });
    expect(() => acquireDataDirLock(root, 7422)).toThrow(`PID ${process.pid}，端口 7421`);
    // 误删诊断文件不能解除另一个实例持有的内核锁。
    unlinkSync(path);
    expect(() => acquireDataDirLock(root, 7422)).toThrow("无法独占数据目录");
    const other = join(root, "other");
    locks.push(acquireDataDirLock(other, 7422));
    first.release();
    expect(existsSync(path)).toBe(false);
    expect(existsSync(join(other, filename))).toBe(true);
    locks.push(acquireDataDirLock(root, 7423));
    first.release();
    expect(JSON.parse(readFileSync(path, "utf8")).port).toBe(7423);
  } finally {
    for (const lock of locks) lock.release();
    rmSync(root, { recursive: true, force: true });
  }
});

test("初始化失败在打开数据库前释放目录锁", () => {
  const dir = mkdtempSync(join(tmpdir(), "pipa-lock-failed-"));
  try {
    const failed = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/index.ts")], {
      env: { PIPA_DATA_DIR: dir, PIPA_ACP_CONFIG: "unset.yaml", PIPA_MASTER_SECRET: "" },
      stdout: "pipe", stderr: "pipe",
    });
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr.toString()).toContain("请配置主密钥");
    expect(existsSync(join(dir, filename))).toBe(false);
    expect(existsSync(join(dir, "pipa.sqlite"))).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function spawnDaemon(dir: string) {
  return Bun.spawn([process.execPath, join(import.meta.dir, "../src/index.ts")], {
    env: { PIPA_HOST: "127.0.0.1", PIPA_PORT: "0", PIPA_DATA_DIR: dir, PIPA_MASTER_SECRET: "lock-test-only" },
    stdout: "pipe", stderr: "pipe",
  });
}

async function waitForStartup(child: ReturnType<typeof spawnDaemon>) {
  const reader = child.stdout.getReader();
  let output = "";
  try {
    while (!output.includes("daemon listening")) {
      const { done, value } = await reader.read();
      if (done) throw new Error(await new Response(child.stderr).text() || "守护进程提前退出");
      output += new TextDecoder().decode(value);
    }
  } finally { reader.releaseLock(); }
}

test("真实守护进程占用时二次启动非零退出并回报实际端口，SIGINT 释放，崩溃可重启", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pipa-lock-process-"));
  const path = join(dir, filename);
  const children: ReturnType<typeof spawnDaemon>[] = [];
  const start = () => {
    const child = spawnDaemon(dir);
    children.push(child);
    return child;
  };
  try {
    const first = start();
    await waitForStartup(first);
    const owner = JSON.parse(readFileSync(path, "utf8"));
    expect(owner.pid).toBe(first.pid);
    expect(owner.port).toBeGreaterThan(0);
    expect(owner.startedAt).toBeGreaterThan(0);
    const second = start();
    expect(await second.exited).toBe(1);
    expect(await new Response(second.stderr).text()).toContain(`PID ${first.pid}，端口 ${owner.port}`);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(owner);
    first.kill("SIGKILL");
    await first.exited;
    expect(existsSync(path)).toBe(true);
    const next = start();
    await waitForStartup(next);
    expect(JSON.parse(readFileSync(path, "utf8")).pid).toBe(next.pid);
    next.kill("SIGINT");
    expect(await next.exited).toBe(0);
    expect(existsSync(path)).toBe(false);
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await child.exited;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
