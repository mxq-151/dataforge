#!/usr/bin/env bash
# 一键准备 Linux 打包用的免安装 DeepSeek Harness runtime。
#
# 背景：
#   linux 包通过 electron-builder.yml 的 linux.extraResources 内置 Harness
#   （electron-app/harness-runtime/ → 安装后 resources/harness-runtime）。
#   该目录体积大且已 gitignore，不随代码走；换机器构建必须从官方 Linux
#   安装包重新解包生成。本脚本把「定位/解包/定位应用根/校验/替换」自动化。
#
# 支持输入：
#   - 已解包目录（含 resources/app.asar 与可执行文件）
#   - .AppImage（用内置 --appimage-extract，不依赖 FUSE）
#   - .tar.gz / .tgz / .tar.xz / .txz / .tar.bz2 / .tbz2 / .tar
#   - .deb（需要 dpkg-deb）
#
# 用法：
#   bash scripts/prepare-harness-linux.sh                    # 自动定位 ~/Downloads 下最新的官方安装包
#   bash scripts/prepare-harness-linux.sh <安装包或目录>      # 用指定的安装包/已解包目录
#   bash scripts/prepare-harness-linux.sh --verify           # 只校验现有 harness-runtime 完整性
#
# 环境变量：
#   DF_HARNESS_URL       官方安装包下载地址（本机无安装包且需下载时必填）
#   DF_HARNESS_INSTALLER 安装包路径（等价于第一个位置参数）
#   DF_HARNESS_TARGET    产出目录（默认 electron-app/harness-runtime；测试可指向临时目录）
#
# 产出（与 Windows/macOS 统一放在 harness-runtime 根下）：
#   harness-runtime/
#     deepseek-harness（或 DeepSeek Harness / dsh，取决于官方包）
#     resources/app.asar（dsh CLI：.../dsh-desktop-host/lib/cli.js）
#     resources/runtime/（Python / Node / pnpm 运行时）
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TARGET="${DF_HARNESS_TARGET:-$ROOT/electron-app/harness-runtime}"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/df-harness-linux.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

MODE="build"
if [ "${1:-}" = "--verify" ]; then
  MODE="verify"
  shift
fi

log() { printf '%s\n' "$*"; }
die() { printf '错误: %s\n' "$*" >&2; exit 1; }

# 在应用根里找可执行文件：优先官方 launcher 指向的名字，其次候选名。
find_exe_name() { # $1 = 应用根
  local root="$1" name cli line
  cli="$root/resources/runtime/cli/bin/dsh"
  if [ -f "$cli" ]; then
    line="$(grep -E 'exec ' "$cli" 2>/dev/null | head -1 || true)"
    name="$(printf '%s' "$line" | sed -n 's/.*\$resources\/\.\.\/\([^"]*\)".*/\1/p')"
    if [ -z "$name" ]; then
      name="$(printf '%s' "$line" | sed -n 's/.*\$resources\/\.\.\/\([^ "]*\).*/\1/p')"
    fi
    if [ -n "$name" ] && [ -f "$root/$name" ]; then
      printf '%s' "$name"
      return 0
    fi
  fi
  for name in deepseek-harness 'DeepSeek Harness' dsh; do
    if [ -f "$root/$name" ]; then
      printf '%s' "$name"
      return 0
    fi
  done
  return 1
}

# ---------- 校验 ----------
verify_layout() { # $1 = harness 根目录
  local root="$1" missing="" exe=""
  local need=(
    "resources/app.asar"
    "resources/runtime/cli/bin/dsh"
  )
  local rel
  for rel in "${need[@]}"; do
    [ -f "$root/$rel" ] || missing="$missing $rel"
  done
  exe="$(find_exe_name "$root" 2>/dev/null || true)"
  [ -n "$exe" ] || missing="$missing 可执行文件（deepseek-harness / DeepSeek Harness / dsh）"
  if [ -n "$missing" ]; then
    log "  ✗ 缺少必需文件:$missing"
    return 1
  fi
  log "  ✓ $exe"
  log "  ✓ resources/app.asar ($(du -h "$root/resources/app.asar" | cut -f1))"
  log "  ✓ resources/runtime/cli/bin/dsh"
  return 0
}

if [ "$MODE" = "verify" ]; then
  log "== 校验现有 Harness runtime =="
  [ -d "$TARGET" ] || die "目录不存在: $TARGET（先运行 bash scripts/prepare-harness-linux.sh）"
  if verify_layout "$TARGET"; then
    log "总计: $(du -sh "$TARGET" | cut -f1)  路径: $TARGET"
    exit 0
  fi
  die "harness-runtime 不完整，请重新执行本脚本"
