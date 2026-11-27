import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendUnderHeading, createNote, nextId, parseNote, readNote, taskPath, writeMeta } from "../src/vault.ts";

let dir = "";

beforeEach(() => {
  dir = mktemp();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function mktemp(): string {
  const d = `/tmp/pipa-vault-test-${crypto.randomUUID().slice(0, 8)}`;
  mkdirSync(d, { recursive: true });
  mkdirSync(`${d}/50-Tasks`, { recursive: true });
  return d;
}

const clock = {
  compact: () => "20261125",
  stamp: () => "2026-11-25T08:00:00",
  date: () => "2026-11-25",
  minuteOfDay: () => 0,
  parts: () => ({ y: "2026", mo: "11", d: "25", h: "08", mi: "00", s: "00", wd: "Wed" }) as never,
} as never;

describe("frontmatter 解析与写入", () => {
  test("parseNote 读出 meta 与正文", () => {
    const parsed = parseNote("---\nstatus: ready\ntags: [a, b]\n---\n\n## 结论\n\n你好\n");
    expect(parsed.meta.status).toBe("ready");
    expect(parsed.meta.tags).toEqual(["a", "b"]);
    expect(parsed.body).toContain("你好");
  });

  test("没有 frontmatter 的文件不炸", () => {
    const parsed = parseNote("# 就是一篇普通笔记\n");
    expect(parsed.meta).toEqual({});
    expect(parsed.fm).toBeNull();
  });

  test("writeMeta 只改目标属性，正文原样保留", () => {
    const path = `${dir}/50-Tasks/T-20261125-01.md`;
    createNote(path, { id: "T-20261125-01", title: "原题", status: "ready", tags: ["x"] }, "## 结论\n\n第一行结论。\n");
    const next = writeMeta(path, { status: "running", title: "新题" });
    expect(next.meta.status).toBe("running");
    expect(next.meta.title).toBe("新题");
    expect(next.meta.tags).toEqual(["x"]); // 没碰的属性不动
    const note = readNote(path)!;
    expect(note.body).toContain("第一行结论。"); // 正文不动
  });

  test("writeMeta 给不存在的键追加，改嵌套值", () => {
    const path = `${dir}/50-Tasks/T-20261125-02.md`;
    createNote(path, { id: "T-20261125-02", status: "ready" }, "正文");
    const next = writeMeta(path, { role: "coder", budget: { max_minutes: 30, stall_minutes: 10 } });
    expect(next.meta.role).toBe("coder");
    expect(next.meta.budget).toEqual({ max_minutes: 30, stall_minutes: 10 });
    // 再改 budget 里一个字段，另一个不动。
    const again = writeMeta(path, { budget: { max_minutes: 45, stall_minutes: 10 } });
    expect(again.meta.budget).toEqual({ max_minutes: 45, stall_minutes: 10 });
  });

  test("writeMeta 值为 null 删掉属性，正文原样保留；不存在的键是空操作", () => {
    const path = `${dir}/50-Tasks/T-20261125-04.md`;
    createNote(path, { id: "T-20261125-04", status: "failed", failure_reason: "timeout", tags: ["x"] }, "## 摘要\n\n结论不许动。\n");
    const next = writeMeta(path, { failure_reason: null });
    expect(next.meta.failure_reason).toBeUndefined();
    expect(next.meta.status).toBe("failed");
    expect(next.meta.tags).toEqual(["x"]); // 删的是目标键，别的属性不动
    expect(readNote(path)!.body).toContain("结论不许动。");
    const again = writeMeta(path, { ghost: null });
    expect(again.meta.status).toBe("failed");
  });

  test("appendUnderHeading 在已有小节后追加，没有则新建", () => {
    const path = `${dir}/50-Tasks/T-20261125-03.md`;
    createNote(path, { id: "T-20261125-03" }, "## 派工指令\n\n第一条\n");
    appendUnderHeading(path, "## 派工指令", "2026-11-25 派给 generalist");
    const note = readNote(path)!;
    expect(note.body.indexOf("第一条")).toBeLessThan(note.body.indexOf("派给 generalist"));
    appendUnderHeading(path, "## 结论", "完成了。");
    expect(readNote(path)!.body).toContain("## 结论");
  });

  test("nextId 同日顺延", () => {
    writeFileSync(`${dir}/50-Tasks/T-20261125-01.md`, "---\nid: T-20261125-01\n---\n");
    writeFileSync(`${dir}/50-Tasks/T-20261125-02.md`, "---\nid: T-20261125-02\n---\n");
    expect(nextId(dir, clock, "T")).toBe("T-20261125-03");
  });

  test("taskPath 拒绝不合法的 ID", () => {
    expect(() => taskPath(dir, "../etc")).toThrow();
    expect(() => taskPath(dir, "T-20261125-99")).not.toThrow();
  });
});
