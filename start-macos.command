#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

echo "=== IBKR 持仓与真实摊薄成本分析器 (macOS 启动器) ==="

if ! command -v node >/dev/null 2>&1; then
  echo "错误：未检测到 Node.js。请先安装 Node.js 24+。"
  read -r -p "按回车键退出..." _
  exit 1
fi

NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "错误：当前 Node.js 版本过低 ($(node -v))，需要 Node.js 24+。"
  read -r -p "按回车键退出..." _
  exit 1
fi

if [ ! -d "node_modules" ]; then
  echo "首次运行，正在安装本地依赖 (npm install)..."
  npm install
fi

if [ ! -f "web/dist/index.html" ]; then
  echo "正在构建本地 Web 仪表盘 (npm run build:web)..."
  npm run build:web
fi

if [ ! -f "data/ibkr.db" ] && compgen -G "data/*.xml" > /dev/null; then
  echo "检测到 data/ 目录下有历史 XML，正在首次幂等导入..."
  node server/src/cli.ts import data/*.xml
fi

HOST="${IBKR_HOST:-127.0.0.1}"
PORT="${IBKR_PORT:-8000}"
URL="http://${HOST}:${PORT}"

(sleep 1 && open "$URL" >/dev/null 2>&1) &
echo "正在启动本地服务：${URL}（按 Ctrl+C 停止）"
exec node server/src/index.ts
