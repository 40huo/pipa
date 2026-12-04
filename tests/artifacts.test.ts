import { afterEach, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARTIFACT_PREVIEW_MAX_BYTES, readArtifactPreview } from "../src/artifacts.ts";
import { createLocalClientApi } from "../src/client-api.ts";
import { Bus } from "../src/bus.ts";
import type { PipaRuntime } from "../src/boot.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const vault = mkdtempSync(join(tmpdir(), "pipa-artifact-preview-"));
  roots.push(vault);
  const id = "T-20261204-01";
  const root = join(vault, "50-Tasks", "artifacts", id);
  mkdirSync(join(root, "nested"), { recursive: true });
  return { vault, id, root };
}

describe("只读产物预览", () => {
  test("薄接口读取中文路径、空文件、HTML 原文，不写任务或产物", async () => {
    const { vault, id, root } = fixture();
    const body = "<script>alert('不执行')</script>\n中文报告 🐈";
    writeFileSync(join(root, "nested", "报告.html"), body);
    writeFileSync(join(root, "空.txt"), "");
    const client = createLocalClientApi({ bus: new Bus(), getRuntime: () => ({ vault }) as PipaRuntime });
    expect(await client.tasks.artifact(id, "nested/报告.html")).toEqual({ kind: "text", path: "nested/报告.html", size: Buffer.byteLength(body), text: body });
    expect(readArtifactPreview(vault, id, "空.txt")).toEqual({ kind: "text", path: "空.txt", size: 0, text: "" });
    expect(readFileSync(join(root, "nested", "报告.html"), "utf8")).toBe(body);
  });

  test("拒绝任务 ID/路径越界、绝对路径、目录、缺失文件和空字节", () => {
    const { vault, id } = fixture();
    expect(() => readArtifactPreview(vault, "../../bad", "a")).toThrow("任务 ID 不合法");
    expect(() => readArtifactPreview(vault, id, "../other/report.md")).toThrow("越界");
    expect(() => readArtifactPreview(vault, id, "/etc/passwd")).toThrow("相对");
    expect(() => readArtifactPreview(vault, id, ".")).toThrow("越界");
    expect(() => readArtifactPreview(vault, id, "a\0b")).toThrow("相对");
    expect(() => readArtifactPreview(vault, id, "missing")).toThrow("不存在或不可读取");
    expect(() => readArtifactPreview(vault, id, "nested")).toThrow("独立的普通文件");
  });

  test("拒绝最终文件、父目录符号链接及硬链接，即使目标仍在 vault 内", () => {
    const { vault, id, root } = fixture();
    const source = join(vault, "private.txt");
    writeFileSync(source, "不可越界读取");
    symlinkSync(source, join(root, "link.txt"));
    symlinkSync(vault, join(root, "link-dir"));
    linkSync(source, join(root, "hard.txt"));
    expect(() => readArtifactPreview(vault, id, "link.txt")).toThrow("符号链接");
    expect(() => readArtifactPreview(vault, id, "link-dir/private.txt")).toThrow("符号链接");
    expect(() => readArtifactPreview(vault, id, "hard.txt")).toThrow("独立的普通文件");
    rmSync(root, { recursive: true });
    symlinkSync(vault, root);
    expect(() => readArtifactPreview(vault, id, "private.txt")).toThrow("符号链接");
  });

  test("严格 UTF-8 和大小限制，二进制与超限文件不返回正文，边界文件不截断", () => {
    const { vault, id, root } = fixture();
    writeFileSync(join(root, "binary"), Buffer.from([0, 1, 2]));
    writeFileSync(join(root, "invalid"), Buffer.from([0xff, 0xfe, 0x61]));
    writeFileSync(join(root, "large"), Buffer.alloc(ARTIFACT_PREVIEW_MAX_BYTES + 1, 97));
    writeFileSync(join(root, "limit"), Buffer.alloc(ARTIFACT_PREVIEW_MAX_BYTES, 97));
    for (const path of ["binary", "invalid", "large"]) {
      const preview = readArtifactPreview(vault, id, path);
      expect(preview.kind).toBe("unsupported");
      expect("text" in preview).toBe(false);
    }
    const exact = readArtifactPreview(vault, id, "limit");
    expect(exact.kind).toBe("text");
    if (exact.kind === "text") expect(exact.text.length).toBe(ARTIFACT_PREVIEW_MAX_BYTES);
  });
});
