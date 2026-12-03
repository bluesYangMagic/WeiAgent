# Bundled ffmpeg (optional)

Place static `ffmpeg` and `ffprobe` binaries here before packaging:

- macOS: `bash scripts/fetch-ffmpeg.sh`
- Windows: `powershell -ExecutionPolicy Bypass -File scripts/fetch-ffmpeg.ps1`

Homebrew / system binaries are dynamically linked and should not be shipped.
When these files are absent the app still starts; video frame extraction is
disabled and the sidecar reports the missing dependency through `/health`.
