import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runGuard } from "../src/kernel.ts";
import { artifactDir, createNote, taskPath } from "../src/vault.ts";

// 守卫矩阵：pibot 调研报告里的 G 组不变量，逐格对照。
// 受信角色的 bash 仍只有纵深防御，默认角色没有命令能力。

let vault = "";

beforeEach(() => {
  vault = `/tmp/pipa-guard-test-${crypto.randomUUID().slice(0, 8)}`;
  mkdirSync(join(vault, "50-Tasks/artifacts/T-20261125-01"), { recursive: true });
  mkdirSync(join(vault, "90-Meta/roles"), { recursive: true });
  mkdirSync(join(vault, "40-Journal"), { recursive: true });
  createNote(taskPath(vault, "T-20261125-01"), { type: "task", id: "T-20261125-01", title: "自己的任务", status: "ready" }, "## 摘要\n\n正文内容，任务 T-20261125-01 在这里出现。\n");
  createNote(taskPath(vault, "T-20261125-02"), { type: "task", id: "T-20261125-02", title: "别人的任务", status: "ready" }, "## 摘要\n");
});

afterEach(() => {
  rmSync(vault, { recursive: true, force: true });
});

const own = "T-20261125-01";
const router = (toolName: string, input: Record<string, unknown>) => runGuard("router", undefined, { vault, cwd: vault }, { toolName, input });
const worker = (toolName: string, input: Record<string, unknown>) => runGuard("worker", own, { vault, cwd: artifactDir(vault, own), trusted: toolName === "bash" }, { toolName, input });
const blocked = (r: { block?: boolean } | undefined) => r?.block === true;

describe("守卫矩阵 · bash", () => {
  test("默认角色连普通命令也拒绝", () => {
    expect(runGuard("worker", own, { vault, cwd: artifactDir(vault, own) }, { toolName: "bash", input: { command: "pwd" } })?.rule).toBe("untrusted_bash");
  });
  test("G-1 Router 任何命令都拦", () => {
    const r = router("bash", { command: "ls" });
    expect(blocked(r)).toBe(true);
    expect(r?.reason).toContain("Router 不执行命令");
    expect(r?.rule).toBe("router_bash");
  });

  test("G-2 Worker git push 命中 DENY", () => {
    const r = worker("bash", { command: "git push origin main" });
    expect(blocked(r)).toBe(true);
    expect(r?.reason).toContain("ask");
    expect(r?.rule).toBe("deny_bash");
  });

  test("G-3 rm 的 -rf / -fr / -r -f 变体都拦", () => {
    for (const command of ["rm -rf /tmp/x", "rm -fr /tmp/x", "rm -r -f /tmp/x"]) {
      expect(worker("bash", { command })?.rule).toBe("deny_bash");
    }
  });

  test("G-4 curl 写方法拦", () => {
    expect(worker("bash", { command: "curl -X POST https://example.com" })?.rule).toBe("deny_bash");
    expect(worker("bash", { command: "curl --request DELETE https://example.com" })?.rule).toBe("deny_bash");
  });

  test("G-5 dws 的对外动作拦，只读动作放行", () => {
    expect(worker("bash", { command: "dws send message --to x" })?.rule).toBe("deny_bash");
    expect(worker("bash", { command: "dws todo task done --id 1" })?.rule).toBe("deny_bash");
    expect(blocked(worker("bash", { command: "dws todo task list --format json" }))).toBe(false);
  });

  test("G-6 不在 DENY 的命令放行", () => {
    expect(blocked(worker("bash", { command: "ls -la" }))).toBe(false);
    expect(blocked(worker("bash", { command: "grep -rn foo ." }))).toBe(false);
  });

  test("G-7 重定向写盘目前放行（已知缺口 X-2：bash 的写不经 write/edit 守卫）", () => {
    expect(blocked(worker("bash", { command: "echo hi > /tmp/pipa-guard-out.txt" }))).toBe(false);
  });
});

