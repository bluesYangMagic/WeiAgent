# Build the FastAPI sidecar into build\sidecar\weiagent-server (PyInstaller onedir).
$ErrorActionPreference = "Stop"

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$Python = Join-Path $Root "server\.venv\Scripts\python.exe"
$Dist = Join-Path $Root "build\sidecar"
$Work = Join-Path $Root "build\pyinstaller-work"
$Spec = Join-Path $Root "build\pyinstaller-spec"

if (-not (Test-Path $Python)) {
    throw "未找到 $Python，请先创建 server\.venv 并安装依赖。"
}

& $Python -c "import PyInstaller" 2>$null
if ($LASTEXITCODE -ne 0) {
    throw "未安装 PyInstaller：& `"$Python`" -m pip install pyinstaller"
}

Remove-Item -Recurse -Force $Dist, $Work, $Spec -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $Dist, $Work, $Spec | Out-Null

Push-Location (Join-Path $Root "server")
try {
    & $Python -m PyInstaller `
        --noconfirm --clean --noupx --onedir `
        --name weiagent-server `
        --distpath $Dist `
        --workpath $Work `
        --specpath $Spec `
        --paths (Join-Path $Root "server") `
        --collect-submodules uvicorn `
        --collect-submodules sqlalchemy.dialects.sqlite `
        --collect-all docx `
        --collect-all pypdf `
        --collect-all openpyxl `
        --collect-all pptx `
        --collect-all xlrd `
        --hidden-import uvicorn.logging `
        --hidden-import uvicorn.loops.auto `
        --hidden-import uvicorn.loops.asyncio `
        --hidden-import uvicorn.protocols.http.auto `
        --hidden-import uvicorn.protocols.http.h11_impl `
        --hidden-import uvicorn.protocols.websockets.auto `
        --hidden-import uvicorn.lifespan.on `
        --hidden-import uvicorn.lifespan.off `
        --hidden-import multipart `
        --hidden-import python_multipart `
        (Join-Path $Root "server\main.py")
} finally {
    Pop-Location
}

$Bin = Join-Path $Dist "weiagent-server\weiagent-server.exe"
if (-not (Test-Path $Bin)) {
    throw "构建失败：未找到 $Bin"
}

if (-not $env:WEIAGENT_SKIP_SMOKE) {
    $Port = & $Python -c "import socket; s=socket.socket(); s.bind(('127.0.0.1',0)); print(s.getsockname()[1]); s.close()"
    $Data = Join-Path ([System.IO.Path]::GetTempPath()) ("weiagent-smoke-" + [guid]::NewGuid())
    New-Item -ItemType Directory -Force -Path $Data | Out-Null
    $env:WEIAGENT_PORT = "$Port"
    $env:WEIAGENT_DATA_DIR = $Data
    $env:WEIAGENT_MASTER_KEY = "smoke-test"
    $Log = Join-Path $Data "server.log"
    $Process = Start-Process -FilePath $Bin -PassThru -RedirectStandardOutput $Log -RedirectStandardError "$Log.err"
    $ok = $false
    try {
        for ($i = 0; $i -lt 40; $i++) {
            try {
                $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2
                if ($response.StatusCode -eq 200) { $ok = $true; break }
            } catch {
                Start-Sleep -Milliseconds 500
            }
        }
        if (-not $ok) {
            Get-Content $Log, "$Log.err" -ErrorAction SilentlyContinue | Write-Error
            throw "冒烟测试失败：/health 未在 20 秒内响应"
        }
    } finally {
        Stop-Process -Id $Process.Id -Force -ErrorAction SilentlyContinue
        Remove-Item -Recurse -Force $Data -ErrorAction SilentlyContinue
    }
    Write-Host "冒烟测试通过：/health 正常响应"
}

Write-Host "sidecar 构建完成：$Bin"
