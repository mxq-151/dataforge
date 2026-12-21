#!/usr/bin/env bash
# 清理 DataForge 历史构建产物，并注销它们在 macOS LaunchServices 中的残留注册。
#
# 背景：
#   electron-builder 每次打包都会生成 electron-app/dist* 目录，release/ 下还会留下
#   解压出来的 .app。只要曾经从这些目录直接运行过 .app，macOS 就会把每个副本注册
#   成独立应用，Launchpad 于是出现多个「DataForge」图标——即使 /Applications 里
#   其实只有一份。只删目录不够，必须同时 lsregister -u 注销注册。
#
# 两种模式：
#   --auto   自动模式（供 build / 打包钩子调用）：删中间 .app 和空目录；同时把 macOS
#            安装包去重——只保留最新生成的一个 dmg，删掉旧的 dmg/zip/blockmap，
#            因此打包后调用只会留下刚打好的那个包，不会误删它。linux/win 包不碰。
#   默认     手动模式：删除整个白名单目录（含其中的安装包），用于彻底清理历史产物。
#
# 用法：
#   bash scripts/clean-build-artifacts.sh                          # 手动模式 dry-run
#   bash scripts/clean-build-artifacts.sh --apply                   # 手动模式执行（交互确认）
#   bash scripts/clean-build-artifacts.sh --apply --yes             # 手动模式执行（跳过确认）
#   bash scripts/clean-build-artifacts.sh --auto --apply --yes      # 自动模式（钩子调用）
#   bash scripts/clean-build-artifacts.sh --apply --reset-launchpad # 顺带重置 Launchpad 布局
#
# 自动触发入口（无需手动跑）：
#   - 根 package.json 的 postbuild          → npm run build 成功后
#   - electron-app/afterArtifactBuild.js     → electron-builder 所有安装包落盘后
#
# 保留不动：
#   自动模式：linux/win 安装包、builder-debug.yml，以及最新的那个 macOS dmg
#   /Applications/DataForge.app（正式安装的那份）
#   lib/、src-gen/、resources/ 等可重建但运行期依赖的产物
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1

LSREG=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister

APPLY=0
ASSUME_YES=0
RESET_LAUNCHPAD=0
AUTO=0
for arg in "$@"; do
  case "$arg" in
    --apply) APPLY=1 ;;
    --yes|-y) ASSUME_YES=1 ;;
    --reset-launchpad) RESET_LAUNCHPAD=1 ;;
    --auto) AUTO=1 ;;
    -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
    *) echo "未知参数: $arg" >&2; exit 2 ;;
  esac
done

# 清理目标白名单：全部是 .gitignore 中已忽略、可随时重建的打包中间产物。
# 不接收入参指定路径，避免误删工作区里的其他目录。
TARGETS=(
  "electron-app/dist"
  "electron-app/dist-mac"
  "electron-app/dist-mac-1"
  "electron-app/dist-mac-2"
  "electron-app/dist-mac3"
  "electron-app/dist-mac4"
  "electron-app/dist-linux"
  "electron-app/dist-win"
  "electron-app/release/mac-arm64"
  "dist-mac"
)

