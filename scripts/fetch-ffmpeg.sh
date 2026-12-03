#!/usr/bin/env bash
# Download a static ffmpeg/ffprobe pair for packaging (macOS).
#
# The Homebrew binaries are dynamically linked against Homebrew paths and must
# not be shipped. Binaries come from the ffmpeg-static release mirror, which is
# fast in mainland China; evermeet.cx is the fallback (Intel builds only).
#
# Override WEIAGENT_FFMPEG_MIRROR to use your own mirror, or set
# WEIAGENT_FFMPEG_BASE_URL to scrape evermeet-style release pages instead.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/resources/bin/ffmpeg"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$DEST"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "此脚本仅用于 macOS；Windows 请运行 scripts/fetch-ffmpeg.ps1" >&2
  exit 1
fi

arch="x64"
if [[ "$(uname -m)" == "arm64" ]]; then
  arch="arm64"
fi

download_mirror() {
  local mirror="${WEIAGENT_FFMPEG_MIRROR:-https://registry.npmmirror.com/-/binary/ffmpeg-static/b6.0}"
  local tool
  for tool in ffmpeg ffprobe; do
    echo "下载 $tool-darwin-$arch.gz（$mirror）…"
    curl -fL --retry 3 --connect-timeout 20 \
      "$mirror/$tool-darwin-$arch.gz" -o "$TMP/$tool.gz"
    gunzip -c "$TMP/$tool.gz" > "$TMP/$tool"
    install -m 0755 "$TMP/$tool" "$DEST/$tool"
  done
}

download_evermeet() {
  local base="${WEIAGENT_FFMPEG_BASE_URL:-https://evermeet.cx/ffmpeg}"
  local index tool archive
  index="$(curl -fsSL --connect-timeout 20 "$base/")"
  for tool in ffmpeg ffprobe; do
    # Strip prerelease/git hashes; only keep dotted version zips (e.g. 9.0.2).
    archive="$(printf '%s\n' "$index" | grep -oE "$tool-[0-9]+(\.[0-9]+)+\.zip" | head -1)"
    if [[ -z "$archive" ]]; then
      echo "无法从 $base 解析 $tool 下载地址" >&2
      exit 1
    fi
    echo "下载 $archive…"
    curl -fL --retry 3 --connect-timeout 20 "$base/$archive" -o "$TMP/$tool.zip"
    unzip -oq "$TMP/$tool.zip" -d "$TMP/$tool"
    install -m 0755 "$TMP/$tool/$tool" "$DEST/$tool"
  done
}

if [[ -n "${WEIAGENT_FFMPEG_BASE_URL:-}" ]]; then
  download_evermeet
elif ! download_mirror; then
  echo "镜像下载失败，回退到 evermeet.cx…" >&2
  if [[ "$arch" == "arm64" ]]; then
    echo "警告：evermeet 只提供 Intel 构建，Apple Silicon 需要 Rosetta 2。" >&2
  fi
  download_evermeet
fi

"$DEST/ffmpeg" -version | head -1
"$DEST/ffprobe" -version | head -1
echo "已写入 $DEST"
