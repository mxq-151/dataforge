#!/usr/bin/env bash
# 一键准备 macOS 打包用的免安装 DeepSeek Harness runtime。
#
# 背景：
#   mac 包通过 electron-builder.yml 的 mac.extraResources 内置 Harness
#   （electron-app/harness-runtime/ → 安装后 Resources/harness-runtime）。
#   该目录体积大且已 gitignore，不随代码走；换机器构建必须从官方 macOS
#   安装包（dmg）重新解包生成。本脚本把「定位/挂载/拷贝/校验/替换」自动化。
#
# 用法：
#   bash scripts/prepare-harness-mac.sh                        # 自动定位 ~/Downloads 下最新的官方 dmg
#   bash scripts/prepare-harness-mac.sh <安装包.dmg>            # 用指定的 dmg
#   bash scripts/prepare-harness-mac.sh <DeepSeek Harness.app>  # 用已解包的 .app（或包含它的目录）
#   bash scripts/prepare-harness-mac.sh --verify               # 只校验现有 harness-runtime 完整性
#
# 环境变量：
#   DF_HARNESS_INSTALLER 安装包路径（等价于第一个位置参数）
#   DF_HARNESS_TARGET    产出目录（默认 electron-app/harness-runtime；测试可指向临时目录）
#
# 产出（与 Windows/Linux 统一放在 harness-runtime 根下）：
#   harness-runtime/
#     DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness
#     DeepSeek Harness.app/Contents/Resources/app.asar（dsh CLI：.../dsh-desktop-host/lib/cli.js）
#     DeepSeek Harness.app/Contents/Resources/runtime/（Python / Node / pnpm 运行时）
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TARGET="${DF_HARNESS_TARGET:-$ROOT/electron-app/harness-runtime}"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/df-harness-mac.XXXXXX")"
MOUNT=""
cleanup() {
  if [ -n "$MOUNT" ]; then
    hdiutil detach "$MOUNT" -quiet >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT

MODE="build"
if [ "${1:-}" = "--verify" ]; then
  MODE="verify"
  shift
fi

log() { printf '%s\n' "$*"; }
die() { printf '错误: %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || die "本脚本仅支持 macOS（Windows 用 prepare-harness-win.sh，Linux 用 prepare-harness-linux.sh）"

APP_NAME="DeepSeek Harness.app"

# ---------- 校验 ----------
verify_layout() { # $1 = harness 根目录
  local root="$1" app="$1/$APP_NAME" missing=""
  local need=(
    "$APP_NAME/Contents/MacOS/DeepSeek Harness"
    "$APP_NAME/Contents/Resources/app.asar"
    "$APP_NAME/Contents/Resources/runtime/cli/bin/dsh"
  )
  local rel
  for rel in "${need[@]}"; do
    [ -e "$root/$rel" ] || missing="$missing $rel"
  done
  if [ -n "$missing" ]; then
    log "  ✗ 缺少必需文件:$missing"
    return 1
  fi
  log "  ✓ $APP_NAME/Contents/MacOS/DeepSeek Harness"
  log "  ✓ $APP_NAME/Contents/Resources/app.asar ($(du -h "$app/Contents/Resources/app.asar" | cut -f1))"
  log "  ✓ $APP_NAME/Contents/Resources/runtime/cli/bin/dsh"
  local version
  version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist" 2>/dev/null || true)"
  [ -n "$version" ] && log "  ✓ version: $version"
  return 0
}

if [ "$MODE" = "verify" ]; then
  log "== 校验现有 Harness runtime =="
  [ -d "$TARGET" ] || die "目录不存在: $TARGET（先运行 bash scripts/prepare-harness-mac.sh）"
  if verify_layout "$TARGET"; then
    log "总计: $(du -sh "$TARGET" | cut -f1)  路径: $TARGET"
    exit 0
  fi
  die "harness-runtime 不完整，请重新执行本脚本"
fi

# ---------- 1) 定位安装包 / .app ----------
INPUT="${1:-${DF_HARNESS_INSTALLER:-}}"
if [ -z "$INPUT" ]; then
  # Downloads 里取最新的官方 dmg（兼容 deepseek-harness-*.dmg 与 DeepSeek Harness*.dmg 两种命名）
  INPUT="$(ls -t "$HOME/Downloads"/deepseek-harness-*.dmg "$HOME/Downloads"/'DeepSeek Harness'*.dmg 2>/dev/null | head -1)"
fi
if [ -n "$INPUT" ] && [ ! -e "$INPUT" ]; then
  die "指定的安装包不存在: $INPUT"
fi
if [ -z "$INPUT" ]; then
  die "未找到安装包。三种提供方式任选其一：
  1. 把官方 macOS 安装包（deepseek-harness-*.dmg）放进 ~/Downloads/
  2. bash scripts/prepare-harness-mac.sh <安装包.dmg>
  3. bash scripts/prepare-harness-mac.sh <DeepSeek Harness.app>"
fi

# ---------- 2) 得到可拷贝的 .app ----------
APP_SRC=""
case "$INPUT" in
  *.dmg)
    log "安装包: $INPUT ($(du -h "$INPUT" | cut -f1))"
    MOUNT="$TMP/mnt"
    mkdir -p "$MOUNT"
    hdiutil attach -nobrowse -readonly -mountpoint "$MOUNT" "$INPUT" >/dev/null \
      || die "挂载 dmg 失败：安装包可能损坏或非官方 dmg"
    APP_SRC="$MOUNT/$APP_NAME"
    [ -d "$APP_SRC" ] || die "dmg 中未找到 $APP_NAME"
    ;;
  *)
    if [ -d "$INPUT" ] && [ "$(basename "$INPUT")" = "$APP_NAME" ]; then
      APP_SRC="$INPUT"
    elif [ -d "$INPUT/$APP_NAME" ]; then
      APP_SRC="$INPUT/$APP_NAME"
    else
      die "无法识别的输入（需要 .dmg、$APP_NAME 或包含它的目录）: $INPUT"
    fi
    ;;
