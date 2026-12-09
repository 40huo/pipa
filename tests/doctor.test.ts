import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCliArgs } from "../src/cli.ts";
import { startDaemon, type PipaDaemon } from "../src/daemon/server.ts";
import { formatDoctorReport, runDoctor } from "../src/doctor.ts";
import { makeFakeHost } from "./fixtures/fake-daemon-host.ts";

const roots: string[] = [];
const daemons: PipaDaemon[] = [];

afterEach(async () => {
  for (const d of daemons.splice(0)) await d.stop();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe("pipa doctor 只读体检", () => {
  test("CLI 参数解析支持 doctor、可选路径与 --json", () => {
    expect(parseCliArgs(["doctor"])).toEqual({ mode: "doctor" });
    expect(parseCliArgs(["doctor", "--json"])).toEqual({ mode: "doctor", json: true });
    expect(parseCliArgs(["doctor", "/tmp/my-vault", "--json"])).toEqual({
      mode: "doctor",
      vaultArg: "/tmp/my-vault",
      json: true,
    });
    expect(() => parseCliArgs(["doctor", "--unknown"])).toThrow("doctor 不支持选项");
  });

  test("健康 Vault + 运行中后台全部通过，且严格只读不改动磁盘", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-doctor-ok-"));
    roots.push(root);
    const globalHome = join(root, "home");
    const vault = join(root, "vault");
    mkdirSync(vault, { recursive: true });

    const daemon = await startDaemon({
      vault,
      globalHome,
      host: makeFakeHost(),
      startScheduler: false,
    });
    daemons.push(daemon);

    const report = await runDoctor({ vaultArg: vault, globalHome });
    expect(report.ok).toBe(true);
    expect(report.versions.protocol).toBeGreaterThanOrEqual(2);
    expect(report.checks.find((c) => c.id === "daemon")?.level).toBe("ok");
    expect(report.checks.find((c) => c.id === "config")?.level).toBe("ok");
    expect(report.checks.find((c) => c.id === "outbox")?.level).toBe("ok");
    expect(report.checks.find((c) => c.id === "state")?.level).toBe("ok");

    const text = formatDoctorReport(report);
    expect(text).toContain("pipa doctor");
    expect(text).toContain("未发现阻断性异常");
  });

  test("检出孤儿/损坏 outbox、无主与逾期侍决、毒会话、宽松权限，且绝不改动文件或泄露密钥", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-doctor-issues-"));
    roots.push(root);
    const globalHome = join(root, "home");
    const runDir = join(globalHome, "run");
    const vault = join(root, "vault");
    const pipaDir = join(vault, ".pipa");
    const outboxDir = join(pipaDir, "outbox");
    const sessionFile = join(pipaDir, "pi-agent", "sessions", "poison.jsonl");
    mkdirSync(runDir, { recursive: true });
    chmodSync(runDir, 0o755);
    mkdirSync(join(vault, "90-Meta"), { recursive: true });
    mkdirSync(join(vault, "50-Tasks"), { recursive: true });
    mkdirSync(outboxDir, { recursive: true });
    mkdirSync(join(pipaDir, "pi-agent", "sessions"), { recursive: true });

    const secretToken = "sk-secret-doctor-never-print";
    writeFileSync(join(vault, "90-Meta", "pipa.yaml"), "timezone: Asia/Shanghai\n");
    writeFileSync(
      join(pipaDir, "local.json"),
      JSON.stringify({ token: secretToken, notify: { webhookUrl: "https://example.invalid/hook?secret=top" } }),
    );
    chmodSync(join(pipaDir, "local.json"), 0o644);
    writeFileSync(join(outboxDir, "A-1.json"), JSON.stringify({ assignmentId: "A-1", taskId: "T-20261209-01", outcome: "done", endedAt: "2026-12-09 09:00:00" }));
    writeFileSync(join(outboxDir, "A-bad.json.corrupt"), "{broken");
    writeFileSync(join(outboxDir, "A-2.tmp-123"), "partial");
    writeFileSync(sessionFile, '{"type":"session"}\n{not valid json}\n');
    writeFileSync(
      join(pipaDir, "state.json"),
      JSON.stringify({
        router: { sessionFile },
        decisions: [
          {
            id: "D-orphan",
            kind: "question",
            question: "秘密问题正文不应泄露",
            taskId: "T-20261209-99",
            level: "ask",
            status: "pending",
            createdAt: "2020-01-01 09:00:00",
            timeoutAt: "2020-01-01 10:00:00",
          },
        ],
        assignments: [
          { id: "A-stale", taskId: "T-20261209-01", role: "coder", status: "running", createdAt: "2026-12-09 08:00:00" },
        ],
      }),
    );

    const outboxBefore = readdirSync(outboxDir).sort();
    const report = await runDoctor({ vaultArg: vault, globalHome, skipSocketProbe: true });

    // 严格只读：不得清理 .tmp 文件、不得改名或创建缺失目录。
    expect(readdirSync(outboxDir).sort()).toEqual(outboxBefore);
    expect(existsSync(join(pipaDir, "audit"))).toBe(false);

    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.id === "run_dir")?.level).toBe("error");
    expect(report.checks.find((c) => c.id === "config")?.level).toBe("warn");
    expect(report.checks.find((c) => c.id === "outbox")?.level).toBe("error");
    expect(report.checks.find((c) => c.id === "state")?.level).toBe("warn");
    expect(report.checks.find((c) => c.id === "state")?.summary).toContain("已过截止时间");
    expect(report.checks.find((c) => c.id === "state")?.summary).toContain("任务笔记已不存在");
    expect(report.checks.find((c) => c.id === "router_session")?.level).toBe("error");
    expect(report.checks.find((c) => c.id === "router_session")?.summary).toContain("毒会话");

    // 脱敏不变量：报告文本与 JSON 均不包含密钥、Webhook URL 或问题正文。
    const serialized = JSON.stringify(report) + formatDoctorReport(report);
    expect(serialized).not.toContain(secretToken);
    expect(serialized).not.toContain("example.invalid");
    expect(serialized).not.toContain("秘密问题正文不应泄露");
  });
});
