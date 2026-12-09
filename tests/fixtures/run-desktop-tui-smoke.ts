import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const desktop = resolve(import.meta.dir, "../../src/desktop");
const root = mkdtempSync(join(realpathSync(tmpdir()), "pipa-nsh-tui-"));
const exportDest = join(root, "nested", "exported-summary.md");
const entry = join(desktop, `generated-tui-${crypto.randomUUID()}.test.ts`);

try {
  writeFileSync(
    entry,
    `import { testTuiAdaptation } from "./smoke/tui-scenario";\ntestTuiAdaptation(${JSON.stringify(exportDest)});\n`,
    { flag: "wx" },
  );
  const nsh = Bun.spawn(["nsh", "test", entry, "--target", "tui"], {
    cwd: desktop,
    stdout: "inherit",
    stderr: "inherit",
  });
  if ((await nsh.exited) !== 0) throw new Error("NSH TUI 终端适配测试失败");
  if (!existsSync(exportDest)) throw new Error(`未在目标路径落盘导出产物：${exportDest}`);
  const exported = readFileSync(exportDest, "utf8");
  if (!exported.includes("本周工作台验收总结")) throw new Error("导出产物内容与预期不符");
} finally {
  rmSync(entry, { force: true });
  rmSync(root, { recursive: true, force: true });
}
