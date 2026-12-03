#!/usr/bin/env bash
# Build the FastAPI sidecar into build/sidecar/weiagent-server (PyInstaller onedir).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PY="$ROOT/server/.venv/bin/python"
DIST="$ROOT/build/sidecar"
WORK="$ROOT/build/pyinstaller-work"
SPEC="$ROOT/build/pyinstaller-spec"

if [[ ! -x "$PY" ]]; then
  echo "未找到 $PY，请先创建 server/.venv 并安装依赖。" >&2
  exit 1
fi
if ! "$PY" -c 'import PyInstaller' >/dev/null 2>&1; then
  echo "未安装 PyInstaller：$PY -m pip install pyinstaller" >&2
  exit 1
fi

rm -rf "$DIST" "$WORK" "$SPEC"
mkdir -p "$DIST" "$WORK" "$SPEC"

cd "$ROOT/server"
"$PY" -m PyInstaller \
  --noconfirm --clean --noupx --onedir \
  --name weiagent-server \
  --distpath "$DIST" \
  --workpath "$WORK" \
  --specpath "$SPEC" \
  --paths "$ROOT/server" \
  --collect-submodules uvicorn \
  --collect-submodules sqlalchemy.dialects.sqlite \
  --collect-all docx \
  --collect-all pypdf \
  --collect-all openpyxl \
  --collect-all pptx \
  --collect-all xlrd \
  --hidden-import uvicorn.logging \
  --hidden-import uvicorn.loops.auto \
  --hidden-import uvicorn.loops.asyncio \
  --hidden-import uvicorn.protocols.http.auto \
  --hidden-import uvicorn.protocols.http.h11_impl \
  --hidden-import uvicorn.protocols.websockets.auto \
  --hidden-import uvicorn.lifespan.on \
  --hidden-import uvicorn.lifespan.off \
  --hidden-import multipart \
  --hidden-import python_multipart \
  "$ROOT/server/main.py"

BIN="$DIST/weiagent-server/weiagent-server"
if [[ ! -x "$BIN" ]]; then
  echo "构建失败：未找到 $BIN" >&2
  exit 1
fi

if [[ -z "${WEIAGENT_SKIP_SMOKE:-}" ]]; then
  PORT="$("$PY" - <<'PY'
import socket
s = socket.socket()
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])
s.close()
PY
)"
  DATA="$(mktemp -d)"
  echo "冒烟测试：启动打包 sidecar（端口 $PORT）"
  WEIAGENT_PORT="$PORT" WEIAGENT_DATA_DIR="$DATA" WEIAGENT_MASTER_KEY="smoke-test" \
    "$BIN" >"$DATA/server.log" 2>&1 &
  PID=$!
  trap 'kill "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; rm -rf "$DATA"' EXIT
  ok=0
  # A freshly built ad-hoc signed binary can take a while on first exec while
  # macOS scans it, so allow up to two minutes instead of twenty seconds.
  for _ in $(seq 1 240); do
    if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
      ok=1
      break
    fi
    if ! kill -0 "$PID" 2>/dev/null; then
      break
    fi
    sleep 0.5
  done
  if [[ "$ok" != "1" ]]; then
    echo "冒烟测试失败，日志：" >&2
    cat "$DATA/server.log" >&2
    exit 1
  fi
  echo "冒烟测试通过：/health 正常响应"
fi

echo "sidecar 构建完成：$BIN"
