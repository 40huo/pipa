import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { findPackageRoot } from "../paths.ts";

const root = findPackageRoot(import.meta.url);

/** 前端是一个 TanStack Start（SPA 模式）应用，由 Vite 构建到 web-dist。 */
export async function buildWeb(): Promise<void> {
  const proc = Bun.spawn({ cmd: ["bun", "run", "build:web"], cwd: root, stdout: "inherit", stderr: "inherit" });
  const code = await proc.exited;
  if (code !== 0) throw new Error(`前端构建失败（exit ${code}）`);
}

// TanStack Start 的壳在构建完成时写入；旧 checkout 留下的产物不能只看它是否存在。
const buildInputs = ["web/src", "web/public", "web/vite.config.ts", "web/tsconfig.json", "web/tsr.config.json", "web/package.json", "package.json", "bun.lock"];

function changedSince(path: string, builtAt: number): boolean {
  const info = statSync(path, { throwIfNoEntry: false });
  if (!info) return false;
  // 目录的修改时间也要看：删除页面时，留下的文件可能都比产物旧。
  if (info.mtimeMs > builtAt) return true;
  return info.isDirectory() && readdirSync(path).some((name) => changedSince(join(path, name), builtAt));
}

export function needsWebBuild(projectRoot: string): boolean {
  const shell = statSync(join(projectRoot, "web-dist", "_shell.html"), { throwIfNoEntry: false });
  return !shell?.isFile() || buildInputs.some((path) => changedSince(join(projectRoot, path), shell.mtimeMs));
}

/** 启动时只重建缺失或过期的产物；无 web/ 源码（如未来分发包）时直接校验预构建产物存在。 */
export async function ensureWeb(): Promise<void> {
  if (!existsSync(join(root, "web"))) {
    if (!existsSync(join(root, "web-dist", "_shell.html"))) {
      throw new Error("缺少预构建的前端产物（web-dist/_shell.html）");
    }
    return;
  }
  if (needsWebBuild(root)) await buildWeb();
}
