#!/usr/bin/env bash
# 启动 DataForge（Theia 浏览器端）
# 职责：选对 Node、避开端口占用、启动后打印可点击地址并校验 HTTP 200
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1

# 1. 优先使用本机 Node 22（Theia 1.77 构建链在 Node 26 上不稳定）
#    路径可用 DATAFORGE_NODE22_BIN 覆盖，避免绑定到某一台机器的目录
NODE22_BIN="${DATAFORGE_NODE22_BIN:-$HOME/.local/node22/bin}"
if [ -x "$NODE22_BIN/node" ]; then
  export PATH="$NODE22_BIN:$PATH"
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt 22 ] || [ "$NODE_MAJOR" -gt 22 ]; then
  echo "提示: 当前 node 版本为 $(node -v 2>/dev/null || echo '未安装')，DataForge 使用 Node 22 运行。"
  echo "      已自动查找 $NODE22_BIN；若仍失败，请安装 Node 22 或修改本脚本中的 NODE22_BIN。"
fi

if [ ! -f "$ROOT/browser-app/lib/backend/main.js" ]; then
  echo "错误: 尚未构建，请先执行 npm run build"
  exit 1
fi

# 2. 端口处理：已有 DataForge 实例则复用，被其他服务占用则顺延
is_dataforge() {
  curl -sf --max-time 2 "http://127.0.0.1:$1/" 2>/dev/null | grep -q "DataForge"
}

PORT="${DATAFORGE_PORT:-3100}"
if is_dataforge "$PORT"; then
  echo ""
  echo "================================================"
  echo "  DataForge 已在运行:  http://127.0.0.1:$PORT"
  echo "================================================"
  echo ""
  exit 0
fi

while lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; do
  echo "端口 $PORT 已被其他服务占用，尝试 $((PORT + 1))"
  PORT=$((PORT + 1))
done

export DATAFORGE_PORT="$PORT"

# 3. 启动后轮询，确认 HTTP 200 再打印地址
(
  for _ in $(seq 1 90); do
    if [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:$PORT/" 2>/dev/null)" = "200" ]; then
      echo ""
      echo "=================================================="
      echo "  DataForge 已启动，浏览器打开:"
      echo "  http://127.0.0.1:$PORT"
      echo "=================================================="
      echo ""
      break
    fi
    sleep 1
  done
) &

exec npm run start:local --prefix browser-app
