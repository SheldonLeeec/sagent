@echo off
chcp 65001 >nul
title Sagent

rem WorkBuddy 等 Electron 宿主会注入 ELECTRON_RUN_AS_NODE=1，
rem 那会让 Electron 以纯 Node 模式启动，必须清掉。
set "ELECTRON_RUN_AS_NODE="

cd /d "%~dp0"

if not exist "node_modules\electron\dist\electron.exe" (
  echo 依赖还没安装，正在安装...
  call npm install --registry=https://registry.npmmirror.com
)

start "" "node_modules\electron\dist\electron.exe" .