describe("守卫矩阵 · 能力文件", () => {
  test("G-8 Router 改角色文件拦", () => {
    const r = router("write", { path: "90-Meta/roles/coder.md", content: "---\nname: coder\n---\n" });
    expect(blocked(r)).toBe(true);
    expect(r?.reason).toContain("只能由人应用");
    expect(r?.rule).toBe("capability_file");
  });

  test("G-9 Worker 改 connectors.yaml 拦（从产物目录逃逸过去也一样）", () => {
    const r = worker("edit", { path: "../../../90-Meta/connectors.yaml", oldText: "a", newText: "b" });
    expect(blocked(r)).toBe(true);
    expect(r?.reason).toContain("只能由人应用");
    expect(r?.rule).toBe("capability_file");
  });

  test("G-10 Router 不直接改 memory.md", () => {
    expect(blocked(router("edit", { path: "90-Meta/memory.md", oldText: "a", newText: "b" }))).toBe(true);
  });

  test("G-11 Router 只能提案，不直接改 runbook.md", () => {
    expect(blocked(router("write", { path: "90-Meta/runbook.md", content: "# runbook" }))).toBe(true);
  });

  test("G-26 Router 与 Worker 都不能写命令模板目录（90-Meta/prompts 只读）", () => {
    const r = router("write", { path: "90-Meta/prompts/today.md", content: "---\ndescription: x\n---\n" });
    expect(blocked(r)).toBe(true);
    expect(r?.rule).toBe("capability_file");
    const w = worker("edit", { path: "../../../90-Meta/prompts/status.md", oldText: "a", newText: "b" });
    expect(blocked(w)).toBe(true);
    expect(w?.rule).toBe("capability_file");
  });

  test("G-27 Router 与 Worker 都不能改 90-Meta/pipa.yaml", () => {
    const r = router("write", { path: "90-Meta/pipa.yaml", content: "maxWorkers: 99\n" });
    expect(blocked(r)).toBe(true);
    expect(r?.rule).toBe("capability_file");
    const w = worker("edit", { path: "../../../90-Meta/pipa.yaml", oldText: "maxWorkers: 3", newText: "maxWorkers: 99" });
    expect(blocked(w)).toBe(true);
    expect(w?.rule).toBe("capability_file");
  });

  test("G-28 隐藏目录 .pipa/ 下的本机配置、账本与凭证对 Router 和 Worker 均不可访问", () => {
    for (const target of [".pipa/local.json", ".pipa/state.json", ".pipa/pi-agent/auth.json"]) {
      expect(blocked(router("read", { path: target }))).toBe(true);
      expect(blocked(router("write", { path: target, content: "{}" }))).toBe(true);
      expect(blocked(worker("read", { path: `../../../${target}` }))).toBe(true);
      expect(blocked(worker("write", { path: `../../../${target}`, content: "{}" }))).toBe(true);
    }
  });
});

