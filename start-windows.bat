@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
cd /d "%~dp0"

echo === IBKR 持仓与真实摊薄成本分析器 (Windows 启动器) ===

where node >nul 2>nul
if errorlevel 1 (
  echo 错误：未检测到 Node.js。请先安装 Node.js 24+。
  pause
  exit /b 1
)

for /f "tokens=1 delims=." %%a in ('node -p "process.versions.node"') do set NODE_MAJOR=%%a
if %NODE_MAJOR% LSS 24 (
  echo 错误：当前 Node.js 版本过低，需要 Node.js 24+。
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo 首次运行，正在安装本地依赖 (npm install)...
  call npm install
  if errorlevel 1 (
    pause
    exit /b 1
  )
)

if not exist "web\dist\index.html" (
  echo 正在构建本地 Web 仪表盘 (npm run build:web)...
  call npm run build:web
  if errorlevel 1 (
    pause
    exit /b 1
  )
)

if not exist "data\ibkr.db" (
  if exist "data\*.xml" (
    echo 检测到 data\ 目录下有历史 XML，正在首次幂等导入...
    node server/src/cli.ts import data/*.xml
  )
)

if "%IBKR_HOST%"=="" set IBKR_HOST=127.0.0.1
if "%IBKR_PORT%"=="" set IBKR_PORT=8000
set URL=http://%IBKR_HOST%:%IBKR_PORT%

echo 正在启动本地服务：%URL%（关闭此窗口停止）
start "" "%URL%"
node server/src/index.ts
pause
