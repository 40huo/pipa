import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { PipaDaemonClient } from "../src/daemon-client.ts";

async function until(check: () => boolean, ms = 8_000) {
  const deadline = performance.now() + ms;
  while (!check() && performance.now() < deadline) await Bun.sleep(30);
  expect(check()).toBe(true);
}

const bundledDaemon = process.env.PIPA_TEST_BUNDLED_DAEMON;
const screenAvailable = process.platform === "darwin" ? existsSync("/usr/bin/screen") : !!Bun.which("screen");
for (const first of ["app", "tui"] as const) {
  test.skipIf(!screenAvailable)(`真实终端：${first} 先启动，/quit 后重连同一后台`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "pipa-pty-"));
    const vault = join(realpathSync(dir), "vault");
    mkdirSync(vault);
    const env = {
      HOME: dir, PATH: process.env.PATH, TERM: "xterm-256color", LANG: "en_US.UTF-8",
      PIPA_HOME: join(dir, "config"), PI_OFFLINE: "1",
    };
    const cli = [process.execPath, resolve("src/cli.ts")];
    const meta = join(env.PIPA_HOME, "run", "daemon.json");
    const app = async () => {
      const launcher = bundledDaemon ? [resolve(bundledDaemon)] : cli;
      const proc = Bun.spawn([...launcher, "daemon", "--ensure", "--vault", vault], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
      const output = await new Response(proc.stdout).text();
      const err = await new Response(proc.stderr).text();
      expect(await proc.exited, err).toBe(0);
      return JSON.parse(output) as { started: boolean; socketPath: string };
    };
    let frame = "";
    const attach = () => {
      frame = "";
      return Bun.spawn([...cli, "tui", vault], {
        cwd: dir, env, terminal: { cols: 145, rows: 40, data(_term, data) { frame += Buffer.from(data).toString(); } },
      });
    };
    let tui: ReturnType<typeof attach> | undefined;
    let client: PipaDaemonClient | undefined;
    try {
      if (first === "app") {
        const [a, b] = await Promise.all([app(), app()]);
        expect([a.started, b.started].filter(Boolean)).toHaveLength(1);
        expect(a.socketPath).toBe(b.socketPath);
      }
      tui = attach();
      await until(() => existsSync(meta));
      const info = JSON.parse(readFileSync(meta, "utf8"));
      client = new PipaDaemonClient({ socketPath: info.socketPath, autoReconnect: false });
      await client.connect();
      const original = await client.systemStatus();
      if (first === "tui") expect((await app()).started).toBe(false);
      await until(() => frame.includes("1:总览") || tui?.exitCode != null);
      expect(frame).toContain("Workers");
      expect(frame).toContain("1:总览");
      expect(frame).toContain(String(original.pid));
      if (first === "app") {
        const term = tui.terminal!;
        term.write("/login\r");
        await until(() => frame.includes("Sign in with an API key"));
        term.write("\x03");
        await Bun.sleep(150);
        term.write("/new\r");
        await until(() => frame.includes("New session started"));

        // 用可恢复的本地会话检验 /resume 在 App 的同一 Router 生效，全程不请求模型。
        const timestamp = "2025-01-01T10:00:00.000Z";
        const saved = join(vault, ".pipa", "sessions", "terminal-fixture.jsonl");
        writeFileSync(saved, [
          { type: "session", version: 3, id: "terminal-fixture", cwd: vault, timestamp },
          { type: "message", id: "msg1", parentId: null, timestamp, message: { role: "user", content: "shared resume fixture", timestamp: Date.parse(timestamp) } },
        ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
        term.write("/resume\r");
        await until(() => frame.includes("Resume Session"));
        term.write("shared resume fixture");
        await until(() => frame.includes("shared resume fixture"));
        term.write("\r");
        await until(() => frame.includes("Resumed session"));
        expect(JSON.stringify((await client.router.info()).transcript)).toContain("shared resume fixture");
      }
      tui.terminal!.write("/quit\r");
      await until(() => tui?.exitCode != null);
      expect(tui.exitCode).toBe(0);
      tui.terminal!.close();
      expect((await client.systemStatus()).instanceId).toBe(original.instanceId);
      tui = attach();
      await until(() => frame.includes(String(original.pid)));
      expect((await client.systemStatus()).pid).toBe(original.pid);
      tui.terminal!.write("/quit\r");
      await until(() => tui?.exitCode != null);
    } finally {
      if (tui?.exitCode === null) tui.kill();
      tui?.terminal?.close();
      if (!client && existsSync(meta)) {
        client = new PipaDaemonClient({ socketPath: JSON.parse(readFileSync(meta, "utf8")).socketPath, autoReconnect: false });
        await client.connect();
      }
      if (client) {
        try { await client.shutdownDaemon(); } finally { client.disconnect(); }
        await until(() => !existsSync(meta));
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 40_000);
}