# 收集需要注销的 .app：既包括待清理目录里现存的，也包括 LaunchServices 里
# 指向这些路径、但目录已被手动删掉的残留记录（后者是靠 find 找不到的）。
stale_apps=()
add_if_stale() {
  local app="$1"
  local rel prefix
  for rel in "${TARGETS[@]}"; do
    prefix="$ROOT/$rel"
    if [[ "$app" == "$prefix"/* ]]; then
      stale_apps+=("$app")
      return 0
    fi
  done
  return 0
}

collect_stale_apps() {
  local rel app
  # 1) 待清理目录里现存的 .app（含嵌套的 Electron Helper）
  for rel in "${TARGETS[@]}"; do
    [ -e "$ROOT/$rel" ] || continue
    while IFS= read -r app; do
      add_if_stale "$app"
    done < <(find "$ROOT/$rel" -name '*.app' -type d -print 2>/dev/null)
  done

  # 2) LaunchServices 注册表里指向这些路径的 .app（覆盖已不存在的旧路径）
  if [ -x "$LSREG" ]; then
    while IFS= read -r app; do
      add_if_stale "$app"
    done < <("$LSREG" -dump 2>/dev/null | awk '
      /^path:/ {
        p = $0
        sub(/^path: +/, "", p)
        sub(/ \(0x[0-9a-f]+\)$/, "", p)
        if (p ~ /\.app$/) print p
      }')
  fi

  # 去重（macOS 自带 bash 3.2 没有 mapfile，用临时文件兼容写法）
  if [ "${#stale_apps[@]}" -gt 0 ]; then
    local dedup_tmp
    dedup_tmp="$(mktemp)"
    printf '%s\n' "${stale_apps[@]}" | sort -u > "$dedup_tmp"
    stale_apps=()
    while IFS= read -r app; do
      stale_apps+=("$app")
    done < "$dedup_tmp"
    rm -f "$dedup_tmp"
  fi
}

# 先注销注册，再删目录。lsregister -u 对不存在的路径会报错（-10814），
# 而目录一旦被删，macOS 通常会自动清理对应注册；这类路径直接跳过。
unregistered=0
skipped=0
do_unregister() {
  local app
  unregistered=0
  skipped=0
  for app in "${stale_apps[@]}"; do
    if [ ! -e "$app" ]; then
      skipped=$((skipped + 1))
      continue
    fi
    if "$LSREG" -u "$app" >/dev/null 2>&1; then
      unregistered=$((unregistered + 1))
    fi
  done
}

# macOS 安装包去重：release/ 下只保留最新生成的一个 dmg，
# 删除其它 dmg / zip / blockmap。linux/win 包与 builder-debug.yml 不动。
# 用修改时间判断新旧；时间相同时按文件名排序保证结果稳定。
prune_mac_installers() {
  local do_apply="${1:-0}"

  # 收集 macOS 安装包：*.dmg、文件名含 mac 的 *.zip、以及它们的 .blockmap。
  # linux-x64-portable.zip / win-x64-portable.zip 不含 mac 字样，天然被排除。
  # 扫描所有可能的输出目录（release 与 dist*），覆盖不同 output 参数的打包命令。
  local -a dmg_files=() zip_files=() block_files=()
  local f base outdir
  for outdir in electron-app/release "${TARGETS[@]}"; do
    [ -d "$ROOT/$outdir" ] || continue
    while IFS= read -r f; do
      base="$(basename "$f")"
      case "$base" in
        *.dmg)
          dmg_files+=("$f")
          ;;
        *.zip)
          case "$base" in
            *mac*|*Mac*|*MAC*) zip_files+=("$f") ;;
          esac
          ;;
        *.blockmap)
          # 只收 macOS 包的 blockmap；Windows 的 "Setup x.y.z.exe.blockmap" 不动
          case "$base" in
            *dmg.blockmap|*mac*.blockmap|*Mac*.blockmap|*MAC*.blockmap) block_files+=("$f") ;;
          esac
          ;;
      esac
    done < <(find "$ROOT/$outdir" -maxdepth 1 -type f \( -name '*.dmg' -o -name '*.zip' -o -name '*.blockmap' \) -print 2>/dev/null)
  done

  # 至少要有一个 dmg 才去重（避免全 zip 时误删）
  [ "${#dmg_files[@]}" -ge 1 ] || return 0

  # 选出最新的 dmg（按 mtime；时间相同则按文件名保证稳定）
  local newest="${dmg_files[0]}"
  local fm fn
  for f in "${dmg_files[@]}"; do
    fm="$(stat -f %m "$f" 2>/dev/null || echo 0)"
    fn="$(stat -f %m "$newest" 2>/dev/null || echo 0)"
    if [ "$fm" -gt "$fn" ] || { [ "$fm" -eq "$fn" ] && [[ "$f" > "$newest" ]]; }; then
      newest="$f"
    fi
  done

  local keep_base="${newest##*/}"
  local stale=()
  # bash 3.2 + set -u 下空数组展开会报 unbound，三段各自判空后再展开
  if [ "${#dmg_files[@]}" -gt 0 ]; then
    for f in "${dmg_files[@]}"; do
      [ "$f" = "$newest" ] || stale+=("$f")
    done
  fi
  if [ "${#zip_files[@]}" -gt 0 ]; then
    for f in "${zip_files[@]}"; do
      stale+=("$f")
    done
  fi
  if [ "${#block_files[@]}" -gt 0 ]; then
    for f in "${block_files[@]}"; do
      stale+=("$f")
    done
  fi

  if [ "${#stale[@]}" -eq 0 ]; then
    return 0
  fi

  echo "[auto-clean] macOS 安装包去重：保留 ${keep_base}，删除以下 ${#stale[@]} 个旧包："
  for f in "${stale[@]}"; do
    printf '  - %s\n' "${f#"$ROOT/"}"
  done

  if [ "$do_apply" -eq 0 ]; then
    echo "[auto-clean/dry-run] 去重预览，未改动。"
    return 0
  fi

  local removed=0
  for f in "${stale[@]}"; do
    rm -f -- "$f" && removed=$((removed + 1))
  done
  echo "[auto-clean] 已删除 $removed 个旧安装包。"
}

# ============================================================
# 自动模式：删中间 .app 和空目录，并给 macOS 安装包去重
# ============================================================
if [ "$AUTO" -eq 1 ]; then
  # 1) macOS 安装包去重（与 .app 清理独立，始终执行）
  prune_mac_installers "$APPLY"

  # 2) 中间 .app 清理
  collect_stale_apps

  # 只取顶层 .app（-prune 不进入包内，Helper 随父包一起删除即可）
  top_apps=()
  for rel in "${TARGETS[@]}"; do
    [ -e "$ROOT/$rel" ] || continue
    while IFS= read -r app; do
      top_apps+=("$app")
    done < <(find "$ROOT/$rel" -name '*.app' -type d -prune -print 2>/dev/null)
  done

  if [ "${#top_apps[@]}" -eq 0 ] && [ "${#stale_apps[@]}" -eq 0 ]; then
    exit 0
  fi

  echo "[auto-clean] 发现 ${#top_apps[@]} 个中间 .app、${#stale_apps[@]} 条应用注册待清理"
  for app in "${top_apps[@]}"; do
    printf '  - %s\n' "${app#"$ROOT/"}"
  done

  if [ "$APPLY" -eq 0 ]; then
    echo "[auto-clean/dry-run] 预览，未改动。加 --apply 执行。"
    exit 0
  fi

  do_unregister
  removed=0
  for app in "${top_apps[@]}"; do
    rm -rf -- "$app" && removed=$((removed + 1))
  done

  # 删除因此变空的中间目录；非空目录（含 dmg/zip/builder-debug.yml）原样保留
  emptied=0
  for rel in "${TARGETS[@]}"; do
    [ -e "$ROOT/$rel" ] || continue
    while IFS= read -r dir; do
      rmdir "$dir" 2>/dev/null && emptied=$((emptied + 1))
    done < <(find "$ROOT/$rel" -depth -type d -empty -print 2>/dev/null)
  done

  echo "[auto-clean] 完成：注销 $unregistered 条注册，删除 $removed 个 .app、$emptied 个空目录。"
  exit 0
fi

# ============================================================
# 手动模式：删除整个白名单目录（含其中的安装包），用于彻底清理
# ============================================================
present=()
for rel in "${TARGETS[@]}"; do
  [ -e "$rel" ] && present+=("$rel")
done

if [ "${#present[@]}" -eq 0 ]; then
  echo "没有找到需要清理的历史构建产物。"
  exit 0
fi

echo "将清理以下历史构建产物（均可由 npm run build / package 重建）："
for rel in "${present[@]}"; do
  sz="$(du -sh "$rel" 2>/dev/null | cut -f1)"
  printf '  %-46s %s\n' "$rel" "$sz"
done
echo

collect_stale_apps
echo "将注销 ${#stale_apps[@]} 条 LaunchServices 应用注册（仅本项目构建路径）："
for app in "${stale_apps[@]}"; do
  printf '  %s\n' "${app#"$ROOT/"}"
done
echo

if [ "$APPLY" -eq 0 ]; then
  echo "[dry-run] 以上为预览，未做任何改动。加 --apply 才会执行。"
  exit 0
fi

if [ "$ASSUME_YES" -eq 0 ]; then
  read -r -p "确认删除以上目录并注销注册？[y/N] " ans
  case "$ans" in
    y|Y|yes|YES) ;;
    *) echo "已取消，未做任何改动。"; exit 0 ;;
  esac
fi

do_unregister
echo "已注销 $unregistered 条应用注册（跳过 $skipped 条路径已不存在的记录）。"

deleted=0
for rel in "${present[@]}"; do
  rm -rf -- "$ROOT/$rel" && deleted=$((deleted + 1))
done
echo "已删除 $deleted 个历史构建目录。"

if [ "$RESET_LAUNCHPAD" -eq 1 ]; then
  echo "重置 Launchpad 布局并重启 Dock…"
  defaults write com.apple.dock ResetLaunchPad -bool true
  killall Dock
  echo "已重置。注意：这会清掉 Launchpad 里自定义的分组和排序。"
else
  echo
  echo "提示：若 Launchpad 里仍残留 DataForge 图标，可手动拖到废纸篓，"
  echo "      或重跑本脚本并加 --reset-launchpad 强制刷新（会清掉自定义布局）。"
fi
