#!/usr/bin/env bash
set -euo pipefail

# PiPa v3.2 SQLite WAL 在线热备脚本（基于 VACUUM INTO，不中断服务读写）
# 用法：PIPA_DATA_DIR=/var/lib/pipa BACKUP_DIR=/var/lib/pipa/backups KEEP_DAYS=14 ./deploy/scripts/backup.sh

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
DATA_DIR="${PIPA_DATA_DIR:-${REPO_ROOT}/.pipa-v3-data}"
DB_PATH="${PIPA_DB_PATH:-${DATA_DIR}/pipa.sqlite}"
BACKUP_DIR="${BACKUP_DIR:-${DATA_DIR}/backups}"
KEEP_DAYS="${KEEP_DAYS:-14}"

mkdir -p "${BACKUP_DIR}"
bun "${REPO_ROOT}/src/bun-daemon/src/backup-cli.ts" --db "${DB_PATH}" --out "${BACKUP_DIR}"

if [[ "${KEEP_DAYS}" =~ ^[0-9]+$ ]] && [[ "${KEEP_DAYS}" -gt 0 ]]; then
  find "${BACKUP_DIR}" -maxdepth 1 -type f -name 'pipa-backup-*.sqlite' -mtime +"${KEEP_DAYS}" -delete
fi
