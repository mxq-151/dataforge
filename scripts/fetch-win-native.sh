#!/usr/bin/env bash
# 下载 Windows x64 原生模块（.node），供 Windows 打包替换 macOS 版本使用。
#
# 背景：
#   theia build 在 macOS 上运行时，nativeDependenciesPlugin 会把 macOS arm64 的
#   .node 拷进 lib/backend/native/。这些二进制被原样打进 Windows 安装包，
#   Windows 加载不了 → 后端启动即崩溃。打包 Windows 前必须用本脚本准备的
#   Windows x64 版本替换掉。
#
# 使用环境：需要能访问 GitHub releases（curl 下载预编译 tar.gz）和 npm registry。
#   在 macOS / Linux 上均可运行。注意：本机 macOS 的 node_modules 不会被改动。
#
# 用法：
#   bash scripts/fetch-win-native.sh                 # 下载全部
#   bash scripts/fetch-win-native.sh --verify-only   # 只校验已下载的文件架构
#
# 产出目录：electron-app/win-native/   （已加入 .gitignore，不入库）
#   drivelist.node   ← drivelist 12.0.2       N-API v8  win32-x64
#   keytar.node      ← keytar 7.9.0           N-API v3  win32-x64
#   watcher.node     ← @parcel/watcher-win32-x64  (npm 平台包)
#   keymapping.node  ← native-keymap（无官方 prebuild，见脚本末尾说明）
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1

OUT="$ROOT/electron-app/win-native"
NM="$ROOT/node_modules"
VERIFY_ONLY=0
[ "${1:-}" = "--verify-only" ] && VERIFY_ONLY=1

# 已确认的官方预编译 URL（prebuild-install 的真实请求地址）
DRIVELIST_URL="https://github.com/balena-io-modules/drivelist/releases/download/v12.0.2/drivelist-v12.0.2-napi-v8-win32-x64.tar.gz"
KEYTAR_URL="https://github.com/atom/node-keytar/releases/download/v7.9.0/keytar-v7.9.0-napi-v3-win32-x64.tar.gz"

echo "== Windows x64 原生模块下载 =="
echo "输出目录: $OUT"
mkdir -p "$OUT"

# 从 tar.gz 里找出 .node 文件并拷到目标
untar_node() {
  local tgz="$1" dest="$2" tmp
  tmp="$(mktemp -d)"
  if tar -xzf "$tgz" -C "$tmp" 2>/dev/null; then
    local node_file
    node_file="$(find "$tmp" -name '*.node' -type f | head -1)"
    if [ -n "$node_file" ]; then
      cp "$node_file" "$dest"
      rm -rf "$tmp"
      return 0
    fi
  fi
  rm -rf "$tmp"
  return 1
}

download() {
  local name="$1" url="$2" dest="$3" tgz
  tgz="$(mktemp)"
  echo
  echo "[$name] $url"
  if curl -fL --retry 2 --max-time 180 -o "$tgz" "$url"; then
    if untar_node "$tgz" "$dest"; then
      echo "  ✓ $(basename "$dest") 已保存"
      rm -f "$tgz"
      return 0
    fi
    echo "  ✗ tar.gz 里没找到 .node" >&2
  else
    echo "  ✗ 下载失败（检查 GitHub releases 可达性 / 代理）" >&2
  fi
  rm -f "$tgz"
  return 1
}

if [ "$VERIFY_ONLY" -eq 0 ]; then
  download "1/4 drivelist" "$DRIVELIST_URL" "$OUT/drivelist.node" || true
  download "2/4 keytar" "$KEYTAR_URL" "$OUT/keytar.node" || true

  echo
  echo "[3/4] @parcel/watcher (npm 平台包)"
  WATCHER_VER="$(node -p "require('$NM/@parcel/watcher/package.json').version")"
  TMP="$(mktemp -d)"
  if (cd "$TMP" && npm pack "@parcel/watcher-win32-x64@$WATCHER_VER" --silent >/dev/null 2>&1 && tar -xzf *.tgz 2>/dev/null); then
    if [ -f "$TMP/package/watcher.node" ]; then
      cp "$TMP/package/watcher.node" "$OUT/watcher.node"
      echo "  ✓ watcher.node ($WATCHER_VER)"
    else
      echo "  ✗ 包里没有 watcher.node" >&2
    fi
  else
    echo "  ✗ watcher 下载失败（npm registry 可达性）" >&2
  fi
  rm -rf "$TMP"

  echo
  echo "[4/4] native-keymap (keymapping.node)"
  echo "  native-keymap 没有官方 prebuild，需要二选一："
  echo "    a) 在 Windows 上执行: npm rebuild native-keymap"
  echo "       然后把 node_modules/native-keymap/build/Release/keymapping.node"
  echo "       放到本项目 $OUT/keymapping.node"
  echo "    b) 从 VS Code win32-x64 安装包里取 keymapping.node"
  echo "  若 Windows 上不需要键盘映射，可不提供（打包脚本会跳过并告警）。"
fi

echo
echo "== 校验 .node 架构（期望 Windows PE32+）=="
for f in drivelist keytar watcher keymapping; do
  p="$OUT/$f.node"
  if [ -f "$p" ]; then
    info="$(file -b "$p")"
    case "$info" in
      *PE32*|*"MS Windows"*) printf '  ✓ %-16s %s\n' "$f.node" "$info" ;;
      *) printf '  ✗ %-16s 架构不对: %s\n' "$f.node" "$info" >&2 ;;
    esac
  else
    printf '  - %-16s 未提供\n' "$f.node"
  fi
done
