# Download static ffmpeg/ffprobe for packaging (Windows).
$ErrorActionPreference = "Stop"

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$Dest = Join-Path $Root "resources\bin\ffmpeg"
$Tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("weiagent-ffmpeg-" + [guid]::NewGuid())
$Zip = Join-Path $Tmp "ffmpeg.zip"
$Url = if ($env:WEIAGENT_FFMPEG_URL) { $env:WEIAGENT_FFMPEG_URL } else { "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip" }

New-Item -ItemType Directory -Force -Path $Dest, $Tmp | Out-Null

try {
    Write-Host "下载 ffmpeg（静态构建）…"
    Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $Zip
    Expand-Archive -Path $Zip -DestinationPath $Tmp -Force

    $Ffmpeg = Get-ChildItem -Path $Tmp -Recurse -Filter ffmpeg.exe | Select-Object -First 1
    $Ffprobe = Get-ChildItem -Path $Tmp -Recurse -Filter ffprobe.exe | Select-Object -First 1
    if (-not $Ffmpeg -or -not $Ffprobe) { throw "压缩包中未找到 ffmpeg.exe / ffprobe.exe" }

    Copy-Item $Ffmpeg.FullName (Join-Path $Dest "ffmpeg.exe") -Force
    Copy-Item $Ffprobe.FullName (Join-Path $Dest "ffprobe.exe") -Force

    & (Join-Path $Dest "ffmpeg.exe") -version | Select-Object -First 1
    Write-Host "已写入 $Dest"
} finally {
    Remove-Item -Recurse -Force $Tmp -ErrorAction SilentlyContinue
}
