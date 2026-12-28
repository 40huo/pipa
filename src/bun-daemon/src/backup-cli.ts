#!/usr/bin/env bun
// 服务端 SQLite WAL 在线热备 CLI（与零 SQLite 依赖的 pipa runner CLI 严格隔离）
import { join } from "node:path";
import { backupSqliteFile } from "./backup.ts";

function parseFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

const args = Bun.argv.slice(2);
const dataDir = process.env.PIPA_DATA_DIR || join(process.cwd(), ".pipa-v3-data");
const dbPath = parseFlag(args, "--db") ?? join(dataDir, "pipa.sqlite");
const outPath = parseFlag(args, "--out");

try {
  const result = await backupSqliteFile(dbPath, outPath);
  console.log(JSON.stringify(result));
} catch (err) {
  console.error(err instanceof Error ? err.message : "在线热备失败");
  process.exit(1);
}
