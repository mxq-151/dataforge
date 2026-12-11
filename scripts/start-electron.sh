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

# 1.5 语言服务运行时：JDT.LS/m2e 与本机 Maven 统一使用 JDK 17。
#     Python/Scala 的自研 LSP 扩展（pyright / Metals）已移除，不再下发 DATAFORGE_PYRIGHT_SERVER。
DATAFORGE_JDK17="${DATAFORGE_JDK17_HOME:-$(/usr/libexec/java_home -v 17 2>/dev/null || true)}"
if [ -n "$DATAFORGE_JDK17" ] && [ -x "$DATAFORGE_JDK17/bin/java" ]; then
  export JAVA_HOME="$DATAFORGE_JDK17"
fi

# 2. Electron 二进制缺失时走镜像下载，避免 GitHub 直连超时
export ELECTRON_MIRROR="${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}"
# 避免宿主 IDE 注入的 Electron 环境变量干扰独立桌面窗口。
# ELECTRON_RUN_AS_NODE=1 尤其致命：Electron 会以纯 Node 模式启动，`electron` 模块导出
# 变成一条路径字符串，主进程拿不到 app/webContents，Theia 后端与 4098 Agent 网关
# 都起不来（界面表现为智能体对话模块不可用、用户输入不显示）。
unset ELECTRON_FORCE_IS_PACKAGED ICUBE_ELECTRON_PATH ELECTRON_RUN_AS_NODE 2>/dev/null || true

# 3. 一条命令自带构建；源码未变更且产物齐全时跳过（完整构建约 10s）
BUILD_STAMP="$ROOT/electron-app/lib/.build-stamp"
BUILD_INPUTS=(
  "$ROOT/theia-ext/src"
  "$ROOT/dsh-agent/src"
  "$ROOT/dsh-agent/scripts"
  "$ROOT/assets"
  "$ROOT/theia-ext/package.json"
  "$ROOT/theia-ext/tsconfig.json"
  "$ROOT/electron-app/package.json"
  "$ROOT/electron-app/esbuild.mjs"
  "$ROOT/electron-app/gen-esbuild.browser.mjs"
  "$ROOT/electron-app/gen-esbuild.node.mjs"
  "$ROOT/electron-app/gen-esbuild.electron.mjs"
  "$ROOT/package.json"
  "$ROOT/package-lock.json"
  "$ROOT/scripts/build-dsh-plugins.mjs"
)

need_build=0
missing_plugins=()
for plugin in df-vds df-ontology-gateway df-protocol-compiler df-diff-watcher df-orchestrator df-analyzer df-docs-mode df-code-mode df-onto-mode df-presets; do
  if [ ! -f "$ROOT/resources/dsh-plugins/$plugin/index.mjs" ] \
    || [ ! -f "$ROOT/resources/dsh-plugins/$plugin/package.json" ]; then
    missing_plugins+=("$plugin")
  fi
done

if [ "${DATAFORGE_FORCE_BUILD:-0}" = "1" ]; then
  need_build=1
elif [ ! -f "$BUILD_STAMP" ] \
  || [ ! -f "$ROOT/theia-ext/lib/node/agent/backend.js" ] \
  || [ ! -f "$ROOT/electron-app/lib/backend/electron-main.js" ] \
  || [ ! -d "$ROOT/electron-app/lib/frontend" ] \
  || [ "${#missing_plugins[@]}" -gt 0 ]; then
  if [ "${#missing_plugins[@]}" -gt 0 ]; then
    echo "缺少 dsh 插件产物: ${missing_plugins[*]}；将重新构建。"
  fi
  need_build=1
elif [ -n "$(find "${BUILD_INPUTS[@]}" -type f -newer "$BUILD_STAMP" -print -quit 2>/dev/null)" ]; then
  need_build=1
fi

if [ "$need_build" = "1" ]; then
  echo "构建 Theia Electron 应用..."
  if ! npm run build; then
    echo ""
    echo "错误: 构建失败，请检查上面的报错。"
    exit 1
  fi
  mkdir -p "$(dirname "$BUILD_STAMP")"
  : > "$BUILD_STAMP"
else
  echo "源码未变更，跳过构建（强制重建: DATAFORGE_FORCE_BUILD=1 npm run start）。"
fi

if [ ! -f "$ROOT/electron-app/lib/backend/electron-main.js" ]; then
  echo "错误: 未生成 electron-main.js，构建可能未完成。"
  exit 1
fi

# 3.5 语言扩展（Java/Scala 语法高亮与 LSP）缺失时自动下载
if [ ! -d "$ROOT/electron-app/plugins/vscode-java" ] || [ ! -d "$ROOT/electron-app/plugins/scala-lang.scala" ]; then
  echo "下载语言插件（redhat.java / scala-lang.scala）..."
  (cd "$ROOT/electron-app" && npm run download:plugins) || {
    echo "错误: 语言插件下载失败，请检查网络（Open VSX）。"
    exit 1
  }
fi

# 3.6 一次性迁移 JDT.LS 工作区：新结构下根 pom 不再是 Maven 工程，
#     旧的 test_project/test_project2 工程会占据 spark-app/flink-app 目录，
#     导致 includeNested=false 的 Maven 导入器永远看不到两个 app 的 pom。
#     这里只清理派生缓存（.metadata/jdt_ws），不动任何用户代码。
DATAFORGE_HOME="${HOME}/.dataforge"
MIGRATION_MARKER="$DATAFORGE_HOME/.lsp-migration/java-import-v1"
if [ ! -f "$MIGRATION_MARKER" ]; then
  WORKSPACE_URI="file://${DATAFORGE_HOME}"
  if command -v md5 >/dev/null 2>&1; then
    WORKSPACE_HASH="$(printf '%s' "$WORKSPACE_URI" | md5 -q)"
  else
    WORKSPACE_HASH="$(printf '%s' "$WORKSPACE_URI" | md5sum | cut -d' ' -f1)"
  fi
  if [ -n "$WORKSPACE_HASH" ] && [ -d "$HOME/.theia/workspace-storage/$WORKSPACE_HASH/redhat.java" ]; then
    echo "迁移 JDT.LS 工作区缓存（${WORKSPACE_HASH}）..."
    rm -rf "$HOME/.theia/workspace-storage/$WORKSPACE_HASH/redhat.java"
  fi
  mkdir -p "$(dirname "$MIGRATION_MARKER")"
  : > "$MIGRATION_MARKER"
fi

# 4. 启动桌面窗口
echo ""
echo "正在打开 DataForge 桌面窗口..."
echo ""
exec npm run start --prefix electron-app
