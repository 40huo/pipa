import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { Clock } from "../src/clock.ts";
import { listProposals, readMetaDoc, resolveProposal, saveMetaDoc } from "../src/proposals.ts";
import { ARCHIVE_DIR, archiveFinishedTasks, createNote, findNote, taskPath } from "../src/vault.ts";

const clock = new Clock("UTC");
let dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeVault(): string {
  const dir = `/tmp/pipa-proposals-test-${crypto.randomUUID().slice(0, 8)}`;
  mkdirSync(join(dir, "90-Meta", "proposals"), { recursive: true });
  mkdirSync(join(dir, "50-Tasks"), { recursive: true });
  dirs.push(dir);
  return dir;
}

describe("提案审阅与规则文档", () => {
  test("列出有效提案并忽略隐藏文件、子目录与符号链接", () => {
    const vault = makeVault();
    const outside = join(vault, "outside.md");
    writeFileSync(outside, "# 外面\n");
    writeFileSync(join(vault, "90-Meta", "proposals", "2026-12-01-runbook.md"), "# 调整晨报排序\n\n建议修改 runbook.md。\n");
    writeFileSync(join(vault, "90-Meta", "proposals", ".hidden.md"), "# 隐藏\n");
    mkdirSync(join(vault, "90-Meta", "proposals", "archived"), { recursive: true });
    writeFileSync(join(vault, "90-Meta", "proposals", "archived", "old.md"), "# 已归档\n");
    symlinkSync(outside, join(vault, "90-Meta", "proposals", "link.md"));

    const list = listProposals(vault, clock);
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe("2026-12-01-runbook.md");
    expect(list[0].title).toBe("调整晨报排序");
    expect(list[0].target).toBe("runbook");
  });

  test("应用提案会原子写入目标文档并归档提案；驳回只归档不改文档", () => {
    const vault = makeVault();
    saveMetaDoc(vault, "runbook", "# 原始 runbook\n");
    saveMetaDoc(vault, "memory", "# 原始 memory\n");
    writeFileSync(join(vault, "90-Meta", "proposals", "p1.md"), "# 提案一\n\n修改 runbook\n");
    writeFileSync(join(vault, "90-Meta", "proposals", "p2.md"), "# 提案二\n\n修改 memory\n");

    resolveProposal(vault, "p1.md", { action: "apply", target: "runbook", content: "# 更新后的 runbook\n" });
    expect(readMetaDoc(vault, "runbook")).toBe("# 更新后的 runbook\n");
    expect(existsSync(join(vault, "90-Meta", "proposals", "p1.md"))).toBe(false);
    expect(existsSync(join(vault, "90-Meta", "proposals", "archived", "p1.md"))).toBe(true);

    resolveProposal(vault, "p2.md", { action: "dismiss" });
    expect(readMetaDoc(vault, "memory")).toBe("# 原始 memory\n");
    expect(existsSync(join(vault, "90-Meta", "proposals", "archived", "p2.md"))).toBe(true);
  });

  test("拒绝路径穿越或非法提案文件名", () => {
    const vault = makeVault();
    expect(() => resolveProposal(vault, "../runbook.md", { action: "dismiss" })).toThrow("不合法");
    expect(() => resolveProposal(vault, ".secret.md", { action: "dismiss" })).toThrow("不合法");
  });
});

describe("任务归档到 60-Archive", () => {
  test("只归档超过天数阈值的 done / dropped 任务，保留近期任务、未结束任务与活跃派工", () => {
    const vault = makeVault();
    const now = Date.parse("2026-12-01T12:00:00Z");
    const oldStamp = "2026-10-01T10:00:00";
    const recentStamp = "2026-11-28T10:00:00";

    createNote(taskPath(vault, "T-20261001-01"), { type: "task", id: "T-20261001-01", title: "旧完成", status: "done", updated: oldStamp }, "## 摘要\n");
    createNote(taskPath(vault, "T-20261001-02"), { type: "task", id: "T-20261001-02", title: "旧取消", status: "dropped", updated: oldStamp }, "## 摘要\n");
    createNote(taskPath(vault, "T-20261001-03"), { type: "task", id: "T-20261001-03", title: "旧但未完成", status: "ready", updated: oldStamp }, "## 摘要\n");
    createNote(taskPath(vault, "T-20261001-04"), { type: "task", id: "T-20261001-04", title: "旧但在 skipIds", status: "done", updated: oldStamp }, "## 摘要\n");
    createNote(taskPath(vault, "T-20261128-01"), { type: "task", id: "T-20261128-01", title: "新完成", status: "done", updated: recentStamp }, "## 摘要\n");

    const duplicate = "T-20261001-05";
    createNote(taskPath(vault, duplicate), { id: duplicate, status: "done", updated: oldStamp }, "保持源笔记");
    mkdirSync(join(vault, ARCHIVE_DIR), { recursive: true });
    writeFileSync(join(vault, ARCHIVE_DIR, duplicate + ".md"), "保持已有归档");
    const archived = archiveFinishedTasks(vault, clock, 30, new Set(["T-20261001-04"]), now);
    expect(findNote(vault, duplicate)?.body).toContain("保持源笔记");
    expect(readFileSync(join(vault, ARCHIVE_DIR, duplicate + ".md"), "utf8")).toBe("保持已有归档");
    expect(archived).toEqual(["T-20261001-01", "T-20261001-02"]);
    expect(findNote(vault, "T-20261001-01")).toBeUndefined();
    expect(readFileSync(join(vault, ARCHIVE_DIR, "T-20261001-01.md"), "utf8")).toContain("旧完成");
    expect(existsSync(join(vault, ARCHIVE_DIR, "T-20261001-02.md"))).toBe(true);
    expect(findNote(vault, "T-20261001-03")).toBeDefined();
    expect(findNote(vault, "T-20261001-04")).toBeDefined();
    expect(findNote(vault, "T-20261128-01")).toBeDefined();
  });
});