describe("守卫矩阵 · 任务笔记", () => {
  const fmNote = (body: string, order: "same" | "shuffled" = "same") =>
    order === "same"
      ? `---\ntype: task\nid: ${own}\ntitle: 自己的任务\nstatus: ready\n---\n\n${body}`
      : `---\nstatus: ready\ntitle: 自己的任务\ntype: task\nid: ${own}\n---\n\n${body}`;

  test("G-12 Worker 改别人的任务笔记拦", () => {
    const r = worker("write", { path: "../../../50-Tasks/T-20261125-02.md", content: "x" });
    expect(blocked(r)).toBe(true);
    expect(r?.reason).toContain("只能改自己那个任务的笔记");
    expect(r?.rule).toBe("not_own_note");
  });

  test("G-13 Worker 写 vault 内、产物目录之外拦", () => {
    const r = worker("write", { path: "../../../40-Journal/2026-11-25.md", content: "x" });
    expect(blocked(r)).toBe(true);
    expect(r?.reason).toContain("只能写自己的产物目录");
    expect(r?.rule).toBe("worker_scope");
  });

  test("G-14 Worker 写 vault 之外拦", () => {
    const r = worker("write", { path: join(vault, "../outside.md"), content: "x" });
    expect(blocked(r)).toBe(true);
    expect(r?.rule).toBe("worker_scope");
  });

  test("G-15 Worker 重写自己的笔记，meta 不变则放行", () => {
    expect(blocked(worker("write", { path: `../../../50-Tasks/${own}.md`, content: fmNote("## 摘要\n\n新的正文。\n") }))).toBe(false);
  });

  test("G-16 Worker 重写自己的笔记，meta 变了拦", () => {
    const r = worker("write", { path: `../../../50-Tasks/${own}.md`, content: fmNote("## 摘要\n\n新的正文。\n").replace("status: ready", "status: running") });
    expect(blocked(r)).toBe(true);
    expect(r?.reason).toContain("set_task");
    expect(r?.rule).toBe("frontmatter");
  });

  test("G-16b 重写时整个丢掉 frontmatter 也算改了属性，拦", () => {
    const r = worker("write", { path: `../../../50-Tasks/${own}.md`, content: "## 摘要\n\n只有正文。\n" });
    expect(blocked(r)).toBe(true);
    expect(r?.reason).toContain("set_task");
    expect(r?.rule).toBe("frontmatter");
  });

  test("G-17 edit 的 oldText 落在 frontmatter 内拦", () => {
    const r = worker("edit", { path: `../../../50-Tasks/${own}.md`, oldText: "status: ready", newText: "status: done" });
    expect(blocked(r)).toBe(true);
    expect(r?.reason).toContain("set_task");
  });

  test("G-18 oldText 同时出现在 frontmatter 与正文（第一处在 frontmatter）拦", () => {
    const r = worker("edit", { path: `../../../50-Tasks/${own}.md`, oldText: own, newText: "T-20261125-99" });
    expect(blocked(r)).toBe(true);
    expect(r?.rule).toBe("frontmatter");
  });

  test("G-19 oldText 只在正文放行", () => {
    expect(blocked(worker("edit", { path: `../../../50-Tasks/${own}.md`, oldText: "正文内容", newText: "正文内容改" }))).toBe(false);
  });

  test("G-20 Router 改任务笔记的 frontmatter 也拦（都要走 set_task）", () => {
    const r = router("write", { path: `50-Tasks/${own}.md`, content: fmNote("## 摘要\n\n新的正文。\n").replace("status: ready", "status: running") });
    expect(blocked(r)).toBe(true);
    expect(r?.reason).toContain("set_task");
    expect(r?.rule).toBe("frontmatter");
  });

  test("G-23 meta 内容相同、键序不同，放行（X-1 修复：比较键序无关）", () => {
    expect(blocked(worker("write", { path: `../../../50-Tasks/${own}.md`, content: fmNote("## 摘要\n\n新的正文。\n", "shuffled") }))).toBe(false);
  });
});

describe("守卫矩阵 · vault 边界", () => {
  test("G-21 Router 写 vault 外的绝对路径拦（2026-11-26 拍板）", () => {
    const r = router("write", { path: "/etc/passwd", content: "x" });
    expect(blocked(r)).toBe(true);
    expect(r?.rule).toBe("router_outside_vault");
  });

  test("G-21b Router 写 vault 外的相对路径拦", () => {
    const r = router("write", { path: "../outside.md", content: "x" });
    expect(blocked(r)).toBe(true);
    expect(r?.rule).toBe("router_outside_vault");
  });

  test("G-25 Router 编辑 vault 外拦", () => {
    const r = router("edit", { path: "../outside.md", oldText: "a", newText: "b" });
    expect(blocked(r)).toBe(true);
    expect(r?.rule).toBe("router_outside_vault");
  });

  test("Router 写 vault 内的普通文件放行（日记是 Router 的本职）", () => {
    expect(blocked(router("write", { path: "40-Journal/2026-11-26.md", content: "# 日记" }))).toBe(false);
  });
});

describe("守卫矩阵 · 其他工具与已知缺口", () => {
  test("G-24 默认 Worker 只读自己任务及授权范围", () => {
    expect(worker("read", { path: `../../../50-Tasks/T-20261125-02.md` })?.rule).toBe("read_scope");
    expect(blocked(worker("read", { path: `../../../50-Tasks/${own}.md` }))).toBe(false);
  });

  test("G-22 产物目录内的符号链接拒绝写入", () => {
    const link = join(artifactDir(vault, own), "escape.md");
    symlinkSync("/tmp/pipa-guard-target.md", link);
    expect(blocked(worker("write", { path: "escape.md", content: "x" }))).toBe(true);
  });
});
