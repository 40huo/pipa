import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Roles } from "../src/roles.ts";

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
});
