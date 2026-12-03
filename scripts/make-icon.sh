#!/usr/bin/env bash
# Regenerate build/icon.png and build/icon.icns from build/icon.svg (macOS only).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PY="$ROOT/server/.venv/bin/python"
ICONSET="$ROOT/build/icon.iconset"
SVG_TMP="/tmp/weiagent-icon.svg"
TMP_PNG="/tmp/weiagent-icon.svg.png"

if [[ ! -x "$PY" ]]; then
  echo "缺少 server/.venv，请先安装 Python 依赖。" >&2
  exit 1
fi

command -v qlmanage >/dev/null || { echo "需要 macOS QuickLook (qlmanage)" >&2; exit 1; }
command -v iconutil >/dev/null || { echo "需要 macOS iconutil" >&2; exit 1; }

rm -f "$TMP_PNG"
cp "$ROOT/build/icon.svg" "$SVG_TMP"
qlmanage -t -s 1024 -o /tmp "$SVG_TMP" >/dev/null 2>&1
[[ -f "$TMP_PNG" ]] || { echo "qlmanage 未生成 PNG" >&2; exit 1; }

"$PY" "$ROOT/scripts/make-icon.py" "$TMP_PNG"

rm -rf "$ICONSET"
mkdir -p "$ICONSET"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" "$ROOT/build/icon.png" --out "$ICONSET/icon_${size}x${size}.png" >/dev/null
  sips -z "$((size * 2))" "$((size * 2))" "$ROOT/build/icon.png" --out "$ICONSET/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$ROOT/build/icon.icns"
rm -rf "$ICONSET"
echo "wrote build/icon.png and build/icon.icns"
