#!/usr/bin/env bash
# 一键准备 Windows 打包用的免安装 DeepSeek Harness runtime。
#
# 背景：
#   win 包通过 electron-builder.yml 的 win.extraResources 内置 Harness
#   （electron-app/harness-runtime/ → 安装后 Resources/harness-runtime）。
#   该目录 1.1G 且已 gitignore，不随代码走；换机器构建必须重新从官方
#   win-x64 安装包（NSIS）解包生成。本脚本把「下载/解包/精简/校验/替换」自动化。
#
# 平台：macOS / Linux / Windows（Git Bash 或 WSL）。
#   - Windows 推荐 Git Bash 原生运行（平台映射 win/x64 → 7za.exe）；
#   - WSL 能跑（走 linux/x64 7za，可解 NSIS），但产出在 WSL 文件系统内，给 Windows 端
#     electron-builder 用时建议直接用 Git Bash 跑。
#   - .gitattributes 已锁定 *.sh=LF、*.cmd=CRLF，换行符不会因 checkout 平台错乱。
#
# 用法：
#   bash scripts/prepare-harness-win.sh                      # 自动定位安装包（参数目录优先，其次 ~/Downloads），没有则按 DF_HARNESS_URL 下载
#   bash scripts/prepare-harness-win.sh <安装包.exe>          # 用指定的本地安装包
#   bash scripts/prepare-harness-win.sh --verify             # 只校验现有 harness-runtime 完整性
#
# 环境变量：
#   DF_HARNESS_URL       官方安装包下载地址（本机无安装包且需下载时必填）
#   DF_HARNESS_INSTALLER 安装包路径（等价于第一个位置参数）
#   DF_HARNESS_TARGET    产出目录（默认 electron-app/harness-runtime；测试可指向临时目录）
#
# 产出（与手工流程一致）：
#   harness-runtime/
#     DeepSeek Harness.exe + Electron 运行时文件
#     resources/app.asar（dsh CLI：resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js）
#     resources/runtime/（Python / Node / pnpm 运行时）
#     resources/app.asar.unpacked
#   已精简：$PLUGINSDIR、uninstall.exe*、LICENSES.chromium.html 等 NSIS/杂项文件。
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TARGET="${DF_HARNESS_TARGET:-$ROOT/electron-app/harness-runtime}"
TMP="$(mktemp -d /tmp/df-harness.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT

MODE="build"
[ "${1:-}" = "--verify" ] && MODE="verify"

log() { printf '%s\n' "$*"; }
die() { printf '错误: %s\n' "$*" >&2; exit 1; }

# sha256：Git Bash/WSL/Linux 用 sha256sum，macOS 用 shasum
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# ---------- 校验 ----------
verify_layout() { # $1 = harness 根目录
  local root="$1" missing=""
  local need=(
    "DeepSeek Harness.exe"
    "resources/app.asar"
    "resources/runtime/cli/bin/dsh.cmd"
  )
  local rel
  for rel in "${need[@]}"; do
    [ -f "$root/$rel" ] || missing="$missing $rel"
  done
  if [ -n "$missing" ]; then
    log "  ✗ 缺少必需文件:$missing"
    return 1
  fi
  log "  ✓ DeepSeek Harness.exe"
  log "  ✓ resources/app.asar ($(du -h "$root/resources/app.asar" | cut -f1))"
  log "  ✓ resources/runtime/cli/bin/dsh.cmd"
  [ -f "$root/version" ] && log "  ✓ version: $(cat "$root/version" 2>/dev/null | head -c 40)"
  return 0
}

if [ "$MODE" = "verify" ]; then
  log "== 校验现有 Harness runtime =="
  [ -d "$TARGET" ] || die "目录不存在: $TARGET（先运行 bash scripts/prepare-harness-win.sh）"
  if verify_layout "$TARGET"; then
    log "总计: $(du -sh "$TARGET" | cut -f1)  路径: $TARGET"
    exit 0
  fi
  die "harness-runtime 不完整，请重新执行本脚本"
fi

# ---------- 1) 定位 7za（不能依赖 WorkBuddy 沙箱 shim） ----------
# 注意：本函数 stdout 是返回值，所有进度日志必须走 stderr。
find_7za() {
  local plat_arch platdir
  plat_arch="$(uname -m)"; [ "$plat_arch" = "x86_64" ] && plat_arch="x64"
  case "$(uname -s)" in
    Darwin) platdir="mac/$plat_arch" ;;
    Linux)  platdir="linux/$([ "$plat_arch" = "arm64" ] && echo arm64 || echo x64)" ;;
    MINGW*|MSYS*|CYGWIN*) platdir="win/x64" ;;
    *) platdir="" ;;
  esac

  local cand p copyname
  # a) PATH 上的真 7za —— 跳过 WorkBuddy brokered shim（沙箱内会被文件代理拦截）
  for cand in 7zz 7za 7z; do
    p="$(command -v "$cand" 2>/dev/null || true)"
    if [ -n "$p" ] && [ -x "$p" ] && ! printf '%s' "$p" | grep -q "brokered-bin\|sandbox-center-runtime-kit\|WorkBuddy"; then
      printf '%s' "$p"
      return 0
    fi
  done
  # b) bun 缓存（缓存内文件可能没有执行位，拷到临时目录统一 chmod；
  #    Windows 上必须保留 .exe 扩展名，extensionless PE 未必能被执行）
  for cand in "$HOME"/.bun/install/cache/7zip-bin@*/"$platdir"/7za*; do
    if [ -f "$cand" ]; then
      copyname="$(basename "$cand")"
      cp "$cand" "$TMP/$copyname" && chmod +x "$TMP/$copyname"
      printf '%s' "$TMP/$copyname"
      return 0
    fi
  done
  # c) npm pack 7zip-bin（跨机器兜底：项目只需要 node/npm）
  log "未在 PATH/bun 缓存找到可用 7za，从 npm registry 拉取 7zip-bin ..." >&2
  if (cd "$TMP" && npm pack 7zip-bin --silent >/dev/null 2>&1 && tar -xzf 7zip-bin-*.tgz); then
    for cand in "$TMP/package/$platdir"/7za*; do
      if [ -f "$cand" ]; then
        copyname="$(basename "$cand")"
        cp "$cand" "$TMP/$copyname" && chmod +x "$TMP/$copyname"
        printf '%s' "$TMP/$copyname"
        return 0
      fi
    done
  fi
  return 1
}

