import { appendFileSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { Audit, redact, snippet } from "../src/audit.ts";
import type { Clock } from "../src/clock.ts";

// 审计日志：只记事实，不进密钥（AGENTS.md 硬约束 8）。脱敏规则是按模式的，这里逐条钉住认识的形态。

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function home(): string {
  const d = `/tmp/pipa-audit-test-${crypto.randomUUID().slice(0, 8)}`;
  dirs.push(d);
  return d;
}

/** 时间可拨的假时钟：审计按月份分文件，要能跨月。 */
function fakeClock(now = "2026-11-27T10:00:00") {
  const c = { stamp: () => now, date: () => now.slice(0, 10) };
  return { clock: c as unknown as Clock, set: (next: string) => (now = next) };
}

describe("审计片段的脱敏", () => {
  test("常见的密钥形态都抹掉，分隔符原样保留", () => {
    expect(redact("curl -H 'Authorization: Bearer abcdef1234567890' https://x.test")).toBe("curl -H 'Authorization: *** ***' https://x.test");
    expect(redact("dws config set token=abcd1234efgh")).toBe("dws config set token=***");
    expect(redact('mysql -u root --password="my pass word" -e "select 1"')).toBe('mysql -u root --password=*** -e "select 1"');
    expect(redact("MY_API_KEY: kfjdslafjdsa-432432")).toBe("MY_API_KEY: ***");
    expect(redact("ssh -i ~/.ssh/id_rsa user@host password=1a")).toBe("ssh -i ~/.ssh/id_rsa user@host password=***"); // 密码类：再短也抹
    expect(redact("openai sk-abcdefghijklmnopqrstuvwxyz123456")).toBe("openai ***");
    expect(redact("ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456")).toBe("***");
    expect(redact("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnopqrst")).toBe("jwt ***");
    expect(redact("https://oapi.dingtalk.com/robot/send?access_token=0123456789abcdefabcdef&x=1")).toBe("https://oapi.dingtalk.com/robot/send?access_token=***&x=1");
    expect(redact("https://x.test/cb?sig=QWxsSGF2ZUFNYWduaWZpY2VudERheQ==&r=1")).toBe("https://x.test/cb?sig=***&r=1");
    expect(redact("https://user:hunter2@example.com/x")).toBe("https://***:***@example.com/x");
  });

  test("不是密钥的原样保留（包括 Router 汇报用量时的说法）", () => {
    for (const plain of [
      "git push origin main",
      "ls -la 50-Tasks",
      "T-20261125-01（done）",
      "npm run build:web",
      "grep -rn blocked_by 90-Meta",
      "建议今天做 T-01、T-03",
      "今天用量 token: 12345",
      "输入 token: 12,345，输出 token: 678",
      "desk-assessment-framework",
    ]) {
      expect(redact(plain)).toBe(plain);
    }
  });

  test("snippet：压成一行、截断、截断之后仍然脱敏", () => {
    expect(snippet("第一行\n\n   第二行\t制表符", 200)).toBe("第一行 第二行 制表符");
    expect(snippet("x".repeat(300), 10)).toBe(`${"x".repeat(10)}…`);
    expect(snippet({ selected: ["T-1"], dropRest: true }, 300)).toBe('{"selected":["T-1"],"dropRest":true}');
    // 截断正好落在密钥中间：剩下的半个也要抹掉。
    expect(snippet(`password=${"a".repeat(300)}`, 20)).toBe("password=***");
    expect(snippet("cat <<EOF\n# 笔记正文第一行\nEOF", 6)).toBe("cat <<…");
  });
});

describe("审计日志", () => {
  test("一行一个事件，按月分文件，权限收紧", () => {
    const h = home();
    const { clock } = fakeClock("2026-11-27T10:30:00");
    const audit = new Audit(h, clock);
    audit.add("human", "task.status", { taskId: "T-20261127-01", from: "ready", to: "done" });
    const file = join(h, "audit", "2026-11.jsonl");
    expect(statSync(join(h, "audit")).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600); // 里面有人的回答
    const events = audit.tail();
    expect(events).toEqual([{ taskId: "T-20261127-01", from: "ready", to: "done", t: "2026-11-27T10:30:00", actor: "human", action: "task.status" }]);
  });

  test("调用方带进来的同名字段盖不掉 t / actor / action", () => {
    const audit = new Audit(home(), fakeClock().clock);
    audit.add("human", "task.status", { t: "hack", actor: "router", action: "task.dispatch" });
    const e = audit.tail()[0];
    expect(e.actor).toBe("human");
    expect(e.action).toBe("task.status");
    expect(e.t).toBe("2026-11-27T10:00:00");
  });

  test("tail 跨月从新往旧翻，凑够条数为止；结果按旧→新", () => {
    const h = home();
    const { clock, set } = fakeClock("2026-11-01T00:00:00");
    const audit = new Audit(h, clock);
    audit.add("kernel", "old1");
    set("2026-11-02T00:00:00");
    audit.add("kernel", "old2");
    set("2026-12-03T00:00:00");
    audit.add("kernel", "new1");
    audit.add("kernel", "new2");
    expect(audit.tail(3).map((e) => e.action)).toEqual(["old2", "new1", "new2"]);
    expect(audit.tail(100).map((e) => e.action)).toEqual(["old1", "old2", "new1", "new2"]);
    expect(audit.tail(99).length).toBe(4);
  });

  test("on(day) 只给那一天的；没有文件就是空", () => {
    const h = home();
    const { clock, set } = fakeClock("2026-11-27T09:00:00");
    const audit = new Audit(h, clock);
    expect(audit.on("2026-11-27")).toEqual([]);
    audit.add("router", "a");
    set("2026-11-27T23:59:59");
    audit.add("router", "b");
    set("2026-11-28T00:00:01");
    audit.add("router", "c");
    expect(audit.on("2026-11-27").map((e) => e.action)).toEqual(["a", "b"]);
    expect(audit.on("2026-11-28").map((e) => e.action)).toEqual(["c"]);
  });

  test("半截的坏行跳过，不坏整本账", () => {
    const h = home();
    const audit = new Audit(h, fakeClock().clock);
    audit.add("router", "a");
    appendFileSync(join(h, "audit", "2026-11.jsonl"), '{"t":"2026-11-27T10:00:0');
    audit.add("router", "b");
    expect(audit.tail().map((e) => e.action)).toEqual(["a", "b"]);
  });

  test("写不进去不挡正事，但会出声", () => {
    const h = home();
    mkdirSync(h, { recursive: true });
    writeFileSync(join(h, "audit"), "这不是目录"); // audit 被一个普通文件占了
    const errors: string[] = [];
    const original = console.error;
    console.error = (...parts: unknown[]) => errors.push(parts.join(" "));
    try {
      const audit = new Audit(h, fakeClock().clock);
      expect(() => audit.add("router", "task.dispatch")).not.toThrow();
      expect(audit.tail()).toEqual([]);
    } finally {
      console.error = original;
    }
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain("审计日志写不进去");
  });

  test("「是自己人写的」这个痕迹会过期", () => {
    const audit = new Audit(home(), fakeClock().clock);
    expect(audit.recentSelfWrite()).toBe(false);
    audit.noteSelfWrite();
    expect(audit.recentSelfWrite()).toBe(true);
  });
});
