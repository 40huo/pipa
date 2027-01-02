// PiPa v3.2 Stage D 离线运维与生产就绪回归测试：
// - /healthz 汇总 DB / Scheduler / Outbox / 在线节点状态（不泄露令牌或路径）
// - 优雅停机排水态：/healthz 转 503，停接新写单/派工（503 SERVICE_DRAINING），WAL 与 Outbox 安全落盘重启可恢复
// - SQLite WAL 在线热备（VACUUM INTO + integrity_check + 防覆盖 + 含单引号路径 + CLI 子命令）
// - 真实子进程收到 SIGTERM 优雅退出码 0 且数据落盘完好
// - 部署模板完整性校验（保留 /ws、/ws/runner 与 /hooks/*）
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sha256Hex } from "@pipa/core";
import { createScriptedTestModels } from "@pipa/runtime";
import { backupSqliteOnline } from "../src/backup.ts";
import { createBunDaemonApp } from "../src/index.ts";
import { PipaLocalOrchestrator } from "../src/orchestrator.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const SECRET = "stage-d-test-secret";

describe("PiPa v3.2 Stage D：/healthz、SIGTERM 优雅停机、SQLite WAL 在线热备与部署模板", () => {
  test("/healthz 汇总 DB / Scheduler / Outbox / 节点状态且零凭证泄露", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "pipa-stage-d-health-"));
    const dbPath = join(tmp, "pipa.sqlite");
    const orch = await PipaLocalOrchestrator.open({
      dbPath,
      masterSecret: SECRET,
      deferDeliveryToOutbox: true,
      modelsForProject: () => createScriptedTestModels(() => ({ text: "ok" })),
    });

    try {
      const unit = await orch.getOrOpenProject("personal-ops");
      await unit.schedules.create(
        {
          title: "健康探针测试日程",
          kind: "at",
          expr: "2030-01-01T09:00:00+08:00",
          timezone: "Asia/Shanghai",
          wakePrompt: "检查状态",
        },
        "human",
      );

      // 插入一条待投递和一条失败的 Outbox 记录
      await orch.db.run(
        `INSERT INTO outbox (id, idempotency_key, event_type, target, payload_json, status, attempts, next_attempt_at, created_at)
         VALUES ('ob-1', 'k-1', 'schedule.fired', 'project:personal-ops', '{}', 'pending', 0, 1, 1),
                ('ob-2', 'k-2', 'schedule.fired', 'project:personal-ops', '{}', 'failed', 3, 1, 1)`,
      );

      // 登记节点：1 离线、1 已撤销，并验证不泄露 tokenHash 或任何秘密
      const tok1 = "a".repeat(64);
      const tok2 = "b".repeat(64);
      const h1 = await sha256Hex(tok1);
      const h2 = await sha256Hex(tok2);
      await orch.nodes.register("edge-1", "Edge 1", h1);
      await orch.nodes.register("edge-2", "Edge 2", h2);
      await orch.nodes.revoke("edge-2");

      const app = createBunDaemonApp(orch, { masterSecret: SECRET });
      const res = await app.request("/healthz");
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        ok: boolean;
        status: string;
        runtime: string;
        draining: boolean;
        db: { ok: boolean; journalMode: string };
        scheduler: { activeCount: number; nextFireAt: number | null; running: boolean };
        outbox: { pending: number; failed: number };
        nodes: { online: number; offline: number; revoked: number; total: number };
      };

      expect(body.ok).toBe(true);
      expect(body.status).toBe("ok");
      expect(body.runtime).toBe("bun-daemon");
      expect(body.draining).toBe(false);
      expect(body.db.ok).toBe(true);
      expect(body.db.journalMode).toBe("wal");
      expect(body.scheduler.activeCount).toBe(1);
      expect(body.scheduler.nextFireAt).not.toBeNull();
      expect(body.scheduler.running).toBe(true);
      expect(body.outbox).toEqual({ pending: 1, failed: 1 });
      expect(body.nodes).toEqual({ online: 0, offline: 1, revoked: 1, total: 2 });

      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain(h1);
      expect(serialized).not.toContain(h2);
      expect(serialized).not.toContain(SECRET);
    } finally {
      await orch.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("优雅停机排水态：/healthz 转 503、拒绝新写单/触发、保留读查询且 Outbox 与 WAL 安全落盘", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "pipa-stage-d-drain-"));
    const dbPath = join(tmp, "pipa.sqlite");
    const orch = await PipaLocalOrchestrator.open({
      dbPath,
      masterSecret: SECRET,
      deferDeliveryToOutbox: true,
      modelsForProject: () => createScriptedTestModels(() => ({ text: "ok" })),
    });

    try {
      const app = createBunDaemonApp(orch, { masterSecret: SECRET });
      const t = await orch.workspace.createTask({
        projectId: "personal-ops",
        title: "停机前落盘任务",
      });
      await orch.db.run(
        `INSERT INTO outbox (id, idempotency_key, event_type, target, payload_json, status, attempts, next_attempt_at, created_at)
         VALUES ('ob-keep', 'k-keep', 'schedule.fired', 'project:personal-ops', '{}', 'pending', 0, 1, 1)`,
      );

      // 进入排水态
      orch.beginDrain();

      const hz = await app.request("/healthz");
      expect(hz.status).toBe(503);
      expect((await hz.json()) as { ok: boolean; status: string; draining: boolean }).toMatchObject({
        ok: false,
        status: "draining",
        draining: true,
      });

      const rpc = async (method: string, params: Record<string, unknown> = {}) =>
        app.request("/rpc", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${SECRET}`,
          },
          body: JSON.stringify({ id: "d1", clientMutationId: crypto.randomUUID(), method, params }),
        });

      // 新写单 / 派工 / 手动触发日程均返回 503 SERVICE_DRAINING
      for (const [m, p] of [
        ["tasks.create", { projectId: "personal-ops", title: "不应接单" }],
        ["concierge.send", { text: "停机期间消息" }],
        ["schedules.runNow", { projectId: "personal-ops" }],
      ] as const) {
        const res = await rpc(m, p);
        expect(res.status).toBe(503);
        const json = (await res.json()) as { ok: boolean; error: { code: string } };
        expect(json.ok).toBe(false);
        expect(json.error.code).toBe("SERVICE_DRAINING");
      }

      // 只读快照在排水期仍可正常响应
      const snapRes = await rpc("now.snapshot");
      expect(snapRes.status).toBe(200);

      // 优雅停机执行 WAL checkpoint 并安全关库（重复调用幂等）
      await orch.gracefulShutdown();
      await orch.gracefulShutdown();

      // 重开新实例验证数据与待投递 Outbox 完整保留
      const orch2 = await PipaLocalOrchestrator.open({
        dbPath,
        masterSecret: SECRET,
        deferDeliveryToOutbox: true,
      });
      try {
        expect((await orch2.workspace.getTask(t.id))?.title).toBe("停机前落盘任务");
        const pending = await orch2.outbox.listPending(Date.now());
        expect(pending.some((o) => o.id === "ob-keep")).toBe(true);
      } finally {
        await orch2.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("SQLite WAL 在线热备（VACUUM INTO）：含未 checkpoint 写入、特殊路径、防覆盖与 CLI backup 子命令", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "pipa-stage-d-backup-"));
    const dbPath = join(tmp, "pipa.sqlite");
    const orch = await PipaLocalOrchestrator.open({ dbPath, masterSecret: SECRET });

    try {
      const task = await orch.workspace.createTask({
        projectId: "personal-ops",
        title: "WAL 热备一致性验证任务",
      });

      // 1. 直接在线调用 backupSqliteOnline（路径含空格与单引号，且服务保持可读写）
      const dest1 = join(tmp, "dir with 'quote'", "snap 1.sqlite");
      const r1 = await backupSqliteOnline(orch.db, dest1);
      expect(r1.integrityOk).toBe(true);
      expect(r1.sizeBytes).toBeGreaterThan(0);

      // 拒绝覆盖已存在文件
      await expect(backupSqliteOnline(orch.db, dest1)).rejects.toThrow("已存在");

      // 验证快照中包含刚刚提交的 WAL 行
      const verifyDb = new Database(dest1, { readonly: true });
      try {
        const row = verifyDb
          .query("SELECT title FROM tasks WHERE id = ?")
          .get(task.id) as { title: string } | null;
        expect(row?.title).toBe("WAL 热备一致性验证任务");
      } finally {
        verifyDb.close();
      }

      // 2. 服务继续写入后通过独立服务端热备 CLI `backup-cli.ts` 执行热备（与 runner CLI 隔离）
      const task2 = await orch.workspace.createTask({
        projectId: "personal-ops",
        title: "热备后继续写入任务",
      });
      const outDir = join(tmp, "cli-backups");
      const proc = Bun.spawnSync(
        [
          "bun",
          join(REPO_ROOT, "src/bun-daemon/src/backup-cli.ts"),
          "--db",
          dbPath,
          "--out",
          outDir,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(proc.exitCode).toBe(0);
      const cliOut = JSON.parse(new TextDecoder().decode(proc.stdout)) as {
        path: string;
        integrityOk: boolean;
        sizeBytes: number;
      };
      expect(cliOut.integrityOk).toBe(true);
      expect(cliOut.path.startsWith(outDir)).toBe(true);

      const verifyDb2 = new Database(cliOut.path, { readonly: true });
      try {
        const row2 = verifyDb2
          .query("SELECT title FROM tasks WHERE id = ?")
          .get(task2.id) as { title: string } | null;
        expect(row2?.title).toBe("热备后继续写入任务");
      } finally {
        verifyDb2.close();
      }
    } finally {
      await orch.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("真实子进程收到 SIGTERM 优雅停机（退出码 0 且写入数据落盘完好）", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "pipa-stage-d-sigterm-"));
    const port = 17500 + Math.floor(Math.random() * 1000);
    const proc = Bun.spawn(["bun", join(REPO_ROOT, "src/bun-daemon/src/index.ts")], {
      env: {
        ...process.env,
        PIPA_DATA_DIR: tmp,
        PIPA_HOST: "127.0.0.1",
        PIPA_PORT: String(port),
        PIPA_MASTER_SECRET: SECRET,
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      const baseUrl = `http://127.0.0.1:${port}`;
      let ready = false;
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        try {
          const r = await fetch(`${baseUrl}/healthz`);
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {
          // 尚未监听
        }
        await Bun.sleep(50);
      }
      expect(ready).toBe(true);

      const createRes = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${SECRET}`,
        },
        body: JSON.stringify({
          id: "t1",
          clientMutationId: "sigterm-task-1",
          method: "tasks.create",
          params: { projectId: "personal-ops", title: "SIGTERM 持久化验证" },
        }),
      });
      expect(createRes.status).toBe(200);

      proc.kill("SIGTERM");
      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);
      expect(await Bun.file(join(tmp, ".pipa-daemon.lock")).exists()).toBe(false);

      const db = new Database(join(tmp, "pipa.sqlite"), { readonly: true });
      try {
        const row = db
          .query("SELECT title FROM tasks WHERE title = ?")
          .get("SIGTERM 持久化验证") as { title: string } | null;
        expect(row?.title).toBe("SIGTERM 持久化验证");
      } finally {
        db.close();
      }
    } finally {
      if (proc.exitCode === null) proc.kill("SIGKILL");
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("VPS 部署模板完整且显式保留 /api/events、/ws/runner 与 /hooks/*", async () => {
    const requiredFiles = [
      "deploy/docker/Dockerfile",
      "deploy/docker/docker-compose.yml",
      "deploy/docker/.env.example",
      "deploy/caddy/Caddyfile",
      "deploy/nginx/pipa.conf",
      "deploy/systemd/pipa-server.service",
      "deploy/systemd/pipa-backup.service",
      "deploy/systemd/pipa-backup.timer",
      "deploy/systemd/pipa-runner.service",
      "deploy/systemd/pipa.env.example",
      "deploy/scripts/backup.sh",
      "docs/DEPLOY_VPS.md",
    ];
    for (const rel of requiredFiles) {
      expect(await Bun.file(join(REPO_ROOT, rel)).exists()).toBe(true);
    }
    const compose = Bun.YAML.parse(await Bun.file(join(REPO_ROOT, "deploy/docker/docker-compose.yml")).text()) as {
      services: Record<string, { volumes: string[] }>;
    };
    expect(compose.services["pipa-server"]!.volumes).toContain("pipa_v3_worktrees:/app/.pipa-v3-data-worktrees");
    expect(await Bun.file(join(REPO_ROOT, "deploy/systemd/pipa-server.service")).text())
      .toContain("StateDirectory=pipa-worktrees");

    const caddy = await Bun.file(join(REPO_ROOT, "deploy/caddy/Caddyfile")).text();
    const nginx = await Bun.file(join(REPO_ROOT, "deploy/nginx/pipa.conf")).text();
    for (const cfg of [caddy, nginx]) {
      expect(cfg).toContain("/ws/runner");
      expect(cfg).toContain("/api/events");
      expect(cfg).toContain("/hooks/");
      expect(cfg).toContain("X-Pipa-Node");
    }
    expect(nginx).toContain("Upgrade $http_upgrade");
    expect(nginx).toContain("proxy_buffering off;");
    expect(nginx).toContain("access_log off;");
    expect(caddy).toContain("flush_interval -1");
    expect(caddy).toContain("Authorization delete");
    // 浏览器旧 /ws 通道已移除（仅保留 /ws/runner）
    expect(nginx).not.toMatch(/location\s*=\s*\/ws\s*\{/);
    expect(caddy).not.toMatch(/handle\s+\/ws\s*\{/);
  });
});