SEVENZIP="$(find_7za)" || die "找不到可用的 7za：
  - 请安装: brew install p7zip（或其他系统等价物）
  - 或确保 node/npm 可用（脚本会自动从 npm 拉 7zip-bin）"
log "7za: $SEVENZIP"

# ---------- 2) 定位/下载安装包 ----------
INSTALLER="${1:-${DF_HARNESS_INSTALLER:-}}"
if [ -z "$INSTALLER" ]; then
  # Downloads 里取最新的 deepseek-harness-*-win-x64.exe
  INSTALLER="$(ls -t "$HOME/Downloads"/deepseek-harness-*-win-x64.exe 2>/dev/null | head -1)"
fi
if [ -n "$INSTALLER" ] && [ ! -f "$INSTALLER" ]; then
  die "指定的安装包不存在: $INSTALLER"
fi
if [ -z "$INSTALLER" ]; then
  [ -n "${DF_HARNESS_URL:-}" ] || die "未找到安装包。三种提供方式任选其一：
  1. 把官方 win-x64 安装包（deepseek-harness-*-win-x64.exe）放进 ~/Downloads/
  2. bash scripts/prepare-harness-win.sh <安装包路径>
  3. 导出 DF_HARNESS_URL=<官方下载地址> 让脚本自动下载"
  log "下载安装包: $DF_HARNESS_URL"
  INSTALLER="$TMP/deepseek-harness-win-x64.exe"
  curl -fL --retry 2 --max-time 1800 -o "$INSTALLER" "$DF_HARNESS_URL" \
    || die "下载失败（检查网络/代理）"
fi
log "安装包: $INSTALLER ($(du -h "$INSTALLER" | cut -f1))"
log "sha256: $(sha256_of "$INSTALLER")"

# ---------- 3) 解包 ----------
log "解包中（约 1-2 分钟）..."
mkdir -p "$TMP/payload"
"$SEVENZIP" x -y -o"$TMP/payload" "$INSTALLER" >/dev/null \
  || die "解包失败：安装包可能损坏或非 NSIS 格式"

# 若解包根只有一个子目录且无文件，进入该子目录（不同 NSIS 版本行为差异）
subdirs="$(find "$TMP/payload" -maxdepth 1 -mindepth 1 -type d | wc -l | tr -d ' ')"
topfiles="$(find "$TMP/payload" -maxdepth 1 -mindepth 1 -type f | wc -l | tr -d ' ')"
PAYLOAD="$TMP/payload"
if [ "$subdirs" -eq 1 ] && [ "$topfiles" -eq 0 ]; then
  PAYLOAD="$(find "$TMP/payload" -maxdepth 1 -mindepth 1 -type d)"
fi

# ---------- 4) 精简 NSIS 杂项 ----------
log "精简 NSIS 杂项 ..."
for junk in '$PLUGINSDIR' 'uninstall.exe' 'uninstall.exe.manifest' 'LICENSES.chromium.html'; do
  if [ -e "$PAYLOAD/$junk" ]; then
    rm -rf "$PAYLOAD/$junk"
    log "  - 已删 $junk"
  fi
done

# ---------- 5) 校验 ----------
log "校验解包产物 ..."
if ! verify_layout "$PAYLOAD"; then
  die "解包产物不完整，中止（未改动现有 $TARGET）"
fi

# ---------- 6) 原子替换 ----------
BAK="$TARGET.bak-$(date +%Y%m%d-%H%M%S)"
if [ -d "$TARGET" ]; then
  mv "$TARGET" "$BAK" || die "无法备份现有目录（$TARGET 被占用？）"
fi
if mv "$PAYLOAD" "$TARGET" 2>/dev/null; then
  log "新 runtime 已就位"
  rm -rf "$BAK"
else
  # mv 跨文件系统会失败（/tmp 与工作区不同卷），改用拷贝
  mkdir -p "$TARGET"
  if cp -a "$PAYLOAD/." "$TARGET/"; then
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
log "版本: $(basename "$INSTALLER" | sed 's/deepseek-harness-//; s/-win-x64\.exe//')"
log "下一步: bash scripts/fetch-win-native.sh && bash scripts/package-win.sh"
