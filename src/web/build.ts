import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const dist = join(root, "web-dist");

/** 前端是一个 TanStack Start（SPA 模式）应用，由 Vite 构建到 web-dist。 */
export async function buildWeb(): Promise<void> {
  const proc = Bun.spawn({ cmd: ["bun", "run", "build:web"], cwd: root, stdout: "inherit", stderr: "inherit" });
  const code = await proc.exited;
  if (code !== 0) throw new Error(`前端构建失败（exit ${code}）`);
}

/** 启动时保证产物存在；改了前端后跑 bun run build:web，或删掉 web-dist 再启动。 */
export async function ensureWeb(): Promise<void> {
  if (existsSync(join(dist, "_shell.html"))) return;
  await buildWeb();
}

if (import.meta.main) {
  await buildWeb();
}
