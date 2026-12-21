#!/usr/bin/env bash
# 把 Windows 机器上编译好的原生模块（win-native-built.zip）导入 electron-app/win-native/。
#
# 背景：
#   drivelist 12.0.2 与 native-keymap 2.5.0 官方没有 Windows 预编译包，必须在 Windows
#   上源码编译（见 scripts/build-win-native.ps1），产出 scripts\win-native-built.zip。
#   传回 macOS 后用本脚本导入 win-native/，之后跑 package-win.sh 重打 Windows 包。
#
# 用法：
#   bash scripts/import-win-native.sh                    # 自动查找 zip（scripts/ 和 ~/Downloads）
#   bash scripts/import-win-native.sh <path/to/zip>      # 指定 zip 路径
#   bash scripts/import-win-native.sh <path/to/目录>     # 也接受已解压的目录
#
# 导入内容：
#   drivelist.node、keymapping.node（Windows PE32+，缺一会在导入后提示）
#   keytar.node、watcher.node 由 fetch-win-native.sh 负责，不在本脚本范围内。
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1

OUT="$ROOT/electron-app/win-native"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# 定位输入
SRC="${1:-}"
if [ -z "$SRC" ]; then
  for c in "$ROOT/scripts/win-native-built.zip" "$HOME/Downloads/win-native-built.zip"; do
    [ -f "$c" ] && SRC="$c" && break
  done
fi
[ -n "$SRC" ] || { echo "错误: 未找到 win-native-built.zip，请传路径参数" >&2; exit 1; }

echo "== 导入 Windows 原生模块 =="
echo "来源: $SRC"

# 解压或直接使用目录
if [ -d "$SRC" ]; then
  STAGE="$SRC"
else
  [ -f "$SRC" ] || { echo "错误: 文件不存在: $SRC" >&2; exit 1; }
  case "$SRC" in
    *.zip) ;;
    *) echo "错误: 仅支持 .zip 或目录: $SRC" >&2; exit 1 ;;
  esac
  mkdir -p "$TMP/unzip"
  if ! unzip -q -o "$SRC" -d "$TMP/unzip"; then
    echo "错误: 解压失败: $SRC" >&2
    exit 1
  fi
  STAGE="$TMP/unzip"
fi

# 找出所有 .node 并校验架构后导入
echo
IMPORTED=0
MISSING=0
for m in drivelist keymapping; do
  f="$(find "$STAGE" -name "$m.node" -type f | head -1)"
  if [ -z "$f" ]; then
    echo "  ✗ zip 里没有 $m.node" >&2
    MISSING=$((MISSING + 1))
    continue
  fi
  info="$(file -b "$f")"
  case "$info" in
    *PE32*|*"MS Windows"*)
      mkdir -p "$OUT"
      cp "$f" "$OUT/$m.node"
      echo "  ✓ $m.node -> win-native/ (PE32+)"
      IMPORTED=$((IMPORTED + 1))
      ;;
    *)
      echo "  ✗ $m.node 架构不对，未导入: $info" >&2
      MISSING=$((MISSING + 1))
      ;;
  esac
done

[ "$IMPORTED" -eq 0 ] && { echo "错误: 没有导入任何模块" >&2; exit 1; }

# 汇报 win-native 当前完整状态
echo
echo "== win-native/ 当前状态 =="
ready=0
for m in drivelist keytar watcher keymapping; do
  p="$OUT/$m.node"
  if [ -f "$p" ]; then
    info="$(file -b "$p")"
    case "$info" in
      *PE32*|*"MS Windows"*) printf '  ✓ %-16s PE32+\n' "$m.node"; ready=$((ready + 1)) ;;
      *) printf '  ✗ %-16s 架构不对: %s\n' "$m.node" "$info" >&2 ;;
    esac
  else
    printf '  - %-16s 缺\n' "$m.node"
  fi
done
echo
if [ "$ready" -ge 3 ]; then
  echo "必需模块（drivelist/keytar/watcher）已齐，可执行重打包："
  echo "  bash scripts/package-win.sh"
else
  echo "必需模块未齐（当前 $ready/3），缺的先跑 scripts/fetch-win-native.sh 或传回后再导入。"
fi
[ "$MISSING" -gt 0 ] && echo "注意: 本次导入有 $MISSING 个模块缺失或架构不对。" >&2
exit 0