esac

log "拷贝 .app 到临时目录 ..."
mkdir -p "$TMP/payload"
ditto "$APP_SRC" "$TMP/payload/$APP_NAME" || die "拷贝 $APP_NAME 失败"
xattr -dr com.apple.quarantine "$TMP/payload/$APP_NAME" >/dev/null 2>&1 || true
find "$TMP/payload" -name '.DS_Store' -delete 2>/dev/null || true

# ---------- 3) 校验 ----------
log "校验解包产物 ..."
if ! verify_layout "$TMP/payload"; then
  die "解包产物不完整，中止（未改动现有 $TARGET）"
fi

# ---------- 4) 原子替换 ----------
BAK="$TARGET.bak-$(date +%Y%m%d-%H%M%S)"
if [ -d "$TARGET" ]; then
  mv "$TARGET" "$BAK" || die "无法备份现有目录（$TARGET 被占用？）"
fi
if mv "$TMP/payload" "$TARGET" 2>/dev/null; then
  log "新 runtime 已就位"
  rm -rf "$BAK"
else
  # mv 跨文件系统会失败，改用拷贝
  mkdir -p "$TARGET"
  if cp -a "$TMP/payload/." "$TARGET/"; then
    log "新 runtime 已拷贝就位"
    if verify_layout "$TARGET" >/dev/null; then
      rm -rf "$BAK"
    else
      log "拷贝后校验失败，恢复原目录" >&2
      rm -rf "$TARGET"
      [ -d "$BAK" ] && mv "$BAK" "$TARGET"
      die "替换失败，原目录已恢复"
    fi
  else
    [ -d "$BAK" ] && mv "$BAK" "$TARGET"
    die "替换失败，原目录已恢复"
  fi
fi

log ""
log "== 完成 =="
log "路径: $TARGET ($(du -sh "$TARGET" | cut -f1))"
log "下一步: npm run package:mac --prefix electron-app"
