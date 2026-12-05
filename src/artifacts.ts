import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { containsPath, scopedPath } from "./paths.ts";
import { artifactDir, taskPath } from "./vault.ts";

export const ARTIFACT_PREVIEW_MAX_BYTES = 512 * 1024;
export const ARTIFACT_EXPORT_MAX_BYTES = 20 * 1024 * 1024;

export type ArtifactPreview =
  | { kind: "text"; path: string; size: number; text: string }
  | { kind: "unsupported"; path: string; size: number; reason: string };

export interface ArtifactExportResult {
  path: string;
  size: number;
  bytesBase64: string;
}

function readArtifactBytes(vault: string, taskId: string, path: string, maxBytes: number, tooLargeMessage: string): { size: number; bytes?: Buffer; reason?: string } {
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
    if (stat.size > maxBytes) return { size: stat.size, reason: tooLargeMessage };
    const buffer = Buffer.alloc(maxBytes + 1);
    let count = 0;
    while (count < buffer.length) {
      const n = readSync(fd, buffer, count, buffer.length - count, null);
      if (!n) break;
      count += n;
    }
    if (count > maxBytes) return { size: stat.size, reason: tooLargeMessage };
    return { size: count, bytes: buffer.subarray(0, count) };
  } finally {
    closeSync(fd);
  }
}

/** 只读有限大小的 UTF-8 文本；不执行产物、不交给系统打开，也不返回机器绝对路径。 */
export function readArtifactPreview(vault: string, taskId: string, path: string): ArtifactPreview {
  const res = readArtifactBytes(vault, taskId, path, ARTIFACT_PREVIEW_MAX_BYTES, "文件超过 512 KiB，请在本机产物目录中查看");
  if (!res.bytes) return { kind: "unsupported", path, size: res.size, reason: res.reason! };
  if (res.bytes.includes(0)) {
    return { kind: "unsupported", path, size: res.size, reason: "该文件不是可预览的 UTF-8 文本，请在本机产物目录中查看" };
  }
  try {
    return { kind: "text", path, size: res.size, text: new TextDecoder("utf-8", { fatal: true }).decode(res.bytes) };
  } catch {
    return { kind: "unsupported", path, size: res.size, reason: "该文件不是可预览的 UTF-8 文本，请在本机产物目录中查看" };
  }
}

/** 安全读取产物原始字节并编码为 Base64，供桌面端经原生保存对话框导出到用户指定位置。 */
export function readArtifactExport(vault: string, taskId: string, path: string): ArtifactExportResult {
  const res = readArtifactBytes(vault, taskId, path, ARTIFACT_EXPORT_MAX_BYTES, "文件超过 20 MiB，请在本机产物目录中直接复制");
  if (!res.bytes) throw new Error(res.reason);
  return { path, size: res.size, bytesBase64: res.bytes.toString("base64") };
}
