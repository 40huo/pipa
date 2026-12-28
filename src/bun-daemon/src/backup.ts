// SQLite WAL 在线热备（VACUUM INTO）：不中断读写生成一致快照，并做完整性校验
import { Database } from "bun:sqlite";
import type { BunSqliteDB } from "@pipa/platform/bun";
import { mkdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export interface BackupResult {
  path: string;
  sizeBytes: number;
  integrityOk: boolean;
  createdAt: string;
}

function escapeSqlStringLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

function defaultBackupFilename(now = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  return `pipa-backup-${stamp}.sqlite`;
}

/** 对当前打开的 WAL 数据库执行在线热备（VACUUM INTO），拒绝覆盖已存在文件 */
export async function backupSqliteOnline(
  db: BunSqliteDB,
  destPath: string,
): Promise<BackupResult> {
  const trimmed = destPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("备份目标路径不能为空或包含非法空字符");
  }
  const absPath = resolve(trimmed);
  if (await Bun.file(absPath).exists()) {
    throw new Error(`备份目标文件已存在，拒绝覆盖：${absPath}`);
  }
  await mkdir(dirname(absPath), { recursive: true });

  db.raw.exec(`VACUUM INTO '${escapeSqlStringLiteral(absPath)}';`);

  const checkDb = new Database(absPath, { readonly: true });
  let integrityOk = false;
  try {
    const row = checkDb.query("PRAGMA integrity_check;").get() as Record<string, string> | null;
    integrityOk = row ? Object.values(row)[0] === "ok" : false;
  } finally {
    checkDb.close();
  }
  if (!integrityOk) {
    throw new Error(`热备完整性校验失败：${absPath}`);
  }

  const st = await stat(absPath);
  return {
    path: absPath,
    sizeBytes: st.size,
    integrityOk: true,
    createdAt: new Date().toISOString(),
  };
}

/** 从磁盘 SQLite 路径执行在线热备（供 CLI / cron / systemd timer 调用） */
export async function backupSqliteFile(
  dbPath: string,
  outTarget?: string,
): Promise<BackupResult> {
  const absDb = resolve(dbPath);
  if (!(await Bun.file(absDb).exists())) {
    throw new Error(`未找到数据库文件：${absDb}`);
  }
  const dest = outTarget?.trim()
    ? resolve(outTarget.trim())
    : join(dirname(absDb), "backups", defaultBackupFilename());
  const finalDest =
    dest.endsWith(".sqlite") || dest.endsWith(".db")
      ? dest
      : join(dest, defaultBackupFilename());

  const { BunSqliteDB: SqliteDb } = await import("@pipa/platform/bun");
  const db = new SqliteDb(absDb);
  try {
    return await backupSqliteOnline(db, finalDest);
  } finally {
    db.close();
  }
}
