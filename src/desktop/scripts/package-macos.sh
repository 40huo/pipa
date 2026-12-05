#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../../.." && pwd)"
DESKTOP_DIR="${ROOT_DIR}/src/desktop"
NSH_BIN="${NSH_BIN:-nsh}"
OUT_DIR="${DESKTOP_DIR}/out"
IDENTITY="${CODESIGN_IDENTITY:--}"

mkdir -p "${OUT_DIR}"

echo "[1/4] 编译独立的 pipa-daemon 二进制..."
(
  cd "${OUT_DIR}"
  bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig "${ROOT_DIR}/src/cli.ts" --outfile "${OUT_DIR}/pipa-daemon"
)
chmod +x "${OUT_DIR}/pipa-daemon"

echo "[2/4] 打包 NSH macOS App..."
(
  cd "${DESKTOP_DIR}"
  CARGO_NET_OFFLINE="${CARGO_NET_OFFLINE:-true}" "${NSH_BIN}" package --target macos --out "${OUT_DIR}"
)

APP_BUNDLE="$(find "${OUT_DIR}" "${DESKTOP_DIR}/target" -maxdepth 4 -name "*.app" -type d 2>/dev/null | head -n 1 || true)"
if [[ -z "${APP_BUNDLE}" ]]; then
  echo "未找到生成的 .app Bundle，请检查 nsh package 输出。" >&2
  exit 1
fi

RESOURCES_DIR="${APP_BUNDLE}/Contents/Resources"
mkdir -p "${RESOURCES_DIR}"

echo "[3/4] 嵌入 pipa-daemon、Vault 模板与原生 TUI 资源到 ${RESOURCES_DIR}..."
cp "${OUT_DIR}/pipa-daemon" "${RESOURCES_DIR}/pipa-daemon"
chmod +x "${RESOURCES_DIR}/pipa-daemon"
rm -rf "${RESOURCES_DIR}/template"
cp -R "${ROOT_DIR}/template" "${RESOURCES_DIR}/template"
cp "${ROOT_DIR}/package.json" "${RESOURCES_DIR}/package.json"
(
  cd "${ROOT_DIR}"
  bun -e 'import { copyPiTerminalAssets } from "./src/host.ts"; copyPiTerminalAssets(process.argv[1]);' "${RESOURCES_DIR}"
)

echo "[4/4] 代码签名与严格校验 (${IDENTITY})..."
if [[ "${IDENTITY}" == "-" ]]; then
  codesign --force --deep --sign - "${APP_BUNDLE}"
else
  codesign --force --deep --options runtime --sign "${IDENTITY}" "${APP_BUNDLE}"
fi
codesign --verify --strict --deep "${APP_BUNDLE}"

echo "打包完成：${APP_BUNDLE}"
