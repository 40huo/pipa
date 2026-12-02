import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LogCapture } from "../src/logger.ts";

const roots: string[] = [];

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe("TUI 日志接管", () => {
  test("拦截 console.*、脱敏密钥、按 0600 落盘并在 restore 后恢复原始输出", () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "pipa-log-"));
    roots.push(dir);
    const logFile = join(dir, ".pipa", "pipa.log");

    const logger = new LogCapture();
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;

    logger.install();
    try {
      console.log("启动前日志 token=abcd1234efgh");
      logger.setFile(logFile);
      console.warn("警告 Bearer secret-token-9999");
      console.error("错误 sk-1234567890abcdef1234");
    } finally {
      logger.restore();
    }

    expect(console.log).toBe(origLog);
    expect(console.warn).toBe(origWarn);
    expect(console.error).toBe(origError);

    const entries = logger.entries();
    expect(entries).toHaveLength(3);
    expect(entries[0].text).not.toContain("abcd1234efgh");
    expect(entries[1].text).not.toContain("secret-token-9999");
    expect(entries[2].text).not.toContain("sk-1234567890abcdef1234");

    expect(statSync(logFile).mode & 0o777).toBe(0o600);
    const content = readFileSync(logFile, "utf8");
    expect(content).toContain("[log]");
    expect(content).toContain("[warn]");
    expect(content).toContain("[error]");
    expect(content).not.toContain("secret-token-9999");
  });
});
