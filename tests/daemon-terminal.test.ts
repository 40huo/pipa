import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { PipaDaemonClient } from "../src/daemon/client.ts";

async function until(check: () => boolean, ms = 8_000) {
  const deadline = performance.now() + ms;
  while (!check() && performance.now() < deadline) await Bun.sleep(30);
  expect(check()).toBe(true);
}

const bundledDaemon = process.env.PIPA_TEST_BUNDLED_DAEMON;

// 无 GNU Screen 依赖：任何平台下 App（daemon --ensure）与 Socket TUI 共用同一无头后台服务。
for (const first of ["app", "tui"] as const) {
  test(`真实终端（Socket TUI）：${first} 先启动，/quit 断开后重连同一无头后台`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "pipa-pty-"));
    const vault = join(realpathSync(dir), "vault");
    mkdirSync(vault);
    const env = {
      HOME: dir,
      PATH: process.env.PATH,
      TERM: "xterm-256color",
      LANG: "en_US.UTF-8",
      PIPA_HOME: join(dir, "config"),
      PI_OFFLINE: "1",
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
        cwd: dir,
        env,
        terminal: {
          cols: 145,
          rows: 40,
          data(_term, data) {
            frame += Buffer.from(data).toString();
          },
        },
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
        // 通过另一客户端创建任务，验证 Socket TUI 实时收到事件刷新状态栏，并在切到任务页后展示该任务。
        const created = await client.tasks.create({ title: "SyncTask" });
        expect(created.id).toBeTruthy();
        await until(() => frame.includes("任务 1"));
        tui.terminal!.write("/pipa:tasks\r");
        await until(() => frame.includes(created.id) || frame.includes("SyncTask"));
        tui.terminal!.write("\x1b");
        await Bun.sleep(50);

        // 通过 /rotate 轮换后台 Router 会话，验证会生成新会话文件并保持同一 daemon。
        const prevSession = (JSON.parse(readFileSync(join(vault, ".pipa", "state.json"), "utf8")) as { router?: { sessionFile?: string } }).router?.sessionFile;
        tui.terminal!.write("/rotate\r");
        await until(() => {
          const cur = (JSON.parse(readFileSync(join(vault, ".pipa", "state.json"), "utf8")) as { router?: { sessionFile?: string } }).router?.sessionFile;
          return !!cur && cur !== prevSession;
        });
      }

      // /quit 仅断开 TUI，后台 daemon 保持存活且 instanceId / pid 不变。
      tui.terminal!.write("/quit\r");
      await until(() => tui?.exitCode != null);
      expect(tui.exitCode).toBe(0);
      tui.terminal!.close();
      expect((await client.systemStatus()).instanceId).toBe(original.instanceId);

      // 再次启动 pipa tui 重连到同一个后台 daemon。
      tui = attach();
      await until(() => frame.includes(String(original.pid)) && frame.includes("1:总览"));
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
        try {
          await client.shutdownDaemon();
        } finally {
          client.disconnect();
        }
        await until(() => !existsSync(meta));
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 40_000);
}
