#!/bin/sh
# agent-toolkit POSIX 安装薄壳：确保 node 存在（缺则 nvm 自动安装）后委托 install.mjs
# 用法：curl -fsSL <raw>/install.sh | sh    （TOOLKIT_RAW 环境变量可自定义源）
set -e

TOOLKIT_RAW="${TOOLKIT_RAW:-https://raw.githubusercontent.com/haitau/agent-toolkit/main}"

if ! command -v node >/dev/null 2>&1; then
  echo "[agent-toolkit] 未检测到 Node，按 nvm → node 链路自动构建…"
  curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | sh
  . "$HOME/.nvm/nvm.sh"
  nvm install --lts
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
curl -fsSL "$TOOLKIT_RAW/install.mjs" -o "$TMP/install.mjs"
node "$TMP/install.mjs" --source "$TOOLKIT_RAW" "$@"
