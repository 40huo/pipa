import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { needsWebBuild } from "../src/web/build.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "pipa-web-build-"));
  roots.push(root);
  const at = (path: string) => join(root, path);
  const put = (path: string) => {
    mkdirSync(dirname(at(path)), { recursive: true });
    writeFileSync(at(path), "fixture");
  };
  const date = (path: string, time: number) => utimesSync(at(path), time, time);
  const old = 1_700_000_000;
  const built = old + 60;
  const next = built + 60;
  put("web/src/routes/chat.tsx");
  put("bun.lock");
  for (const path of ["web/src/routes/chat.tsx", "web/src/routes", "web/src", "bun.lock"]) date(path, old);
  const shell = () => {
    put("web-dist/_shell.html");
    date("web-dist/_shell.html", built);
  };
  return { root, at, date, shell, next };
}

describe("启动时检查 Web 构建", () => {
  test("缺少产物时构建，产物比源码新时复用", () => {
    const { root, shell } = fixture();
    expect(needsWebBuild(root)).toBe(true);
    shell();
    expect(needsWebBuild(root)).toBe(false);
  });

  test("已有壳也不能掩盖较新的对话页源码", () => {
    const { root, shell, date, next } = fixture();
    shell();
    date("web/src/routes/chat.tsx", next);
    expect(needsWebBuild(root)).toBe(true);
  });

  test("删除页面或更新依赖也会使产物过期", () => {
    const { root, shell, at, date, next } = fixture();
    shell();
    date("bun.lock", next);
    expect(needsWebBuild(root)).toBe(true);
    date("bun.lock", next - 120);
    rmSync(at("web/src/routes/chat.tsx"));
    date("web/src/routes", next);
    expect(needsWebBuild(root)).toBe(true);
  });
});