fi

# ---------- 工具函数 ----------
extract_input() { # $1 = 安装包, $2 = 输出目录
  local input="$1" out="$2"
  mkdir -p "$out"
  case "$input" in
    *.AppImage)
      chmod +x "$input" || return 1
      (cd "$out" && "$input" --appimage-extract >/dev/null 2>&1) || return 1
      ;;
    *.deb)
      command -v dpkg-deb >/dev/null 2>&1 || return 2
      dpkg-deb -x "$input" "$out" || return 1
      ;;
    *.tar.gz|*.tgz|*.tar.xz|*.txz|*.tar.bz2|*.tbz2|*.tar)
      tar -xf "$input" -C "$out" || return 1
      ;;
    *)
      return 2
      ;;
  esac
}

locate_runtime_root() { # $1 = 搜索目录
  local dir="$1" asar root
  while IFS= read -r asar; do
    [ -n "$asar" ] || continue
    root="$(dirname "$(dirname "$asar")")"
    if find_exe_name "$root" >/dev/null 2>&1; then
      printf '%s' "$root"
      return 0
    fi
  done < <(find "$dir" -maxdepth 6 -type f -path '*/resources/app.asar' 2>/dev/null)
  return 1
}

# ---------- 1) 定位安装包 / 目录 ----------
INPUT="${1:-${DF_HARNESS_INSTALLER:-}}"
if [ -z "$INPUT" ]; then
  # Downloads 里取最新的官方安装包
  INPUT="$(ls -t \
    "$HOME/Downloads"/deepseek-harness-*.AppImage \
    "$HOME/Downloads"/deepseek-harness-*.deb \
    "$HOME/Downloads"/deepseek-harness-*.tar.gz \
    "$HOME/Downloads"/deepseek-harness-*.tar.xz \
    2>/dev/null | head -1)"
fi
if [ -n "$INPUT" ] && [ ! -e "$INPUT" ]; then
  die "指定的安装包不存在: $INPUT"
fi
if [ -z "$INPUT" ] && [ -n "${DF_HARNESS_URL:-}" ]; then
  log "下载安装包: $DF_HARNESS_URL"
  # 去掉 query string 作为本地文件名，保留扩展名供解包分支识别
  INPUT="$TMP/$(basename "${DF_HARNESS_URL%%\?*}")"
  curl -fL --retry 2 --max-time 1800 -o "$INPUT" "$DF_HARNESS_URL" \
    || die "下载失败（检查网络/代理）"
fi
if [ -z "$INPUT" ]; then
  die "未找到安装包。三种提供方式任选其一：
  1. 把官方 Linux 安装包（.AppImage / .deb / .tar.gz）放进 ~/Downloads/
  2. bash scripts/prepare-harness-linux.sh <安装包或已解包目录>
  3. 导出 DF_HARNESS_URL=<官方下载地址> 让脚本自动下载"
fi

# ---------- 2) 解包并定位应用根 ----------
SRC_ROOT=""
if [ -d "$INPUT" ]; then
  log "输入目录: $INPUT"
  SRC_ROOT="$(locate_runtime_root "$INPUT" || true)"
  [ -n "$SRC_ROOT" ] || die "目录中未找到 Harness 应用根（需包含 resources/app.asar 与可执行文件）: $INPUT"
else
  log "安装包: $INPUT ($(du -h "$INPUT" | cut -f1))"
  EXTRACT="$TMP/extract"
  extract_input "$INPUT" "$EXTRACT"
  rc=$?
  if [ "$rc" -eq 2 ]; then
    die "不支持的安装包格式（支持 .AppImage / .deb / .tar.gz / .tar.xz 或已解包目录）: $INPUT"
  elif [ "$rc" -ne 0 ]; then
    die "解包失败：安装包可能损坏，或缺少解包工具（.deb 需要 dpkg-deb）"
  fi
  SRC_ROOT="$(locate_runtime_root "$EXTRACT" || true)"
  [ -n "$SRC_ROOT" ] || die "解包产物中未找到 Harness 应用根（需包含 resources/app.asar 与可执行文件）"
fi
log "应用根: $SRC_ROOT"

# ---------- 3) 拷贝到临时目录并校验 ----------
mkdir -p "$TMP/payload"
cp -a "$SRC_ROOT/." "$TMP/payload/" || die "拷贝 runtime 失败"
find "$TMP/payload" -name '.DS_Store' -delete 2>/dev/null || true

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
log "下一步: npm run package:linux --prefix electron-app"
