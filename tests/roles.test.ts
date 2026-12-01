import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Roles, formatRoleMarkdown } from "../src/roles.ts";

let dir = "";

beforeEach(() => {
  dir = `/tmp/pipa-roles-test-${crypto.randomUUID().slice(0, 8)}`;
  mkdirSync(`${dir}/90-Meta/roles`, { recursive: true });
  // skill 解析路径之一：vault/.agents/skills/<name>/SKILL.md
  for (const s of ["s1", "s2", "s3", "s9"]) {
    mkdirSync(`${dir}/.agents/skills/${s}`, { recursive: true });
    writeFileSync(`${dir}/.agents/skills/${s}/SKILL.md`, `---\nname: ${s}\ndescription: t\n---\n`);
  }
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function role(name: string, frontmatter: Record<string, unknown>, body = "正文") {
  writeFileSync(`${dir}/90-Meta/roles/${name}.md`, `---\n${Bun.YAML.stringify(frontmatter).trim()}\n---\n\n${body}\n`);
}

const defaults = { maxMinutes: 45 };

describe("角色继承编译", () => {
  test("工具只能收窄，mcp 与 skills 沿链增删", () => {
    role("base", { name: "base", description: "根", mcp: { add: [{ name: "a", url: "https://a" }, { name: "b", url: "https://b" }] }, skills: ["s1", "s2"] });
    role("child", {
      name: "child",
      extends: "base",
      tools: ["read", "grep", "bash"],
      mcp: { add: [{ name: "c", url: "https://c" }], remove: ["b"] },
      skills: { add: ["s3"], remove: ["s2"] },
    });
    const roles = new Roles(dir);
    const compiled = roles.compile("child", defaults);
    expect(compiled.tools).toEqual(["read", "grep", "bash"]);
    expect(compiled.mcp.map((m) => m.name).sort()).toEqual(["a", "c"]);
    expect(compiled.skills.map((s) => s.split("/").at(-1)).sort()).toEqual(["s1", "s3"]);
    expect(compiled.instructions).toContain("正文"); // 链上正文合并
  });

  test("数组形式的 skills 直接替换，remove 只作用于数组", () => {
    role("base", { name: "base", skills: ["s1", "s2"] });
    role("child", { name: "child", extends: "base", skills: ["s9"] });
    const compiled = new Roles(dir).compile("child", defaults);
    expect(compiled.skills.length).toBe(1);
    expect(compiled.skills[0].endsWith("s9")).toBe(true);
  });

  test("max_minutes 与 model 沿链覆盖（角色文件的键是 snake_case，对齐模板与文档）", () => {
    role("base", { name: "base", model: "p/m1", max_minutes: 60 });
    role("child", { name: "child", extends: "base", max_minutes: 20 });
    const compiled = new Roles(dir).compile("child", defaults);
    expect(compiled.model).toBe("p/m1");
    expect(compiled.maxMinutes).toBe(20);
    const root = new Roles(dir).compile("base", defaults);
    expect(root.maxMinutes).toBe(60);
  });

  test("extends 成环会被拒绝", () => {
    role("a", { name: "a", extends: "b" });
    role("b", { name: "b", extends: "a" });
    expect(() => new Roles(dir).compile("a", defaults)).toThrow(/环/);
  });

  test("找不到角色报错；list 汇总描述", () => {
    const roles = new Roles(dir);
    expect(() => roles.compile("nope", defaults)).toThrow(/找不到/);
    role("solo", { name: "solo", description: "单独" });
    expect(new Roles(dir).list()).toEqual([{ name: "solo", description: "单独" }]);
  });

  test("skill 清单按名字解析到目录，缺失的跳过", () => {
    role("base", { name: "base", skills: ["s1", "missing"] });
    const compiled = new Roles(dir).compile("base", defaults);
    expect(compiled.skills.length).toBe(1);
    expect(compiled.skills[0].endsWith("s1")).toBe(true);
  });

  test("角色定制：保存、回读、更新、删除与保护约束", () => {
    role("base", { name: "base", description: "默认基础角色", tools: ["read", "grep", "find", "ls", "write", "edit"] }, "基础约束");
    role("router", { name: "router", description: "调度" }, "调度说明");
    const roles = new Roles(dir);

    // 发现 vault 下的 skills，不碰真实家目录
    const discovered = roles.availableSkills(false);
    expect(discovered.map((s) => s.name)).toEqual(["s1", "s2", "s3", "s9"]);
    expect(discovered[0].source).toBe("vault");

    // 新建角色（含描述、模型、thinking、prompt、tools、skills、mcp）
    const { detail: created } = roles.save({
      name: "researcher",
      description: "资料调研",
      extends: "base",
      model: "anthropic/claude-sonnet-4-5",
      thinking: "medium",
      maxMinutes: 25,
      prompt: "append",
      tools: ["read", "grep", "bash"], // bash 会被父角色 base 收窄掉
      skills: ["s1", "s2"],
      mcp: [{ name: "docs", command: "npx", args: ["-y", "docs-mcp"], exposure: "deferred", timeout: 15 }],
      body: "只做调研并输出结构化结论。",
    }, defaults, new Set(["researcher"]));

    expect(created.name).toBe("researcher");
    expect(created.trusted).toBe(true);
    expect(created.effective.tools).toEqual(["read", "grep"]); // 工具只能收窄
    expect(created.effective.skills).toEqual(["s1", "s2"]);
    expect(created.effective.mcp).toEqual(["docs"]);
    expect(created.effective.maxMinutes).toBe(25);
    expect(created.body).toBe("只做调研并输出结构化结论。");

    // listDetails 能读回全部信息
    const list = roles.listDetails(defaults, new Set(["researcher"]));
    expect(list.find((r) => r.name === "researcher")?.mcp[0]?.args).toEqual(["-y", "docs-mcp"]);

    // 非法名称、继承自己、成环均被拒绝且不破坏磁盘
    expect(() => roles.save({ name: "../escape" }, defaults)).toThrow(/角色名/);
    expect(() => roles.save({ name: "researcher", extends: "researcher" }, defaults)).toThrow(/环/);
    roles.save({ name: "sub", extends: "researcher", description: "子角色" }, defaults);
    expect(() => roles.save({ name: "researcher", extends: "sub" }, defaults)).toThrow(/环/);
    expect(roles.compile("researcher", defaults).description).toBe("资料调研");

    // 内置角色与被继承的父角色不能删除
    expect(() => roles.remove("base")).toThrow(/内置/);
    expect(() => roles.remove("router")).toThrow(/内置/);
    expect(() => roles.remove("researcher")).toThrow(/继承/);

    // 先删子角色，再删父角色
    roles.remove("sub");
    roles.remove("researcher");
    expect(existsSync(`${dir}/90-Meta/roles/researcher.md`)).toBe(false);
    expect(roles.list().map((r) => r.name)).toEqual(["base", "router"]);
  });

  test("formatRoleMarkdown 输出合法 frontmatter 与正文（含 allow_done）", () => {
    const md = formatRoleMarkdown({
      name: "writer",
      description: "写作",
      extends: "base",
      model: "openai/gpt-5",
      maxMinutes: 40,
      prompt: "replace",
      allowDone: true,
      skills: ["s1"],
      mcp: [{ name: "web", url: "https://example.com/mcp" }],
      body: "## 风格\n克制清晰。",
    });
    expect(md).toContain("name: writer");
    expect(md).toContain("max_minutes: 40");
    expect(md).toContain("prompt: replace");
    expect(md).toContain("allow_done: true");
    expect(md).toContain("## 风格\n克制清晰。");
  });

  test("allow_done 默认 false，开启后可沿 extends 继承", () => {
    role("base", { name: "base", tools: ["read", "write"] });
    role("auto", { name: "auto", extends: "base", allow_done: true });
    role("child", { name: "child", extends: "auto" });
    const roles = new Roles(dir);
    expect(roles.compile("base", defaults).allowDone).toBe(false);
    expect(roles.compile("auto", defaults).allowDone).toBe(true);
    expect(roles.compile("child", defaults).allowDone).toBe(true);
  });
});
