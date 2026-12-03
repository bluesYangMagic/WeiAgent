#!/usr/bin/env bash
# Run the FastAPI sidecar standalone (without Electron) for debugging.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PY="$ROOT/server/.venv/bin/python"
DATA_DIR="${WEIAGENT_DATA_DIR:-$ROOT/server/data}"
MASTER_FILE="$DATA_DIR/dev-master-key"

if [[ ! -x "$PY" ]]; then
  echo "未找到 $PY，请先创建 server/.venv 并安装依赖。" >&2
  exit 1
fi

mkdir -p "$DATA_DIR"
if [[ -z "${WEIAGENT_MASTER_KEY:-}" ]]; then
  if [[ ! -f "$MASTER_FILE" ]]; then
    umask 077
    "$PY" -c 'import secrets; print(secrets.token_urlsafe(32))' > "$MASTER_FILE"
  fi
  WEIAGENT_MASTER_KEY="$(cat "$MASTER_FILE")"
fi

export WEIAGENT_DATA_DIR="$DATA_DIR"
export WEIAGENT_MASTER_KEY
export WEIAGENT_PORT="${WEIAGENT_PORT:-8000}"

LOCAL_FFMPEG="$ROOT/resources/bin/ffmpeg/ffmpeg"
if [[ -z "${WEIAGENT_FFMPEG_PATH:-}" && -x "$LOCAL_FFMPEG" ]]; then
  export WEIAGENT_FFMPEG_PATH="$LOCAL_FFMPEG"
fi

if [[ -n "${WEIAGENT_TOKEN:-}" ]]; then
  echo "Token 认证已启用（/health 免认证）"
else
  echo "开发模式：未设置 WEIAGENT_TOKEN，端点不校验 Bearer Token"
fi

exec "$PY" "$ROOT/server/main.py"
