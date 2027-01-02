import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoEdit, repoList, repoRead, repoSearch, repoWrite, type RepoAccess } from "../src/index.ts";

let root: string, main: string, work: string, data: string;
let read: RepoAccess, write: RepoAccess;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "pipa-repo-tools-")));
  main = join(root, "main");
  work = join(root, "work");
  data = join(root, "control");
  mkdirSync(data);
  writeFileSync(join(data, "secret"), "private");
  for (const dir of [main, work]) {
    mkdirSync(join(dir, "src", "lib"), { recursive: true });
    writeFileSync(join(dir, "src", "lib", "inner.ts"), "deep token\n");
    writeFileSync(join(dir, "src", "file.ts"), "first\r\ntoken 23\r\nlast\r\n");
    writeFileSync(join(dir, "note.md"), "token 12\ntoken 13\n");
    mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, "node_modules", "skip.ts"), "token 14");
    writeFileSync(join(dir, ".DS_Store"), "token 15");
  }
  mkdirSync(join(main, ".git", "hooks"), { recursive: true });
  writeFileSync(join(main, ".git", "config"), "token 16");
  writeFileSync(join(work, ".git"), "gitdir: ../main/.git/worktrees/work");
  read = { effectiveWorkspaceAccess: "read_only", repoRoot: main, controlDataDir: data };
  write = { ...read, effectiveWorkspaceAccess: "worktree_write", worktreePath: work };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("列目录按深度和数量收窄，跳过噪声，按行读取并保留行号", () => {
  expect(repoList(read)).toBe("note.md\nsrc/");
  expect(repoList(read, { path: "src", maxDepth: 2 })).toBe("src/file.ts\nsrc/lib/\nsrc/lib/inner.ts");
  expect(repoList(read, { maxDepth: 3, limit: 2 })).toBe("note.md\nsrc/");
  expect(repoRead(read, { path: "./src/file.ts", offset: 1, limit: 1 })).toBe("./src/file.ts · 共 3 行\n2\ttoken 23");
  expect(() => repoList(read, { limit: 0 })).toThrow("limit");
  expect(() => repoList(read, { maxDepth: -2 })).toThrow("max_depth");
  expect(() => repoRead(read, { path: "note.md", offset: -1 })).toThrow("offset");
  expect(() => repoRead(read, { path: "src" })).toThrow("普通文件");
  expect(() => repoRead(read, { path: "absent" })).toThrow("不存在");
});

test("字面量与正则检索支持文件、子目录、glob、限量、取消和非法表达式", async () => {
  writeFileSync(join(main, "src", "shell.ts"), "$(echo *);[x]\n");
  expect(await repoSearch(read, { query: "$(echo *);[x]" })).toBe("src/shell.ts:1:$(echo *);[x]");
  expect(await repoSearch(read, { query: "token", path: "src", glob: "*.ts" }))
    .toBe("src/file.ts:2:token 23\nsrc/lib/inner.ts:1:deep token");
  expect(await repoSearch(read, { query: "token \\d+$", regex: true, glob: "src/**/*.ts" })).toBe("src/file.ts:2:token 23");
  expect(await repoSearch(read, { query: "token", path: "note.md", limit: 1 })).toBe("note.md:1:token 12");
  expect((await repoSearch(read, { query: "token" })).split("\n")).toHaveLength(4);
  await expect(repoSearch(read, { query: "(", regex: true })).rejects.toThrow("正则");
  await expect(repoSearch(read, { query: "token", limit: 0 })).rejects.toThrow("limit");
  const controller = new AbortController();
  const result = repoSearch(read, { query: "token" }, controller.signal);
  controller.abort();
  await expect(result).rejects.toThrow("中止");
});

test("拒绝二进制、非 UTF-8 和超限文件，搜索跳过它们且禁止超限替换", async () => {
  for (const [name, bytes] of [
    ["bin", Buffer.from([0, 65])], ["bad", Buffer.from([0xff, 65])], ["big", Buffer.alloc(1024 * 1024 + 1, "A")],
  ] as const) {
    writeFileSync(join(work, name), bytes);
    expect(() => repoRead(write, { path: name })).toThrow(/二进制|1 MiB/);
    expect(() => repoEdit(write, { path: name, oldText: "A", newText: "" })).toThrow(/二进制|1 MiB/);
  }
  expect(await repoSearch(write, { query: "A" })).toBe("未找到匹配");
  expect(() => repoWrite(write, { path: "new/nul", content: "\0" })).toThrow("二进制");
  expect(() => repoEdit(write, { path: "note.md", oldText: "token", newText: "X".repeat(600000), replaceAll: true }))
    .toThrow("1 MiB");
  expect(existsSync(join(work, "new"))).toBeFalse();
});

