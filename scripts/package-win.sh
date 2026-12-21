#!/usr/bin/env bash
# 打包 Windows x64 安装包，并自动处理跨平台原生模块。
#
# 背景：
#   theia build 在 macOS 上把 macOS arm64 的 .node 拷进 lib/backend/native 和
#   lib/prebuilds/darwin-arm64。这些二进制被原样打进 Windows 包 → Windows 加载失败
#   → 后端启动即崩溃。本脚本在打包前用 Windows x64 版本替换，打包后恢复 macOS 版，
#   保证本机开发不受影响。
#
# 前置：
#   1. 已执行 build:prod（lib/ 已生成）
#   2. electron-app/win-native/ 下有 Windows 版 .node（见 scripts/fetch-win-native.sh）
#      必需：drivelist.node、keytar.node、watcher.node
#      可选：keymapping.node（没有则跳过，键盘映射功能在 Windows 上不可用）
#
# 用法：
#   bash scripts/package-win.sh
#   bash scripts/package-win.sh --skip-native   # 跳过原生模块替换（调试用）
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1

APP="$ROOT/electron-app"
NATIVE="$APP/lib/backend/native"
PREBUILDS="$APP/lib/prebuilds"
WINNATIVE="$APP/win-native"
OUT="dist-win"
SKIP_NATIVE=0
[ "${1:-}" = "--skip-native" ] && SKIP_NATIVE=1

echo "== DataForge Windows x64 打包 =="

# 1) 校验 Windows 原生模块
if [ "$SKIP_NATIVE" -eq 0 ]; then
  echo
  echo "[1/4] 校验 Windows 原生模块 (win-native/)"
  [ -d "$WINNATIVE" ] || { echo "错误: 找不到 $WINNATIVE，请先执行 scripts/fetch-win-native.sh" >&2; exit 1; }

  required=(drivelist keytar watcher)
  for m in "${required[@]}"; do
    f="$WINNATIVE/$m.node"
    [ -f "$f" ] || { echo "错误: 缺少必需模块 $f" >&2; exit 1; }
    info="$(file -b "$f")"
    case "$info" in
      *PE32*|*"MS Windows"*) echo "  ✓ $m.node : Windows PE32+" ;;
      *) echo "  ✗ $m.node 架构不对: $info" >&2; exit 1 ;;
    esac
  done
  if [ -f "$WINNATIVE/keymapping.node" ]; then
    echo "  ✓ keymapping.node : $(file -b "$WINNATIVE/keymapping.node" | cut -c1-40)"
  else
    echo "  - keymapping.node 未提供（Windows 键盘映射功能将不可用）"
  fi
fi

# 2) 备份 macOS 原生模块，替换为 Windows 版
BACKUP="$APP/.native-backup-win"
restore_native() {
  [ -d "$BACKUP" ] || return 0
  echo
  echo "[恢复] 还原 macOS 原生模块"
  rm -rf "$NATIVE" "$PREBUILDS"
  mv "$BACKUP/native" "$NATIVE"
  [ -d "$BACKUP/prebuilds" ] && mv "$BACKUP/prebuilds" "$PREBUILDS"
  rm -rf "$BACKUP"
  echo "  已还原"
}
trap restore_native EXIT

if [ "$SKIP_NATIVE" -eq 0 ]; then
  echo
  echo "[2/4] 替换 lib/backend/native 为 Windows 版"
  rm -rf "$BACKUP"
  mkdir -p "$BACKUP"
  cp -a "$NATIVE" "$BACKUP/native"
  cp -a "$PREBUILDS" "$BACKUP/prebuilds"

  for m in drivelist keytar watcher; do
    cp "$WINNATIVE/$m.node" "$NATIVE/$m.node"
  done
  if [ -f "$WINNATIVE/keymapping.node" ]; then
    cp "$WINNATIVE/keymapping.node" "$NATIVE/keymapping.node"
  fi

  # pty：用 node-pty 自带的 win32-x64 prebuild 替换 darwin-arm64
  echo
  echo "[3/4] 替换 lib/prebuilds 为 win32-x64"
  PTY_SRC="$ROOT/node_modules/node-pty/prebuilds/win32-x64"
  if [ -d "$PTY_SRC" ]; then
    rm -rf "$PREBUILDS/darwin-arm64"
    mkdir -p "$PREBUILDS/win32-x64"
    cp "$PTY_SRC"/* "$PREBUILDS/win32-x64/"
    echo "  ✓ pty win32-x64: $(ls "$PREBUILDS/win32-x64" | tr '\n' ' ')"
  else
    echo "  ✗ 找不到 node-pty win32-x64 prebuild: $PTY_SRC" >&2
    exit 1
  fi
else
  echo "[2/4][3/4] 跳过原生模块替换（--skip-native）"
fi

# 3) 执行 electron-builder
echo
echo "[4/4] 执行 electron-builder --win --x64"
rm -rf "$APP/$OUT"
cd "$APP" || exit 1
env -u NODE_OPTIONS -u CODEBUDDY_BROKERED_FS_HOOK_ENABLED -u BASH_ENV \
  PATH="$HOME/.local/node22/bin:$PATH" \
  CSC_IDENTITY_AUTO_DISCOVERY=false \
  ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/" \
  npx electron-builder --win --x64 --config.directories.output="$OUT"
rc=$?

echo
if [ "$rc" -eq 0 ]; then
  echo "== 打包成功 =="
  echo "产物: $APP/$OUT/DataForge Setup 0.1.0.exe"
  ls -lh "$APP/$OUT/"*.exe 2>/dev/null
else
  echo "== 打包失败（退出码 $rc）==" >&2
fi
exit "$rc"
