#!/usr/bin/env bash
# J-Magic v1.0.0 · 学习执行系统 —— 启动脚本（macOS / Linux）
set -e

cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  printf '\n  [错误] 没有找到 Node.js。\n  本项目需要 Node.js 22.5 或更高版本（依赖内置的 node:sqlite）。\n  下载地址：https://nodejs.org/\n\n'
  exit 1
fi

exec node --no-warnings scripts/launch.mjs
