# 在 Windows 机器上编译 DataForge 需要的 Windows x64 原生模块。
#
# 用途：drivelist 和 native-keymap 官方没有 Windows 预编译包，必须在 Windows 上
#   源码编译。两个模块都是 N-API（ABI 无关），用普通 Node 22 编译的产物即可被
#   Electron 44 加载，无需匹配 Electron headers。
#
# 前置条件（Windows 机器）：
#   1. Node.js 22（含 npm）
#   2. Visual Studio Build Tools 2022，勾选 "Desktop development with C++"
#      （含 MSVC + Windows 10/11 SDK）
#   3. Python 3.x（node-gyp 需要）
#
# 用法（在 Windows PowerShell 里，以项目目录为当前目录）：
#   powershell -ExecutionPolicy Bypass -File scripts\build-win-native.ps1
#
# 产出：scripts\win-native-built.zip
#   把该 zip 传回，由 macOS 端 import-win-native.sh 导入并重新打包。

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$work = Join-Path $env:TEMP 'df-win-native'
$out = Join-Path $root 'scripts\win-native-built.zip'
$stage = Join-Path $work 'out'

Write-Host "== DataForge Windows 原生模块编译 =="
Write-Host "工作目录: $work"

# 检查工具链
Write-Host "`n[预检] 工具链"
$nodeVer = & node -v 2>$null
if (-not $nodeVer) { throw "未找到 Node.js，请先安装 Node 22" }
Write-Host "  Node: $nodeVer"
& npm --version | ForEach-Object { Write-Host "  npm: $_" }
& python --version 2>&1 | ForEach-Object { Write-Host "  Python: $_" }

Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $stage | Out-Null

# 用临时目录安装指定版本的包并编译，避免污染主项目
function Build-Module {
    param(
        [string]$Name,
        [string]$Version,
        [string]$OutputName
    )
    Write-Host "`n=== 编译 $Name@$Version ==="
    $dir = Join-Path $work $Name
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    Push-Location $dir
    try {
        & npm init -y | Out-Null
        & npm install "$Name@$Version" --build-from-source 2>&1 | ForEach-Object { Write-Host "  $_" }
        if ($LASTEXITCODE -ne 0) {
            # 若 --build-from-source 失败，尝试显式 rebuild
            Write-Host "  install 未成功编译，尝试 npm rebuild $Name"
            & npm rebuild $Name --build-from-source 2>&1 | ForEach-Object { Write-Host "  $_" }
        }
        $nodeFile = Get-ChildItem -Recurse -Filter $OutputName -Path $dir | Select-Object -First 1
        if (-not $nodeFile) {
            throw "未找到编译产物 $OutputName，请确认 VS Build Tools 已安装"
        }
        Copy-Item $nodeFile.FullName (Join-Path $stage $OutputName)
        $arch = & file $nodeFile.FullName 2>$null
        Write-Host "  ✓ $OutputName -> $($nodeFile.FullName)"
    } finally {
        Pop-Location
    }
}

# 两个官方无预编译、必须源码编译的模块
Build-Module -Name 'drivelist'     -Version '12.0.2' -OutputName 'drivelist.node'
Build-Module -Name 'native-keymap' -Version '2.5.0'  -OutputName 'keymapping.node'

# 打包
if (Test-Path $out) { Remove-Item -Force $out }
Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $out
Write-Host "`n== 完成 =="
Write-Host "产物: $out"
Write-Host "把这个文件传回 macOS 后执行: bash scripts/import-win-native.sh <zip路径>"
