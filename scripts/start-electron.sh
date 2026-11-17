#!/usr/bin/env bash
# 启动 DataForge 桌面端（Theia Electron）
# 职责：选对 Node、确保已构建、拉起独立桌面窗口
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1

# 1. 固定使用本机 Node 22（Theia 1.77 构建链在 Node 26 上不稳定）
#    路径可用 DATAFORGE_NODE22_BIN 覆盖，避免绑定到某一台机器的目录
NODE22_BIN="${DATAFORGE_NODE22_BIN:-$HOME/.local/node22/bin}"
if [ -x "$NODE22_BIN/node" ]; then
  export PATH="$NODE22_BIN:$PATH"
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" != "22" ]; then
  echo "警告: 当前 node 为 $(node -v 2>/dev/null || echo 未安装)，建议使用 Node 22（$NODE22_BIN）。"
fi

# 2. Electron 二进制缺失时走镜像下载，避免 GitHub 直连超时
export ELECTRON_MIRROR="${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}"
# 避免宿主 IDE 注入的 Electron 环境变量干扰独立桌面窗口
unset ELECTRON_FORCE_IS_PACKAGED ICUBE_ELECTRON_PATH 2>/dev/null || true

# 3. 一条命令自带构建
echo "构建 Theia Electron 应用..."
if ! npm run build; then
  echo ""
  echo "错误: 构建失败，请检查上面的报错。"
  exit 1
fi

if [ ! -f "$ROOT/electron-app/lib/backend/electron-main.js" ]; then
  echo "错误: 未生成 electron-main.js，构建可能未完成。"
  exit 1
fi

# 3.5 语言扩展（Java/Scala 语法高亮与 LSP）缺失时自动下载
if [ ! -d "$ROOT/electron-app/plugins" ] || ! ls "$ROOT/electron-app/plugins"/*.vsix >/dev/null 2>&1; then
  echo "下载语言插件（redhat.java / scala-lang.scala）..."
  (cd "$ROOT/electron-app" && npm run download:plugins) || {
    echo "错误: 语言插件下载失败，请检查网络（Open VSX）。"
    exit 1
  }
fi

# 4. 启动桌面窗口
echo ""
echo "正在打开 DataForge 桌面窗口..."
echo ""
exec npm run start --prefix electron-app
