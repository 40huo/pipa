import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { containsPath, scopedPath } from "./paths.ts";
import { artifactDir, taskPath } from "./vault.ts";

export const ARTIFACT_PREVIEW_MAX_BYTES = 512 * 1024;

export type ArtifactPreview =
  | { kind: "text"; path: string; size: number; text: string }
  | { kind: "unsupported"; path: string; size: number; reason: string };

/** 只读有限大小的 UTF-8 文本；不执行产物、不交给系统打开，也不返回机器绝对路径。 */
export function readArtifactPreview(vault: string, taskId: string, path: string): ArtifactPreview {
  taskPath(vault, taskId);
  if (!path || isAbsolute(path) || path.includes("\0")) throw new Error("请提供产物的相对文件路径");
  const root = resolve(artifactDir(vault, taskId));
  const file = resolve(root, path);
  if (file === root || !containsPath(root, file)) throw new Error("产物路径越界");
  const safe = scopedPath(vault, file);
  let fd: number;
  try {
    // NOFOLLOW 拒绝最终文件替换为链接；NONBLOCK 避免误打开管道时挂住界面。
    fd = openSync(safe, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new Error("产物不存在或不可读取");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("产物不是独立的普通文件");
    const unsupported = (reason: string): ArtifactPreview => ({ kind: "unsupported", path, size: stat.size, reason });
    if (stat.size > ARTIFACT_PREVIEW_MAX_BYTES) return unsupported("文件超过 512 KiB，请在本机产物目录中查看");
    const buffer = Buffer.alloc(ARTIFACT_PREVIEW_MAX_BYTES + 1);
    let count = 0;
    while (count < buffer.length) {
      const n = readSync(fd, buffer, count, buffer.length - count, null);
      if (!n) break;
      count += n;
    }
    if (count > ARTIFACT_PREVIEW_MAX_BYTES) return unsupported("文件读取期间超过 512 KiB，请在本机产物目录中查看");
    const bytes = buffer.subarray(0, count);
    if (bytes.includes(0)) return unsupported("该文件不是可预览的 UTF-8 文本，请在本机产物目录中查看");
    try {
      return { kind: "text", path, size: count, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
    } catch {
      return unsupported("该文件不是可预览的 UTF-8 文本，请在本机产物目录中查看");
    }
  } finally {
    closeSync(fd);
  }
}