test("隔离创建、覆盖、保留可执行位，锚点唯一性、字面替换与 diff 片段", () => {
  const path = "new/sub/脚本.sh";
  expect(repoWrite(write, { path, content: "甲\n乙\n" })).toBe("创建 new/sub/脚本.sh，8 字节，2 行");
  chmodSync(join(work, path), 0o755);
  expect(repoWrite(write, { path, content: "A\nB\nA\n" })).toContain("覆盖");
  expect(() => repoEdit(write, { path, oldText: "", newText: "x" })).toThrow("不能为空");
  expect(() => repoEdit(write, { path, oldText: "x", newText: "y" })).toThrow("未找到");
  expect(() => repoEdit(write, { path, oldText: "A", newText: "x" })).toThrow("命中多处");
  expect(repoEdit(write, { path, oldText: "B", newText: "$&" }))
    .toContain("--- a/new/sub/脚本.sh\n+++ b/new/sub/脚本.sh\n@@ -2,1 +2,1 @@\n-B\n+$&");
  expect(repoEdit(write, { path, oldText: "A", newText: "z", replaceAll: true })).toContain("已替换 2 处");
  expect(readFileSync(join(work, path), "utf8")).toBe("z\n$&\nz\n");
  expect(statSync(join(work, path)).mode & 0o777).toBe(0o755);
  expect(readdirSync(join(work, "new/sub"))).toEqual(["脚本.sh"]);
  expect(existsSync(join(main, "new"))).toBeFalse();
  expect(repoRead(write, { path })).toContain("2\t$&");
});

test("五条路径都拒绝绝对路径、穿越、Git 元数据及父级和末级软链，拒绝跨根硬链接", async () => {
  symlinkSync(data, join(work, "escape"));
  symlinkSync(join(data, "secret"), join(work, "link"));
  symlinkSync(join(work, "src"), join(work, "inside"));
  linkSync(join(data, "secret"), join(work, "hard"));
  for (const path of [
    join(data, "secret"), "C:/control/secret", "..\\secret", "../control/secret", "src/../note.md",
    ".git", ".GiT/config", "src/.git/hooks/x", "link", "escape/secret", "inside/file.ts", "a\0b",
  ]) {
    expect(() => repoList(write, { path })).toThrow();
    expect(() => repoRead(write, { path })).toThrow();
    await expect(repoSearch(write, { query: "private", path })).rejects.toThrow();
    expect(() => repoWrite(write, { path, content: "x" })).toThrow();
    expect(() => repoEdit(write, { path, oldText: "private", newText: "x" })).toThrow();
  }
  expect(() => repoWrite(write, { path: "escape/new/secret", content: "x" })).toThrow("符号链接");
  expect(() => repoWrite(write, { path: "hard", content: "x" })).toThrow("硬链接");
  expect(() => repoRead(write, { path: "hard" })).toThrow("硬链接");
  expect(() => repoRead(read, { path: ".git/config" })).toThrow(".git");
  expect(repoList(write, { maxDepth: 3 })).not.toMatch(/link|hard|escape|inside|\.git/);
  expect(await repoSearch(write, { query: "private" })).toBe("未找到匹配");
  expect(readFileSync(join(data, "secret"), "utf8")).toBe("private");
  expect(readdirSync(data)).toEqual(["secret"]);
  expect(readFileSync(join(work, ".git"), "utf8")).toBe("gitdir: ../main/.git/worktrees/work");
  expect(existsSync(join(work, "src/.git"))).toBeFalse();
});

test("控制面同根、父子重叠与真实路径别名均拒绝；无授权、无工作树和只读模式零写入", async () => {
  const alias = join(root, "control-alias");
  symlinkSync(data, alias);
  const child = join(data, "sub");
  mkdirSync(child);
  for (const target of [root, child, data, alias]) {
    const blocked = { ...write, repoRoot: undefined, worktreePath: target };
    expect(() => repoList(blocked)).toThrow(/控制面|符号链接/);
    expect(() => repoRead(blocked, { path: "secret" })).toThrow(/控制面|符号链接/);
    await expect(repoSearch(blocked, { query: "private" })).rejects.toThrow(/控制面|符号链接/);
    expect(() => repoWrite(blocked, { path: "new/file", content: "x" })).toThrow(/控制面|符号链接/);
    expect(() => repoEdit(blocked, { path: "secret", oldText: "private", newText: "x" })).toThrow(/控制面|符号链接/);
    expect(existsSync(join(target, "new"))).toBeFalse();
  }
  symlinkSync(main, join(root, "main-alias"));
  expect(() => repoList({ ...read, controlDataDir: join(root, "main-alias", "nested") })).toThrow("控制面");
  expect(() => repoList({ ...read, repoRoot: join(root, "main-alias", "src") })).toThrow("符号链接");
  expect(() => repoWrite({ ...write, worktreePath: join(work, "src") }, { path: "new", content: "x" }))
    .toThrow("工作树标记");
  expect(existsSync(join(work, "src/new"))).toBeFalse();
  expect(() => repoList({ ...read, effectiveWorkspaceAccess: "none" })).toThrow("没有项目代码");
  expect(() => repoList({ effectiveWorkspaceAccess: "read_only" })).toThrow("没有可读");
  for (const blocked of [
    read, { ...read, worktreePath: work }, { ...write, effectiveWorkspaceAccess: "none" as const },
    { ...write, worktreePath: undefined }, { ...write, worktreePath: main },
    { ...write, worktreePath: join(main, "src") }, { ...write, repoRoot: undefined, worktreePath: main },
  ]) {
    expect(() => repoWrite(blocked, { path: "forbidden/test", content: "x" })).toThrow();
    expect(() => repoEdit(blocked, { path: "note.md", oldText: "12", newText: "x" })).toThrow();
  }
  for (const dir of [main, work]) {
    expect(existsSync(join(dir, "forbidden"))).toBeFalse();
    expect(readFileSync(join(dir, "note.md"), "utf8")).toBe("token 12\ntoken 13\n");
  }
});
